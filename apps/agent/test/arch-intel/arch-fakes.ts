// Stand-ins for the Architecture tests: Chat's Architecture list (the
// kb_arch_* tools as the reader, scout and decisions use them), Chat's chats
// (get_messages), and Jev answering with probabilities a test picks.
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { ArchCandidate, ArchCandidateIn, ArchDecision, ArchItemIn, ArchKnown, ArchReading, ArchReport, ArchSource, TelegramChannel, TelegramPost } from "../../src/arch-intel/arch-remote.ts";
import { ArchNotReader } from "../../src/arch-intel/arch-remote.ts";

/** The server's rules for an item (server/internal/kb/arch_items.go): a broken one refuses the whole batch, naming it. */
function serverItemError(it: ArchItemIn): string | undefined {
	const runes = (v: string) => [...v].length;
	const key = it.itemKey.trim();
	if (runes(key) < 8 || runes(key) > 64) return "item_key must be 8 to 64 characters";
	if (!["pattern", "release", "case_study", "discussion"].includes(it.kind)) return "kind must be pattern, release, case_study or discussion";
	const title = it.title.trim();
	// The server cuts a longer title; the fake refuses it, so the machine is seen to cut it itself.
	if (title === "" || runes(title) > 200 || /\p{Cc}/u.test(title)) return "title must be 1 to 200 characters";
	const summary = it.summary.trim();
	if (runes(summary) < 1 || runes(summary) > 1500) return "summary must be 1 to 1500 characters";
	const url = it.primaryUrl.trim();
	if (url !== "") {
		let u: URL | undefined;
		try {
			u = new URL(url);
		} catch {
			u = undefined;
		}
		if (u === undefined || (u.protocol !== "https:" && u.protocol !== "http:") || u.hostname === "") return "primary_url must be an http or https URL";
	}
	if (it.score < 0 || it.score > 100) return "score must be 0 to 100";
	return undefined;
}

export class FakeArchServer {
	reader = true;
	keywords: string[] = [];
	sources: ArchSource[] = [];
	candidates: ArchCandidate[] = [];
	/** Sources listed in other states (rejected, dropped, put off): only their kind and ref. */
	known: ArchKnown[] = [];
	readonly reports: ArchReport[][] = [];
	/** The operation id of each report call, taken or not. */
	readonly reportOps: string[] = [];
	readonly itemOps: string[] = [];
	readonly items: ArchItemIn[][] = [];
	readonly added: ArchCandidateIn[][] = [];
	readonly decisions: { id: number; decision: ArchDecision; p: number; reason: string }[] = [];
	readonly searches: string[] = [];
	readonly samples: string[] = [];
	search = new Map<string, TelegramChannel[]>();
	similar = new Map<string, TelegramChannel[]>();
	posts = new Map<string, TelegramPost[]>();
	failItems = false;
	failReports = false;
	/** The report is applied but its answer is lost on the way back. */
	loseReportAnswers = false;
	/** Item keys the server refuses although they pass the machine's own check. */
	readonly refuseKeys = new Set<string>();
	/** Telegram calls (search, similar, sample) made. */
	telegramCalls = 0;
	reads = 0;
	private readonly done = new Set<string>();

	async reading(): Promise<ArchReading> {
		this.reads++;
		if (!this.reader) return { reader: false, keywords: [], sources: [], candidates: [], known: [] };
		const known = [...this.known, ...this.sources, ...this.candidates].map((s) => ({ kind: s.kind, ref: s.ref }));
		return { reader: true, keywords: [...this.keywords], sources: this.sources.map((s) => ({ ...s })), candidates: this.candidates.map((c) => ({ ...c })), known };
	}

	async report(updates: readonly ArchReport[], opId: string): Promise<void> {
		if (!this.reader) throw new ArchNotReader();
		this.reportOps.push(opId);
		if (this.failReports) throw new Error("Chat is out of reach");
		// The same operation id runs once, as on the server.
		if (this.done.has(opId)) return;
		this.done.add(opId);
		this.reports.push([...updates]);
		for (const u of updates) {
			const s = this.sources.find((x) => x.id === u.id);
			if (!s) continue;
			if (u.cursor !== undefined) s.cursor = u.cursor;
			s.seen += u.seenAdd;
			s.kept += u.keptAdd;
			s.readState = u.readState;
		}
		if (this.loseReportAnswers) throw new Error("the answer was lost");
	}

	async addItems(items: readonly ArchItemIn[], opId: string): Promise<void> {
		this.itemOps.push(opId);
		if (this.failItems) throw new Error("Chat did not take the items");
		if (items.length < 1 || items.length > 20) throw new Error("kb_invalid: send 1 to 20 items");
		for (const [i, it] of items.entries()) {
			const why = this.refuseKeys.has(it.itemKey) ? "source_id must name a source of this account" : serverItemError(it);
			if (why !== undefined) throw new Error(`kb_invalid: item ${i + 1}: kb: invalid: ${why}`);
		}
		if (this.done.has(opId)) return;
		this.done.add(opId);
		this.items.push([...items]);
	}

