// Links from this machine to the account's other machines (ADR 0048): the
// machine shakes hands as a device does, with its own static key, at the
// other machine's tunnel. The other machine lets it in because Chat lists
// both machines under one account, and serves it only what a machine may
// ask (link/connection.ts).
//
// The key expected of the other machine is the one Chat lists, but a
// machine this one linked to before must still hold the key seen then
// (config machineKeyPins): a different key is refused, with a push, until
// `tunelo machines trust` takes it. Chat rewriting a known machine's key is
// what a compromised server would do; a reinstalled machine shows up as a
// new machine with a new id instead.
//
// One link per machine is shared by every caller and closes after 10
// minutes without a request and without an open pipe (pipe-client.ts); it
// pings every 15 s so the other end keeps it.
import { type MessageInitShape, create } from "@bufbuild/protobuf";
import { type Frame, FrameSchema, HandshakeErrorCode } from "@achoo254/chat-proto/remote/remote";
import { HandshakeFailure, type KeyPair, type Session, fromBase64Url, startHandshake } from "@achoo254/chat-remote-protocol";
import WebSocket from "ws";
import type { ConfigStore, SiblingMachine } from "../config.ts";

/** How long a link waits for its handshake, and a request for its answer. */
const HANDSHAKE_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 15_000;
/** The other end closes a link quiet for 45 s: a ping well inside that. */
const PING_MS = 15_000;
/** A link nobody asked anything of for this long closes. */
export const LINK_IDLE_MS = 10 * 60_000;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;

export type FrameBody = NonNullable<MessageInitShape<typeof FrameSchema>["body"]>;

/** The socket a link runs on; `openSocket` resolves once it is open. */
export type PeerSocket = {
  send(data: Uint8Array): void;
  close(): void;
  onMessage(cb: (data: Uint8Array) => void): void;
  onClose(cb: () => void): void;
};

/** Why a link to another machine could not open. */
export type DialFailure =
  /** No machine of the account has that name or id. */
  | "unknown_machine"
  /** The machine has no tunnel now (off, or reconnecting). */
  | "offline"
  /** The machine's key is not the one this machine saw before. */
  | "key_changed"
  /** The machine refused the handshake (it does not list this machine, or its list is too old). */
  | "refused"
  /** The socket or the handshake failed. */
  | "unreachable";

export class DialError extends Error {
  constructor(
    readonly reason: DialFailure,
    message: string,
  ) {
    super(message);
    this.name = "DialError";
  }
}

export type DialerOptions = {
  config: ConfigStore;
  machineKey: () => KeyPair;
  /** The tunnel host machines live under (wss://<subdomain>.<host>). */
  tunnelHost: string;
  /** Opens a socket to url; the default is a WebSocket. */
  openSocket?: (url: string) => Promise<PeerSocket>;
  /** A link was refused because the machine's key changed (pushed, at most once a window per machine). */
  onKeyChanged?: (machine: SiblingMachine) => void;
  /** A link opened or closed, for the machine's log. */
  log?: (line: string) => void;
  /** Links open or closed: the heartbeat beats faster while any is open. */
  onLinksChanged?: () => void;
};

/** An open link to another machine of the account. */
export class MachineLink {
  private next = 0;
  private readonly waiting = new Map<string, { resolve: (b: Frame["body"]) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private closed = false;
  private readonly closeHandlers: (() => void)[] = [];
  private readonly unasked = new Set<(body: Frame["body"]) => void>();
  private readonly pinger: ReturnType<typeof setInterval>;
  private holds = 0;
  lastUsed = Date.now();

  constructor(
    readonly machine: SiblingMachine,
    private readonly session: Session,
    private readonly socket: PeerSocket,
  ) {
    socket.onMessage((data) => this.receive(data));
    socket.onClose(() => this.close());
    this.pinger = setInterval(() => {
      this.request({ case: "ping", value: {} }, false).catch(() => this.close());
    }, PING_MS);
    this.pinger.unref?.();
  }

  get isOpen(): boolean {
    return !this.closed;
  }

  /** Whether something (an open pipe) keeps the link from closing when idle. */
  get held(): boolean {
    return this.holds > 0;
  }

  /** Keeps the link open while idle until the returned function is called. */
  hold(): () => void {
    this.holds++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.holds--;
      this.lastUsed = Date.now();
    };
  }

