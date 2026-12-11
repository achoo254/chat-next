// `tunelo term <machine>` (ADR 0048): a shell of another machine of the
// account over the E2E link, for a machine without an SSH server. The other
// machine lets it in only while its machine-ssh switch is on, opens a plain
// shell in the home folder and nothing else, logs and pushes it like SSH,
// and hangs it up when the command leaves or the switch goes off. The
// command speaks the terminal frames itself through a one-time door.
import { rmSync } from "node:fs";
import { homedir } from "node:os";
import { connect as netConnect } from "node:net";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { ErrorReason } from "@achoo254/chat-proto/remote/remote";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type TermIo, termCommand } from "../src/commands/term.ts";
import type { MachineLink } from "../src/machine-peer/dialer.ts";
import { PipeHost } from "../src/machine-peer/pipe-host.ts";
import { lengthFramed, openShellDoor, splitFrames } from "../src/machine-peer/shell-client.ts";
import { decodeShellFrame, encodeAttach, encodeInput, encodeResize } from "../src/machine-peer/shell-frames.ts";
import { AuditLog } from "../src/safety/audit-log.ts";
import { tempDir } from "./harness.ts";
import { FakeTermHost, fakeUnit } from "./support/fake-term-host.ts";
import { dialerOf, machine, sibling, stopPeers } from "./support/machine-peers.ts";
import { terminalMachine } from "./support/terminal-device.ts";
import { T, attachFrame, helloFrame, inputFrame, readServerFrame } from "./support/terminal-frames.ts";

process.env.TUNELO_KEYSTORE = "file";
const posix = process.platform !== "win32";
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  await stopPeers();
  for (const c of cleanup.splice(0).reverse()) await c();
});

/** Machine B with a (fake) terminal process and its switch; A's link to it. */
async function pair(enabled = true) {
  const configDir = join(tempDir("term-"), "cfg");
  const host = new FakeTermHost(configDir);
  const b = await terminalMachine({ unit: fakeUnit(host), env: { TUNELO_TERM_HOST_BIN: "/bin/sh" }, configDir });
  cleanup.push(() => rmSync(dirname(configDir), { recursive: true, force: true }), () => b.terminal.stop(), () => host.stop());
  const state = { enabled, opened: [] as string[] };
  const audit = new AuditLog(join(tempDir(), "audit.jsonl"));
  const pipes = new PipeHost({
    enabled: () => state.enabled,
    audit,
    shell: { connection: (peer, s) => b.terminal.connection(peer, s), forget: (o) => b.terminal.forget(o) },
    onOpened: (id) => state.opened.push(id),
  });
  const target = await machine({ machinePipes: pipes });
  const named = sibling(target.key, "7", "PC");
  const a = await dialerOf({ [named.tunnelUrl]: target });
  target.config.syncSiblingMachines([sibling(a.key, "5", "Mac mini")]);
  a.config.syncSiblingMachines([named]);
  const link = await a.dialer.link("PC");
  return { state, audit, pipes, host, link };
}

/** A terminal for the command: keys go in by `type`, the screen collects what it writes. */
function fakeTty(cols = 100, rows = 30) {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, raw: [] as boolean[], setRawMode: (on: boolean) => stdin.raw.push(on) });
  const screen: Buffer[] = [];
  const out = new PassThrough();
  out.on("data", (d: Buffer) => screen.push(d));
  const stdout = Object.assign(out, { columns: cols, rows });
  const errors: string[] = [];
  const io: TermIo = { stdin, stdout, printError: (l) => errors.push(l) };
  return { io, stdin, stdout, errors, screen: () => Buffer.concat(screen).toString() };
}

const callFor = (link: MachineLink) => async (_method: string, _path: string, input?: unknown) => {
  const { cols, rows } = input as { cols: number; rows: number };
  return openShellDoor(link, cols, rows);
};

const shellLines = (audit: AuditLog) =>
  audit
    .list(100)
    .filter((e) => e.action === "machine_ssh")
    .map((e) => e.detail)
    .reverse();