	async addCandidates(list: readonly ArchCandidateIn[]): Promise<void> {
		this.added.push([...list]);
	}

	async decide(id: number, decision: ArchDecision, p: number, reason: string): Promise<void> {
		this.decisions.push({ id, decision, p, reason });
	}

	async telegramSearch(query: string): Promise<TelegramChannel[]> {
		this.telegramCalls++;
		this.searches.push(query);
		return this.search.get(query) ?? [];
	}

	async telegramSimilar(username: string): Promise<TelegramChannel[]> {
		this.telegramCalls++;
		return this.similar.get(username) ?? [];
	}

	/** Channels whose sample fails as if Chat could not be reached. */
	readonly sampleFails = new Set<string>();

	async telegramSample(username: string, limit: number): Promise<TelegramPost[]> {
		this.telegramCalls++;
		this.samples.push(username);
		if (this.sampleFails.has(username)) throw new Error("the chat MCP server could not be reached: 502");
		return (this.posts.get(username) ?? []).slice(0, limit);
	}

	allItems(): ArchItemIn[] {
		return this.items.flat();
	}
}

export function telegramSource(id: number, chatId: number | undefined, over: Partial<ArchSource> = {}): ArchSource {
	return { id, kind: "telegram", ref: `channel${id}`, title: `Channel ${id}`, state: "active", chatId, cursor: undefined, hiddenFromAi: false, readState: undefined, error: undefined, trialSince: undefined, seen: 0, kept: 0, ownerDecided: false, ...over };
}

type Msg = { seq: number; text: string; forward?: string };

/** Chat's chats as get_messages reads them; `hidden` chats are refused as the server does. */
export class FakeChats {
	readonly chats = new Map<number, Msg[]>();
	readonly hidden = new Set<number>();
	readonly calls: Record<string, unknown>[] = [];

	call = async (_tool: string, args: Record<string, unknown>): Promise<CallToolResult> => {
		this.calls.push(args);
		const id = Number(args.chat_id);
		if (this.hidden.has(id)) return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code: "permission_denied", message: "chat_hidden_from_ai: the user hid this chat from AI" } }) }] };
		const all = this.chats.get(id) ?? [];
		const after = Number(args.offset_seq ?? 0);
		const picked = args.direction === "newer" ? all.filter((m) => m.seq > after).slice(0, Number(args.limit ?? 30)) : all.slice(-Number(args.limit ?? 1)).reverse();
		const messages = picked.map((m) => ({ seq: String(m.seq), from_id: "7", text: m.text, date: "1764000000", ...(m.forward ? { forward_from: { from_name: m.forward } } : {}) }));
		return { content: [{ type: "text", text: JSON.stringify({ messages }) }] };
	};

	put(chatId: number, ...msgs: Msg[]): void {
		this.chats.set(chatId, [...(this.chats.get(chatId) ?? []), ...msgs]);
	}
}

/** Jev's answer: `probs` in option order, or a failure status. */
export type JevPlan = { probs: number[]; confidence?: number } | { status: number };

/** A fetch that answers as Jev; `plan` picks each answer from the request body (the context holds the article). */
export function fakeJev(plan: (body: { question: string; context: string; options: string[] }) => JevPlan): { fetch: typeof fetch; bodies: string[] } {
	const bodies: string[] = [];
	const f: typeof fetch = async (_url, init) => {
		const raw = String(init?.body);
		bodies.push(raw);
		const req = JSON.parse(raw) as { state: { context: string }; questions: { q: { instructions: string; criteria: Record<string, string> } } };
		const p = plan({ question: req.questions.q.instructions, context: req.state.context, options: Object.values(req.questions.q.criteria) });
		if ("status" in p) return new Response("{}", { status: p.status });
		const probabilities = Object.fromEntries(p.probs.map((v, i) => [`o${i + 1}`, v]));
		const choice = `o${p.probs.indexOf(Math.max(...p.probs)) + 1}`;
		return new Response(JSON.stringify({ answers: { q: { choice, probabilities, confidence: p.confidence ?? 0.8 } } }), { status: 200, headers: { "content-type": "application/json" } });
	};
	return { fetch: f, bodies };
}

/** Jev's probabilities for the reader's five options (pattern, release, case_study, discussion, none). */
export const PATTERN = [0.8, 0.05, 0.05, 0.05, 0.05];
export const NONE = [0.05, 0.05, 0.05, 0.05, 0.8];