  /** Sends a frame nobody answers (pipe bytes). */
  post(body: FrameBody): void {
    if (this.closed) return;
    this.socket.send(this.session.seal(create(FrameSchema, { id: "", body })));
  }

  /** Frames the other machine sends unasked (pipe bytes); returns a function that stops them. */
  onUnasked(cb: (body: Frame["body"]) => void): () => void {
    this.unasked.add(cb);
    return () => this.unasked.delete(cb);
  }

  /** Sends one request and resolves with the other machine's answer (an `error` body included). */
  request(body: FrameBody, use = true): Promise<Frame["body"]> {
    if (this.closed) return Promise.reject(new DialError("unreachable", `the link to ${this.machine.name} closed`));
    if (use) this.lastUsed = Date.now();
    const id = `m${++this.next}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new DialError("unreachable", `${this.machine.name} did not answer`));
      }, REQUEST_TIMEOUT_MS);
      timer.unref?.();
      this.waiting.set(id, { resolve, reject, timer });
      this.socket.send(this.session.seal(create(FrameSchema, { id, body })));
    });
  }

  onClose(cb: () => void): void {
    if (this.closed) cb();
    else this.closeHandlers.push(cb);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.pinger);
    for (const w of this.waiting.values()) {
      clearTimeout(w.timer);
      w.reject(new DialError("unreachable", `the link to ${this.machine.name} closed`));
    }
    this.waiting.clear();
    this.socket.close();
    for (const cb of this.closeHandlers.splice(0)) cb();
  }

  private receive(data: Uint8Array): void {
    let f: Frame;
    try {
      f = this.session.open(data);
    } catch {
      return this.close();
    }
    if (f.id === "") {
      for (const cb of this.unasked) cb(f.body);
      return;
    }
    const w = this.waiting.get(f.id);
    if (!w) return; // an answer nobody waits for any more
    this.waiting.delete(f.id);
    clearTimeout(w.timer);
    w.resolve(f.body);
  }
}

export class MachineDialer {
  private readonly links = new Map<string, Promise<MachineLink>>();
  private readonly open = new Set<MachineLink>();
  private readonly idle: ReturnType<typeof setInterval>;

  constructor(private readonly opts: DialerOptions) {
    this.idle = setInterval(() => {
      for (const l of this.open) if (!l.held && Date.now() - l.lastUsed > LINK_IDLE_MS) l.close();
    }, 60_000);
    this.idle.unref?.();
  }

  /** How many links to other machines are open now. */
  get openCount(): number {
    return this.open.size;
  }

  /** The link to target (name or id), opened when there is none yet. */
  link(target: string): Promise<MachineLink> {
    const machine = this.opts.config.findSibling(target);
    if (!machine) return Promise.reject(new DialError("unknown_machine", `no other machine of the account is called ${target}`));
    const pending = this.links.get(machine.id);
    if (pending) return pending;
    const opening = this.dial(machine);
    this.links.set(machine.id, opening);
    const forget = () => {
      if (this.links.get(machine.id) === opening) this.links.delete(machine.id);
    };
    opening.then((l) => l.onClose(forget), forget);
    return opening;
  }

  /** Closes the links to the machine holding key (base64url): it left the account. */
  drop(key: string): void {
    for (const l of this.open) if (l.machine.key === key) l.close();
  }

  /** Closes every link (this machine left the account, or stops). */
  closeAll(): void {
    for (const l of [...this.open]) l.close();
    this.links.clear();
  }

  stop(): void {
    clearInterval(this.idle);
    this.closeAll();
  }

  private async dial(machine: SiblingMachine): Promise<MachineLink> {
    if (this.opts.config.machineKeyState(machine) === "changed") {
      this.opts.onKeyChanged?.(machine);
      throw new DialError("key_changed", `${machine.name} holds another key than the one this machine saw before: if you reinstalled it, run \`tunelo machines trust ${machine.name}\` in a terminal`);
    }
    if (!this.tunnelAllowed(machine.tunnelUrl)) throw new DialError("offline", `${machine.name} is not online now`);
    const open = this.opts.openSocket ?? openWebSocket;
    let socket: PeerSocket;
    try {
      socket = await withTimeout(open(machine.tunnelUrl), HANDSHAKE_TIMEOUT_MS);
    } catch (err) {
      throw new DialError("unreachable", `${machine.name} could not be reached (${(err as Error).message})`);
    }
    let session: Session;
    try {
      session = await withTimeout(this.handshake(socket, machine), HANDSHAKE_TIMEOUT_MS);
    } catch (err) {
      socket.close();
      if (err instanceof HandshakeFailure) {
        if (err.code === HandshakeErrorCode.MACHINE_KEY_CHANGED) {
          this.opts.onKeyChanged?.(machine);
          throw new DialError("key_changed", `${machine.name} answered with another key than the one the account lists`);
        }
        throw new DialError("refused", `${machine.name} refused the link (${HandshakeErrorCode[err.code] ?? err.code})`);
      }
      throw new DialError("unreachable", `${machine.name} could not be reached (${(err as Error).message})`);
    }
    // The first link to a machine remembers its key.
    if (this.opts.config.machineKeyPin(machine.id) === undefined) this.opts.config.pinMachineKey(machine.id, machine.key);
    const link = new MachineLink(machine, session, socket);
    this.open.add(link);
    this.opts.log?.(`linked to machine ${machine.name}`);
    this.opts.onLinksChanged?.();
    link.onClose(() => {
      this.open.delete(link);
      this.opts.log?.(`link to machine ${machine.name} closed`);
      this.opts.onLinksChanged?.();
    });
    return link;
  }

  private handshake(socket: PeerSocket, machine: SiblingMachine): Promise<Session> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      // The other end closes right after a refusal: the answer it sent decides, not the close.
      let answered = false;
      socket.onClose(() => {
        if (!answered) fail(new Error("closed during the handshake"));
      });
      startHandshake({ device: this.opts.machineKey(), expectedMachineKey: fromBase64Url(machine.key) }).then((hs) => {
        socket.onMessage((data) => {
          if (answered) return;
          answered = true;
          hs.finish(data).then(({ session }) => {
            if (settled) return;
            settled = true;
            // The first sealed frame confirms this machine's key to the other end (ADR 0013).
            socket.send(session.seal(create(FrameSchema, { id: "m0", body: { case: "ping", value: {} } })));
            resolve(session);
          }, fail);
        });
        socket.send(hs.hello);
      }, fail);
    });
  }

  private tunnelAllowed(url: string): boolean {
    try {
      const u = new URL(url);
      return u.protocol === "wss:" && u.hostname.endsWith(`.${this.opts.tunnelHost}`) && u.pathname.replace(/\/$/, "") === "";
    } catch {
      return false;
    }
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out")), ms);
    timer.unref?.();
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

/** A WebSocket to another machine's tunnel; resolves once open. */
export function openWebSocket(url: string): Promise<PeerSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { maxPayload: MAX_FRAME_BYTES, handshakeTimeout: HANDSHAKE_TIMEOUT_MS });
    ws.binaryType = "nodebuffer";
    const messages: ((d: Uint8Array) => void)[] = [];
    const closes: (() => void)[] = [];
    ws.on("message", (data, isBinary) => {
      if (!isBinary) return ws.close(1003, "binary only");
      const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      for (const cb of messages) cb(bytes);
    });
    ws.on("close", () => {
      for (const cb of closes.splice(0)) cb();
    });
    ws.once("error", (err) => reject(err));
    ws.once("open", () =>
      resolve({
        send: (d) => ws.send(d),
        close: () => ws.close(),
        // The latest handler takes the messages: the handshake's, then the link's.
        onMessage: (cb) => {
          messages.splice(0, messages.length, cb);
        },
        onClose: (cb) => {
          closes.push(cb);
        },
      }),
    );
  });
}
