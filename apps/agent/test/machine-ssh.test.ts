// SSH between machines of one account (ADR 0048): `tunelo connect` opens a
// pipe through the E2E link to port 22 of the other machine, whose SSH
// server speaks first; bytes go both ways within a window, a half-close
// lets `rsync` and `git` finish, and the pipe opens only while the owner
// lets other machines in. Every pipe goes to the consent log and asks for a
// push. `tunelo ssh setup` makes `ssh <machine>.tunelo` work and touches
// nothing else of ~/.ssh/config.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { type Server, type Socket, connect as netConnect, createServer } from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectCommand, machineSshCommand, sshSetupCommand } from "../src/commands/machine-ssh.ts";
import type { Terminal } from "../src/commands/mcp-local-writes.ts";
import { ConfigStore } from "../src/config.ts";
import type { MachineLink } from "../src/machine-peer/dialer.ts";
import type { PipeTerminal } from "../src/machine-peer/framed-pipe.ts";
import { PipeRefused, openPipeDoor, openRemotePipe, servePipeDoor } from "../src/machine-peer/pipe-client.ts";
import { MACHINE_SSH_FILE, PipeHost } from "../src/machine-peer/pipe-host.ts";
import { INCLUDE_LINE, addInclude, hasInclude, removeSshSetup, sshPaths, tuneloSshConfig, writeTuneloSsh } from "../src/machine-peer/ssh-config.ts";
import { OnOffSetting } from "../src/on-off-setting.ts";
import { AuditLog } from "../src/safety/audit-log.ts";
import { ControlError } from "../src/terminal/host-link.ts";
import type { OpenedPipe, PipeOwner, PipeSpec } from "../src/terminal/terminal-service.ts";
import { tempDir } from "./harness.ts";
import { dialerOf, machine, sibling, stopPeers } from "./support/machine-peers.ts";

process.env.TUNELO_KEYSTORE = "file";

const servers: Server[] = [];
afterEach(async () => {
  await stopPeers();
  for (const s of servers.splice(0)) s.close();
});

/** A local server standing in for sshd; resolves with its port. */
function listen(onSocket: (s: Socket) => void): Promise<number> {
  const server = createServer({ allowHalfOpen: true }, (s) => {
    // A pipe closed from the other end resets the socket: not this test's concern.
    s.on("error", () => undefined);
    onSocket(s);
  });
  servers.push(server);
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
}

/** Speaks first, as an SSH server does, then echoes; ends when the client does. */
const echo = (s: Socket) => {
  s.write("SSH-2.0-test\r\n");
  s.pipe(s);
};

/** Reads everything until the client half-closes, then answers its SHA-256 and ends. */
const hasher = (s: Socket) => {
  const h = createHash("sha256");
  s.on("data", (d: Buffer) => h.update(d));
  s.on("end", () => s.end(h.digest("hex")));
};

/** Machine B serving pipes to `port`, and A's link to it; `terminal` is B's terminal process. */
async function pair(port: number, enabled = true, terminal?: PipeTerminal) {
  const state = { enabled, opened: [] as string[] };
  const audit = new AuditLog(join(tempDir(), "audit.jsonl"));
  const host = new PipeHost({
    enabled: () => state.enabled,
    audit,
    platform: "win32",
    connect: (_port) =>
      new Promise((resolve, reject) => {
        const s = netConnect({ host: "127.0.0.1", port, allowHalfOpen: true });
        s.once("connect", () => resolve(s));
        s.once("error", reject);
      }),
    onOpened: (id) => state.opened.push(id),
    ...(terminal ? { terminal } : {}),
  });
  const b = await machine({ machinePipes: host });
  const target = sibling(b.key, "7", "Mac mini");
  const a = await dialerOf({ [target.tunnelUrl]: b });
  b.config.syncSiblingMachines([sibling(a.key, "5", "PC")]);
  a.config.syncSiblingMachines([target]);
  const link = await a.dialer.link("Mac mini");
  return { state, audit, host, link };
}

/** What `tunelo connect` does after the service opened the pipe: a socket to the door, past the token. */
async function connectThrough(link: MachineLink): Promise<Socket> {
  const pipe = await openRemotePipe(link, 22);
  const door = await servePipeDoor(pipe);
  const socket = netConnect({ host: "127.0.0.1", port: door.port, allowHalfOpen: true });
  await new Promise((r) => socket.once("connect", r));
  socket.write(`${door.token}\n`);
  return socket;
}

