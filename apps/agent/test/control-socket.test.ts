// The control socket runs tunnels and MCP tools with the machine's session
// and must never hand a token to its caller: every command is called here
// and every answer searched for the session's secrets and anything shaped
// like a JWT.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { CONTROL_ROUTES, CONTROL_STREAMS, callControl, serveControl, streamControl } from "../src/control-socket.ts";
import { saveSettings } from "../src/identity/cli-settings.ts";
import { DEV_CUSTOM_SERVER_ENV } from "../src/identity/credentials.ts";
import { identitySession } from "../src/identity/session.ts";
import type { Machine } from "../src/machine.ts";
import { ConfigStore } from "../src/config.ts";
import { McpHost } from "../src/mcp/mcp-host.ts";
import { Registration } from "../src/registration-status.ts";
import { TunnelService } from "../src/tunnels/tunnel-service.ts";
import { type FakeTunnelServer, startFakeTunnelServer } from "./support/fake-tunnel-server.ts";
import { fakeJwt } from "./support/fake-idp.ts";
import { waitFor } from "./support/mcp-harness.ts";

const REFRESH = "rt-control-secret";
const ACCESS = fakeJwt("acc_control");
const KEY = "tunelo_control_secret";
const JWT_SHAPE = /eyJ[\w-]{4,}\.[\w-]{4,}\./;

let dir = "";
let stop: () => void = () => undefined;
let server: FakeTunnelServer;
let local: http.Server;
let localPort = 0;
const answers: string[] = [];

let advisorChanges = 0;
/** What the core was asked for Advisor's note (thread, start of the message). */
const notesAsked: [string, string, string | undefined][] = [];
/** What the core was asked as a CLI's turn ended (thread, session). */
const stopsAsked: [string, string | undefined][] = [];
let forwardOn = true;
let forwardBlocked: number[] = [];

/** A machine with just what the commands touch. */
function fakeMachine(): Machine {
  let config: Record<string, unknown> = { trustedDevices: { list: [{ key: "devicekey123456", name: "phone", platform: "web", createdAt: 0 }], syncedAt: 5 }, trustedDirs: [] };
  const fake = {
    machineInfo: async () => ({ name: "mac", agentVersion: "2.0.0", providers: [], openSessions: 0, maxSessions: 3, memoryMb: 1 }),
    config: {
      get: () => config,
      update: (change: (c: Record<string, unknown>) => void) => {
        const next = structuredClone(config);
        change(next);
        config = next;
      },
      setTrusted: (d: string) => d,
    },
    audit: { write: () => undefined, list: () => [] },
    advisorKeyChanged: () => {
      advisorChanges++;
    },
    core: {
      terminalNote: (thread: string, prompt: string, session?: string) => {
        notesAsked.push([thread, prompt, session]);
        return thread === "held" ? "Advisor is on" : undefined;
      },
      terminalStop: (thread: string, session?: string) => {
        stopsAsked.push([thread, session]);
        return thread === "held" ? "Ask for next steps" : undefined;
      },
    },
    localForward: {
      state: () => ({ enabled: forwardOn, available: false, blockedPorts: forwardBlocked }),
      setEnabled: (on: boolean) => {
        forwardOn = on;
        return { enabled: on, available: false, blockedPorts: forwardBlocked };
      },
      setBlocked: (ports: number[], blocked: boolean) => {
        forwardBlocked = blocked ? ports : [];
        return { enabled: forwardOn, available: false, blockedPorts: forwardBlocked };
      },
    },
  };
  // Only the members above are reached by the control routes.
  return fake as unknown as Machine;
}

async function call(method: string, path: string, input?: unknown): Promise<unknown> {
  const out = await callControl(dir, method, path, input).catch((err: Error) => ({ error: err.message }));
  answers.push(JSON.stringify(out));
  return out;
}

