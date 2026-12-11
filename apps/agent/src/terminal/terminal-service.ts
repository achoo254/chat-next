// The machine's terminal, one per agent: it keeps the link to
// tunelo-term-host (started under its own supervised unit on first use),
// grants links to paired devices, routes the terminal process's events and
// relay frames to the device connection that owns each link, and is the one
// writer of the terminal's consent-log lines. Revocations reach the terminal
// process at once (`revoke_device`) and again after every reconnect
// (`set_revoked`, before any grant).
//
// Connections outlive the agent (a direct peer keeps running in the terminal
// process), but a new agent run cannot know them, so it could never close
// them: a client that stopped acknowledging would hold the shared session's
// window for everyone. After every hello the connections the terminal process
// lists and this run does not hold are orphans; those still orphaned after a
// grace period are closed with `conn_close`. Sessions are never touched: the
// device re-links and Attaches with its last offset.
//
// A newer terminal process staged by an update would otherwise wait until no
// terminal runs, which on a machine that keeps its AIs open is never. So the
// running one is replaced as soon as every program in it is a thread's AI
// sitting idle (its AI says no turn runs, quiet for REPLACE_QUIET_MS): each
// opens again in the new process, resumed, the same conversation. An AI's
// CLI no thread owns (its thread deleted while it kept running, say) ends in
// the switch once nothing was written to that AI's sessions in its folder for
// as long; its record stays, to resume. A plain shell, or an AI in a turn,
// keeps the old process until it ends. Why it still waits goes to the log.
import type { MessageInitShape } from "@bufbuild/protobuf";
import { ErrorCode, ErrorReason, TerminalAvailability, TerminalUpdateHoldReason, type TermListResultSchema } from "@achoo254/chat-proto/remote/remote";
import { fromBase64Url, toBase64Url } from "@achoo254/chat-remote-protocol";
import { type ConfigStore, deviceLabel } from "../config.ts";
import { AgentError, type AgentCore, type OrphanVerdict, type TerminalLaunchOptions, type TerminalSpec } from "../core/agent-core.ts";
import type { ShellEnv } from "../providers/types.ts";
import type { AuditLog } from "../safety/audit-log.ts";
import { type ChildProcess, childProcesses } from "./child-processes.ts";
import { AGENT_VERSION } from "../version.ts";
import { Grants, TerminalDenied } from "./grants.ts";
import { ControlError, type DaemonAudit, type DaemonEvent, type DaemonSession, type HelloResult, sessionListSchema } from "./host-link.ts";
import { resumeHintOfSession } from "./exit-resume-hint.ts";
import { HostSupervisor, type TermHostUnit, type TerminalAvailabilityState, TerminalUnavailable } from "./host-supervisor.ts";
import { type SiblingShell, type TerminalPeer, TerminalConnection } from "./terminal-connection.ts";
import { TerminalError } from "./terminal-error.ts";

/** Terminal frames the machine sends over the relay per second, all links together (the relay carries chat too). */
export const RELAY_FRAMES_PER_SECOND = 200;
const RELAY_BURST = 40;
/** Frames one connection may send in a turn before the others get theirs. */
const FLUSH_TURN = 8;
/** Sessions the terminal process keeps at most (docs/terminal-wire.md). */
export const MAX_TERMINAL_SESSIONS = 20;
/** How long a connection left by an earlier agent run may live before this run closes it. */
export const ORPHAN_GRACE_MS = 30_000;
/** How often a staged terminal process looks for its moment to replace the running one. */
export const REPLACE_CHECK_MS = 60_000;

type Reopen = { session: number; threadId: string; cols: number; rows: number };
type Hold = { session: number; reason: TerminalUpdateHoldReason; why: string };
type SwitchPlan = { sessions: DaemonSession[]; reopen: Reopen[]; orphans: number[]; holds: Hold[] };

const ORPHAN_HOLD: Record<Exclude<OrphanVerdict["hold"], "">, TerminalUpdateHoldReason> = {
  shell: TerminalUpdateHoldReason.SHELL,
  cli: TerminalUpdateHoldReason.CLI_ACTIVE,
  unknown: TerminalUpdateHoldReason.UNKNOWN,
};
/** How long a thread's AI must have been quiet before it is closed and opened again in a newer terminal process. */
export const REPLACE_QUIET_MS = 10 * 60_000;

/** A token bucket: `rate` tokens a second, at most `burst` saved. */
export class TokenBucket {
  private tokens: number;
  private at: number;

  constructor(
    private readonly rate: number,
    private readonly burst: number,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.tokens = burst;
    this.at = now();
  }

  private refill(): void {
    const t = this.now();
    this.tokens = Math.min(this.burst, this.tokens + ((t - this.at) * this.rate) / 1000);
    this.at = t;
  }