describe.skipIf(!posix)("tunelo term", () => {
  it("opens a plain shell, carries keys and output both ways, follows the window's size, and ends with the shell's code", async () => {
    const { host, link, audit, state } = await pair();
    const tty = fakeTty(100, 30);
    const done = termCommand("PC", tty.io, callFor(link));
    await vi.waitFor(() => expect(tty.stdin.raw).toEqual([true]));
    const open = host.commands.find((c) => c.cmd === "open");
    expect(open).toMatchObject({ cols: 100, rows: 30, cwd: homedir() });
    expect(host.commands.find((c) => c.cmd === "grant")?.deviceKey).toBeTruthy();

    tty.stdin.write("echo xin chào\r");
    await vi.waitFor(() => expect(tty.screen()).toContain("echo xin chào\r"));
    expect(state.opened).toEqual(["5"]);

    host.exitOnRelay(1, 3);
    expect(await done).toBe(3);
    expect(tty.stdin.raw).toEqual([true, false]);
    // The shell is hung up on the other machine, and both ends are in its consent log.
    await vi.waitFor(() => expect(host.commands.some((c) => c.cmd === "close" && c.session === 1)).toBe(true));
    await vi.waitFor(() => expect(shellLines(audit)).toEqual(["opened shell 1", expect.stringMatching(/^closed shell 1 · \d+ s$/)]));
  });

  it("is refused while the other machine keeps others out, and needs a terminal here", async () => {
    const { link, host } = await pair(false);
    const tty = fakeTty();
    expect(await termCommand("PC", tty.io, callFor(link))).toBe(1);
    expect(tty.errors[0]).toMatch(/PC: this machine does not let the account's other machines in/);
    expect(host.commands.some((c) => c.cmd === "open")).toBe(false);

    const piped = fakeTty();
    Object.assign(piped.stdin, { isTTY: false });
    expect(await termCommand("PC", piped.io, callFor(link))).toBe(2);
  });

  it("hangs the shell up when the command leaves, and when the owner turns the switch off", async () => {
    const { host, link, audit, pipes } = await pair();
    const door = await openShellDoor(link, 80, 24);
    const socket = netConnect({ host: "127.0.0.1", port: door.port });
    await new Promise((r) => socket.once("connect", r));
    socket.write(`${door.token}\n`);
    socket.write(lengthFramed(helloFrame()));
    socket.write(lengthFramed(attachFrame(door.session, 0n)));
    socket.write(lengthFramed(inputFrame(door.session, "x")));
    // The other machine's terminal process answers Hello and echoes the key.
    const got: number[] = [];
    let buf = Buffer.alloc(0);
    socket.on("data", (d: Buffer) => {
      const split = splitFrames(Buffer.concat([buf, d]));
      for (const f of split?.frames ?? []) got.push(readServerFrame(f).type === "output" ? T.OUTPUT : f[0] ?? 0);
      buf = Buffer.from(split?.rest ?? []);
    });
    await vi.waitFor(() => expect(got).toEqual([T.S_HELLO, T.OUTPUT]));
    socket.destroy();
    await vi.waitFor(() => expect(host.commands.some((c) => c.cmd === "close" && c.session === door.session)).toBe(true));
    expect(pipes.openCount).toBe(0);

    // A second shell; the owner turns other machines off: it closes at once.
    const tty = fakeTty();
    const done = termCommand("PC", tty.io, callFor(link));
    await vi.waitFor(() => expect(pipes.openCount).toBe(1));
    pipes.closeAll("machine_ssh_off");
    expect(await done).toBe(255);
    expect(tty.screen()).toContain("the connection to the other machine closed");
    await vi.waitFor(() => expect(shellLines(audit).at(-1)).toMatch(/^closed shell 2 · \d+ s · machine_ssh_off$/));
  });

  it("gives the other machine its own shells only: no listing, no thread's AI, no other session", async () => {
    const { link } = await pair();
    const ask = async (body: Parameters<MachineLink["request"]>[0]) => link.request(body);
    const list = await ask({ case: "termListRequest", value: {} });
    expect(list.case).toBe("error");
    const ai = await ask({ case: "termOpen", value: { cols: 80, rows: 24, aiSession: { threadId: "t1" } } });
    expect(ai.case === "error" && ai.value.reason).toBe(ErrorReason.UNSUPPORTED_REQUEST);
    const opened = await ask({ case: "termOpen", value: { cols: 80, rows: 24, cwd: "/etc" } });
    expect(opened.case).toBe("termOpened");
    const other = await ask({ case: "termClose", value: { session: 99 } });
    expect(other.case === "error" && other.value.reason).toBe(ErrorReason.TERMINAL_SESSION_NOT_FOUND);
  });

  it("splits the door's length-framed bytes, keeps a partial frame for later, and refuses an impossible length", () => {
    const frames = splitFrames(Buffer.concat([lengthFramed(helloFrame()), lengthFramed(inputFrame(1, "a")).subarray(0, 6)]));
    expect(frames?.frames.map((f) => f[0])).toEqual([T.HELLO]);
    expect(frames?.rest.length).toBe(6);
    expect(splitFrames(Buffer.from([0, 0, 0, 1, 9]))).toBeUndefined();
    expect(splitFrames(Buffer.from([0, 1, 0, 1]))).toBeUndefined();
  });

  it("cuts long keystrokes into frames of 8 KiB and spells Resize, Attach and Ack as the wire does", () => {
    const parts = encodeInput(4, new Uint8Array(20_000));
    expect(parts.map((p) => p.length - 5)).toEqual([8192, 8192, 3616]);
    expect([...encodeResize(4, 120, 40)]).toEqual([0x11, 0, 0, 0, 4, 0, 120, 0, 40]);
    expect([...encodeAttach(4, 0)]).toEqual([...attachFrame(4, 0n)]);
    expect(decodeShellFrame(Uint8Array.from([0x92, 0, 0, 0, 4, 0xff, 0xff, 0xff, 0xff, 9]))).toEqual({ type: "exit", code: -1, signal: 9 });
  });
});
