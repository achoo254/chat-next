// One end of a byte pipe between two machines of one account (ADR 0048):
// a local TCP socket on one side, the frames of the E2E link on the other.
// On the machine called it is the socket to its SSH server; on the caller,
// the socket of `tunelo connect`, which ssh runs as its ProxyCommand.
//
// Each side may have PIPE_WINDOW bytes sent and not acknowledged: past it
// the local socket is paused until the other end says it wrote them on, so
// a slow end never piles a whole `rsync` up in memory. An end of the local
// socket goes over as `eof` and the other side ends its socket's writing
// half only (half-close), which `rsync` and `git` need to finish cleanly.
// The pipe closes once the local socket is closed both ways, or when the
// other side says it closed; what is held is written on first.
import type { Socket } from "node:net";

/** How many bytes one side may have sent and not acknowledged. */
export const PIPE_WINDOW = 1024 * 1024;
/** The most bytes one data frame carries. */
export const PIPE_CHUNK = 64 * 1024;
/** Past this many unacknowledged bytes from the other side, it broke the window: the pipe closes. */
const PIPE_OVERFLOW = 2 * PIPE_WINDOW;
/** How long a closing pipe waits for its socket to write what it holds. */
const FLUSH_MS = 10_000;

/** The frames one end sends the other. */
export type PipeFrames = {
  data(pipe: number, data: Uint8Array, eof: boolean): void;
  ack(pipe: number, bytes: number): void;
  close(pipe: number, reason: string): void;
};

/** What a pipe moved, for the consent log. */
export type PipeStats = { bytesIn: number; bytesOut: number; ms: number; reason: string };

export class PipeEnd {
  /** Bytes from the other side written on to the local socket. */
  private bytesIn = 0;
  /** Bytes of the local socket sent to the other side. */
  private bytesOut = 0;
  private inFlight = 0;
  private unacked = 0;
  private ackDue = 0;
  private ackScheduled = false;
  private done = false;
  private readonly startedAt = Date.now();

  constructor(
    readonly id: number,
    private readonly socket: Socket,
    private readonly frames: PipeFrames,
    private readonly onDone: (stats: PipeStats) => void,
  ) {
    socket.on("data", (chunk: Buffer) => this.local(chunk));
    socket.on("end", () => {
      if (!this.done) this.frames.data(this.id, new Uint8Array(0), true);
    });
    socket.on("close", () => this.finish("closed", true));
    // The close that follows says the rest.
    socket.on("error", () => undefined);
  }

  /** The next bytes of the other side; eof: it writes no more. */
  data(bytes: Uint8Array, eof: boolean): void {
    if (this.done) return;
    if (bytes.length > 0) {
      this.unacked += bytes.length;
      if (this.unacked > PIPE_OVERFLOW) return this.close("overflow");
      this.bytesIn += bytes.length;
      this.socket.write(bytes, () => this.written(bytes.length));
    }
    if (eof) this.socket.end();
  }

  /** The other side wrote `bytes` more on: as much more may be sent. */
  ack(bytes: number): void {
    this.inFlight = Math.max(0, this.inFlight - bytes);
    if (this.inFlight < PIPE_WINDOW && this.socket.isPaused()) this.socket.resume();
  }

  /** The other side closed: writes what it holds on, then closes the socket. */
  remoteClosed(): void {
    if (this.done) return;
    this.finish("closed", false);
    const destroy = (): void => {
      this.socket.destroy();
    };
    if (this.socket.writableFinished || this.socket.destroyed) return destroy();
    this.socket.once("finish", destroy);
    setTimeout(destroy, FLUSH_MS).unref();
    this.socket.end();
  }

  /** Closes the pipe from this side, telling the other. */
  close(reason: string): void {
    this.finish(reason, true);
    this.socket.destroy();
  }

  /** Closes without a word to the other side (its link is gone). */
  drop(reason: string): void {
    this.finish(reason, false);
    this.socket.destroy();
  }

  private local(chunk: Buffer): void {
    if (this.done) return;
    for (let at = 0; at < chunk.length; at += PIPE_CHUNK) {
      const piece = chunk.subarray(at, Math.min(chunk.length, at + PIPE_CHUNK));
      this.frames.data(this.id, piece, false);
      this.inFlight += piece.length;
      this.bytesOut += piece.length;
    }
    if (this.inFlight >= PIPE_WINDOW) this.socket.pause();
  }

  /** Acknowledges what the socket took, a batch per tick rather than one frame per write. */
  private written(bytes: number): void {
    this.unacked -= bytes;
    this.ackDue += bytes;
    if (this.ackScheduled) return;
    this.ackScheduled = true;
    setImmediate(() => {
      this.ackScheduled = false;
      if (this.done || this.ackDue === 0) return;
      this.frames.ack(this.id, this.ackDue);
      this.ackDue = 0;
    });
  }

  private finish(reason: string, tell: boolean): void {
    if (this.done) return;
    this.done = true;
    if (tell) this.frames.close(this.id, reason);
    this.onDone({ bytesIn: this.bytesIn, bytesOut: this.bytesOut, ms: Date.now() - this.startedAt, reason });
  }
}
