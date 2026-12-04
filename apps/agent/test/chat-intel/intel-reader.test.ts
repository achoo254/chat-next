// The intel reader end to end against a fake Chat and a fake Jev: the first
// look reads nothing old, new messages (the owner's own too) are weighed with
// the owner's names hidden, a chat hidden from AI waits, a message that looks
// like a leak of the owner's data goes to the flagged folder and nowhere else,
// and a failing Jev never loses a message.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { CHAT_INTEL_CONFIG_FILE, DEFAULT_FLAGGED_DIR, flaggedDirOf } from "../../src/chat-intel/intel-config.ts";
import { IntelItems } from "../../src/chat-intel/intel-items.ts";
import { INTEL_JEV_PER_MINUTE, IntelReader } from "../../src/chat-intel/intel-reader.ts";
import { IntelSources } from "../../src/chat-intel/intel-sources.ts";
import { IntelStore } from "../../src/chat-intel/intel-store.ts";
import { CHAT_INTEL_WATCHLIST_FILE, Watchlist } from "../../src/chat-intel/intel-watchlist.ts";

const CHAT = 5;
const ME = 1;

const ARTEX =
	"ARTEX: AI hacking framework có thể tự động hóa các cuộc tấn công mạng từ một chiếc smartphone. CrowdStrike cho biết nhóm Vapor Panda đã dùng ARTEX; Microsoft ghi nhận nhóm Storm-0940 xâm nhập qua ConnectWise Cloud Backup.";

type Msg = { seq: number; from_id: number; text: string };

function setup(options: { hidden?: boolean; key?: boolean; account?: string; jev?: "trend" | "direct" | "none" | "fail" } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "intel-reader-"));
	const chats = new Map<number, Msg[]>();
	const calls: Record<string, unknown>[] = [];
	const state = { hidden: options.hidden === true, jev: options.jev ?? "trend" };
	const jevBodies: string[] = [];
	const answer = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
	const callChat = async (_tool: string, args: Record<string, unknown>): Promise<CallToolResult> => {
		calls.push(args);
		if (state.hidden) return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code: "permission_denied", message: "chat_hidden_from_ai: the user hid this chat from AI" } }) }] };
		const all = chats.get(Number(args.chat_id)) ?? [];
		const after = Number(args.offset_seq ?? 0);
		const picked = args.direction === "newer" ? all.filter((m) => m.seq > after).slice(0, Number(args.limit ?? 30)) : all.slice(-Number(args.limit ?? 1)).reverse();
		return answer({ messages: picked.map((m) => ({ seq: String(m.seq), from_id: String(m.from_id), text: m.text, date: "1764000000" })) });
	};
	const fetchJev: typeof fetch = async (_url, init) => {
		const body = String(init?.body);
		jevBodies.push(body);
		if (state.jev === "fail") return new Response("{}", { status: 503 });
		const probs = state.jev === "trend" ? [0.05, 0.85, 0.1] : state.jev === "direct" ? [0.9, 0.05, 0.05] : [0.05, 0.05, 0.9];
		const choice = `o${probs.indexOf(Math.max(...probs)) + 1}`;
		return new Response(JSON.stringify({ answers: { q: { choice, probabilities: { o1: probs[0], o2: probs[1], o3: probs[2] }, confidence: 0.8 } } }), { status: 200, headers: { "content-type": "application/json" } });
	};
	const sources = new IntelSources(new IntelStore(dir));
	const items = new IntelItems(dir);
	const logs: string[] = [];
		const reader = new IntelReader({
		sources,
		items,
		watchlist: new Watchlist(dir),
		callChat,
		account: () => options.account ?? "https://auth.example alice",
		keySet: () => options.key !== false,
		key: async () => "key",
		isSensitive: () => false,
		flaggedDir: () => flaggedDirOf(dir),
		log: (l) => logs.push(l),
		jev: { fetch: fetchJev },
		pollMs: 0,
	});
	sources.set({ chatId: BigInt(CHAT), title: "CTI", app: "telegram" });
	const post = (text: string, from = ME) => {
		const list = chats.get(CHAT) ?? [];
		list.push({ seq: (list.at(-1)?.seq ?? 0) + 1, from_id: from, text });
		chats.set(CHAT, list);
	};
	return { dir, sources, items, reader, post, calls, jevBodies, logs, state, flaggedDir: join(dir, DEFAULT_FLAGGED_DIR) };
}