function readAll(socket: Socket): Promise<Buffer> {
  const chunks: Buffer[] = [];
  socket.on("data", (d: Buffer) => chunks.push(d));
  return new Promise((resolve) => socket.on("end", () => resolve(Buffer.concat(chunks))));
}

const closed = (s: Socket) => new Promise<void>((r) => (s.closed ? r() : s.once("close", () => r())));

describe("a pipe to another machine's SSH server", () => {
  it("carries what the server says first and what the client sends, ends on the client's half-close, and goes to the log and a push", async () => {
    const { state, audit, host, link } = await pair(await listen(echo));
    const socket = await connectThrough(link);
    const got = readAll(socket);
    socket.end("hello");
    expect((await got).toString()).toBe("SSH-2.0-test\r\nhello");
    await closed(socket);
    await vi.waitFor(() => expect(host.openCount).toBe(0));
    expect(state.opened).toEqual(["5"]);
    await vi.waitFor(() =>
      expect(audit.list(10).map((e) => `${e.device.split(" (")[0]} ${e.action} ${e.detail.split(" · ")[0]}`)).toEqual(["machine PC machine_ssh closed :22", "machine PC machine_ssh opened :22"]),
    );
    expect(audit.list(1)[0]?.detail).toMatch(/^closed :22 · relay · 5 B in · 19 B out · \d+ s$/);
  });

  it("moves 8 MiB within the window and gets the answer after the half-close; the link stays held meanwhile", async () => {
    const { link } = await pair(await listen(hasher));
    const data = randomBytes(8 * 1024 * 1024);
    const socket = await connectThrough(link);
    expect(link.held).toBe(true);
    const got = readAll(socket);
    socket.end(data);
    expect((await got).toString()).toBe(createHash("sha256").update(data).digest("hex"));
    await closed(socket);
    await vi.waitFor(() => expect(link.held).toBe(false));
  });

  it("is refused while the owner keeps other machines out, with no SSH server (saying how to turn one on), or to another port", async () => {
    const off = await pair(await listen(echo), false);
    const reason = async (link: MachineLink, port = 22) => {
      const err = await openRemotePipe(link, port).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PipeRefused);
      return err as PipeRefused;
    };
    expect((await reason(off.link)).reason).toBe("machine_ssh_off");
    expect((await reason(off.link)).message).toMatch(/tunelo config machine-ssh on/);
    off.state.enabled = true;
    expect((await reason(off.link, 23)).reason).toBe("refused");

    const nobody = await listen(echo);
    for (const s of servers.splice(0)) s.close();
    const none = await pair(nobody);
    const missing = await reason(none.link);
    expect(missing.reason).toBe("sshd_missing");
    expect(missing.message).toMatch(/Add-WindowsCapability -Online -Name OpenSSH\.Server/);
    expect(none.state.opened).toEqual([]);
  });

  it("closes at once when the owner turns other machines off", async () => {
    const { host, link } = await pair(await listen(echo));
    const socket = await connectThrough(link);
    const ended = readAll(socket);
    await vi.waitFor(() => expect(host.openCount).toBe(1));
    host.closeAll("machine_ssh_off");
    // The client hears the end (ssh then exits and closes its side).
    await ended;
    expect(host.openCount).toBe(0);
  });

  it("a wrong token at the door abandons the pipe on both machines", async () => {
    const { host, link } = await pair(await listen(echo));
    const pipe = await openRemotePipe(link, 22);
    const door = await servePipeDoor(pipe);
    const socket = netConnect({ host: "127.0.0.1", port: door.port });
    socket.on("error", () => undefined);
    socket.write(`${"0".repeat(64)}\n`);
    await closed(socket);
    await vi.waitFor(() => expect(host.openCount).toBe(0));
    await vi.waitFor(() => expect(link.held).toBe(false));
  });
});

