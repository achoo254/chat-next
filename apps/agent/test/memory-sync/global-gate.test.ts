// The machine-wide review: the machine's AI proposes from the item and what
// is already shared, Jev decides from the AI's summary alone, and only a
// confident "share" lets the item go.
import { describe, expect, test } from "vitest";
import { type GateContext, proposalOf, reviewGlobal } from "../../src/memory-sync/global-gate.ts";

const ITEM = { kind: "rule" as const, title: "deps.md", text: "Hạn chế thêm thư viện mới; lý do ghi ở /Users/someone/secret-path." };
const CTX: GateContext = { rules: [{ name: "quality.md", body: "Reuse trước khi tạo mới." }], general: [], repos: [{ repo: "github.com/o/chat", title: "Dependency của Chat" }] };

/** A Jev that answers with these probabilities (option order: share, duplicate, repo_conflict) and keeps the bodies it got. */
function jevOf(probabilities: [number, number, number], confidence = 0.9) {
	const bodies: string[] = [];
	const fetch = (async (_url: string, init: { body: string }) => {
		bodies.push(init.body);
		const best = probabilities.indexOf(Math.max(...probabilities));
		const answer = { choice: `o${best + 1}`, probabilities: { o1: probabilities[0], o2: probabilities[1], o3: probabilities[2] }, confidence };
		return new Response(JSON.stringify({ answers: { q: answer } }), { status: 200 });
	}) as unknown as typeof globalThis.fetch;
	return { bodies, opts: { fetch } };
}

const aiSaying = (answer: string) => async () => ({ ask: async () => answer });
const PROPOSE_SHARE = '{"proposal":"share","summary":"Quy tắc yêu cầu cân nhắc trước khi thêm thư viện; chưa có mục chung nào nói vậy."}';

describe("the machine-wide review", () => {
	test("shares on Jev's confident share, and Jev never sees the item's text", async () => {
		const jev = jevOf([0.85, 0.1, 0.05]);
		expect(await reviewGlobal(ITEM, CTX, { ai: aiSaying(PROPOSE_SHARE), jevKey: async () => "k", jev: jev.opts })).toBe("share");
		expect(jev.bodies).toHaveLength(1);
		expect(jev.bodies[0]).toContain("chưa có mục chung nào");
		expect(jev.bodies[0]).not.toContain("secret-path");
		expect(jev.bodies[0]).not.toContain("github.com/o/chat");
	});

	test("keeps the item on Jev's confident no, and on an unsure answer", async () => {
		expect(await reviewGlobal(ITEM, CTX, { ai: aiSaying(PROPOSE_SHARE), jevKey: async () => "k", jev: jevOf([0.1, 0.1, 0.8]).opts })).toBe("repo_conflict");
		expect(await reviewGlobal(ITEM, CTX, { ai: aiSaying(PROPOSE_SHARE), jevKey: async () => "k", jev: jevOf([0.45, 0.4, 0.15]).opts })).toBe("unsure");
	});

	test("decides nothing without the AI, a Jev key or a readable proposal", async () => {
		const jev = jevOf([0.9, 0.05, 0.05]);
		expect(await reviewGlobal(ITEM, CTX, { ai: async () => undefined, jevKey: async () => "k", jev: jev.opts })).toBe("unavailable");
		expect(await reviewGlobal(ITEM, CTX, { ai: aiSaying(PROPOSE_SHARE), jevKey: async () => undefined, jev: jev.opts })).toBe("unavailable");
		expect(await reviewGlobal(ITEM, CTX, { ai: aiSaying("không biết"), jevKey: async () => "k", jev: jev.opts })).toBe("unavailable");
		expect(jev.bodies).toHaveLength(0);
	});

	test("reads the AI's proposal from its JSON only", () => {
		expect(proposalOf('```json\n{"proposal":"duplicate","summary":"Trùng quy tắc chung."}\n```')).toEqual({ proposal: "duplicate", summary: "Trùng quy tắc chung." });
		expect(proposalOf('{"proposal":"merge","summary":"x"}')).toBeUndefined();
		expect(proposalOf('{"proposal":"share","summary":""}')).toBeUndefined();
	});
});