describe("the intel reader", () => {
	test("the first look reads nothing old; the owner's own shared post is then kept as unverified trend news for the digest", async () => {
		const t = setup();
		t.post("an old message before the source was turned on");
		await t.reader.tick();
		expect(t.jevBodies).toHaveLength(0);
		expect(t.items.list()).toHaveLength(0);
		t.post(ARTEX);
		await t.reader.tick();
		expect(t.jevBodies).toHaveLength(1);
		const [item] = t.items.list();
		expect(item).toMatchObject({ category: "trend", band: "digest", trust: "unverified", chatIds: [String(CHAT)] });
		for (const name of ["ARTEX", "Vapor Panda", "Storm-0940", "ConnectWise"]) expect(item?.entities).toContain(name);
		expect(t.sources.list()[0]?.state).toBe("active");
		// Nothing is read twice.
		await t.reader.tick();
		expect(t.jevBodies).toHaveLength(1);
	});

	test("what goes to Jev has the owner's names replaced, and a message that names them with a leak never goes", async () => {
		const t = setup({ jev: "direct" });
		writeFileSync(join(t.dir, CHAT_INTEL_WATCHLIST_FILE), JSON.stringify({ terms: [{ kind: "brand", value: "AcmeCloud" }, { kind: "domain", value: "example-host.test" }, { kind: "tech", value: "ConnectWise" }] }), { mode: 0o600 });
		await t.reader.tick();
		t.post("Lỗ hổng ConnectWise đang bị khai thác, AcmeCloud và máy chủ ở example-host.test nằm trong danh sách mục tiêu.");
		t.post("Cơ sở dữ liệu của AcmeCloud bị rò rỉ, đang được rao bán trên diễn đàn.");
		await t.reader.tick();
		expect(t.jevBodies).toHaveLength(1);
		const sent = t.jevBodies[0]?.toLowerCase() ?? "";
		expect(sent).not.toContain("acmecloud");
		expect(sent).not.toContain("example-host");
		expect(sent).toContain("connectwise");
		expect(t.items.list()).toHaveLength(1);
		expect(t.items.list()[0]).toMatchObject({ category: "own", touched: expect.arrayContaining(["brand", "domain", "tech"]) });
		const flagged = readdirSync(t.flaggedDir);
		expect(flagged).toHaveLength(1);
		expect(readFileSync(join(t.flaggedDir, flagged[0] ?? ""), "utf8")).toContain("rò rỉ");
		expect(statSync(join(t.flaggedDir, flagged[0] ?? "")).mode & 0o077).toBe(0);
		expect(t.items.list().some((i) => i.text.includes("rò rỉ"))).toBe(false);
		expect(t.logs.join("\n")).not.toMatch(/AcmeCloud|rò rỉ/);
		expect(t.reader.flagged).toBe(1);
	});

	test("a message Jev says does not matter leaves nothing behind", async () => {
		const t = setup({ jev: "none" });
		await t.reader.tick();
		t.post("Tuyển dụng lập trình viên, lương hấp dẫn");
		await t.reader.tick();
		expect(t.jevBodies).toHaveLength(1);
		expect(t.items.list()).toHaveLength(0);
	});

	test("a chat hidden from AI waits, and starts again from its newest message once shown", async () => {
		const t = setup();
		t.post("seen before");
		await t.reader.tick();
		t.state.hidden = true;
		await t.reader.tick();
		expect(t.sources.list()[0]?.state).toBe("hidden");
		expect(t.sources.entries()[0]?.lastSeenSeq).toBeNull();
		t.post("written while hidden");
		t.state.hidden = false;
		await t.reader.tick();
		// Shown again: noted its newest message, read nothing of what came while hidden.
		expect(t.jevBodies).toHaveLength(0);
		expect(t.sources.list()[0]?.state).toBe("active");
		t.post(ARTEX);
		await t.reader.tick();
		expect(t.jevBodies).toHaveLength(1);
	});

	test("without an Advisor key or a Chat sign-in nothing is read and the source says why", async () => {
		const noKey = setup({ key: false });
		await noKey.reader.tick();
		expect(noKey.calls).toHaveLength(0);
		expect(noKey.sources.list()[0]?.state).toBe("no-key");
		const signedOut = setup({ account: "" });
		await signedOut.reader.tick();
		expect(signedOut.calls).toHaveLength(0);
		expect(signedOut.sources.list()[0]?.state).toBe("signed-out");
	});

	test("a failing Jev loses no message: it is tried again, and left only after three failures", async () => {
		const t = setup({ jev: "fail" });
		await t.reader.tick();
		t.post(ARTEX);
		t.post("Một tin thứ hai về lỗ hổng trong phần mềm máy chủ thư điện tử");
		await t.reader.tick();
		expect(t.sources.list()[0]?.state).toBe("error");
		expect(t.sources.entries()[0]?.lastSeenSeq).toBe(0);
		await t.reader.tick();
		await t.reader.tick();
		// Three failed questions: the first message is left and the next is tried.
		expect(t.jevBodies.length).toBeGreaterThanOrEqual(4);
		t.state.jev = "trend";
		await t.reader.tick();
		expect(t.items.list().length).toBeGreaterThanOrEqual(1);
	});

	test("at most six questions to Jev a minute; the rest wait for the next look and are not lost", async () => {
		const t = setup();
		await t.reader.tick();
		for (let i = 0; i < INTEL_JEV_PER_MINUTE + 2; i++) t.post(`Tin số ${i}: một lỗ hổng khác nhau hoàn toàn trong sản phẩm ${String.fromCharCode(97 + i).repeat(6)} được khai thác ngoài thực tế`);
		await t.reader.tick();
		expect(t.jevBodies).toHaveLength(INTEL_JEV_PER_MINUTE);
		expect(t.sources.entries()[0]?.lastSeenSeq).toBe(INTEL_JEV_PER_MINUTE);
	});
});

describe("the flagged folder setting", () => {
	test("defaults to a folder in the data folder, and follows an absolute path in the machine config", () => {
		const dir = mkdtempSync(join(tmpdir(), "intel-config-"));
		expect(flaggedDirOf(dir)).toBe(join(dir, DEFAULT_FLAGGED_DIR));
		const elsewhere = mkdtempSync(join(tmpdir(), "intel-elsewhere-"));
		writeFileSync(join(dir, CHAT_INTEL_CONFIG_FILE), JSON.stringify({ flaggedDir: elsewhere }));
		expect(flaggedDirOf(dir)).toBe(elsewhere);
		writeFileSync(join(dir, CHAT_INTEL_CONFIG_FILE), JSON.stringify({ flaggedDir: "relative/path" }));
		expect(flaggedDirOf(dir)).toBe(join(dir, DEFAULT_FLAGGED_DIR));
		writeFileSync(join(dir, CHAT_INTEL_CONFIG_FILE), "{not json");
		expect(flaggedDirOf(dir)).toBe(join(dir, DEFAULT_FLAGGED_DIR));
	});
});
