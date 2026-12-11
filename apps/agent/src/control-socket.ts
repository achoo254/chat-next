// Local control channel between `tunelo <command>` and the running
// service: HTTP on 127.0.0.1 with a random token written to control.json in
// the 0700 config folder, so only this OS user can call it. Only the service
// writes the config; commands ask it to.
//
// No route hands out a token of the account: tunnels and MCP tools run in
// the service, which adds the Bearer itself. `tunelo http|tcp` and
// `tunelo mcp` hold a streaming request open, give their pid and confirm
// every few seconds that they are still there; what they opened closes when
// the stream closes, the pid is gone, or the confirmations stop. Bun's
// node:http server does not report a client that left a stream, a pid can
// be reused, and on Windows the pid is not checked at all: the
// confirmations are what holds for sure.
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer, request } from "node:http";
import { join } from "node:path";
import { z } from "zod";
import { ARCH_CREDENTIAL_ROUTES } from "./commands/arch-credentials-routes.ts";
import { applyHanhtrinhAccess, hanhtrinhAccessInput } from "./commands/hanhtrinh-access.ts";
import { KB_CURATE_ROUTES } from "./commands/kb-curate.ts";
import { MACHINE_SSH_ROUTES } from "./commands/machine-ssh.ts";
import { SESSION_MESSAGES_ROUTES } from "./commands/session-messages.ts";
import { MACHINE_TERM_ROUTES } from "./commands/term.ts";
import { MACHINES_ROUTES } from "./commands/machines.ts";
import { OBSERVATORY_CONTROL_ROUTES } from "./commands/observatory-control-routes.ts";
import { hanhtrinhAccessOf } from "./config.ts";
import { OBSERVATORY_CI_ROUTES } from "./commands/observatory-ci.ts";
import { OBSERVATORY_THRESHOLD_ROUTES } from "./commands/observatory-thresholds.ts";
import type { Machine } from "./machine.ts";
import type { McpHost } from "./mcp/mcp-host.ts";
import { redactMessage } from "./mcp/redact.ts";
import type { AppsReport, Registration } from "./registration-status.ts";
import { type TunnelEvent, tunnelSpecSchema } from "./tunnels/tunnel-host.ts";
import { isAlive } from "./tunnels/run-registry.js";
import type { TunnelService } from "./tunnels/tunnel-service.ts";

const controlFile = (configDir: string) => join(configDir, "control.json");
const TOKEN_HEADER = "x-tunelo-token";
const NOT_RUNNING = "tunelo is not running in the background (`tunelo login` starts it)";
const MAX_BODY_BYTES = 1024 * 1024;
/** How much of a message `tunelo advisor note` sends: the note depends only on whether it starts with "/". */
export const ADVISOR_NOTE_PROMPT_CHARS = 64;
/** Streams send a line this often, so neither side mistakes a quiet tunnel for a dead one. */
const STREAM_PING_MS = 5_000;
/** How often the service checks that the process holding a stream still runs. */
const HOLDER_CHECK_MS = 1_000;
/** How often a holder confirms it is alive, and how long the service waits for that before closing. */
export const STREAM_ALIVE_EVERY_MS = 5_000;
const STREAM_ALIVE_TIMEOUT_MS = 20_000;
const streamHolder = z.object({ pid: z.number().int().positive() }, { error: "a stream needs the pid of the process that holds it" });
const streamAlive = z.object({ id: z.string().min(1).max(64) });

/** The streams open on one control server, each confirmed alive by its holder. */
class StreamLiveness {
  private readonly lastSeen = new Map<string, number>();

  open(): string {
    const id = randomUUID();
    this.lastSeen.set(id, Date.now());
    return id;
  }

  touch(id: string): boolean {
    if (!this.lastSeen.has(id)) return false;
    this.lastSeen.set(id, Date.now());
    return true;
  }

  silentFor(id: string): number {
    return Date.now() - (this.lastSeen.get(id) ?? 0);
  }

  close(id: string): void {
    this.lastSeen.delete(id);
  }
}

export type ControlOptions = {
  /** Tests shorten it; the default suits the holders' confirmations. */
  streamTimeoutMs?: number;
  /** Hears the port once the endpoint listens (the machine's info lists it). */
  onListening?: (port: number) => void;
};

/** What the control channel drives. The machine is absent in a tunnel-only service (tests). */
export type ControlTarget = {
  dir: string;
  machine?: Machine;
  /** The machine's place in Chat and the state of each app; absent with the machine. */
  registration?: Registration;
  tunnels: TunnelService;
  mcp: McpHost;
};

