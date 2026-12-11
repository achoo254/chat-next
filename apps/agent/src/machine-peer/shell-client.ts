// The caller's side of a shell on another machine of the account
// (`tunelo term <machine>`, ADR 0048): for a machine without an SSH server.
//
// The service asks the other machine for a shell first (a refusal reaches
// the command as an error it prints), then waits for the command at a
// one-time door, as `tunelo connect` does (pipe-client.ts). The command
// speaks the terminal frames of docs/terminal-wire.md itself; on the door's
// socket each frame goes with its length before it (u32, big-endian). This
// service only carries them: TermData both ways on the relay path, in
// order, as they are. The command leaving hangs the shell up.
import type { Socket } from "node:net";
import { TermPath } from "@achoo254/chat-proto/remote/remote";
import type { MachineLink } from "./dialer.ts";
import { type PipeDoor, PipeRefused, refusedBy, servePipeDoor } from "./pipe-client.ts";

/** Largest terminal frame, header included (docs/terminal-wire.md section 2). */
export const MAX_SHELL_FRAME = 65_536;
/** Smallest: the header (type u8, session u32). */
const MIN_SHELL_FRAME = 5;
const LENGTH_BYTES = 4;

/** Where the command takes its shell: the door, and the shell's session on the other machine. */
export type ShellDoor = PipeDoor & { session: number };

type Route = { data(frame: Uint8Array): void; closed(): void };

/** The shells of one link, by the link number this machine gave each. */
type Router = { next: number; routes: Map<number, Route> };
const routers = new WeakMap<MachineLink, Router>();

function routerOf(link: MachineLink): Router {
  const known = routers.get(link);
  if (known) return known;
  const r: Router = { next: 0, routes: new Map() };
  link.onUnasked((body) => {
    if (body.case === "termData") r.routes.get(body.value.link)?.data(body.value.data);
    else if (body.case === "termStatus" && body.value.path === TermPath.CLOSED) r.routes.get(body.value.link)?.closed();
  });
  link.onClose(() => {
    for (const route of [...r.routes.values()]) route.closed();
  });
  routers.set(link, r);
  return r;
}

/** A frame with its length before it, as the door's socket carries it. */
export function lengthFramed(frame: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(LENGTH_BYTES + frame.length);
  out.writeUInt32BE(frame.length, 0);
  out.set(frame, LENGTH_BYTES);
  return out;
}

/**
 * Splits length-framed bytes into frames; what is left waits for more.
 * Returns undefined when a length is out of bounds (the socket is broken).
 */
export function splitFrames(buf: Buffer): { frames: Buffer[]; rest: Buffer } | undefined {
  const frames: Buffer[] = [];
  let at = 0;
  while (buf.length - at >= LENGTH_BYTES) {
    const len = buf.readUInt32BE(at);
    if (len < MIN_SHELL_FRAME || len > MAX_SHELL_FRAME) return undefined;
    if (buf.length - at - LENGTH_BYTES < len) break;
    frames.push(buf.subarray(at + LENGTH_BYTES, at + LENGTH_BYTES + len));
    at += LENGTH_BYTES + len;
  }
  return { frames, rest: buf.subarray(at) };
}

/** Opens a shell on the other machine of `link` and the door for the command. */
export async function openShellDoor(link: MachineLink, cols: number, rows: number): Promise<ShellDoor> {
  const answer = await link.request({ case: "termOpen", value: { cols, rows, cwd: "" } });
  if (answer.case === "error") throw refusedBy(link.machine.name, answer.value);
  if (answer.case !== "termOpened") throw new PipeRefused("refused", `${link.machine.name} did not open a shell`);
  const session = answer.value.session;
  const shell = new RemoteShell(link, session, routerOf(link));
  try {
    return { ...(await servePipeDoor(shell)), session };
  } catch (err) {
    shell.abandon();
    throw err;
  }
}

/** One shell of the other machine and the command's socket, once it came. */
class RemoteShell {
  private socket: Socket | undefined;
  private ended = false;
  private readonly id: number;
  private readonly release: () => void;

  constructor(
    private readonly link: MachineLink,
    private readonly session: number,
    private readonly router: Router,
  ) {
    this.id = ++router.next;
    this.release = link.hold();
    router.routes.set(this.id, { data: (f) => this.output(f), closed: () => this.end(false) });
  }

  attach(socket: Socket): void {
    if (this.ended) {
      socket.destroy();
      return;
    }
    this.socket = socket;
    socket.setNoDelay(true);
    let buf: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      const split = splitFrames(buf.length === 0 ? chunk : Buffer.concat([buf, chunk]));
      if (!split) return this.end(true);
      for (const frame of split.frames) this.link.post({ case: "termData", value: { link: this.id, data: frame } });
      buf = Buffer.from(split.rest);
    });
    socket.on("error", () => undefined);
    // The door's socket is half-open capable: the command leaving shows as its end.
    socket.on("end", () => this.end(true));
    socket.on("close", () => this.end(true));
  }

  /** Nobody came to the door: the shell is hung up. */
  abandon(): void {
    this.end(true);
  }

  private output(frame: Uint8Array): void {
    if (!this.ended) this.socket?.write(lengthFramed(frame));
  }

  /** The shell is done here; `hangUp` tells the other machine to close it. */
  private end(hangUp: boolean): void {
    if (this.ended) return;
    this.ended = true;
    this.router.routes.delete(this.id);
    this.socket?.end();
    if (hangUp) this.link.request({ case: "termClose", value: { session: this.session } }).catch(() => undefined); // the link or the shell is gone already
    this.release();
  }
}
