// The caller's side of pipes to another machine of the account (ADR 0048),
// for `tunelo connect <machine> 22`, which ssh runs as its ProxyCommand.
//
// The service opens the pipe on the other machine first, so a refusal (SSH
// off there, no SSH server, a changed key) reaches the command as an error
// it prints. Then it waits for the command on a one-time port of 127.0.0.1:
// the command proves itself with a token it got over the control channel
// (only this OS user reads control.json), and its socket becomes the
// pipe's local end. What the other machine sends before (an SSH server
// speaks first) waits, at most a window's worth since nothing is
// acknowledged yet.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { type Server, type Socket, createServer } from "node:net";
import { ErrorReason, type Frame } from "@achoo254/chat-proto/remote/remote";
import type { MachineLink } from "./dialer.ts";
import { PipeEnd } from "./pipe.ts";

/** How long the opened pipe waits for the command to connect. */
const ATTACH_TIMEOUT_MS = 10_000;
const TOKEN_BYTES = 32;

/** Why the other machine did not open a pipe: its error reason, by name. */
export class PipeRefused extends Error {
  constructor(
    readonly reason: "machine_ssh_off" | "sshd_missing" | "refused",
    message: string,
  ) {
    super(message);
    this.name = "PipeRefused";
  }
}

type Early = { kind: "data"; data: Uint8Array; eof: boolean } | { kind: "close" };

/** A pipe open on the other machine, before or after its local end is attached. */
export class RemotePipe {
  private end: PipeEnd | undefined;
  private readonly early: Early[] = [];
  private done = false;

  constructor(
    readonly id: number,
    private readonly link: MachineLink,
    private readonly onDone: () => void,
  ) {}

  /** Makes socket the pipe's local end; what arrived before goes to it first. */
  attach(socket: Socket): void {
    if (this.done || this.end) {
      socket.destroy();
      return;
    }
    socket.setNoDelay(true);
    this.end = new PipeEnd(
      this.id,
      socket,
      {
        data: (pipe, data, eof) => this.link.post({ case: "machinePipeData", value: { pipe, data, eof } }),
        ack: (pipe, bytes) => this.link.post({ case: "machinePipeAck", value: { pipe, bytes } }),
        close: (pipe, reason) => this.link.post({ case: "machinePipeClose", value: { pipe, reason } }),
      },
      () => this.finish(),
    );
    for (const e of this.early.splice(0)) {
      if (e.kind === "data") this.end.data(e.data, e.eof);
      else this.end.remoteClosed();
    }
  }

  /** Closes a pipe nothing attached to, telling the other machine. */
  abandon(): void {
    if (this.end || this.done) return;
    this.link.post({ case: "machinePipeClose", value: { pipe: this.id, reason: "closed" } });
    this.finish();
  }

  /** A frame of the other machine about this pipe. */
  frame(body: Frame["body"]): void {
    if (this.done) return;
    switch (body.case) {
      case "machinePipeData":
        if (this.end) this.end.data(body.value.data, body.value.eof);
        else this.early.push({ kind: "data", data: body.value.data, eof: body.value.eof });
        return;
      case "machinePipeAck":
        this.end?.ack(body.value.bytes);
        return;
      case "machinePipeClose":
        if (this.end) this.end.remoteClosed();
        else {
          this.early.length = 0;
          this.finish();
        }
        return;
    }
  }

  /** The link closed under the pipe. */
  linkClosed(): void {
    if (this.end) this.end.drop("link_closed");
    else this.finish();
  }

  private finish(): void {
    if (this.done) return;
    this.done = true;
    this.onDone();
  }
}

/** The pipes of one link: numbers them and hands each the frames of its number. */
class PipeMux {
  private next = 0;
  readonly pipes = new Map<number, RemotePipe>();

  constructor(private readonly link: MachineLink) {
    link.onUnasked((body) => {
      if (body.case === "machinePipeData" || body.case === "machinePipeAck" || body.case === "machinePipeClose") {
        this.pipes.get(body.value.pipe)?.frame(body);
      }
    });
    link.onClose(() => {
      for (const p of [...this.pipes.values()]) p.linkClosed();
    });
  }

  async open(port: number): Promise<RemotePipe> {
    const id = ++this.next;
    const release = this.link.hold();
    const pipe = new RemotePipe(id, this.link, () => {
      this.pipes.delete(id);
      release();
    });
    // Registered first: the other machine's first bytes follow its answer at once.
    this.pipes.set(id, pipe);
    let answer: Frame["body"];
    try {
      answer = await this.link.request({ case: "machinePipeOpen", value: { pipe: id, port } });
    } catch (err) {
      pipe.linkClosed();
      throw err;
    }
    if (answer.case === "machinePipeOpened") return pipe;
    pipe.linkClosed();
    if (answer.case === "error") {
      const reason = answer.value.reason === ErrorReason.MACHINE_SSH_OFF ? "machine_ssh_off" : answer.value.reason === ErrorReason.SSHD_MISSING ? "sshd_missing" : "refused";
      throw new PipeRefused(reason, `${this.link.machine.name}: ${answer.value.message}`);
    }
    throw new PipeRefused("refused", `${this.link.machine.name} did not open the pipe`);
  }
}

const muxes = new WeakMap<MachineLink, PipeMux>();

/** Opens a pipe to port on the other machine of link. */
export function openRemotePipe(link: MachineLink, port: number): Promise<RemotePipe> {
  let mux = muxes.get(link);
  if (!mux) {
    mux = new PipeMux(link);
    muxes.set(link, mux);
  }
  return mux.open(port);
}

/** Where the command connects to take the pipe's local end. */
export type PipeDoor = { port: number; token: string };

/**
 * Waits on a one-time port of 127.0.0.1 for the command holding the token;
 * its socket (past the token line) becomes the pipe's local end. Nothing
 * connecting in time, or a wrong token, abandons the pipe.
 */
export function servePipeDoor(pipe: RemotePipe): Promise<PipeDoor> {
  const token = randomBytes(TOKEN_BYTES).toString("hex");
  const expected = Buffer.from(`${token}\n`);
  return new Promise((resolve, reject) => {
    let settled = false;
    const server: Server = createServer({ allowHalfOpen: true }, (socket) => {
      // One try: whoever connects first, right or wrong, closes the door.
      shut();
      let got = Buffer.alloc(0);
      const onData = (chunk: Buffer) => {
        got = Buffer.concat([got, chunk]);
        if (got.length < expected.length) return;
        socket.off("data", onData);
        socket.pause();
        const head = got.subarray(0, expected.length);
        if (!timingSafeEqual(head, expected)) {
          socket.destroy();
          return pipe.abandon();
        }
        const rest = got.subarray(expected.length);
        if (rest.length > 0) socket.unshift(rest);
        pipe.attach(socket);
        socket.resume();
      };
      socket.on("data", onData);
      socket.on("error", () => undefined);
      socket.on("close", () => {
        if (got.length < expected.length) pipe.abandon();
      });
    });
    const timer = setTimeout(() => {
      shut();
      pipe.abandon();
    }, ATTACH_TIMEOUT_MS);
    timer.unref();
    function shut(): void {
      clearTimeout(timer);
      server.close();
    }
    server.once("error", (err) => {
      shut();
      pipe.abandon();
      if (!settled) reject(err);
    });
    server.listen(0, "127.0.0.1", () => {
      settled = true;
      const addr = server.address();
      resolve({ port: typeof addr === "object" && addr ? addr.port : 0, token });
    });
  });
}