type Route = (target: ControlTarget & { streams: StreamLiveness }, input: unknown) => unknown;
type Stream = (target: ControlTarget, input: unknown, send: (message: unknown) => void, end: () => void) => () => void;

const trustInput = z.object({ dir: z.string().min(1).max(4096), trusted: z.enum(["true", "false"]).optional() });
const registrationRetry = z.object({ signedInNow: z.boolean().optional() });
const closeInput = z.object({ id: z.string().min(1).max(64) });
const mcpSession = z.object({ server: z.string().min(1).max(512), ticket: z.string().min(1).max(64).optional() });
const forwardToggle = z.object({ enabled: z.boolean() });
const forwardBlocked = z.object({ ports: z.array(z.number().int().min(1).max(65_535)).min(1).max(100), blocked: z.boolean() });
const mcpTools = z.object({ ticket: z.string().min(1).max(64).optional() });
/**
 * `tunelo advisor note`: the thread, the start of the message (enough to tell
 * a "/" command), the CLI's conversation (its session id) and when the hook
 * stops waiting (Unix ms).
 */
const advisorNoteInput = z.object({
  thread: z.string().min(1).max(64),
  prompt: z.string().max(ADVISOR_NOTE_PROMPT_CHARS),
  session: z.string().min(1).max(128).optional(),
  deadline: z.number().int().positive().optional(),
});
/** `tunelo advisor stop`: the thread and the CLI's conversation (its session id). */
const advisorStopInput = z.object({
  thread: z.string().min(1).max(64),
  session: z.string().min(1).max(128).optional(),
});
const mcpCall = z.object({
  session: z.string().min(1).max(64),
  group: z.string().min(1).max(64),
  tool: z.string().min(1).max(128),
  args: z.record(z.string(), z.unknown()).optional(),
});

function machineOf(target: ControlTarget): Machine {
  if (!target.machine) throw new Error("this tunelo runs tunnels only");
  return target.machine;
}

