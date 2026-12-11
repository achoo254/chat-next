// The machine's side of pipes another machine of the account opens into it
// (ADR 0048): only to 127.0.0.1:22, only while the owner lets other
// machines in (`tunelo config machine-ssh on`, off by default). Turning it
// off closes every open pipe at once. Each pipe opened and closed goes to
// the consent log with the machine that opened it, and the owner hears of
// it by push: the first at once, then one count per machine every 10
// minutes (push-coalescer.ts).
//
// When both machines' terminal processes can hold the pipe, they do
// (framed-pipe.ts): the bytes then take a direct WebRTC path once it opens.
// Otherwise this service holds the socket and carries the bytes itself.
//
// The same switch lets the other machine open a shell of this machine's
// terminal (`tunelo term <machine>`, for a machine without an SSH server):
// terminal-connection.ts serves it, this file logs it, pushes it and closes
// it with the pipes.
import { type Socket, connect as netConnect } from "node:net";
import { ErrorReason, type Frame, TermPath } from "@achoo254/chat-proto/remote/remote";
import type { AuditLog } from "../safety/audit-log.ts";
import { ControlError } from "../terminal/host-link.ts";
import type { SiblingShell, TermRequest, TerminalConnection, TerminalPeer } from "../terminal/terminal-connection.ts";
import type { FrameBody } from "./dialer.ts";
import { FramedPipe, type PipeTerminal } from "./framed-pipe.ts";
import { PipeEnd, type PipeStats } from "./pipe.ts";

/** The switch file (on-off-setting.ts): whether the account's other machines may SSH in. */
export const MACHINE_SSH_FILE = "machine-ssh.json";
/** The only port another machine may open a pipe to. */
export const SSH_PORT = 22;
const CONNECT_TIMEOUT_MS = 5_000;

/** The start of every refusal for want of an SSH server (`tunelo connect` then offers `tunelo term`). */
export const NO_SSH_SERVER = "Nothing listens on port 22 of this machine.";

/** How to turn the SSH server on, for the machine's system; tunelo never runs it. */
export function sshdHint(platform: NodeJS.Platform): string {
  if (platform === "win32") {
    return `${NO_SSH_SERVER} Turn on OpenSSH Server in an administrator PowerShell: Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0; Start-Service sshd; Set-Service sshd -StartupType Automatic.`;
  }
  if (platform === "darwin") return `${NO_SSH_SERVER} Turn on Remote Login in System Settings > General > Sharing.`;
  return `${NO_SSH_SERVER} Install and start an SSH server (openssh-server).`;
}

export type PipeHostOptions = {
  /** Whether other machines may open SSH pipes now (`machine-ssh.json`). */
  enabled: () => boolean;
  audit: AuditLog;
  platform?: NodeJS.Platform;
  /** Opens the local socket; tests point it elsewhere. */
  connect?: (port: number) => Promise<Socket>;
  /** A pipe opened from the machine with that id, for the push. */
  onOpened?: (machineId: string) => void;
  /** The terminal process, which holds pipes when both machines' can. */
  terminal?: PipeTerminal;
  /** The machine's terminal, for shells another machine opens. */
  shell?: ShellHost;
  log?: (line: string) => void;
};

/** Who opened pipes on a link: the label the consent log shows, and the machine's id. */
export type PipeSource = { label: string; machineId: string | undefined };

/** What shells of other machines use of the machine's terminal (terminal-service.ts). */
export type ShellHost = {
  connection(peer: TerminalPeer, sibling: SiblingShell): TerminalConnection;
  forget(owner: TerminalConnection): void;
};

/** The link's socket and key, as the terminal needs them for a shell. */
export type ShellPeer = Omit<TerminalPeer, "send">;

type TermDataBody = Extract<Frame["body"], { case: "termData" }>["value"];

export class PipeHost {
  private readonly links = new Set<PipeHostLink>();

  constructor(private readonly opts: PipeHostOptions) {}

  /** The pipes of one link from another machine; `send` sends a frame on it. */
  link(source: PipeSource, send: (id: string, body: FrameBody) => void, peer?: ShellPeer): PipeHostLink {
    const l = new PipeHostLink(this.opts, source, send, () => this.links.delete(l), peer);
    this.links.add(l);
    return l;
  }

  /** How many pipes are open now. */
  get openCount(): number {
    let n = 0;
    for (const l of this.links) n += l.openCount;
    return n;
  }

  /** Closes every pipe (the owner turned machine-ssh off). */
  closeAll(reason: string): void {
    for (const l of this.links) l.closeAll(reason);
  }
}

