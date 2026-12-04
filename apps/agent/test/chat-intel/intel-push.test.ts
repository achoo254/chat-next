import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IntelItems, type NewItem } from "../../src/chat-intel/intel-items.ts";
import { INTEL_PUSH_BATCH, IntelPusher } from "../../src/chat-intel/intel-push.ts";

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "intel-push-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const WORDS = Array.from({ length: 30 }, (_, n) => `${["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"].map((w, i) => `${w}${n * 7 + i}x`).join(" ")}`);

function news(n: number, over: Partial<NewItem> = {}): NewItem {
	return {
		at: Date.now() - 60_000 + n,
		chatId: "1",
		category: "own",
		score: 0.95,
		sourced: true,
		text: WORDS[n % WORDS.length] ?? "",
		cves: [`CVE-2026-${1000 + n}`],
		entities: [],
		linkHosts: [],
		touched: [],
		...over,
	};
}

function setup(enabled = true, status = 200) {
	const items = new IntelItems(dir);
	const calls: { auth: string; items: Record<string, unknown>[] }[] = [];
	const fetchImpl = (async (_url: string, init: RequestInit) => {
		const body = JSON.parse(String(init.body)) as { params: { arguments: { items: Record<string, unknown>[] } } };
		calls.push({ auth: String((init.headers as Record<string, string>).authorization), items: body.params.arguments.items });
		return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [] } }), { status });
	}) as unknown as typeof fetch;
	const logs: string[] = [];
	const pusher = new IntelPusher({ items, enabled: () => enabled, target: async () => ({ url: "https://hanhtrinh.example/mcp", token: "tok" }), fetch: fetchImpl, log: (l) => logs.push(l) });
	return { items, calls, pusher, logs };
}

describe("IntelPusher", () => {
	it("sends pending items in batches and marks them sent", async () => {
		const { items, calls, pusher } = setup();
		for (let n = 0; n < INTEL_PUSH_BATCH + 3; n++) items.add(news(n));
		expect(await pusher.push()).toBe(INTEL_PUSH_BATCH + 3);
		expect(calls.map((c) => c.items.length)).toEqual([INTEL_PUSH_BATCH, 3]);
		expect(calls[0]?.auth).toBe("Bearer tok");
		expect(items.pending()).toHaveLength(0);
		expect(await pusher.push()).toBe(0);
	});

	it("sends only the fields the server accepts, never ids of chats", async () => {
		const { items, calls, pusher } = setup();
		items.add(news(1, { chatId: "777" }));
		await pusher.push();
		const sent = calls[0]?.items[0] ?? {};
		expect(Object.keys(sent).sort()).toEqual(["category", "chatCount", "cves", "entities", "firstSeenAt", "key", "lastSeenAt", "linkHosts", "score", "text", "trust"]);
		expect(JSON.stringify(sent)).not.toContain("777");
	});

	it("sends an item again when another group carried it", async () => {
		const { items, calls, pusher } = setup();
		items.add(news(1));
		await pusher.push();
		items.add(news(1, { chatId: "2", at: Date.now() }));
		expect(items.pending()).toHaveLength(1);
		await pusher.push();
		expect(calls).toHaveLength(2);
		expect(calls[1]?.items[0]?.chatCount).toBe(2);
	});

	it("keeps items pending when the server refuses", async () => {
		const { items, pusher, logs } = setup(true, 403);
		items.add(news(1));
		expect(await pusher.push()).toBe(0);
		expect(items.pending()).toHaveLength(1);
		expect(logs.join()).toContain("403");
	});

	it("sends nothing unless the level is intel", async () => {
		const { items, calls, pusher } = setup(false);
		items.add(news(1));
		expect(await pusher.push()).toBe(0);
		expect(calls).toHaveLength(0);
	});
});