/** Every request/response command of the channel. */
export const CONTROL_ROUTES: Readonly<Record<string, Route>> = {
  "GET /status": async (t) => {
    const tunnels = t.tunnels.list().length + t.mcp.tunnels().length;
    if (!t.machine) return { tunnels };
    const m = t.machine;
    const info = await m.machineInfo();
    const c = m.config.get();
    return {
      name: info.name,
      agentVersion: info.agentVersion,
      providers: info.providers.map((p) => ({ id: p.id, version: p.version, login: p.loginState })),
      sessions: `${info.openSessions}/${info.maxSessions}`,
      registered: Boolean(c.machineId && c.machineSecret),
      trustedDevices: c.trustedDevices?.list.length ?? 0,
      // When Chat last listed the account's devices (Unix ms; 0 = never).
      trustSyncedAt: c.trustedDevices?.syncedAt ?? 0,
      memoryMb: info.memoryMb,
      tunnels,
    };
  },
  /** Where the machine stands with each app; states and reasons, never a token. */
  "GET /apps": (t): AppsReport => {
    if (!t.registration) throw new Error("this tunelo runs tunnels only");
    return t.registration.report();
  },
  /** `tunelo login` ran: add the machine to Chat now (again after a removal on the web when it signed in anew). */
  "POST /registration/retry": (t, input) => {
    t.registration?.retryNow(registrationRetry.parse(input).signedInNow === true);
    return { retrying: t.registration !== undefined };
  },
  "POST /restart": () => {
    // The supervisor starts the agent again (launchd KeepAlive, task loop).
    setTimeout(() => process.exit(0), 200);
    return { restarting: true };
  },
  "GET /trust": (t) => machineOf(t).config.get().trustedDirs,
  "POST /trust": (t, input) => {
    const m = machineOf(t);
    const { dir: given, trusted } = trustInput.parse(input);
    const dir = m.config.setTrusted(given, trusted !== "false");
    m.audit.write({ device: "local", action: "project_settings", path: dir, detail: trusted === "false" ? "untrust" : "trust" });
    return { dir, trusted: trusted !== "false" };
  },
  /** Localman's requests for localhost: on or off, and ports refused on this machine. */
  "GET /local-forward": (t) => machineOf(t).localForward.state(),
  "POST /local-forward": (t, input) => machineOf(t).localForward.setEnabled(forwardToggle.parse(input).enabled, "local"),
  "POST /local-forward/blocked": (t, input) => {
    const { ports, blocked } = forwardBlocked.parse(input);
    return machineOf(t).localForward.setBlocked(ports, blocked, "local");
  },
  /** `tunelo config hanhtrinh`: the machine's Hành Trình access; the command asks the person before it widens. */
  "GET /hanhtrinh-access": (t) => ({ level: hanhtrinhAccessOf(machineOf(t).config.get()) }),
  "POST /hanhtrinh-access": (t, input) => {
    const m = machineOf(t);
    return { level: applyHanhtrinhAccess(m.config, m.audit, hanhtrinhAccessInput.parse(input).level) };
  },
  "GET /tunnels": (t) => ({ tunnels: t.tunnels.list(), mcp: t.mcp.tunnels() }),
  "POST /tunnels/close": (t, input) => {
    const { id } = closeInput.parse(input);
    return { closed: t.tunnels.close(id) || t.mcp.closeTunnel(id) };
  },
  /** Tools of the Chat and Localman servers for `tunelo mcp` to list (names and schemas, no token), and whether its caller may write. */
  "POST /mcp/tools": (t, input) => t.mcp.remoteTools(mcpTools.parse(input).ticket),
  "POST /mcp/call": (t, input) => {
    const call = mcpCall.parse(input);
    return t.mcp.call(call.session, call.group, call.tool, call.args ?? {});
  },
  /**
   * `tunelo advisor set-key|remove-key` changed Advisor's key in its own
   * store: the service hides it from its output and tells every device. The
   * key itself never goes through this channel.
   */
  "POST /advisor/changed": (t) => {
    machineOf(t).advisorKeyChanged();
    return { announced: true };
  },
  /**
   * `tunelo advisor note <thread>`, the UserPromptSubmit hook of a thread's
   * CLI in a terminal: Advisor's note for the message typed there, if any
   * (AgentCore.terminalNote). Fixed text only; never a key.
   */
  "POST /advisor/note": (t, input) => {
    const { thread, prompt, session, deadline } = advisorNoteInput.parse(input);
    // The hook gave up already: nothing is handed out, so the next message still gets what this one would have.
    if (deadline !== undefined && Date.now() >= deadline) return {};
    const note = machineOf(t).core.terminalNote(thread, prompt, session);
    return note === undefined ? {} : { note };
  },
  /**
   * `tunelo advisor stop <thread>`, the Stop hook of a thread's CLI in a
   * terminal: the reminder to hold the turn with when it never asked Advisor
   * for next steps (AgentCore.terminalStop), once per turn. Fixed text only.
   */
  "POST /advisor/stop": (t, input) => {
    const { thread, session } = advisorStopInput.parse(input);
    const reason = machineOf(t).core.terminalStop(thread, session);
    return reason === undefined ? {} : { reason };
  },
  /** A stream's holder is still there (see streamControl). */
  "POST /streams/alive": (t, input) => {
    const { id } = streamAlive.parse(input);
    if (!t.streams.touch(id)) throw new Error("no such stream");
    return { alive: true };
  },
  /** `tunelo observatory …`: Observatory's state, export, deletion, content switch and token. */
  ...OBSERVATORY_CONTROL_ROUTES,
  /** `tunelo observatory thresholds …`: the bottleneck rules' thresholds and switch. */
  ...OBSERVATORY_THRESHOLD_ROUTES,
  /** `tunelo observatory ci <on|off>`: the CI watcher's switch. */
  ...OBSERVATORY_CI_ROUTES,
  /** `tunelo arch-credentials …`: the service seals the Architecture reader's credentials; answers never hold a value. */
  ...ARCH_CREDENTIAL_ROUTES,
  ...KB_CURATE_ROUTES,
  /** `tunelo machines trust`: takes another machine's new key (the command asks the person first). */
  ...MACHINES_ROUTES,
  /** `tunelo config machine-ssh` and `tunelo connect`: SSH between the account's machines. */
  ...MACHINE_SSH_ROUTES,
  ...SESSION_MESSAGES_ROUTES,
  /** `tunelo term`: a shell of another machine of the account. */
  ...MACHINE_TERM_ROUTES,
};