  take(): boolean {
    this.refill();
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  /** Milliseconds until the next token. */
  wait(): number {
    this.refill();
    return this.tokens >= 1 ? 0 : Math.ceil(((1 - this.tokens) * 1000) / this.rate);
  }
}

/** The control minor from which the terminal process takes `TUNELO_MCP_HTTP_TICKET` in an open's env. */
export const HTTP_TICKET_MINOR = 2;
/** The control minor from which the terminal process holds pipes to other machines. */
export const PIPES_MINOR = 3;

/**
 * The threads whose AI a device opens in the terminal (the agent core). The
 * device names a thread only; what runs comes from `launch`. Sessions are
 * named with the terminal process's pid, since its ids start again with a
 * new process.
 */
export interface AiTerminals {
  /** What to run for the thread's AI; throws (an AgentError) when it cannot run there now. */
  launch(threadId: string, opts?: TerminalLaunchOptions): Promise<TerminalSpec>;
  sessionOf(threadId: string, pid: number): number | undefined;
  /** "" when no thread's AI runs in it. */
  threadOf(session: number, pid: number): string;
  started(threadId: string, session: number, pid: number): void;
  /** What launch said to run did not start (the terminal process refused or failed): chat may write to the thread again. */
  abandoned(threadId: string): void;
  /** `exitSession`: the session the AI's CLI printed as the one to resume when it exited. */
  ended(session: number, pid: number, exitSession?: string): void;
  /** Only these sessions still run in terminal process `pid`. */
  alive(pid: number, sessions: ReadonlySet<number>): void;
  /** The thread's AI can close and open again resumed with nothing lost (no turn, quiet for `quietMs`). */
  idle(threadId: string, quietMs: number): Promise<boolean>;
  /** The thread takes the session its CLI holds now (it may have gone on in another); true when it changed. */
  follow(threadId: string): boolean;
  /**
   * Whether the sessions of terminal process `pid` no thread owns may end in
   * a switch (`sessions` live in all). Without it such a session keeps the
   * old process.
   */
  orphansQuiet?(pid: number, sessions: number, quietMs: number): Promise<OrphanVerdict>;
}

/** The core as the terminal sees it. */
export function aiTerminalsOf(core: AgentCore, programs: (pid: number) => Promise<ChildProcess[] | undefined> = childProcesses): AiTerminals {
  return {
    launch: (threadId, opts) => core.terminalLaunch(threadId, opts),
    sessionOf: (threadId, pid) => core.terminalSession(threadId, pid),
    threadOf: (session, pid) => core.terminalThread(session, pid),
    started: (threadId, session, pid) => core.terminalStarted(threadId, session, pid),
    abandoned: (threadId) => core.terminalAbandoned(threadId),
    ended: (session, pid, exitSession) => core.terminalEnded(session, pid, exitSession),
    alive: (pid, sessions) => core.terminalAlive(pid, sessions),
    idle: (threadId, quietMs) => core.terminalIdle(threadId, quietMs),
    follow: (threadId) => core.terminalFollow(threadId),
    orphansQuiet: (pid, sessions, quietMs) => core.terminalOrphansQuiet(pid, sessions, quietMs, programs),
  };
}

export type TerminalServiceOptions = {
  /**
   * macOS: the sandbox profile every terminal process runs in (the shell, the
   * AI's CLI), keeping it out of the folders tunelo may not enter so macOS
   * never holds it on a prompt (safety/mac-sandbox.ts); undefined: none.
   */
  sandbox?: () => string | undefined;
  configDir: string;
  config: ConfigStore;
  audit: AuditLog;
  unit: TermHostUnit | undefined;
  /**
   * Environment a plain shell starts with so each AI's CLI typed there uses
   * the account picked on the machine (AgentProvider.shellEnv); empty for
   * the AIs' defaults. Throws when the accounts cannot be read.
   */
  shellEnv?: () => ShellEnv;
  /** Threads whose AI opens in the terminal; without it TermOpen.ai_session is refused. */
  ai?: AiTerminals;
  log: (line: string) => void;
  /** MachineInfo.terminal changed. */
  onAvailability?: () => void;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  /** Grace before closing connections this run does not hold (default ORPHAN_GRACE_MS; tests shorten it). */
  orphanGraceMs?: number;
  /** REPLACE_CHECK_MS and REPLACE_QUIET_MS (tests shorten them). */
  replaceCheckMs?: number;
  replaceQuietMs?: number;
};

type Route = { owner: TerminalConnection; link: number };
type ErrorBody = { code: ErrorCode; message: string; reason: ErrorReason; subject: string };

const DEVICE_KEY = /^[A-Za-z0-9_-]{43}$/;

/** What a pipe to another machine asks of the terminal process. */
export type PipeSpec = { role: "offer"; direct: boolean } | { role: "answer"; port: number };
export type OpenedPipe = { conn: number; port: number; token: string };
export type PipeEvent = Extract<DaemonEvent, { event: "signal" | "pipe_state" | "pipe_closed" }>;

/** Who holds a pipe on the agent's side: its relay frames and events. */
export type PipeOwner = {
  /** One frame of the pipe on the relay (a view: copy it to keep it). */
  frame(frame: Uint8Array): void;
  event(e: PipeEvent): void;
  /** The terminal process went away with the pipe. */
  hostDown(): void;
};

export class TerminalService {
  private readonly supervisor: HostSupervisor;
  private readonly grants: Grants;
  private readonly routes = new Map<number, Route>();
  /** Pipes to other machines the terminal process holds, by connection id. */
  private readonly pipes = new Map<number, PipeOwner>();
  private readonly owners = new Set<TerminalConnection>();
  private readonly budget = new TokenBucket(RELAY_FRAMES_PER_SECOND, RELAY_BURST);
  private readonly backlog = new Set<TerminalConnection>();
  private drainTimer: ReturnType<typeof setTimeout> | undefined;
  /** Audit lines written for this terminal process (pid) up to this seq. */
  private auditPid = 0;
  private auditSeq = 0;
  private hostPid = 0;
  /** The control minor of the terminal process that answered the last hello. */
  private hostMinor = 0;
  /** Connections listed by the last hello that this run does not hold; closed when the grace ends. */
  private orphans = new Set<number>();
  private orphanTimer: ReturnType<typeof setTimeout> | undefined;
  /** A thread's AI being opened, so two devices asking at once share one terminal. */
  private readonly aiOpening = new Map<string, Promise<number>>();
  /** The folder each session opened in (the terminal process does not keep it). */
  private readonly cwds = new Map<number, string>();
  private replaceTimer: ReturnType<typeof setTimeout> | undefined;
  private replacing: Promise<void> | undefined;
  private stopped = false;
  /** A switch to the staged terminal process failed: no more tries this run (each would end the AIs again). */
  private replaceFailed = false;
  /** The last reason logged for a newer terminal process still waiting. */
  private waitingFor = "";