beforeAll(async () => {
  // The fake Tunelo server is on loopback: a development server.
  process.env[DEV_CUSTOM_SERVER_ENV] = "1";
  dir = mkdtempSync(join(tmpdir(), "tunelo-control-"));
  server = await startFakeTunnelServer();
  local = http.createServer((_req, res) => res.end("hello"));
  await new Promise<void>((r) => local.listen(0, "127.0.0.1", r));
  const address = local.address();
  localPort = typeof address === "object" && address ? address.port : 0;
  // Signed in for the fake server's own domain (loopback), with a fresh access token on disk.
  await identitySession(dir).adopt(
    { issuer: "https://auth.example", sub: "acc_control", refreshToken: REFRESH, accessToken: ACCESS, accessTokenExpiresAt: Date.now() + 3_600_000 },
    "https://tunnel.example",
  );
  saveSettings({ key: KEY, deviceId: "dev-control" }, dir);
  const registration = new Registration({
    config: new ConfigStore(dir),
    session: identitySession(dir),
    api: {
      register: async () => {
        throw new Error("not reached: the session does not cover Chat");
      },
    },
    machineKey: () => {
      throw new Error("not reached: the session does not cover Chat");
    },
    agentVersion: "3.0.0",
    onRegistered: () => undefined,
    log: () => undefined,
  });
  stop = serveControl({ dir, machine: fakeMachine(), registration, tunnels: new TunnelService(dir), mcp: new McpHost(dir, { localWrites: () => true }) });
  await waitFor(() => existsSync(join(dir, "control.json")));
});

