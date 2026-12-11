// `tunelo term <machine>` (ADR 0048): a shell of another machine of the
// account in this terminal, for a machine without an SSH server (often
// Windows before OpenSSH Server is on). It lets in only where the owner ran
// `tunelo config machine-ssh on`, like SSH, and is logged and pushed there
// the same way; unlike SSH there is no SSH key to ask, the switch is the
// whole gate. No scp, rsync or port forwarding: a shell only.
//
// The service opens the shell on the other machine and a one-time door
// (machine-peer/shell-client.ts); this command takes the door and speaks
// the terminal frames itself: raw keystrokes in, the shell's output out,
// acknowledged as it is written so the other machine never runs ahead by
// more than its window. The window's size follows this terminal's. The
// shell ending ends the command with its exit code; leaving (the window
// closed, the command killed) hangs the shell up.
import { connect as netConnect } from "node:net";
import { z } from "zod";
import { lengthFramed, splitFrames } from "../machine-peer/shell-client.ts";
import type { ShellDoor } from "../machine-peer/shell-client.ts";
import { clampDim, decodeShellFrame, encodeAck, encodeAttach, encodeHello, encodeInput, encodeResize } from "../machine-peer/shell-frames.ts";

/** Ack after this many bytes written, or after ACK_MS with any written (docs/terminal-wire.md section 5). */
const ACK_BYTES = 16 * 1024;
const ACK_MS = 50;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

const shellInput = z.object({ machine: z.string().min(1).max(64), cols: z.number().int().min(1).max(1000), rows: z.number().int().min(1).max(1000) });
const doorSchema = z.object({
  port: z.number().int().min(1).max(65535),
  token: z.string().regex(/^[0-9a-f]{64}$/),
  session: z.number().int().min(1),
});

/** What the route uses of the running machine. */
type MachineTermTarget = { machine?: { openMachineShell(target: string, cols: number, rows: number): Promise<ShellDoor> } | undefined };

/** The control channel's route of `tunelo term` (control-socket.ts). */
export const MACHINE_TERM_ROUTES: Readonly<Record<string, (target: MachineTermTarget, input: unknown) => unknown>> = {
  /** A shell on another machine and the one-time door to take it at. */
  "POST /machines/shell": (t, input) => {
    if (!t.machine) throw new Error("this tunelo runs tunnels only");
    const { machine, cols, rows } = shellInput.parse(input);
    return t.machine.openMachineShell(machine, cols, rows);
  },
};

/** This terminal, as the command uses it. */
export type TermIo = {
  stdin: NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?: (on: boolean) => unknown };
  stdout: NodeJS.WritableStream & { columns?: number; rows?: number; on(event: "resize", cb: () => void): unknown; off(event: "resize", cb: () => void): unknown };
  printError: (line: string) => void;
};

/** `tunelo term <machine>`: resolves with the shell's exit code (255 when the link broke, 1 on a refusal). */
export async function termCommand(target: string, io: TermIo, call: (method: string, path: string, input?: unknown) => Promise<unknown>): Promise<number> {
  if (!io.stdin.isTTY || !io.stdin.setRawMode) {
    io.printError("tunelo term: needs a terminal (stdin is not one); for scripts use ssh");
    return 2;
  }
  const size = () => ({ cols: clampDim(io.stdout.columns, DEFAULT_COLS), rows: clampDim(io.stdout.rows, DEFAULT_ROWS) });
  let door: z.infer<typeof doorSchema>;
  try {
    door = doorSchema.parse(await call("POST", "/machines/shell", { machine: target, ...size() }));
  } catch (err) {
    io.printError(`tunelo: ${(err as Error).message}`);
    return 1;
  }
  return runShell(door, io, size);
}

function runShell(door: z.infer<typeof doorSchema>, io: TermIo, size: () => { cols: number; rows: number }): Promise<number> {
  const { session } = door;
  return new Promise((resolve) => {
    const socket = netConnect({ host: "127.0.0.1", port: door.port });
    socket.setNoDelay(true);
    const send = (frame: Uint8Array) => socket.write(lengthFramed(frame));
    let applied = 0;
    let acked = 0;
    let ackTimer: ReturnType<typeof setTimeout> | undefined;
    let exitCode: number | undefined;
    let done = false;

    const ack = () => {
      if (ackTimer) clearTimeout(ackTimer);
      ackTimer = undefined;
      if (applied > acked) {
        acked = applied;
        send(encodeAck(session, applied));
      }
    };
    /** Written to the screen: acknowledged once enough is, or soon. */
    const written = () => {
      if (applied - acked >= ACK_BYTES) ack();
      else ackTimer ??= setTimeout(ack, ACK_MS);
    };
    const onKeys = (chunk: Buffer) => {
      for (const f of encodeInput(session, chunk)) send(f);
    };
    const onResize = () => {
      const { cols, rows } = size();
      send(encodeResize(session, cols, rows));
    };
    const finish = (code: number, why?: string) => {
      if (done) return;
      done = true;
      if (ackTimer) clearTimeout(ackTimer);
      io.stdin.off("data", onKeys);
      io.stdout.off("resize", onResize);
      io.stdin.setRawMode?.(false);
      io.stdin.pause();
      socket.destroy();
      // What the shell wrote last leaves the screen before the command exits.
      io.stdout.write(why ? `\r\n${why}\r\n` : "", () => resolve(code));
    };

    const onFrame = (raw: Uint8Array) => {
      const f = decodeShellFrame(raw);
      if (!f) return;
      switch (f.type) {
        case "snapshot":
          // A fresh start (offset 0) is only "reset the screen": this window keeps what it showed.
          if (f.offset > 0) io.stdout.write(f.vt);
          applied = f.offset;
          return;
        case "output": {
          // Applied by offset: a repeat is cut, a gap is dropped (the terminal process sends it again).
          if (f.offset > applied) return;
          const fresh = f.data.subarray(applied - f.offset);
          if (fresh.length === 0) return;
          applied += fresh.length;
          io.stdout.write(fresh, written);
          return;
        }
        case "exit":
          exitCode = f.signal > 0 ? 128 + f.signal : f.code < 0 ? 1 : f.code;
          return finish(exitCode);
        case "error":
          return finish(1, `tunelo term: ${f.message}`);
        case "other":
          return;
      }
    };

    socket.once("connect", () => {
      socket.write(`${door.token}\n`);
      send(encodeHello());
      send(encodeAttach(session, 0));
      io.stdin.setRawMode?.(true);
      io.stdin.on("data", onKeys);
      io.stdin.resume();
      io.stdout.on("resize", onResize);
    });
    let buf: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      const split = splitFrames(buf.length === 0 ? chunk : Buffer.concat([buf, chunk]));
      if (!split) return finish(255, "tunelo term: the link sent a broken frame");
      for (const frame of split.frames) onFrame(frame);
      buf = Buffer.from(split.rest);
    });
    socket.on("error", () => undefined);
    socket.on("close", () => finish(exitCode ?? 255, exitCode === undefined ? "tunelo term: the connection to the other machine closed" : undefined));
  });
}