  constructor(private readonly opts: TerminalServiceOptions) {
    this.supervisor = new HostSupervisor({
      configDir: opts.configDir,
      agentVersion: AGENT_VERSION,
      unit: opts.unit,
      revoked: () => this.revokedKeys(),
      onEvent: (e) => this.onEvent(e),
      onRelay: (conn, frame) => {
        const pipe = this.pipes.get(conn);
        if (pipe) return pipe.frame(frame);
        const r = this.routes.get(conn);
        if (r) r.owner.output(r.link, frame);
      },
      onHello: (hello) => this.findOrphans(hello),
      onReady: (hello) => this.onReady(hello),
      onDown: () => {
        this.opts.log("terminal: lost the terminal process");
        for (const owner of this.owners) owner.hostDown();
        const pipes = [...this.pipes.values()];
        this.pipes.clear();
        for (const p of pipes) p.hostDown();
      },
      onAvailability: () => opts.onAvailability?.(),
      log: opts.log,
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.execPath ? { execPath: opts.execPath } : {}),
    });
    this.grants = new Grants({
      isPaired: (k) => opts.config.deviceStatus(k) === "trusted",
      call: (cmd, params) => this.supervisor.link.call(cmd, params),
      denied: (k, why) => this.write(toBase64Url(k), `denied (${why})`),
    });
  }

  /** Joins a terminal process that kept running across an agent restart. */
  start(): void {
    this.supervisor.attachExisting();
  }

  /** The agent stops; the terminal process and its shells keep running. */
  stop(): void {
    clearTimeout(this.drainTimer);
    clearTimeout(this.orphanTimer);
    this.stopped = true;
    clearTimeout(this.replaceTimer);
    this.replaceTimer = undefined;
    this.orphans.clear();
    this.supervisor.stop();
  }

  availability(): TerminalAvailability {
    const state: TerminalAvailabilityState = this.supervisor.availability();
    return state === "available"
      ? TerminalAvailability.AVAILABLE
      : state === "missing"
        ? TerminalAvailability.MISSING
        : TerminalAvailability.INCOMPATIBLE;
  }

  /** The terminal part of one device connection, or of another machine's (`sibling`). */
  connection(peer: TerminalPeer, sibling?: SiblingShell): TerminalConnection {
    const owner = new TerminalConnection(this, peer, sibling);
    this.owners.add(owner);
    return owner;
  }

  /** The device connection closed. */
  forget(owner: TerminalConnection): void {
    owner.close();
    this.owners.delete(owner);
    this.backlog.delete(owner);
  }

  /** Revoked keys as the terminal process takes them (whole 32-byte keys only). */
  private revokedKeys(): string[] {
    return this.opts.config.revokedKeys().filter(isDeviceKey);
  }

