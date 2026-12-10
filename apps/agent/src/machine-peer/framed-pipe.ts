// A pipe to another machine that both terminal processes hold (tunelo
// 3.95.0+, ADR 0048): the socket ends, offsets, acknowledgements and the
// WebRTC path are theirs. The service only forwards their frames over the
// E2E link while they use the relay, and their WebRTC signals; once the
// direct path opens, the bytes leave the service altogether.
import type { OpenedPipe, PipeEvent, PipeOwner, PipeSpec } from "../terminal/terminal-service.ts";
import type { FrameBody } from "./dialer.ts";

/** The terminal process's side of pipes (terminal-service.ts). */
export type PipeTerminal = {
  pipesReady(): Promise<boolean>;
  openPipe(spec: PipeSpec, owner: PipeOwner): Promise<OpenedPipe>;
  relay(conn: number, frame: Uint8Array): boolean;
  pipeSignal(conn: number, signal: { kind: string; sdp?: string; candidate?: string }): Promise<unknown>;
  closePipe(conn: number): void;
};

/** The frames of the other machine about a pipe, parsed or as built. */
export type PipeBody =
  | { case: "machinePipeData"; value: { data?: Uint8Array } }
  | { case: "machinePipeSignal"; value: { kind?: string; sdp?: string; candidate?: string } }
  | { case: "machinePipeClose"; value: { reason?: string } };

/** How a framed pipe ended, for the consent log. */
export type FramedEnd = { reason: string; bytesIn: number; bytesOut: number; direct: boolean; ms: number };

export class FramedPipe implements PipeOwner {
  private conn = 0;
  /** Frames of the other machine that came before the terminal process opened its end. */
  private readonly early: PipeBody[] = [];
  private done = false;
  /** Closing here for this reason: the terminal process's numbers come with its pipe_closed. */
  private closing: string | undefined;
  private readonly started = Date.now();
  /** The path the terminal process uses now. */
  path: "relay" | "direct" = "relay";

  constructor(
    private readonly terminal: PipeTerminal,
    readonly pipe: number,
    /** Sends a frame to the other machine. */
    private readonly post: (body: FrameBody) => void,
    private readonly onEnd: (end: FramedEnd) => void,
  ) {}

  /** The terminal process opened its end as `conn`. */
  attach(conn: number): void {
    if (this.done) {
      this.terminal.closePipe(conn);
      return;
    }
    this.conn = conn;
    for (const b of this.early.splice(0)) this.remote(b);
  }

  /** A frame of the other machine about this pipe. */
  remote(body: PipeBody): void {
    if (this.done) return;
    if (this.conn === 0) {
      this.early.push(body);
      return;
    }
    switch (body.case) {
      case "machinePipeData":
        this.terminal.relay(this.conn, body.value.data ?? new Uint8Array(0));
        return;
      case "machinePipeSignal": {
        const { kind = "", sdp, candidate = "" } = body.value;
        this.terminal.pipeSignal(this.conn, { kind, ...(sdp ? { sdp } : {}), ...(kind === "candidate" ? { candidate } : {}) }).catch(() => undefined); // a signal racing the pipe's end
        return;
      }
      case "machinePipeClose":
        this.close("remote_closed", false);
        return;
    }
  }

  // The terminal process's side (PipeOwner).

  frame(frame: Uint8Array): void {
    if (!this.done) this.post({ case: "machinePipeData", value: { pipe: this.pipe, data: frame.slice() } });
  }

  event(e: PipeEvent): void {
    if (this.done) return;
    switch (e.event) {
      case "signal":
        if (e.kind !== "end") {
          this.post({ case: "machinePipeSignal", value: { pipe: this.pipe, kind: e.kind, sdp: e.sdp ?? "", candidate: e.candidate ?? "" } });
        }
        return;
      case "pipe_state":
        this.path = e.state;
        return;
      case "pipe_closed":
        this.finish({ reason: this.closing ?? e.reason, bytesIn: e.bytesIn, bytesOut: e.bytesOut, direct: e.direct });
        // The other machine's terminal process heard it in its own frames; this tells its service.
        if (this.closing === undefined) this.post({ case: "machinePipeClose", value: { pipe: this.pipe, reason: e.reason } });
        return;
    }
  }

  hostDown(): void {
    if (this.done) return;
    this.finish({ reason: this.closing ?? "terminal_gone", bytesIn: 0, bytesOut: 0, direct: this.path === "direct" });
    if (this.closing === undefined) this.post({ case: "machinePipeClose", value: { pipe: this.pipe, reason: "error" } });
  }

  /** Ends the pipe here; `tell` lets the other machine know. */
  close(reason: string, tell = true): void {
    if (this.done || this.closing !== undefined) return;
    this.closing = reason;
    if (tell) this.post({ case: "machinePipeClose", value: { pipe: this.pipe, reason } });
    if (this.conn === 0) this.finish({ reason, bytesIn: 0, bytesOut: 0, direct: false });
    else this.terminal.closePipe(this.conn);
  }

  private finish(end: Omit<FramedEnd, "ms">): void {
    this.done = true;
    this.early.length = 0;
    this.onEnd({ ...end, ms: Date.now() - this.started });
  }
}