export class PipeHostLink {
  private readonly pipes = new Map<number, PipeEnd>();
  private readonly framed = new Map<number, FramedPipe>();
  private readonly opening = new Set<number>();
  private gone = false;
  private shell: TerminalConnection | undefined;

  constructor(
    private readonly opts: PipeHostOptions,
    private readonly source: PipeSource,
    private readonly send: (id: string, body: FrameBody) => void,
    private readonly onGone: () => void,
    private readonly peer?: ShellPeer,
  ) {}

  get openCount(): number {
    return this.pipes.size + this.framed.size + (this.shell?.shellCount ?? 0);
  }

  /** A shell request of the other machine (`tunelo term`); answered by id. */
  shellRequest(id: string, b: TermRequest): void {
    const shell = this.shellConnection();
    if (!shell) return this.send(id, { case: "error", value: { message: "this machine has no terminal", reason: ErrorReason.UNSUPPORTED_REQUEST } });
    shell.handle(id, b);
  }

  /** A terminal frame of the other machine's shell (relay path). */
  shellData(v: TermDataBody): void {
    const shell = this.shellConnection();
    if (shell) shell.data(v);
    else this.send("", { case: "termStatus", value: { link: v.link, path: TermPath.CLOSED, reason: "unavailable" } });
  }

  private shellConnection(): TerminalConnection | undefined {
    if (this.shell || this.gone || !this.opts.shell || !this.peer) return this.shell;
    this.shell = this.opts.shell.connection(
      { ...this.peer, send: (id, body) => this.send(id, body) },
      {
        enabled: this.opts.enabled,
        opened: (session) => {
          this.audit(`opened shell ${session}`);
          this.opts.log?.(`${this.source.label} opened a shell`);
          if (this.source.machineId) this.opts.onOpened?.(this.source.machineId);
        },
        closed: (session, ms, reason) => {
          const why = reason === "closed" ? "" : ` · ${reason}`;
          this.audit(`closed shell ${session} · ${Math.round(ms / 1000)} s${why}`);
        },
      },
    );
    return this.shell;
  }

  /** Hangs up the other machine's shells. */
  private endShell(reason: string): void {
    const shell = this.shell;
    if (!shell) return;
    this.shell = undefined;
    shell.close(reason);
    this.opts.shell?.forget(shell);
  }

  /** Handles a pipe frame of the link; false when the frame is not one. */
  frame(id: string, body: FrameBody): boolean {
    switch (body.case) {
      case "machinePipeOpen":
        void this.open(id, body.value.pipe ?? 0, body.value.port ?? 0, body.value.framed === true);
        return true;
      case "machinePipeSignal":
        this.framed.get(body.value.pipe ?? 0)?.remote(body);
        return true;
      case "machinePipeData": {
        const framed = this.framed.get(body.value.pipe ?? 0);
        if (framed) {
          framed.remote(body);
          return true;
        }
        const pipe = this.pipes.get(body.value.pipe ?? 0);
        if (pipe) pipe.data(body.value.data ?? new Uint8Array(0), body.value.eof === true);
        else this.send("", { case: "machinePipeClose", value: { pipe: body.value.pipe ?? 0, reason: "closed" } });
        return true;
      }
      case "machinePipeAck":
        this.pipes.get(body.value.pipe ?? 0)?.ack(body.value.bytes ?? 0);
        return true;
      case "machinePipeClose":
        this.framed.get(body.value.pipe ?? 0)?.remote(body);
        this.pipes.get(body.value.pipe ?? 0)?.remoteClosed();
        return true;
      default:
        return false;
    }
  }

  closeAll(reason: string): void {
    for (const p of [...this.pipes.values()]) p.close(reason);
    for (const p of [...this.framed.values()]) p.close(reason);
    this.endShell(reason);
  }

  /** The link closed: its pipes go without a word (nobody hears it). */
  linkClosed(): void {
    this.gone = true;
    for (const p of [...this.pipes.values()]) p.drop("link_closed");
    for (const p of [...this.framed.values()]) p.close("link_closed", false);
    this.endShell("link_closed");
    this.onGone();
  }

