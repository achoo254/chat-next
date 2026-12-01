import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({ outcomes: [] as Array<"ok" | Error>, connects: 0, disconnected: false }));

vi.mock("@tunelo/client", async (importOriginal) => {
  const real = await importOriginal<typeof import("@tunelo/client")>();
  const { EventEmitter } = await import("node:events");
  class FakeTunnelClient extends EventEmitter {
    async connect(): Promise<unknown> {
      fake.connects++;
      const next = fake.outcomes.shift() ?? "ok";
      if (next instanceof Error) throw next;
      const result = { success: true, url: "https://m-1.tunnel.example", features: [] };
      this.emit("connected", result);
      return result;
    }
    disconnect(): void {
      fake.disconnected = true;
    }
  }
  return { ...real, TunnelClient: FakeTunnelClient };
});

vi.mock("../src/identity/credentials.ts", () => ({ accountKeyFor: () => async () => "token" }));

const { TunnelAuthError } = await import("@tunelo/client");
const { openTunnel, FIRST_CONNECT_RETRY } = await import("../src/tunnel.ts");

function open() {
  const seen = { urls: [] as string[], fatal: [] as string[], logs: [] as string[] };
  const close = openTunnel(
    { dir: "/tmp/none", localPort: 1, deviceId: "d1" },
    {
      onUrl: (url) => seen.urls.push(url),
      onFatal: (code) => seen.fatal.push(code),
      log: (line) => seen.logs.push(line),
    },
  );
  return { seen, close };
}

describe("the first connect of the machine tunnel", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    fake.outcomes = [];
    fake.connects = 0;
    fake.disconnected = false;
  });
  afterEach(() => vi.useRealTimers());

  it("tries again after the relay could not verify the token right now", async () => {
    const busy = new TunnelAuthError("Could not verify the token right now, try again", "TUNELO_AUTH_001");
    fake.outcomes = [busy, busy];
    const { seen } = open();
    await vi.advanceTimersByTimeAsync(FIRST_CONNECT_RETRY.baseMs * 4);
    expect(fake.connects).toBe(3);
    expect(seen.urls).toEqual(["wss://m-1.tunnel.example/"]);
    expect(seen.fatal).toEqual([]);
    // One line for the failure while it lasts, not one per attempt.
    expect(seen.logs.filter((l) => l.includes("TUNELO_AUTH_001"))).toHaveLength(1);
  });

  it("tries again after a network error", async () => {
    fake.outcomes = [new Error("connect ECONNREFUSED")];
    const { seen } = open();
    await vi.advanceTimersByTimeAsync(FIRST_CONNECT_RETRY.baseMs);
    expect(seen.urls).toHaveLength(1);
  });

  it("stops on a refusal that retrying cannot turn around", async () => {
    fake.outcomes = [new TunnelAuthError("held", "TUNELO_TUNNEL_004")];
    const { seen } = open();
    await vi.advanceTimersByTimeAsync(FIRST_CONNECT_RETRY.maxMs * 2);
    expect(fake.connects).toBe(1);
    expect(seen.fatal).toEqual(["TUNELO_TUNNEL_004"]);
  });

  it("does not try again once closed", async () => {
    fake.outcomes = [new TunnelAuthError("busy", "TUNELO_AUTH_001")];
    const { close } = open();
    await vi.advanceTimersByTimeAsync(0);
    close();
    await vi.advanceTimersByTimeAsync(FIRST_CONNECT_RETRY.maxMs * 2);
    expect(fake.connects).toBe(1);
    expect(fake.disconnected).toBe(true);
  });
});
