// The intel reader end to end against a fake Chat (its messages and its
// Knowledge Base list of sources) and a fake Jev: only the machine chosen in
// Chat reads, and only with an Advisor key; the first look reads nothing old,
// new messages (the owner's own too) are weighed with the owner's names
// hidden, a chat hidden from AI waits, a message that looks like a leak of the
// owner's data goes to the flagged folder and nowhere else, a failing Jev
// never loses a message, the positions go back to Chat once per look, and a
// list kept on the machine before is handed over once.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { CHAT_INTEL_CONFIG_FILE, DEFAULT_FLAGGED_DIR, flaggedDirOf } from "../../src/chat-intel/intel-config.ts";
import { IntelItems } from "../../src/chat-intel/intel-items.ts";
import { INTEL_JEV_PER_MINUTE, INTEL_PENDING_FILE, IntelReader, type IntelReaderDeps } from "../../src/chat-intel/intel-reader.ts";
import { NotReader, type IntelReading, type IntelSourceUpdate, type IntelState, type LegacyIntelSource } from "../../src/chat-intel/intel-sources.ts";
import { CHAT_INTEL_FILE, LegacyIntelStore, MIGRATED_SUFFIX } from "../../src/chat-intel/intel-store.ts";
import { CHAT_INTEL_WATCHLIST_FILE, Watchlist } from "../../src/chat-intel/intel-watchlist.ts";

const CHAT = 5;
const ME = 1;

const ARTEX =
	"ARTEX: AI hacking framework có thể tự động hóa các cuộc tấn công mạng từ một chiếc smartphone. CrowdStrike cho biết nhóm Vapor Panda đã dùng ARTEX; Microsoft ghi nhận nhóm Storm-0940 xâm nhập qua ConnectWise Cloud Backup.";

type Msg = { seq: number; from_id: number; text: string };

/** Chat's list of sources for the account: the chosen machine, and each source's position and state. */
class FakeServer {
	reader = true;
	hiddenFromAi = false;
	readonly sources = new Map<string, { title: string; app: string; seenSeq: number | null; state: IntelState }>();
	readonly reports: IntelSourceUpdate[][] = [];
	readonly imports: LegacyIntelSource[][] = [];
	reads = 0;
	readerSetBy: boolean | undefined;
	/** Reports fail (Chat out of reach) while set. */
	failReports = false;

	async read(): Promise<IntelReading> {
		this.reads++;
		if (!this.reader) return { reader: false, sources: [] };
		return { reader: true, sources: [...this.sources].map(([chatId, s]) => ({ chatId, ...s, hiddenFromAi: this.hiddenFromAi })) };
	}

	async report(updates: readonly IntelSourceUpdate[]): Promise<void> {
		if (!this.reader) throw new NotReader();
		if (this.failReports) throw new Error("Chat is out of reach");
		this.reports.push([...updates]);
		for (const u of updates) {
			const s = this.sources.get(u.chatId);
			if (s) this.sources.set(u.chatId, { ...s, seenSeq: u.seenSeq, state: u.state });
		}
	}

	async import(list: readonly LegacyIntelSource[], hasAi: boolean) {
		this.imports.push([...list]);
		if (this.sources.size > 0) return { already: true, imported: 0, skipped: 0, readerSet: false };
		for (const s of list) this.sources.set(s.chatId, { title: s.title, app: s.app, seenSeq: s.seenSeq, state: "ok" });
		this.readerSetBy = hasAi;
		return { already: false, imported: list.length, skipped: 0, readerSet: hasAi };
	}

	seen(): number | null | undefined {
		return this.sources.get(String(CHAT))?.seenSeq;
	}

	state(): IntelState | undefined {
		return this.sources.get(String(CHAT))?.state;
	}
}