  private async open(id: string, pipe: number, port: number, framed: boolean): Promise<void> {
    const refuse = (message: string, reason: ErrorReason) => this.send(id, { case: "error", value: { message, reason } });
    if (port !== SSH_PORT) return refuse("another machine of the account may open only port 22", ErrorReason.UNSUPPORTED_REQUEST);
    if (pipe === 0 || this.pipes.has(pipe) || this.framed.has(pipe) || this.opening.has(pipe)) {
      return refuse("that pipe number is in use", ErrorReason.UNSUPPORTED_REQUEST);
    }
    if (!this.opts.enabled()) {
      return refuse("this machine does not let the account's other machines in over SSH: run `tunelo config machine-ssh on` on it, in a terminal", ErrorReason.MACHINE_SSH_OFF);
    }
    this.opening.add(pipe);
    const terminal = this.opts.terminal;
    if (framed && terminal && (await terminal.pipesReady())) {
      const held = await this.openFramed(terminal, pipe, port).finally(() => this.opening.delete(pipe));
      if (held === "sshd_missing") return refuse(sshdHint(this.opts.platform ?? process.platform), ErrorReason.SSHD_MISSING);
      if (held === "gone") return;
      if (held) return this.opened(id, pipe, port, true);
      // The terminal process could not: this service carries the pipe.
      this.opening.add(pipe);
    }
    let socket: Socket;
    try {
      socket = await (this.opts.connect ?? connectLocal)(port);
    } catch {
      this.opening.delete(pipe);
      return refuse(sshdHint(this.opts.platform ?? process.platform), ErrorReason.SSHD_MISSING);
    }
    this.opening.delete(pipe);
    // The link closed, or the owner turned the switch off, while the socket opened.
    if (this.gone || !this.opts.enabled()) {
      socket.destroy();
      if (!this.gone) refuse("this machine does not let the account's other machines in over SSH", ErrorReason.MACHINE_SSH_OFF);
      return;
    }
    const end = new PipeEnd(
      pipe,
      socket,
      {
        data: (p, data, eof) => this.send("", { case: "machinePipeData", value: { pipe: p, data, eof } }),
        ack: (p, bytes) => this.send("", { case: "machinePipeAck", value: { pipe: p, bytes } }),
        close: (p, reason) => this.send("", { case: "machinePipeClose", value: { pipe: p, reason } }),
      },
      (stats) => {
        this.pipes.delete(pipe);
        this.audit(`closed :${port} · ${describe(stats, "relay")}`);
      },
    );
    this.pipes.set(pipe, end);
    this.opened(id, pipe, port, false);
  }

  private opened(id: string, pipe: number, port: number, framed: boolean): void {
    this.send(id, { case: "machinePipeOpened", value: { pipe, framed } });
    this.audit(`opened :${port}`);
    this.opts.log?.(`${this.source.label} opened SSH`);
    if (this.source.machineId) this.opts.onOpened?.(this.source.machineId);
  }

  /** The terminal process connects to the port and holds the pipe; false when it could not. */
  private async openFramed(terminal: PipeTerminal, pipe: number, port: number): Promise<boolean | "sshd_missing" | "gone"> {
    const fp = new FramedPipe(
      terminal,
      pipe,
      (body) => this.send("", body),
      (end) => {
        this.framed.delete(pipe);
        const why = end.reason === "done" || end.reason === "closed" ? "closed" : end.reason;
        this.audit(`closed :${port} · ${describe({ bytesIn: end.bytesIn, bytesOut: end.bytesOut, ms: end.ms, reason: why }, end.direct ? "direct" : "relay")}`);
      },
    );
    let conn: number;
    try {
      conn = (await terminal.openPipe({ role: "answer", port }, fp)).conn;
    } catch (err) {
      if (err instanceof ControlError && err.code === "connect_failed") return "sshd_missing";
      this.opts.log?.(`SSH pipe: the terminal process did not take it (${(err as Error).message})`);
      return false;
    }
    this.framed.set(pipe, fp);
    fp.attach(conn);
    // The link closed, or the owner turned the switch off, meanwhile.
    if (this.gone || !this.opts.enabled()) {
      this.framed.delete(pipe);
      fp.close("machine_ssh_off", false);
      return "gone";
    }
    return true;
  }

  private audit(detail: string): void {
    this.opts.audit.write({ device: this.source.label, action: "machine_ssh", path: "", detail });
  }
}

/**
 * A pipe's numbers for the consent log: the path it took (direct once the
 * WebRTC path opened, else relay), bytes each way, seconds, and why it
 * closed when not plainly.
 */
export function describe(s: PipeStats, path: "direct" | "relay"): string {
  const why = s.reason === "closed" ? "" : ` · ${s.reason}`;
  return `${path} · ${s.bytesIn} B in · ${s.bytesOut} B out · ${Math.round(s.ms / 1000)} s${why}`;
}

/** A socket to the machine's own port, half-close allowed both ways. */
function connectLocal(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: "127.0.0.1", port, allowHalfOpen: true });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("timed out"));
    }, CONNECT_TIMEOUT_MS);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.setNoDelay(true);
      resolve(socket);
    });
    socket.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}
