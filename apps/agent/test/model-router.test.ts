// The assistant's routing: Jev picks the model tier of a chat session's
// message with the user's own Advisor key (a fake fetch here, never the real
// service); anything unsure, refused or failing keeps the session's model,
// and a model the user picked is never overridden.
import { afterEach, describe, expect, test } from "vitest";
import { CLAUDE_TIER_MODEL, routeTier } from "../src/core/model-router.ts";
import { fakeProvider } from "./fake-provider.ts";
import { makeCore } from "./harness.ts";

const KEY = "ts_live_0123456789abcdefABCDEF0123456789abcdef";
const never = () => false;

function answering(choice: string, p: number): { fetch: typeof fetch; bodies: string[] } {
  const bodies: string[] = [];
  const fn = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(String(init?.body ?? ""));
    const probabilities = { o1: 0, o2: 0, o3: 0, [choice]: p };
    return new Response(JSON.stringify({ answers: { q: { type: "choice", choice, probabilities, confidence: p } } }), { status: 200 });
  }) as typeof fetch;
  return { fetch: fn, bodies };
}

describe("routeTier", () => {
  test("maps Jev's sure pick to a tier and sends only the message's end", async () => {
    const jev = answering("o1", 0.8);
    const long = `${"ngữ cảnh ".repeat(200)}Mấy giờ rồi?`;
    expect(await routeTier(long, KEY, never, AbortSignal.timeout(1000), { fetch: jev.fetch })).toBe("light");
    expect(jev.bodies[0]).toContain("Mấy giờ rồi?");
    expect(jev.bodies[0]?.length).toBeLessThan(2500);
  });

  test("an unsure pick is standard; no key, a secret or a failure is no pick", async () => {
    expect(await routeTier("Lên kế hoạch di chuyển DB", KEY, never, AbortSignal.timeout(1000), { fetch: answering("o3", 0.4).fetch })).toBe("standard");
    expect(await routeTier("hi", undefined, never, AbortSignal.timeout(1000))).toBeUndefined();
    const jev = answering("o1", 0.9);
    expect(await routeTier(`dùng khoá ${KEY}`, KEY, never, AbortSignal.timeout(1000), { fetch: jev.fetch })).toBeUndefined();
    expect(jev.bodies).toEqual([]);
    const down = (async () => new Response("", { status: 503 })) as typeof fetch;
    expect(await routeTier("hi", KEY, never, AbortSignal.timeout(1000), { fetch: down })).toBeUndefined();
  });
});

const consent = { sensitive: false, projectSettings: false };
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

function setup(pick: string | undefined) {
  const provider = fakeProvider();
  const asked: string[] = [];
  const { core } = makeCore([provider], {
    more: {
      routeModel: async (_provider: string, text: string) => {
        asked.push(text);
        return pick;
      },
    },
  });
  stops.push(() => core.stop());
  return { core, asked };
}

describe("a chat session's routing", () => {
  test("switches the model Jev picks for a chat's session, and not for other sessions", async () => {
    const s = setup(CLAUDE_TIER_MODEL.light);
    const chat = await s.core.create({ provider: "fake", model: "", dir: "", text: "xin chào", consent, device: "phone", chat: { chatId: 7n, title: "Team", app: "" } });
    expect(s.core.list().find((t) => t.id === chat.id)?.model).toBe(CLAUDE_TIER_MODEL.light);
    expect(s.asked).toEqual(["xin chào"]);
    const plain = await s.core.create({ provider: "fake", model: "", dir: process.cwd(), text: "hello", consent, device: "phone" });
    expect(plain.model).not.toBe(CLAUDE_TIER_MODEL.light);
    expect(s.asked).toHaveLength(1);
  });

  test("leaves a model the user picked", async () => {
    const s = setup(CLAUDE_TIER_MODEL.strong);
    const chat = await s.core.create({ provider: "fake", model: "", dir: "", text: "", consent, device: "phone", chat: { chatId: 8n, title: "Team", app: "" } });
    await s.core.setModel(chat.id, "sonnet");
    await s.core.send(chat.id, "việc khó", "m1");
    expect(s.asked).toEqual([]);
  });
});