function setup(options: { hidden?: boolean; key?: boolean; account?: string; jev?: "trend" | "direct" | "none" | "fail"; legacy?: boolean; enabled?: boolean } = {}) {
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
	const server = new FakeServer();
	const items = new IntelItems(dir);
	const logs: string[] = [];
	const deps: IntelReaderDeps = {
		dataDir: dir,
		sources: server,
		...(options.legacy === true ? { legacy: new LegacyIntelStore(dir) } : {}),
		enabled: () => options.enabled !== false,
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
	};
	const reader = new IntelReader(deps);
	/** The service started again: a new reader on the same data folder. */
	const restart = () => new IntelReader(deps);
	if (options.legacy !== true) server.sources.set(String(CHAT), { title: "CTI", app: "telegram", seenSeq: null, state: "ok" });
	const post = (text: string, from = ME) => {
		const list = chats.get(CHAT) ?? [];
		list.push({ seq: (list.at(-1)?.seq ?? 0) + 1, from_id: from, text });
		chats.set(CHAT, list);
	};
	return { dir, server, items, reader, restart, post, calls, jevBodies, logs, state, flaggedDir: join(dir, DEFAULT_FLAGGED_DIR) };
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
		expect(t.server.state()).toBe("ok");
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

	test("a message Jev says does not matter is still kept, in the low band", async () => {
		const t = setup({ jev: "none" });
		await t.reader.tick();
		t.post("Tuyển dụng lập trình viên, lương hấp dẫn");
		await t.reader.tick();
		expect(t.jevBodies).toHaveLength(1);
		expect(t.items.list()).toMatchObject([{ band: "low", category: "trend" }]);
	});

	test("a chat hidden from AI waits, and starts again from its newest message once shown", async () => {
		const t = setup();
		t.post("seen before");
		await t.reader.tick();
		t.state.hidden = true;
		await t.reader.tick();
		expect(t.server.state()).toBe("hidden");
		// The position never goes back: shown again, the source jumps to its newest message instead.
		expect(t.server.seen()).toBe(1);
		t.post("written while hidden");
		t.state.hidden = false;
		await t.reader.tick();
		// Shown again: noted its newest message, read nothing of what came while hidden.
		expect(t.jevBodies).toHaveLength(0);
		expect(t.server.state()).toBe("ok");
		t.post(ARTEX);
		await t.reader.tick();
		expect(t.jevBodies).toHaveLength(1);
	});

	test("without an Advisor key nothing is read and every source says no_ai in Chat; signed out, Chat is not even asked", async () => {
		const noKey = setup({ key: false });
		await noKey.reader.tick();
		expect(noKey.calls).toHaveLength(0);
		expect(noKey.server.state()).toBe("no_ai");
		expect(noKey.server.reports).toHaveLength(1);
		const signedOut = setup({ account: "" });
		await signedOut.reader.tick();
		expect(signedOut.calls).toHaveLength(0);
		expect(signedOut.server.reads).toBe(0);
		const off = setup({ enabled: false });
		await off.reader.tick();
		expect(off.server.reads).toBe(0);
	});

	test("only the machine chosen in Chat reads; one chosen elsewhere meanwhile stops without an error", async () => {
		const t = setup();
		t.server.reader = false;
		t.post(ARTEX);
		await t.reader.tick();
		expect(t.calls).toHaveLength(0);
		expect(t.server.reports).toHaveLength(0);
		t.server.reader = true;
		await t.reader.tick();
		expect(t.calls).toHaveLength(1);
		// Chosen elsewhere between the read and the report: the look ends, the log says why.
		const read = t.server.read.bind(t.server);
		t.server.read = async () => {
			const r = await read();
			t.server.reader = false;
			return r;
		};
		await t.reader.tick();
		expect(t.logs.join("\n")).toContain("another machine was chosen");
	});

	test("the positions go up to Chat once per look, carrying the page read, so the next machine reads on from there", async () => {
		const t = setup();
		t.post("seen before");
		await t.reader.tick();
		expect(t.server.reports).toEqual([[{ chatId: String(CHAT), seenSeq: 1, state: "ok" }]]);
		t.post(ARTEX);
		t.post("Tuyển dụng lập trình viên, lương hấp dẫn");
		await t.reader.tick();
		expect(t.server.reports).toHaveLength(2);
		expect(t.server.reports[1]).toEqual([{ chatId: String(CHAT), seenSeq: 3, state: "ok" }]);
		expect(t.jevBodies).toHaveLength(2);
	});

	test("a chat Chat says is hidden from AI is not asked for at all", async () => {
		const t = setup();
		t.server.hiddenFromAi = true;
		await t.reader.tick();
		expect(t.calls).toHaveLength(0);
		expect(t.server.state()).toBe("hidden");
		expect(t.server.seen()).toBeNull();
	});

	test("each source goes up to Chat as soon as it is read, one call per source that changed", async () => {
		const t = setup();
		t.server.sources.set("6", { title: "Khác", app: "telegram", seenSeq: null, state: "ok" });
		await t.reader.tick();
		expect(t.server.reports).toEqual([[{ chatId: String(CHAT), seenSeq: 0, state: "ok" }], [{ chatId: "6", seenSeq: 0, state: "ok" }]]);
		// Nothing changed: one empty report says the machine is alive.
		await t.reader.tick();
		expect(t.server.reports.at(-1)).toEqual([]);
		expect(t.server.reports).toHaveLength(3);
	});

	test("a report Chat did not take waits in an owner-only file and goes first at the next look, even after a restart", async () => {
		const t = setup();
		t.post("seen before");
		await t.reader.tick();
		t.post(ARTEX);
		t.server.failReports = true;
		await t.reader.tick();
		expect(t.jevBodies).toHaveLength(1);
		const pending = join(t.dir, INTEL_PENDING_FILE);
		expect(JSON.parse(readFileSync(pending, "utf8")).updates).toEqual([{ chatId: String(CHAT), seenSeq: 2, state: "ok" }]);
		t.server.failReports = false;
		const again = t.restart();
		await again.tick();
		expect(t.server.seen()).toBe(2);
		// The message is not read twice.
		expect(t.jevBodies).toHaveLength(1);
		expect(existsSync(pending)).toBe(false);
	});

	test("a list kept on the machine before is handed over once, with its positions, and the file is renamed", async () => {
		const t = setup({ legacy: true });
		writeFileSync(join(t.dir, CHAT_INTEL_FILE), JSON.stringify({ version: 1, sources: [{ chatId: String(CHAT), title: "CTI", app: "telegram", lastSeenSeq: 0 }] }));
		t.post(ARTEX);
		await t.reader.tick();
		expect(t.server.imports).toEqual([[{ chatId: String(CHAT), title: "CTI", app: "telegram", seenSeq: 0 }]]);
		expect(t.server.readerSetBy).toBe(true);
		expect(existsSync(join(t.dir, CHAT_INTEL_FILE))).toBe(false);
		expect(existsSync(join(t.dir, `${CHAT_INTEL_FILE}${MIGRATED_SUFFIX}`))).toBe(true);
		// Read on from where the machine stopped: the message after it is weighed.
		expect(t.jevBodies).toHaveLength(1);
		await t.reader.tick();
		expect(t.server.imports).toHaveLength(1);
	});

	test("a list kept before is set aside when the account already has sources in Chat", async () => {
		const t = setup({ legacy: true });
		t.server.sources.set("77", { title: "Khác", app: "telegram", seenSeq: 5, state: "ok" });
		writeFileSync(join(t.dir, CHAT_INTEL_FILE), JSON.stringify({ sources: [{ chatId: String(CHAT), title: "CTI" }] }));
		await t.reader.tick();
		expect(t.server.sources.has(String(CHAT))).toBe(false);
		expect(existsSync(join(t.dir, `${CHAT_INTEL_FILE}${MIGRATED_SUFFIX}`))).toBe(true);
	});

	test("a failing Jev loses no message: it is tried again, and left only after three failures", async () => {
		const t = setup({ jev: "fail" });
		await t.reader.tick();
		t.post(ARTEX);
		t.post("Một tin thứ hai về lỗ hổng trong phần mềm máy chủ thư điện tử");
		await t.reader.tick();
		expect(t.server.state()).toBe("error");
		expect(t.server.seen()).toBe(0);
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
		expect(t.server.seen()).toBe(INTEL_JEV_PER_MINUTE);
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