/** Commands that answer with a stream of JSON lines while the caller stays connected. */
export const CONTROL_STREAMS: Readonly<Record<string, Stream>> = {
  /** `tunelo http|tcp`: the tunnel's events; it closes when the caller leaves. */
  "POST /tunnels/open": (t, input, send, end) => {
    const spec = tunnelSpecSchema.parse(input);
    const id = t.tunnels.open(spec, (event: TunnelEvent) => {
      send(event);
      if (event.type === "failed" || event.type === "closed") end();
    });
    send({ type: "opened", id });
    return () => t.tunnels.close(id, "the terminal left");
  },
  /** `tunelo mcp`: a session whose tunnels close when the caller leaves; with the ticket of the claude session that started it. */
  "POST /mcp/session": (t, input, send) => {
    const { server, ticket } = mcpSession.parse(input);
    const session = t.mcp.open(server, ticket);
    send({ session });
    return () => t.mcp.end(session);
  },
};

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("request too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      try {
        resolve(text ? (JSON.parse(text) as unknown) : {});
      } catch {
        reject(new Error("the request is not JSON"));
      }
    });
    req.on("error", reject);
  });
}

/** An error as the caller reads it: never a token, whatever it echoes (mcp/redact.ts). */
function errorMessage(err: unknown): string {
  if (err instanceof z.ZodError) return redactMessage(err.issues.map((i) => i.message).join("; "));
  return redactMessage(err instanceof Error ? err.message : String(err));
}

/** True when the pid surely names no process any more. A pid of another user (EPERM) counts as alive; confirmations decide then. */
function holderGone(pid: number): boolean {
  if (process.platform === "win32") return false;
  return !isAlive(pid);
}

function openStream(
  target: ControlTarget,
  stream: Stream,
  input: unknown,
  res: ServerResponse,
  holder: { pid: number; streams: StreamLiveness; timeoutMs: number },
): void {
  res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
  const live = () => !res.writableEnded && !res.destroyed;
  const send = (message: unknown) => {
    if (live()) res.write(`${JSON.stringify(message)}\n`);
  };
  const streamId = holder.streams.open();
  send({ type: "stream", id: streamId, aliveEveryMs: STREAM_ALIVE_EVERY_MS });
  const ping = setInterval(() => send({ type: "ping" }), STREAM_PING_MS);
  let cleanup: (() => void) | undefined;
  let closed = false;
  const end = () => {
    if (live()) res.end();
  };
  const finish = () => {
    if (closed) return;
    closed = true;
    clearInterval(ping);
    clearInterval(watch);
    holder.streams.close(streamId);
    cleanup?.();
  };
  const watch = setInterval(() => {
    if (holderGone(holder.pid) || holder.streams.silentFor(streamId) > holder.timeoutMs) {
      finish();
      end();
    }
  }, HOLDER_CHECK_MS);
  res.on("close", finish);
  try {
    cleanup = stream(target, input, send, end);
    if (closed) cleanup();
  } catch (err) {
    send({ type: "failed", message: errorMessage(err) });
    end();
    finish();
  }
}

export function serveControl(target: ControlTarget, options: ControlOptions = {}): () => void {
  const token = randomBytes(32).toString("hex");
  const streams = new StreamLiveness();
  const timeoutMs = options.streamTimeoutMs ?? STREAM_ALIVE_TIMEOUT_MS;
  const server = createServer((req, res) => {
    const given = Buffer.from(String(req.headers[TOKEN_HEADER] ?? ""));
    if (given.length !== token.length || !timingSafeEqual(given, Buffer.from(token))) {
      res.writeHead(403).end();
      return;
    }
    const name = `${req.method} ${req.url}`;
    void (async () => {
      try {
        const input = await readBody(req);
        const stream = CONTROL_STREAMS[name];
        if (stream) {
          const { pid } = streamHolder.parse(input);
          openStream(target, stream, input, res, { pid, streams, timeoutMs });
          return;
        }
        const route = CONTROL_ROUTES[name];
        if (!route) throw new Error(`unknown command ${name}`);
        const out = await route({ ...target, streams }, input);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
      } catch (err) {
        if (res.headersSent) return;
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: errorMessage(err) }));
      }
    })();
  });
  server.listen(0, "127.0.0.1", () => {
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    writeFileSync(controlFile(target.dir), JSON.stringify({ port, token, pid: process.pid }), { mode: 0o600 });
    options.onListening?.(port);
  });
  return () => {
    server.close();
    server.closeAllConnections?.();
    rmSync(controlFile(target.dir), { force: true });
  };
}

/** Client side, used by the CLI. */
/** The pid the running agent wrote next to its control port. */
export function controlPid(configDir: string): number | undefined {
  try {
    return (JSON.parse(readFileSync(controlFile(configDir), "utf8")) as { pid?: number }).pid;
  } catch {
    return undefined;
  }
}