/** A terminal process as far as the service sees it: what it was asked, and its owners to speak for. */
class FakeTerminal implements PipeTerminal {
  ready = true;
  fail: Error | undefined;
  /** openPipe answers after this (ms). */
  delay = 0;
  readonly specs: PipeSpec[] = [];
  readonly owners = new Map<number, PipeOwner>();
  readonly relayed: string[] = [];
  readonly signals: string[] = [];
  readonly closed: number[] = [];
  constructor(private next: number) {}
  async pipesReady() {
    return this.ready;
  }
  async openPipe(spec: PipeSpec, owner: PipeOwner): Promise<OpenedPipe> {
    if (this.fail) throw this.fail;
    await new Promise((r) => setTimeout(r, this.delay));
    const conn = this.next++;
    this.specs.push(spec);
    this.owners.set(conn, owner);
    return { conn, port: 4242, token: "a".repeat(64) };
  }
  relay(conn: number, frame: Uint8Array) {
    this.relayed.push(`${conn} ${Buffer.from(frame).toString()}`);
    return true;
  }
  async pipeSignal(conn: number, s: { kind: string; sdp?: string; candidate?: string }) {
    this.signals.push(`${conn} ${s.kind} ${s.sdp ?? s.candidate ?? ""}`);
  }
  closePipe(conn: number) {
    this.closed.push(conn);
    const owner = this.owners.get(conn);
    this.owners.delete(conn);
    owner?.event({ event: "pipe_closed", conn, reason: "closed", bytesIn: 3, bytesOut: 4, direct: false });
  }
  owner(conn: number): PipeOwner {
    const o = this.owners.get(conn);
    if (!o) throw new Error(`no pipe ${conn}`);
    return o;
  }
}

describe("a pipe both terminal processes hold", () => {
  it("forwards their frames and signals, keeps what came before the calling side opened, and logs the path", async () => {
    const termB = new FakeTerminal(100);
    const termA = new FakeTerminal(500);
    termA.delay = 30;
    const { audit, link, state } = await pair(1, true, termB);
    const opening = openPipeDoor(link, 22, termA);
    // B's SSH server speaks as soon as B's terminal process holds the pipe.
    await vi.waitFor(() => expect(termB.owners.size).toBe(1));
    const b = termB.owner(100);
    b.frame(new TextEncoder().encode("SSH-2.0-test"));
    expect(await opening).toEqual({ port: 4242, token: "a".repeat(64) });
    expect(termB.specs).toEqual([{ role: "answer", port: 22 }]);
    expect(termA.specs).toEqual([{ role: "offer", direct: true }]);
    await vi.waitFor(() => expect(termA.relayed).toEqual(["500 SSH-2.0-test"]));
    const a = termA.owner(500);
    a.frame(new TextEncoder().encode("hello"));
    a.event({ event: "signal", conn: 500, kind: "offer", sdp: "v=0 offer" });
    a.event({ event: "signal", conn: 500, kind: "candidate", candidate: "candidate:1" });
    b.event({ event: "signal", conn: 100, kind: "answer", sdp: "v=0 answer" });
    await vi.waitFor(() => expect(termB.relayed).toEqual(["100 hello"]));
    await vi.waitFor(() => expect(termB.signals).toEqual(["100 offer v=0 offer", "100 candidate candidate:1"]));
    await vi.waitFor(() => expect(termA.signals).toEqual(["500 answer v=0 answer"]));
    expect(link.held).toBe(true);
    expect(state.opened).toEqual(["5"]);
    // B's terminal process ends the pipe: B logs it with the path, A's closes its end.
    b.event({ event: "pipe_state", conn: 100, state: "direct" });
    b.event({ event: "pipe_closed", conn: 100, reason: "done", bytesIn: 5, bytesOut: 12, direct: true });
    expect(audit.list(1)[0]?.detail).toMatch(/^closed :22 · direct · 5 B in · 12 B out · \d+ s$/);
    await vi.waitFor(() => expect(termA.closed).toEqual([500]));
    await vi.waitFor(() => expect(link.held).toBe(false));
  });

  it("says no SSH server when B's terminal process finds none, and closes at once when the owner turns SSH off", async () => {
    const termB = new FakeTerminal(100);
    termB.fail = new ControlError("connect_failed", "connection refused");
    const { link, host, audit } = await pair(1, true, termB);
    const err = await openPipeDoor(link, 22, new FakeTerminal(500)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PipeRefused);
    expect((err as PipeRefused).reason).toBe("sshd_missing");

    termB.fail = undefined;
    const termA = new FakeTerminal(500);
    await openPipeDoor(link, 22, termA);
    expect(host.openCount).toBe(1);
    host.closeAll("machine_ssh_off");
    expect(termB.closed).toEqual([100]);
    expect(host.openCount).toBe(0);
    expect(audit.list(1)[0]?.detail).toMatch(/^closed :22 · relay · 3 B in · 4 B out · \d+ s · machine_ssh_off$/);
    // A hears it and closes its end too.
    await vi.waitFor(() => expect(termA.closed).toEqual([500]));
  });

  it("is carried by the services when either terminal process cannot hold it", async () => {
    const termB = new FakeTerminal(100);
    termB.ready = false;
    const { link } = await pair(await listen(echo), true, termB);
    const termA = new FakeTerminal(500);
    const door = await openPipeDoor(link, 22, termA);
    expect(termA.specs).toEqual([]);
    const socket = netConnect({ host: "127.0.0.1", port: door.port, allowHalfOpen: true });
    await new Promise((r) => socket.once("connect", r));
    socket.write(`${door.token}\n`);
    const got = readAll(socket);
    socket.end("x");
    expect((await got).toString()).toBe("SSH-2.0-test\r\nx");
  });
});

