// Advisor's level of a document: confident is taken, unsure goes to the
// stricter of the two most likely, a level is lowered only on a confident
// answer, and anything that fails is confidential, marked to weigh again.
// What goes to Advisor is an abstract description through its outbound guard.
import { describe, expect, test } from "vitest";
import type { WeighBody } from "../../src/advisor/jev-client.ts";
import { CLASSIFY_OPTIONS, FALLBACK, type KbClassifierDeps, classifyNote, levelOf, stricter } from "../../src/kb/kb-classify.ts";

const names = { home: "/home/u", user: "u", host: "box" };

describe("levelOf", () => {
	test("a confident answer is taken as it is", () => {
		expect(levelOf({ probabilities: [0.85, 0.1, 0.05], confidence: 0.9 })).toEqual({
			level: "public",
			meta: { probabilities: { public: 0.85, normal: 0.1, confidential: 0.05 }, verdict: "confident" },
		});
	});

	test("an unsure answer takes the stricter of the two most likely levels", () => {
		expect(levelOf({ probabilities: [0.5, 0.4, 0.1], confidence: 0.9 }).level).toBe("normal");
		expect(levelOf({ probabilities: [0.1, 0.5, 0.4], confidence: 0.9 })).toMatchObject({ level: "confidential", meta: { verdict: "unsure" } });
		// A clear top with low self-confidence is still unsure.
		expect(levelOf({ probabilities: [0.9, 0.07, 0.03], confidence: 0.2 }).level).toBe("normal");
		// A tie for second place goes to the stricter level.
		expect(levelOf({ probabilities: [0.9, 0.05, 0.05], confidence: 0.2 }).level).toBe("confidential");
	});

	test("a level already set is lowered only on a confident answer; a fallback one does not count", () => {
		expect(levelOf({ probabilities: [0.5, 0.45, 0.05], confidence: 0.9 }, { level: "confidential", verdict: "unsure" }).level).toBe("confidential");
		expect(levelOf({ probabilities: [0.9, 0.05, 0.05], confidence: 0.9 }, { level: "confidential", verdict: "confident" }).level).toBe("public");
		expect(levelOf({ probabilities: [0.5, 0.45, 0.05], confidence: 0.9 }, { level: "confidential", verdict: "fallback" }).level).toBe("normal");
		// Raising needs no confidence.
		expect(levelOf({ probabilities: [0.05, 0.45, 0.5], confidence: 0.9 }, { level: "public", verdict: "confident" }).level).toBe("confidential");
	});

	test("no answer is confidential, to weigh again", () => {
		expect(levelOf(undefined)).toEqual(FALLBACK);
		expect(FALLBACK).toMatchObject({ level: "confidential", meta: { verdict: "fallback" } });
		expect(stricter("public", "normal")).toBe("normal");
	});
});

function deps(over: Partial<KbClassifierDeps> & { description?: string } = {}) {
	const asked: string[] = [];
	const weighed: WeighBody[] = [];
	const d: KbClassifierDeps = {
		ask: async () => async (prompt) => {
			asked.push(prompt);
			return JSON.stringify({ description: over.description ?? "A general technical how-to about a database connection pool." });
		},
		key: async () => "k".repeat(40),
		isSensitive: (p) => p.includes("/.ssh"),
		names,
		weigh: async (body) => {
			weighed.push(body);
			return { choice: 1, probabilities: [0.1, 0.8, 0.1], confidence: 0.9 };
		},
		...over,
	};
	return { d, asked, weighed };
}

describe("classifyNote", () => {
	test("Advisor weighs only the abstract description, never the document", async () => {
		const { d, asked, weighed } = deps();
		const c = await classifyNote(d, { title: "Pool Postgres", markdown: "Máy 10.1.2.3 dùng mật khẩu riêng" });
		expect(c.level).toBe("normal");
		expect(asked[0]).toContain("Máy 10.1.2.3");
		expect(weighed).toHaveLength(1);
		expect(weighed[0]?.kind).toBe("decision");
		expect(weighed[0]?.options).toEqual([...CLASSIFY_OPTIONS]);
		expect(weighed[0]?.context).toBe("A general technical how-to about a database connection pool.");
		expect(JSON.stringify(weighed[0])).not.toContain("10.1.2.3");
	});

	test("no key, no Claude, a refused description or a failed weighing is the fallback", async () => {
		expect(await classifyNote(deps({ key: async () => undefined }).d, { title: "t", markdown: "m" })).toEqual(FALLBACK);
		expect(await classifyNote(deps({ ask: async () => undefined }).d, { title: "t", markdown: "m" })).toEqual(FALLBACK);
		const guarded = deps({ description: "Notes about the keys in /home/u/.ssh/id_ed25519" });
		expect(await classifyNote(guarded.d, { title: "t", markdown: "m" })).toEqual(FALLBACK);
		expect(guarded.weighed).toEqual([]);
		const failing = deps({
			weigh: async () => {
				throw new Error("Advisor did not answer in time.");
			},
		});
		expect(await classifyNote(failing.d, { title: "t", markdown: "m" })).toEqual(FALLBACK);
		expect(await classifyNote(deps({ description: "" }).d, { title: "t", markdown: "m" })).toEqual(FALLBACK);
	});
});