function controlTarget(configDir: string): { port: number; token: string } | null {
  try {
    const parsed = JSON.parse(readFileSync(controlFile(configDir), "utf8")) as { port?: unknown; token?: unknown; pid?: unknown };
    // A control.json left by a service that crashed: its port may be anyone's now.
    if (typeof parsed.pid === "number" && !isAlive(parsed.pid)) return null;
    return typeof parsed.port === "number" && typeof parsed.token === "string" ? { port: parsed.port, token: parsed.token } : null;
  } catch {
    return null;
  }
}

export function callControl(configDir: string, method: string, path: string, input?: unknown): Promise<unknown> {
  const target = controlTarget(configDir);
  if (!target) return Promise.reject(new Error(NOT_RUNNING));
  return new Promise((resolve, reject) => {
    const headers = { "content-type": "application/json", [TOKEN_HEADER]: target.token };
    const req = request({ host: "127.0.0.1", port: target.port, method, path, headers }, (res) => {
      let body = "";
      res.on("data", (c: Buffer) => (body += c.toString("utf8")));
      res.on("end", () => {
        try {
          const out = JSON.parse(body) as { error?: string };
          if (res.statusCode !== 200) reject(new Error(out.error ?? `HTTP ${res.statusCode}`));
          else resolve(out);
        } catch (err) {
          reject(err as Error);
        }
      });
    });
    req.on("error", () => reject(new Error(NOT_RUNNING)));
    req.end(input === undefined ? undefined : JSON.stringify(input));
  });
}

/** True when a service answers on this config folder's control channel. */
export async function controlAnswers(configDir: string): Promise<boolean> {
  try {
    await callControl(configDir, "GET", "/status");
    return true;
  } catch {
    return false;
  }
}

export type ControlStream = {
  close(): void;
  /** Settles when the stream ends: by close(), by the service, or because it stopped. */
  done: Promise<void>;
};

/**
 * Opens a streaming command on behalf of this process (its pid goes with the
 * input). Each JSON line but pings goes to `onMessage`; rejects when no
 * service answers or it refuses the command.
 */
export function streamControl(configDir: string, path: string, input: unknown, onMessage: (message: unknown) => void): Promise<ControlStream> {
  const target = controlTarget(configDir);
  if (!target) return Promise.reject(new Error(NOT_RUNNING));
  return new Promise((resolve, reject) => {
    const headers = { "content-type": "application/json", [TOKEN_HEADER]: target.token };
    let settle: () => void = () => undefined;
    const done = new Promise<void>((r) => (settle = r));
    const req = request({ host: "127.0.0.1", port: target.port, method: "POST", path, headers }, (res) => {
      if (res.statusCode !== 200) {
        let body = "";
        res.on("data", (c: Buffer) => (body += c.toString("utf8")));
        res.on("end", () => {
          let message = `HTTP ${res.statusCode}`;
          try {
            message = (JSON.parse(body) as { error?: string }).error ?? message;
          } catch {
            // Not JSON: keep the status.
          }
          reject(new Error(message));
        });
        return;
      }
      let alive: ReturnType<typeof setInterval> | undefined;
      const stopAlive = () => clearInterval(alive);
      void done.then(stopAlive);
      resolve({
        close: () => {
          stopAlive();
          req.destroy();
        },
        done,
      });
      let buffer = "";
      res.on("data", (c: Buffer) => {
        buffer += c.toString("utf8");
        for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          let message: unknown;
          try {
            message = JSON.parse(line) as unknown;
          } catch {
            continue;
          }
          const kind = (message as { type?: unknown }).type;
          if (kind === "stream") {
            // Confirm to the service, every few seconds, that this process still holds the stream.
            const id = (message as { id?: unknown }).id;
            if (typeof id === "string" && !alive) {
              alive = setInterval(() => void callControl(configDir, "POST", "/streams/alive", { id }).catch(() => undefined), STREAM_ALIVE_EVERY_MS);
              alive.unref();
            }
          } else if (kind !== "ping") onMessage(message);
        }
      });
      // Not the request's "close": Bun emits it once the response starts.
      res.on("end", settle);
      res.on("close", settle);
    });
    req.on("error", () => {
      reject(new Error(NOT_RUNNING));
      settle();
    });
    const body = typeof input === "object" && input !== null ? { ...input, pid: process.pid } : input;
    req.end(JSON.stringify(body));
  });
}