afterAll(async () => {
  Reflect.deleteProperty(process.env, DEV_CUSTOM_SERVER_ENV);
  stop();
  await server.close();
  await new Promise<void>((r) => local.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});

describe("control socket", () => {
  test("has exactly the commands this test covers", () => {
    expect(Object.keys(CONTROL_ROUTES).sort()).toEqual(
      [
        "GET /apps",
        "GET /hanhtrinh-access",
        "GET /local-forward",
        "POST /advisor/changed",
        "POST /advisor/note",
        "POST /advisor/stop",
        "POST /hanhtrinh-access",
        "GET /status",
        "GET /trust",
        "GET /tunnels",
        "POST /local-forward",
        "POST /local-forward/blocked",
        "POST /mcp/call",
        "POST /mcp/tools",
        // Covered by test/commands/arch-credentials-service.test.ts.
        "GET /arch-credentials",
        "POST /arch-credentials/clear",
        "POST /arch-credentials/set",
        // Covered by test/kb/kb-curator.test.ts.
        "GET /kb/curate",
        "POST /kb/curate",
        // Covered by test/observatory/observatory-control-routes.test.ts.
        "GET /observatory/status",
        // Covered by test/observatory/observatory-ci-cli.test.ts.
        "POST /observatory/ci",
        "POST /observatory/content",
        "POST /observatory/delete",
        "POST /observatory/export",
        "POST /observatory/rotate-token",
        "POST /observatory/thresholds",
        "POST /observatory/thresholds/rules",
        // Covered by test/machine-peer.test.ts.
        "POST /machines/trust",
        // Covered by test/machine-ssh.test.ts.
        "POST /machine-ssh",
        "POST /machines/pipe",
        // Covered by test/machine-term.test.ts.
        "POST /machines/shell",
        // Covered by test/session-messages.test.ts.
        "POST /session-messages",
        "POST /registration/retry",
        "POST /restart",
        "POST /streams/alive",
        "POST /trust",
        "POST /tunnels/close",
      ].sort(),
    );
    expect(Object.keys(CONTROL_STREAMS).sort()).toEqual(["POST /mcp/session", "POST /tunnels/open"]);
  });

  test("advisor/changed tells the service Advisor's key changed; it takes and returns no key", async () => {
    const before = advisorChanges;
    expect(await call("POST", "/advisor/changed")).toEqual({ announced: true });
    expect(advisorChanges).toBe(before + 1);
  });

  test("advisor/note answers the note of a thread held by a terminal, nothing for any other, and refuses a long message", async () => {
    expect(await call("POST", "/advisor/note", { thread: "held", prompt: "fix the push" })).toEqual({ note: "Advisor is on" });
    expect(await call("POST", "/advisor/note", { thread: "other", prompt: "fix the push", session: "s2", deadline: Date.now() + 60_000 })).toEqual({});
    expect(notesAsked).toEqual([
      ["held", "fix the push", undefined],
      ["other", "fix the push", "s2"],
    ]);
    // The hook gave up already: the core is not asked, so nothing counts as said.
    expect(await call("POST", "/advisor/note", { thread: "held", prompt: "late", deadline: Date.now() - 1 })).toEqual({});
    // Only the start of a message comes here (`tunelo advisor note` cuts it): a whole one is refused.
    expect(await call("POST", "/advisor/note", { thread: "held", prompt: "x".repeat(65) })).toHaveProperty("error");
    expect(await call("POST", "/advisor/note", { prompt: "hi" })).toHaveProperty("error");
    expect(notesAsked).toHaveLength(2);
  });

  test("advisor/stop answers the reminder for a turn the core holds, nothing for any other, and refuses what is no thread", async () => {
    expect(await call("POST", "/advisor/stop", { thread: "held", session: "s1" })).toEqual({ reason: "Ask for next steps" });
    expect(await call("POST", "/advisor/stop", { thread: "other" })).toEqual({});
    expect(stopsAsked).toEqual([
      ["held", "s1"],
      ["other", undefined],
    ]);
    expect(await call("POST", "/advisor/stop", {})).toHaveProperty("error");
    expect(await call("POST", "/advisor/stop", { thread: "t".repeat(65) })).toHaveProperty("error");
    expect(stopsAsked).toHaveLength(2);
  });

  test("refuses a caller without the token of control.json", async () => {
    const { port } = JSON.parse(readFileSync(join(dir, "control.json"), "utf8")) as { port: number };
    const status = await new Promise<number>((resolve) => {
      http.get({ host: "127.0.0.1", port, path: "/status" }, (res) => resolve(res.statusCode ?? 0));
    });
    expect(status).toBe(403);
  });

  test("a terminal tunnel runs with the service's token, and the stream carries none", async () => {
    const events: { type?: string; url?: string; id?: string }[] = [];
    const stream = await streamControl(dir, "/tunnels/open", { kind: "http", server: server.wsUrl, tunnels: [{ port: localPort }] }, (m) => {
      events.push(m as { type?: string });
      answers.push(JSON.stringify(m));
    });
    await waitFor(() => events.some((e) => e.type === "connected"));
    expect(server.authKeys).toContain(ACCESS);
    const listed = (await call("GET", "/tunnels")) as { tunnels: { id: string }[] };
    expect(listed.tunnels).toHaveLength(1);
    const url = events.find((e) => e.type === "connected")?.url ?? "";
    expect(await (await fetch(url)).text()).toBe("hello");
    await waitFor(() => events.some((e) => e.type === "inspector-entry"));
    stream.close();
    await stream.done;
    await waitFor(() => server.openSockets() === 0);
    expect(((await call("GET", "/tunnels")) as { tunnels: unknown[] }).tunnels).toHaveLength(0);
  });

  test("tunnel.close ends a terminal's tunnel and tells it why", async () => {
    const events: { type?: string; id?: string; reason?: string }[] = [];
    const stream = await streamControl(dir, "/tunnels/open", { kind: "http", server: server.wsUrl, tunnels: [{ port: localPort }] }, (m) => {
      events.push(m as { type?: string });
      answers.push(JSON.stringify(m));
    });
    await waitFor(() => events.some((e) => e.type === "connected"));
    const id = events.find((e) => e.type === "opened")?.id ?? "";
    expect(await call("POST", "/tunnels/close", { id })).toEqual({ closed: true });
    await stream.done;
    expect(events.at(-1)?.type).toBe("closed");
  });

  test("MCP tools run in the service; no answer holds a token", async () => {
    let session = "";
    const stream = await streamControl(dir, "/mcp/session", { server: server.wsUrl }, (m) => {
      session = (m as { session?: string }).session ?? session;
      answers.push(JSON.stringify(m));
    });
    await waitFor(() => session !== "");
    type Result = { content: { text: string }[]; isError?: boolean };
    const called = new Set<string>();
    const tool = async (name: string, args: Record<string, unknown> = {}) => {
      called.add(name);
      return (await call("POST", "/mcp/call", { session, group: "tunnel", tool: name, args })) as Result;
    };
    const json = (r: Result) => JSON.parse(r.content[0]?.text ?? "null") as Record<string, unknown>;
    expect(json(await tool("whoami"))).toEqual({ kind: "account", account: "acc_control" });
    await tool("tunnel_status");
    const opened = await tool("open_http_tunnel", { port: localPort, ttl: 60 });
    const tunnelId = String(json(opened).id);
    const url = String(json(opened).url);
    expect(((await call("GET", "/tunnels")) as { mcp: unknown[] }).mcp).toHaveLength(1);
    await (await fetch(`${url}/through-mcp`)).text();
    expect(json(await tool("list_local_tunnels")).tunnels).toHaveLength(1);
    await waitFor(async () => Number(json(await tool("list_tunnel_requests", { tunnel: tunnelId })).total) === 1);
    const [first] = json(await tool("list_tunnel_requests", { tunnel: tunnelId })).requests as { id: string }[];
    expect(json(await tool("get_tunnel_request", { tunnel: tunnelId, id: first?.id })).path).toBe("/through-mcp");
    // Signed in: the machine needs no links; revoking says so.
    expect(json(await tool("list_linked_machines")).links).toEqual([]);
    expect((await tool("revoke_linked_machine", { id: "l1", dry_run: true })).isError).toBe(true);
    expect((await tool("close_local_tunnel_process", { target: "no-such-tunnel" })).isError).toBe(true);
    // Without a ttl a TCP tunnel is refused before anything opens.
    expect((await tool("open_tcp_tunnel", { port: localPort })).isError).toBe(true);
    expect(json(await tool("close_tunnel", { id: tunnelId }))).toEqual({ closed: tunnelId });
    expect((await tool("open_http_tunnel", { port: 0 })).isError).toBe(true);
    expect([...called].sort()).toEqual(
      [
        "close_local_tunnel_process",
        "close_tunnel",
        "get_tunnel_request",
        "list_linked_machines",
        "list_local_tunnels",
        "list_tunnel_requests",
        "open_http_tunnel",
        "open_tcp_tunnel",
        "revoke_linked_machine",
        "tunnel_status",
        "whoami",
      ].sort(),
    );
    await tool("open_http_tunnel", { port: localPort, ttl: 60 });
    stream.close();
    await stream.done;
    // The session ended with its client: its tunnel closed.
    await waitFor(async () => ((await callControl(dir, "GET", "/tunnels")) as { mcp: unknown[] }).mcp.length === 0);
  });

  test("the machine commands answer without tokens", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    try {
      expect(await call("GET", "/status")).toMatchObject({ name: "mac", registered: false, trustedDevices: 1, trustSyncedAt: 5 });
      await call("GET", "/trust");
      await call("POST", "/trust", { dir: "/tmp/x", trusted: "true" });
      expect(await call("GET", "/apps")).toMatchObject({ chat: { status: "sign-in" }, localman: { status: "sign-in" } });
      expect(await call("POST", "/registration/retry")).toEqual({ retrying: true });
      expect(await call("POST", "/registration/retry", { signedInNow: true })).toEqual({ retrying: true });
      expect(await call("POST", "/registration/retry", { signedInNow: "yes" })).toMatchObject({ error: expect.any(String) });
      expect(await call("GET", "/local-forward")).toEqual({ enabled: true, available: false, blockedPorts: [] });
      expect(await call("POST", "/local-forward", { enabled: false })).toMatchObject({ enabled: false });
      expect(await call("POST", "/local-forward", { enabled: "no" })).toMatchObject({ error: expect.any(String) });
      expect(await call("POST", "/local-forward/blocked", { ports: [8080], blocked: true })).toMatchObject({ blockedPorts: [8080] });
      expect(await call("POST", "/local-forward/blocked", { ports: [70000], blocked: true })).toMatchObject({ error: expect.any(String) });
      expect(await call("GET", "/hanhtrinh-access")).toEqual({ level: "off" });
      expect(await call("POST", "/hanhtrinh-access", { level: "on" })).toEqual({ level: "on" });
      expect(await call("GET", "/hanhtrinh-access")).toEqual({ level: "on" });
      expect(await call("POST", "/hanhtrinh-access", { level: "all" })).toMatchObject({ error: expect.any(String) });
      expect(await call("POST", "/hanhtrinh-access", { level: "off" })).toEqual({ level: "off" });
      await call("POST", "/restart");
      expect(await call("POST", "/streams/alive", { id: "nope" })).toMatchObject({ error: "no such stream" });
      expect(await call("POST", "/nope")).toMatchObject({ error: "unknown command POST /nope" });
      await new Promise((r) => setTimeout(r, 300));
    } finally {
      exit.mockRestore();
    }
  });

  test("no answer of any command contained a secret or a JWT", () => {
    expect(answers.length).toBeGreaterThan(15);
    for (const text of answers) {
      expect(text).not.toContain(REFRESH);
      expect(text).not.toContain(ACCESS);
      expect(text).not.toContain(KEY);
      expect(text).not.toMatch(JWT_SHAPE);
    }
  });
});