  /** A device was just revoked (its whole key): its terminal links close now. */
  revokeDevice(key: string): void {
    if (!isDeviceKey(key) || !this.supervisor.link.isReady) return; // set_revoked carries it on the next connect
    this.supervisor.link.call("revoke_device", { deviceKey: key }).then(
      (r) => {
        const closed = (r as { closed?: unknown }).closed;
        if (typeof closed === "number" && closed > 0) this.opts.log(`terminal: revocation closed ${closed} link(s)`);
      },
      (err: unknown) => this.opts.log(`terminal: revocation not delivered now (${(err as Error).message}); sent again on reconnect`),
    );
  }

  assertPaired(deviceKey: Uint8Array | undefined): void {
    if (deviceKey && this.opts.config.deviceStatus(deviceKey) === "trusted") return;
    if (deviceKey) this.write(toBase64Url(deviceKey), "denied (not paired)");
    throw new TerminalDenied("this device is not paired with the machine");
  }

  ensure(): Promise<void> {
    return this.supervisor.ensureRunning();
  }

  call(cmd: string, params: Record<string, unknown>): Promise<unknown> {
    return this.supervisor.link.call(cmd, params);
  }

  async list(): Promise<MessageInitShape<typeof TermListResultSchema>> {
    await this.ensure();
    const sessions = sessionListSchema.parse(await this.call("list", {}));
    const live = new Set(sessions.map((s) => s.session));
    for (const session of this.cwds.keys()) if (!live.has(session)) this.cwds.delete(session);
    return {
      maxSessions: MAX_TERMINAL_SESSIONS,
      sessions: sessions.map((s) => ({
        session: s.session,
        title: s.title,
        cols: s.cols,
        rows: s.rows,
        createdAt: BigInt(s.createdAt),
        attached: s.attached,
        exited: s.exited !== undefined,
        exitCode: s.exited?.code ?? 0,
        exitSignal: s.exited?.signal ?? 0,
        threadId: this.opts.ai?.threadOf(s.session, this.hostPid) ?? "",
        cwd: this.cwds.get(s.session) ?? "",
      })),
      update: await this.updateInfo().catch(() => undefined),
    };
  }

  private sandboxParam(): { sandbox?: string } {
    const profile = this.opts.sandbox?.();
    return profile ? { sandbox: profile } : {};
  }

  /**
   * The user let tunelo ask macOS for `folder`: the terminal process reads it
   * once too, so macOS asks about that process now, while the user waits,
   * never later in a shell. An older terminal process without it is left as is.
   */
  probeFolder(folder: string): void {
    void this.ensure()
      .then(() => this.call("probe", { path: folder }))
      .catch(() => undefined);
  }

  async open(cols: number, rows: number, cwd: string): Promise<number> {
    await this.ensure();
    let env: ShellEnv = {};
    try {
      env = this.opts.shellEnv?.() ?? {};
    } catch (err) {
      // The accounts cannot be read: the shell starts with the user's own environment.
      this.opts.log(`terminal: AI account not applied (${(err as Error).message})`);
    }
    const r = await this.call("open", { cols, rows, cwd, ...(Object.keys(env).length > 0 ? { env } : {}), ...this.sandboxParam() });
    const session = (r as { session?: unknown }).session;
    if (typeof session !== "number") throw new Error("the terminal process did not name the session");
    this.cwds.set(session, cwd);
    return session;
  }

  /**
   * The thread's AI in its own CLI: the session already running it, or a new
   * one running what the core picked for the thread (a device never names a
   * program, its arguments, folder or environment).
   */
  async openAi(threadId: string, cols: number, rows: number): Promise<number> {
    const ai = this.opts.ai;
    if (!ai) throw new TerminalError(ErrorCode.INVALID, ErrorReason.UNSUPPORTED_REQUEST, "this machine does not open an AI in the terminal");
    const opening = this.aiOpening.get(threadId);
    if (opening) return opening;
    const run = (async () => {
      await this.ensure();
      const running = ai.sessionOf(threadId, this.hostPid);
      if (running !== undefined) return running;
      // A terminal process older than HTTP_TICKET_MINOR (kept running past an update) refuses the ticket in env.
      const { shell, args, cwd, env: vars } = await ai.launch(threadId, { httpTicket: this.hostMinor >= HTTP_TICKET_MINOR });
      const withVars = Object.keys(vars).length > 0 ? { env: vars } : {};
      let session: unknown;
      try {
        const r = await this.call("open", { cols, rows, shell, args, cwd, ...withVars, ...this.sandboxParam() });
        session = (r as { session?: unknown }).session;
        if (typeof session !== "number") throw new Error("the terminal process did not name the session");
      } catch (err) {
        ai.abandoned(threadId);
        throw err;
      }
      this.cwds.set(session, cwd);
      ai.started(threadId, session, this.hostPid);
      return session;
    })();
    this.aiOpening.set(threadId, run);
    try {
      return await run;
    } finally {
      this.aiOpening.delete(threadId);
    }
  }

