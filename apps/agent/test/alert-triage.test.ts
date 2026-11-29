// Levels of the operators' alerts: with the machine's Advisor key, the
// waiting alerts are weighed by Jev (a fake fetch here, never the real
// service) and the levels sent back; without a key the server is never
// asked, and a machine the server refuses stops asking for a while.
import { afterEach, describe, expect, test, vi } from "vitest";
import { type AlertTriageDeps, TRIAGE_REFUSED_BACKOFF_MS, startAlertTriage, triageRound } from "../src/core/alert-triage.ts";
import { type AlertToTriage, MachineApiError } from "../src/machine-api.ts";

const KEY = "ts_live_0123456789abcdefABCDEF0123456789abcdef";
const ALERT: AlertToTriage = { id: 7, name: "AppSlow", severity: "warning", summary: "scribe chậm", host: "h1", app: "scribe", count: 2 };

function answering(choice: string, p: number): { fetch: typeof fetch; bodies: string[]; keys: string[] } {
  const bodies: string[] = [];
  const keys: string[] = [];
  const fn = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(String(init?.body ?? ""));
    keys.push(new Headers(init?.headers).get("authorization") ?? "");
    const probabilities = { o1: 0, o2: 0, o3: 0, [choice]: p };
    return new Response(JSON.stringify({ answers: { q: { type: "choice", choice, probabilities, confidence: p } } }), { status: 200 });
  }) as typeof fetch;
  return { fetch: fn, bodies, keys };
}

type Recorded = AlertTriageDeps & { sent: { id: number; level: string; probability: number }[]; listed: number };

function deps(over: Partial<AlertTriageDeps> = {}): Recorded {
  const d: Recorded = {
    sent: [],
    listed: 0,
    keySet: () => true,
    key: async () => KEY,
    isSensitive: () => false,
    list: async () => {
      d.listed++;
      return [ALERT];
    },
    submit: async (body) => {
      d.sent.push(body);
      return true;
    },
    log: () => undefined,
  };
  return Object.assign(d, over);
}

describe("triageRound", () => {
  test("sends Jev's level and probability, and only the alert's fields with the machine's key", async () => {
    const jev = answering("o3", 0.82);
    const d = deps({ jev: { fetch: jev.fetch } });
    expect(await triageRound(d, AbortSignal.timeout(1000))).toEqual({ refused: false });
    expect(d.sent).toEqual([{ id: 7, level: "minor", probability: 0.82 }]);
    expect(jev.keys).toEqual([`Bearer ${KEY}`]);
    const body = JSON.parse(jev.bodies[0] ?? "{}") as { state: { context: string } };
    expect(JSON.parse(body.state.context)).toEqual({ name: "AppSlow", severity: "warning", summary: "scribe chậm", host: "h1", app: "scribe", count: 2 });
    expect(jev.bodies[0]).not.toContain('"id"');
  });

  test("without a key the server is never asked", async () => {
    const d = deps({ keySet: () => false });
    await triageRound(d, AbortSignal.timeout(1000));
    expect(d.listed).toBe(0);
    expect(d.sent).toEqual([]);
  });

  test("an alert holding a secret, or Jev failing, sends no level (the label decides)", async () => {
    const jev = answering("o1", 0.9);
    const secretAlert = { ...ALERT, summary: `token ${KEY}` };
    const d = deps({ list: async () => [secretAlert], jev: { fetch: jev.fetch } });
    await triageRound(d, AbortSignal.timeout(1000));
    expect(jev.bodies).toEqual([]);
    expect(d.sent).toEqual([]);

    const down = (async () => new Response("", { status: 503 })) as typeof fetch;
    const d2 = deps({ jev: { fetch: down } });
    await triageRound(d2, AbortSignal.timeout(1000));
    expect(d2.sent).toEqual([]);
  });

  test("a server that refuses the machine is reported, other failures only logged", async () => {
    const notOperator = deps({
      list: async () => {
        throw new MachineApiError("permission_denied", "not_operator: only the owner of the operators' group levels its alerts");
      },
    });
    expect(await triageRound(notOperator, AbortSignal.timeout(1000))).toEqual({ refused: true });
    const old = deps({
      list: async () => {
        throw new MachineApiError("unimplemented", "unimplemented");
      },
    });
    expect(await triageRound(old, AbortSignal.timeout(1000))).toEqual({ refused: true });
    const lines: string[] = [];
    const flaky = deps({
      log: (l) => lines.push(l),
      list: async () => {
        throw new MachineApiError("unavailable", "down");
      },
    });
    expect(await triageRound(flaky, AbortSignal.timeout(1000))).toEqual({ refused: false });
    expect(lines[0]).toContain("could not be read");
  });
});

describe("startAlertTriage", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("polls with a key and backs off after a refusal", async () => {
    vi.useFakeTimers();
    let clock = 0;
    let calls = 0;
    const d = deps({
      now: () => clock,
      list: async () => {
        calls++;
        throw new MachineApiError("permission_denied", "not_operator: no");
      },
    });
    const stop = startAlertTriage(d, 1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toBe(1);
    clock += 60_000;
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toBe(1);
    clock += TRIAGE_REFUSED_BACKOFF_MS;
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toBe(2);
    stop();
    clock += TRIAGE_REFUSED_BACKOFF_MS;
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toBe(2);
  });
});