describe("tunelo connect", () => {
  it("pipes stdin and stdout through the door and exits 0 once the pipe closed", async () => {
    const { link } = await pair(await listen(echo));
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const out: Buffer[] = [];
    stdout.on("data", (d: Buffer) => out.push(d));
    const call = async () => servePipeDoor(await openRemotePipe(link, 22));
    const code = connectCommand(tempDir(), "Mac mini", "22", { stdin, stdout, printError: () => undefined }, call);
    stdin.end("hi");
    expect(await code).toBe(0);
    expect(Buffer.concat(out).toString()).toBe("SSH-2.0-test\r\nhi");
  });

  it("takes port 22 only, and says why a pipe did not open on stderr with ssh's exit code", async () => {
    const errors: string[] = [];
    const io = { stdin: new PassThrough(), stdout: new PassThrough(), printError: (l: string) => errors.push(l) };
    expect(await connectCommand(tempDir(), "Mac mini", "80", io, async () => ({}))).toBe(2);
    const refused = async () => {
      throw new Error("Mac mini: this machine does not let the account's other machines in over SSH");
    };
    expect(await connectCommand(tempDir(), "Mac mini", "22", io, refused)).toBe(255);
    expect(errors.at(-1)).toBe("tunelo: Mac mini: this machine does not let the account's other machines in over SSH");
  });
});

describe("tunelo config machine-ssh", () => {
  const terminal = (interactive: boolean, answer = "yes") => {
    const out: string[] = [];
    const term: Terminal = { interactive, ask: async () => answer, print: (l) => out.push(l), printError: (l) => out.push(`! ${l}`) };
    return { term, out };
  };

  it("turns on only for a person at a terminal who types yes; off always works; both are logged", async () => {
    const dir = join(tempDir(), "cfg");
    mkdirSync(dir, { recursive: true });
    const setting = new OnOffSetting(dir, MACHINE_SSH_FILE);
    const deps = (term: Terminal) => ({ dir, term, call: async () => undefined, running: async () => false });
    const script = terminal(false);
    expect(await machineSshCommand("on", deps(script.term))).toBe(1);
    expect(script.out[0]).toMatch(/needs a person at a terminal/);
    expect(await machineSshCommand("on", deps(terminal(true, "no").term))).toBe(1);
    expect(setting.enabled()).toBe(false);
    expect(await machineSshCommand("on", deps(terminal(true).term))).toBe(0);
    expect(setting.enabled()).toBe(true);
    expect(await machineSshCommand("off", deps(terminal(false).term))).toBe(0);
    expect(setting.enabled()).toBe(false);
    expect(new AuditLog(join(dir, "audit.jsonl")).list(10).map((e) => `${e.action} ${e.detail}`)).toEqual(["machine_ssh_switch off", "machine_ssh_switch on"]);
  });

  it("goes through the running service, which closes the open pipes", async () => {
    const dir = join(tempDir(), "cfg");
    const calls: unknown[] = [];
    const call = async (_m: string, path: string, input?: unknown) => {
      calls.push([path, input]);
      return { enabled: false };
    };
    expect(await machineSshCommand("off", { dir, term: terminal(false).term, call, running: async () => true })).toBe(0);
    expect(calls).toEqual([["/machine-ssh", { enabled: false }]]);
  });
});