  async close(session: number): Promise<void> {
    await this.ensure();
    await this.call("close", { session });
    this.cwds.delete(session);
    // "Kết thúc" of a thread's AI: chat may write again even if no exit event comes.
    this.opts.ai?.ended(session, this.hostPid);
  }

  async resize(session: number, cols: number, rows: number): Promise<void> {
    await this.ensure();
    await this.call("resize", { session, cols, rows });
  }

  /** Whether the terminal process can hold pipes to other machines (started if need be). */
  async pipesReady(): Promise<boolean> {
    if (this.stopped || this.availability() !== TerminalAvailability.AVAILABLE) return false;
    try {
      await this.ensure();
    } catch {
      return false;
    }
    return this.supervisor.link.isReady && this.hostMinor >= PIPES_MINOR;
  }

  /**
   * Opens a pipe to another machine in the terminal process: `offer` on the
   * calling machine (answers the door's port and token), `answer` on the
   * machine called (connects to its port first; ControlError
   * `connect_failed` when nothing listens). Frames and events go to owner.
   */
  async openPipe(spec: PipeSpec, owner: PipeOwner): Promise<OpenedPipe> {
    for (let i = 0; ; i++) {
      const conn = this.grants.nextId();
      this.pipes.set(conn, owner);
      try {
        const r = (await this.call("pipe_open", { conn, ...spec })) as { port?: unknown; token?: unknown };
        return { conn, port: typeof r.port === "number" ? r.port : 0, token: typeof r.token === "string" ? r.token : "" };
      } catch (err) {
        this.pipes.delete(conn);
        // bad_request: that id is a connection from before an agent restart.
        if (!(err instanceof ControlError && err.code === "bad_request") || i >= 3) throw err;
      }
    }
  }

  pipeSignal(conn: number, signal: { kind: string; sdp?: string; candidate?: string }): Promise<unknown> {
    return this.call("signal", { conn, ...signal });
  }

  /** Ends a pipe; its owner hears pipe_closed with the numbers, or hostDown. */
  closePipe(conn: number): void {
    const owner = this.pipes.get(conn);
    if (!owner) return;
    const gone = () => {
      if (this.pipes.delete(conn)) owner.hostDown();
    };
    if (!this.supervisor.link.isReady) return gone();
    // An error after its pipe_closed finds nothing left to do.
    this.call("pipe_close", { conn }).catch(gone);
  }

  /** Grants a new terminal connection to the device and routes its events to `owner`'s link. */
  async grant(deviceKey: Uint8Array | undefined, owner: TerminalConnection, link: number, sibling = false): Promise<number> {
    if (!deviceKey) throw new TerminalDenied("the device's link is not open");
    const conn = await this.grants.grant(deviceKey, sibling);
    this.routes.set(conn, { owner, link });
    return conn;
  }

  /** A link ended: no more routing; `tell` closes it in the terminal process too. */
  release(conn: number, tell: boolean): void {
    this.routes.delete(conn);
    if (tell && this.supervisor.link.isReady) this.call("conn_close", { conn }).catch(() => undefined); // already gone there
  }

  relay(conn: number, frame: Uint8Array): boolean {
    return this.supervisor.link.relay(conn, frame);
  }

  takeToken(): boolean {
    return this.budget.take();
  }

  /** `owner` holds output: it is sent as the budget and its socket allow. */
  wake(owner: TerminalConnection): void {
    this.backlog.add(owner);
    if (!this.drainTimer) this.scheduleDrain(this.budget.wait());
  }

  private scheduleDrain(ms: number): void {
    this.drainTimer = setTimeout(() => {
      this.drainTimer = undefined;
      this.drain();
    }, Math.max(1, ms));
    this.drainTimer.unref?.();
  }

  /** Turns of at most FLUSH_TURN frames per connection, until the budget is spent or only full sockets are left. */
  private drain(): void {
    let budgetBound = false;
    while (this.backlog.size > 0 && !budgetBound) {
      let moved = false;
      for (const owner of [...this.backlog]) {
        const r = owner.flush(FLUSH_TURN);
        if (r === "socket") continue;
        moved = true;
        if (r === "done") this.backlog.delete(owner);
        else if (this.budget.wait() > 0) {
          budgetBound = true;
          break;
        }
      }
      if (!moved) break;
    }
    // A full socket is looked at again shortly; it has no event to wait on.
    if (this.backlog.size > 0) this.scheduleDrain(budgetBound ? this.budget.wait() : 5);
  }

