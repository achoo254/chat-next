// Stand-ins for the Architecture tests: Chat's Architecture list (the
// kb_arch_* tools as the reader, scout and decisions use them), Chat's chats
// (get_messages), and Jev answering with probabilities a test picks.
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { ArchCandidate, ArchCandidateIn, ArchDecision, ArchItemIn, ArchReading, ArchReport, ArchSource, TelegramChannel, TelegramPost } from "../../src/arch-intel/arch-remote.ts";
import { ArchNotReader } from "../../src/arch-intel/arch-remote.ts";

export class FakeArchServer {
	reader = true;
	keywords: string[] = [];
	sources: ArchSource[] = [];
	candidates: ArchCandidate[] = [];
	readonly reports: ArchReport[][] = [];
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
	reads = 0;

	async reading(): Promise<ArchReading> {
		this.reads++;
		if (!this.reader) return { reader: false, keywords: [], sources: [], candidates: [] };
		return { reader: true, keywords: [...this.keywords], sources: this.sources.map((s) => ({ ...s })), candidates: this.candidates.map((c) => ({ ...c })) };
	}

	async report(updates: readonly ArchReport[]): Promise<void> {
		if (!this.reader) throw new ArchNotReader();
		if (this.failReports) throw new Error("Chat is out of reach");
		this.reports.push([...updates]);
		for (const u of updates) {
			const s = this.sources.find((x) => x.id === u.id);
			if (!s) continue;
			if (u.cursor !== undefined) s.cursor = u.cursor;
			s.seen += u.seenAdd;
			s.kept += u.keptAdd;
			s.readState = u.readState;
		}
	}

	async addItems(items: readonly ArchItemIn[]): Promise<void> {
		if (this.failItems) throw new Error("Chat did not take the items");
		this.items.push([...items]);
	}

	async addCandidates(list: readonly ArchCandidateIn[]): Promise<void> {
		this.added.push([...list]);
	}

	async decide(id: number, decision: ArchDecision, p: number, reason: string): Promise<void> {
		this.decisions.push({ id, decision, p, reason });
	}

	async telegramSearch(query: string): Promise<TelegramChannel[]> {
		this.searches.push(query);
		return this.search.get(query) ?? [];
	}

	async telegramSimilar(username: string): Promise<TelegramChannel[]> {
		return this.similar.get(username) ?? [];
	}

	async telegramSample(username: string, limit: number): Promise<TelegramPost[]> {
		this.samples.push(username);
		return (this.posts.get(username) ?? []).slice(0, limit);
	}

	allItems(): ArchItemIn[] {
		return this.items.flat();
	}
}

export function telegramSource(id: number, chatId: number | undefined, over: Partial<ArchSource> = {}): ArchSource {
	return { id, kind: "telegram", ref: `channel${id}`, title: `Channel ${id}`, state: "active", chatId, cursor: undefined, hiddenFromAi: false, readState: undefined, trialSince: undefined, seen: 0, kept: 0, ownerDecided: false, ...over };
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