describe("ssh <machine>.tunelo", () => {
  const pc = sibling(new Uint8Array(32).fill(1), "6", "PC");
  const mac = { ...sibling(new Uint8Array(32).fill(2), "7", "Mac mini"), serviceUser: "Dat Tran" };
  const twin = { ...sibling(new Uint8Array(32).fill(3), "9", "mac mini!"), serviceUser: "" };

  it("names each machine once, in the order of ids, and leaves ControlMaster out on Windows", () => {
    const unix = tuneloSshConfig([twin, mac, pc], ["/home/u/.local/bin/tunelo"], "linux");
    expect(unix).toContain("Host pc.tunelo\n  User dat\n  ProxyCommand /home/u/.local/bin/tunelo connect 6 22\n  ControlMaster auto\n  ControlPath ~/.ssh/tunelo-%C\n  ControlPersist 10m\n");
    expect(unix).toContain('Host mac-mini.tunelo\n  User "Dat Tran"\n  ProxyCommand /home/u/.local/bin/tunelo connect 7 22\n');
    // The same name again gets -2; no user known, no User line.
    expect(unix).toContain("Host mac-mini-2.tunelo\n  ProxyCommand /home/u/.local/bin/tunelo connect 9 22\n");
    const win = tuneloSshConfig([pc], ["C:\\Users\\Dat Tran\\AppData\\Local\\tunelo\\tunelo.exe"], "win32");
    expect(win).toContain('  ProxyCommand "C:/Users/Dat Tran/AppData/Local/tunelo/tunelo.exe" connect 6 22\n');
    expect(win).not.toContain("ControlMaster");
  });

  it("setup puts one Include at the top and keeps the rest; again changes nothing; uninstall takes both away", () => {
    const home = tempDir();
    const p = sshPaths(home);
    mkdirSync(p.dir, { recursive: true });
    writeFileSync(p.config, "Host work\r\n  User me\r\n");
    const dir = join(tempDir(), "cfg");
    new ConfigStore(dir).syncSiblingMachines([pc]);
    const out: string[] = [];
    const term: Terminal = { interactive: false, ask: async () => "", print: (l) => out.push(l), printError: (l) => out.push(l) };
    const env = { home, platform: "darwin" as const, self: ["/usr/local/bin/tunelo"] };
    expect(sshSetupCommand(dir, term, env)).toBe(0);
    expect(readFileSync(p.config, "utf8")).toBe(`${INCLUDE_LINE}\r\nHost work\r\n  User me\r\n`);
    expect(readFileSync(p.tunelo, "utf8")).toContain("Host pc.tunelo");
    expect(out).toContain("  ssh pc.tunelo  (PC, as dat)");
    expect(sshSetupCommand(dir, term, env)).toBe(0);
    expect(readFileSync(p.config, "utf8")).toBe(`${INCLUDE_LINE}\r\nHost work\r\n  User me\r\n`);
    expect(hasInclude(p)).toBe(true);
    // Written again only when the machines changed.
    expect(writeTuneloSsh(p, tuneloSshConfig([pc], env.self, "darwin"))).toBe(false);
    expect(writeTuneloSsh(p, tuneloSshConfig([pc, mac], env.self, "darwin"))).toBe(true);
    expect(removeSshSetup(p)).toBe(true);
    expect(readFileSync(p.config, "utf8")).toBe("Host work\r\n  User me\r\n");
    expect(existsSync(p.tunelo)).toBe(false);
    expect(removeSshSetup(p)).toBe(false);
  });

  it("creates ~/.ssh/config when there is none", () => {
    const p = sshPaths(tempDir());
    expect(addInclude(p)).toBe(true);
    expect(readFileSync(p.config, "utf8")).toBe(`${INCLUDE_LINE}\n`);
    expect(addInclude(p)).toBe(false);
  });
});