  /** What a refused request says to the device. */
  errorBody(err: unknown): ErrorBody {
    const message = err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300);
    if (err instanceof TerminalError) return { code: err.code, message, reason: err.reason, subject: err.subject };
    if (err instanceof AgentError) return { code: err.code, message, reason: err.reason, subject: err.subject };
    if (err instanceof TerminalUnavailable) return { code: ErrorCode.INVALID, message, reason: ErrorReason.TERMINAL_UNAVAILABLE, subject: "" };
    if (err instanceof TerminalDenied) return { code: ErrorCode.INVALID, message, reason: ErrorReason.ACCESS_DENIED, subject: "" };
    if (err instanceof ControlError) {
      switch (err.code) {
        case "session_limit":
          return { code: ErrorCode.INVALID, message, reason: ErrorReason.TERMINAL_SESSION_LIMIT, subject: "" };
        case "no_such_session":
          return { code: ErrorCode.NOT_FOUND, message, reason: ErrorReason.TERMINAL_SESSION_NOT_FOUND, subject: "" };
        case "no_such_conn":
          return { code: ErrorCode.NOT_FOUND, message, reason: ErrorReason.UNSPECIFIED, subject: "" };
        case "revoked":
          return { code: ErrorCode.INVALID, message, reason: ErrorReason.ACCESS_DENIED, subject: "" };
        case "bad_request":
          return { code: ErrorCode.INVALID, message, reason: ErrorReason.UNSPECIFIED, subject: "" };
        default:
          return { code: ErrorCode.INTERNAL, message, reason: ErrorReason.UNSPECIFIED, subject: "" };
      }
    }
    if (!this.supervisor.link.isReady) return { code: ErrorCode.INVALID, message, reason: ErrorReason.TERMINAL_UNAVAILABLE, subject: "" };
    return { code: ErrorCode.INTERNAL, message, reason: ErrorReason.UNSPECIFIED, subject: "" };
  }

  /** Why a link that could not open ends (TermStatus.reason). */
  closeReason(err: unknown): string {
    if (err instanceof TerminalDenied || (err instanceof ControlError && err.code === "revoked")) return "revoked";
    if (err instanceof ControlError && err.code === "no_such_conn") return "closed";
    return "unavailable";
  }

  /**
   * This run holds `conn`: it is routed to a link, or its grant is on the way
   * (Grants clears that only as the grant resolves, and the route is set in
   * the same turn, so no timer runs in between).
   */
  private holds(conn: number): boolean {
    return this.routes.has(conn) || this.grants.isGranting(conn);
  }

  /** After a hello: every listed connection this run does not hold becomes an orphan (a minor 0 terminal process lists none). */
  private findOrphans(hello: HelloResult): void {
    clearTimeout(this.orphanTimer);
    this.orphanTimer = undefined;
    this.orphans = new Set((hello.connections ?? []).map((c) => c.conn).filter((conn) => !this.holds(conn)));
    if (this.orphans.size === 0) return;
    const grace = this.opts.orphanGraceMs ?? ORPHAN_GRACE_MS;
    this.opts.log(`terminal: ${this.orphans.size} connection(s) left by an earlier agent run; closing them in ${Math.round(grace / 1000)} s`);
    this.orphanTimer = setTimeout(() => {
      this.orphanTimer = undefined;
      this.closeOrphans();
    }, grace);
    this.orphanTimer.unref?.();
  }

  /** Closes the orphans still orphaned. Without a link they wait for the next hello, which lists them again. */
  private closeOrphans(): void {
    if (!this.supervisor.link.isReady) return;
    const closing = [...this.orphans].filter((conn) => !this.holds(conn));
    this.orphans.clear();
    for (const conn of closing) {
      this.call("conn_close", { conn }).then(
        () => this.opts.log(`terminal: closed connection ${conn} left by an earlier agent run`),
        (err: unknown) => {
          // no_such_conn: it ended by itself meanwhile.
          if (!(err instanceof ControlError && err.code === "no_such_conn")) this.opts.log(`terminal: could not close connection ${conn} (${(err as Error).message})`);
        },
      );
    }
  }

  private onReady(hello: HelloResult): void {
    this.hostPid = hello.pid;
    this.hostMinor = hello.minor;
    this.opts.log(`terminal: connected (terminal process ${hello.daemonVersion}, ${hello.sessions.length} session(s))`);
    this.opts.ai?.alive(hello.pid, new Set(hello.sessions.filter((s) => s.exited === undefined).map((s) => s.session)));
    this.audit(hello.pendingAudit);
    this.watchStaged();
  }

  /** While a newer terminal process is staged, looks now and then for the moment to switch to it. */
  private watchStaged(): void {
    if (this.stopped || this.replaceFailed || this.replaceTimer || !this.supervisor.hasStaged()) return;
    this.replaceTimer = setTimeout(() => {
      this.replaceWhenIdle().then(
        () => {
          this.replaceTimer = undefined;
          this.watchStaged();
        },
        (err: unknown) => {
          this.replaceTimer = undefined;
          this.opts.log(`terminal: could not switch to the newer terminal process (${(err as Error).message})`);
          this.watchStaged();
        },
      );
    }, this.opts.replaceCheckMs ?? REPLACE_CHECK_MS);
    this.replaceTimer.unref?.();
  }

  /**
   * Replaces the running terminal process with the staged one when every
   * program in it is a thread's idle AI, then opens those AIs again (resumed,
   * same size). Returns without a change otherwise.
   */
  replaceWhenIdle(): Promise<void> {
    this.replacing ??= this.replaceIfIdle().finally(() => {
      this.replacing = undefined;
    });
    return this.replacing;
  }

  /** Logs why a newer terminal process still waits, once per reason. */
  private waiting(why: string): void {
    if (why === this.waitingFor) return;
    this.waitingFor = why;
    this.opts.log(`terminal: a newer terminal process waits (${why})`);
  }

  /**
   * The running terminal process's live sessions as a switch would treat
   * them: the threads' AIs to open again, and what holds an automatic switch
   * (none when it may happen now).
   */
  private async assess(ai: AiTerminals): Promise<SwitchPlan> {
    const quietMs = this.opts.replaceQuietMs ?? REPLACE_QUIET_MS;
    const sessions = await this.liveSessions();
    const reopen: Reopen[] = [];
    const holds: Hold[] = [];
    const orphans: number[] = [];
    for (const s of sessions) {
      const threadId = ai.threadOf(s.session, this.hostPid);
      // No thread owns it: judged with the others below (an AI's CLI left alone may end; a shell keeps the old process).
      if (!threadId) {
        orphans.push(s.session);
        continue;
      }
      // The CLI may have gone on in another conversation: that one is what is judged, and what opens again.
      ai.follow(threadId);
      reopen.push({ session: s.session, threadId, cols: s.cols, rows: s.rows });
      // An AI in a turn: the old process stays until it ends.
      if (!(await ai.idle(threadId, quietMs))) holds.push({ session: s.session, reason: TerminalUpdateHoldReason.AI_ACTIVE, why: `thread ${threadId}'s AI is not idle` });
    }
    if (orphans.length > 0) {
      const verdict: OrphanVerdict = ai.orphansQuiet ? await ai.orphansQuiet(this.hostPid, sessions.length, quietMs) : { hold: "shell", why: "a session no thread owns" };
      if (verdict.hold !== "") for (const session of orphans) holds.push({ session, reason: ORPHAN_HOLD[verdict.hold], why: verdict.why });
    }
    return { sessions, reopen, orphans, holds };
  }

  private async liveSessions(): Promise<DaemonSession[]> {
    return sessionListSchema.parse(await this.call("list", {})).filter((s) => s.exited === undefined);
  }

  private async replaceIfIdle(): Promise<void> {
    const ai = this.opts.ai;
    if (!ai || this.stopped || this.replaceFailed || !this.supervisor.hasStaged() || !this.supervisor.link.isReady) return;
    const plan = await this.assess(ai);
    const held = plan.holds[0];
    if (held) return this.waiting(held.why);
    // Looked again right before: nothing opened or ended meanwhile, nothing being opened, still running, no CLI gone on in another session.
    const again = await this.liveSessions();
    const same = again.length === plan.sessions.length && again.every((s) => plan.sessions.some((x) => x.session === s.session));
    if (!same || this.aiOpening.size > 0 || this.stopped || !this.supervisor.link.isReady) return;
    if (plan.reopen.some((r) => ai.follow(r.threadId))) return;
    await this.switchTo(ai, plan, "idle");
  }

  /**
   * Replaces the running terminal process with the waiting one now, whatever
   * runs in it (a device asked, knowing): the threads' AIs open again
   * resumed, every other session ends. Answers with the machine's sessions.
   */
  async updateNow(): Promise<MessageInitShape<typeof TermListResultSchema>> {
    const ai = this.opts.ai;
    await this.ensure();
    if (!ai || !this.supervisor.hasStaged()) throw new TerminalError(ErrorCode.INVALID, ErrorReason.TERMINAL_UNAVAILABLE, "no newer terminal process waits");
    if (this.replacing) await this.replacing.catch(() => undefined);
    // A switch that failed before is tried again when the user asks.
    this.replaceFailed = false;
    const plan = await this.assess(ai);
    try {
      await this.switchTo(ai, plan, "asked");
    } catch (err) {
      throw new TerminalError(ErrorCode.INTERNAL, ErrorReason.TERMINAL_UNAVAILABLE, `the newer terminal process did not start: ${(err as Error).message}`);
    }
    if (this.supervisor.hasStaged()) throw new TerminalError(ErrorCode.INTERNAL, ErrorReason.TERMINAL_UNAVAILABLE, "the newer terminal process could not be put in place");
    return this.list();
  }

  /** The switch itself: the old process shuts down, the staged one starts, the threads' AIs open again in it. */
  private async switchTo(ai: AiTerminals, plan: SwitchPlan, why: "idle" | "asked"): Promise<void> {
    const oldPid = this.hostPid;
    this.waitingFor = "";
    this.opts.log(
      why === "idle"
        ? `terminal: switching to the newer terminal process (${plan.reopen.length} idle AI session(s) open again resumed, ${plan.orphans.length} left alone end)`
        : `terminal: switching to the newer terminal process as a device asked (${plan.reopen.length} AI session(s) open again resumed, ${plan.orphans.length} other session(s) end)`,
    );
    try {
      await this.supervisor.replace();
    } catch (err) {
      this.replaceFailed = true;
      throw err;
    } finally {
      for (const r of plan.reopen) {
        try {
          await this.openAi(r.threadId, r.cols, r.rows);
        } catch (err) {
          // No terminal process runs: chat may write to the thread again; a device opens its AI from the terminal tab.
          if (!this.supervisor.link.isReady) ai.ended(r.session, oldPid);
          this.opts.log(`terminal: could not open thread ${r.threadId}'s AI again (${(err as Error).message})`);
        }
      }
    }
    if (this.supervisor.hasStaged()) {
      // The switch did not take (the binary could not be moved): the old process runs again.
      this.replaceFailed = true;
      this.opts.log("terminal: the newer terminal process is still not in use; trying again after the agent restarts");
    }
  }

  /** What a device is told about a newer terminal process waiting; undefined when none waits or nothing can be said. */
  private async updateInfo(): Promise<MessageInitShape<typeof TermListResultSchema>["update"]> {
    const ai = this.opts.ai;
    const stagedAt = this.supervisor.stagedAt();
    if (!ai || stagedAt === undefined) return undefined;
    const plan = await this.assess(ai);
    return { stagedAt: BigInt(stagedAt), holds: plan.holds.map((h) => ({ session: h.session, reason: h.reason })) };
  }

  private onEvent(e: DaemonEvent): void {
    switch (e.event) {
      case "audit":
        return this.audit([e]);
      case "session_exit":
        // The attached links get the Exit frame; a thread's AI that exited lets chat write again.
        this.opts.ai?.ended(e.session, this.hostPid, resumeHintOfSession(this.opts.configDir, e.session));
        return;
      case "pipe_state":
      case "pipe_closed": {
        const pipe = this.pipes.get(e.conn);
        if (e.event === "pipe_closed") this.pipes.delete(e.conn);
        pipe?.event(e);
        return;
      }
      case "signal":
      case "conn_state": {
        const pipe = e.event === "signal" ? this.pipes.get(e.conn) : undefined;
        if (pipe && e.event === "signal") return pipe.event(e);
        if (e.event === "signal" && e.kind === "end" && e.reason === "dtls_failed") {
          // A peer whose DTLS fingerprint did not match the signed offer.
          this.write(this.routeKey(e.conn), `dtls_failed conn ${e.conn}`);
        }
        const r = this.routes.get(e.conn);
        if (e.event === "conn_state" && e.state === "closed") {
          this.routes.delete(e.conn);
          this.orphans.delete(e.conn);
        }
        r?.owner.event(r.link, e);
        return;
      }
    }
  }

  private routeKey(conn: number): string | undefined {
    const r = this.routes.get(conn);
    const key = r?.owner.deviceKey();
    return key ? toBase64Url(key) : undefined;
  }

  /** Writes the terminal process's audit events once each (by seq), then acknowledges them. */
  private audit(events: readonly DaemonAudit[]): void {
    if (this.hostPid !== this.auditPid) {
      this.auditPid = this.hostPid;
      this.auditSeq = 0;
    }
    let top = 0;
    for (const e of [...events].sort((a, b) => a.seq - b.seq)) {
      if (e.seq <= this.auditSeq) continue;
      this.write(e.deviceKey, auditDetail(e), e.at);
      this.auditSeq = e.seq;
      top = e.seq;
    }
    if (top > 0) this.call("ack_audit", { upTo: top }).catch((err: unknown) => this.opts.log(`terminal: audit not acknowledged (${(err as Error).message})`));
  }

  private write(deviceKey: string | undefined, detail: string, at?: number): void {
    const name = deviceKey ? this.opts.config.deviceName(deviceKey) : undefined;
    this.opts.audit.write({ device: deviceKey ? deviceLabel(deviceKey, name) : "unknown", action: "terminal", path: "", detail, ...(at ? { at } : {}) });
  }
}

/** The consent-log detail of a terminal process's audit event: ids and kind, never content. */
export function auditDetail(e: DaemonAudit): string {
  const conn = e.conn !== undefined ? ` conn ${e.conn}` : "";
  if (e.kind === "denied") return `denied (revoked)${conn}`;
  return `${e.kind} session ${e.session ?? 0}${conn}`;
}

function isDeviceKey(key: string): boolean {
  if (!DEVICE_KEY.test(key)) return false;
  try {
    return fromBase64Url(key).length === 32;
  } catch {
    return false;
  }
}
