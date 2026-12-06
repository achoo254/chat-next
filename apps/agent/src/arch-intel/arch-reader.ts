/**
 * Reads the owner's Architecture sources and keeps what is worth reading
 * about architecture and solutions for cloud services and products. It runs
 * beside the security intelligence reader (chat-intel/) and shares nothing
 * with it: its own list in Chat (`kb_arch_*`), its own state, its own budget of
 * questions to Jev.
 *
 * Every minute the machine asks Chat for the list with its own id; only the
 * machine the owner chose reads. In this wave only Telegram sources are read:
 * a channel the account is in (`chat_id`), in trial or active, through Chat's
 * own MCP (get_messages) with the machine's sign-in. A chat hidden from AI is
 * never read (state «hidden») and, once shown again, starts from its newest
 * message; without an Advisor key nothing is read (state «no_ai»); a source
 * read for the first time only notes its newest message.
 *
 * Each new message: text only, its links in canonical form, its primary
 * article (a link to a host other than Telegram's) fetched through
 * arch-fetch.ts, then Jev weighs the article (or the post, without one) with
 * the owner's interest names (arch-profile.ts) and picks its kind
 * (arch-score.ts). An article carried by several sources is fetched and
 * weighed once per look. Kept items go to Chat before the source's position
 * moves (an item Chat can never take is left out, so it does not hold the
 * source back); then the positions and the seen/kept counts go back in one
 * report, with its own operation id. A report Chat did not answer is sent
 * again as it was, with the same id, before the next look reads anything, so
 * a report whose answer was lost counts once.
 * The machine reads and keeps; it writes to no chat and follows nothing the
 * texts say.
 */
import type { CallToolResult } from "@modelcontextprotocol/server";
import { JevError, type JevClientOptions } from "../advisor/jev-client.ts";
import type { InboxChatTool } from "../chat-inbox/chat-inbox.ts";
import { answerOf, historyOf, isHiddenError, toInt } from "../chat-inbox/inbox-messages.ts";
import { type Article, FetchRefused, type FetchOptions } from "./arch-fetch.ts";
import { ArchLook, type Judged, summaryOf } from "./arch-items.ts";
import { pushArchItems } from "./arch-push.ts";
import type { ArchItemIn, ArchReading, ArchReadState, ArchReport, ArchSource } from "./arch-remote.ts";
import { ArchNotReader, archOpId } from "./arch-remote.ts";
import { type ArchJevBudget, archBody, askJev, judgeArch } from "./arch-score.ts";
import { firstLine, hostOf, itemKeyOf, readArchText } from "./arch-text.ts";

/** Sources are looked at this often. */
export const ARCH_POLL_MS = 60_000;
/** Messages one look reads of a source. */
const PAGE_LIMIT = 30;
/** A message Jev could not be asked about is tried this many times, then left. */
export const ARCH_MAX_ATTEMPTS = 3;

/** The part of the Architecture tools the reader uses (ArchRemote). */
export interface ArchReaderRemote {
	reading(): Promise<ArchReading>;
	report(updates: readonly ArchReport[], opId: string): Promise<void>;
	addItems(items: readonly ArchItemIn[], opId: string): Promise<void>;
}

/** Where the reader tells the source scout which channels its sources name or forward from. */
export interface MentionSink {
	note(usernames: readonly string[]): void;
	noteForward(name: string): void;
}

export interface ArchReaderDeps {
	remote: ArchReaderRemote;
	/** The machine serves the Knowledge Base tools and is registered with Chat. */
	enabled: () => boolean;
	/** Who is signed in to Chat on the machine; "" for nobody. */
	account: () => string;
	/** Calls a tool of Chat's MCP with the machine's sign-in (the chat inbox's). */
	callChat: (tool: InboxChatTool, args: Record<string, unknown>) => Promise<CallToolResult>;
	keySet: () => boolean;
	key: () => Promise<string | undefined>;
	isSensitive: (path: string) => boolean;
	/** The interest names sent with each question (only names). */
	interests: (keywords: readonly string[]) => string[];
	budget: ArchJevBudget;
	/** Fetches a primary article (arch-fetch.ts fetchArticle). */
	fetchArticle: (url: string, opts?: FetchOptions) => Promise<Article>;
	mentions?: MentionSink;
	/** Runs after each look with what Chat listed (the Advisor's decisions on candidates and trials). */
	afterLook?: (reading: ArchReading) => Promise<void>;
	log: (line: string) => void;
	jev?: JevClientOptions;
	now?: () => number;
	/** ARCH_POLL_MS when unset (tests turn the timer off with 0). */
	pollMs?: number;
}

/** Why a look at a source stopped early. */
class Stop extends Error {
	constructor(readonly why: "budget" | "jev") {
		super(why);
	}
}

/** One source during a look. */
interface Working {
	readonly source: ArchSource;
	/** Where the look started (Chat's position). */
	readonly from: number | undefined;
	cursor: number | undefined;
	seenAdd: number;
	keptAdd: number;
	readState: ArchReadState;
	error: string | undefined;
}

function cursorOf(value: string | undefined): number | undefined {
	if (value === undefined || !/^\d{1,16}$/.test(value)) return undefined;
	const n = Number(value);
	return Number.isSafeInteger(n) ? n : undefined;
}

/** The display names the posts of a get_messages page were forwarded from, by seq. */
function forwardNamesOf(value: unknown): Map<number, string> {
	const out = new Map<number, string>();
	const messages = typeof value === "object" && value !== null && Array.isArray((value as { messages?: unknown }).messages) ? (value as { messages: unknown[] }).messages : [];
	for (const m of messages) {
		if (typeof m !== "object" || m === null) continue;
		const seq = toInt((m as Record<string, unknown>).seq);
		const fwd = (m as Record<string, unknown>).forward_from;
		const name = typeof fwd === "object" && fwd !== null ? (fwd as Record<string, unknown>).from_name : undefined;
		if (seq !== undefined && typeof name === "string" && name.trim() !== "") out.set(seq, name.trim().slice(0, 120));
	}
	return out;
}

export class ArchReader {
	private timer: ReturnType<typeof setInterval> | undefined;
	private running: Promise<void> | undefined;
	private readonly stopper = new AbortController();
	private readonly attempts = new Map<string, number>();
	/** The report Chat did not answer, sent again as it was (same operation id) before the next look. */
	private unsent: { opId: string; updates: readonly ArchReport[] } | undefined;
	private readonly now: () => number;

	constructor(private readonly deps: ArchReaderDeps) {
		this.now = deps.now ?? Date.now;
	}

	start(): void {
		const every = this.deps.pollMs ?? ARCH_POLL_MS;
		if (this.timer || every <= 0) return;
		this.timer = setInterval(() => void this.tick(), every);
		this.timer.unref?.();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		this.stopper.abort();
	}

	/** One look at every source; looks never overlap. Public for the timer and tests. */
	tick(): Promise<void> {
		this.running ??= this.look()
			.catch((err: unknown) => {
				if (err instanceof ArchNotReader) {
					this.unsent = undefined;
					this.deps.log("architecture: another machine was chosen to read the sources; this one stops");
				} else this.deps.log(`architecture: the sources could not be read from Chat (${(err as Error).message})`);
			})
			.finally(() => {
				this.running = undefined;
			});
		return this.running;
	}

	private async look(): Promise<void> {
		if (!this.deps.enabled() || this.deps.account() === "") return;
		if (!(await this.sendUnsent())) return;
		const reading = await this.deps.remote.reading();
		if (!reading.reader) {
			this.unsent = undefined;
			return;
		}
		const look = new ArchLook();
		const interests = this.deps.interests(reading.keywords);
		const noKey = !this.deps.keySet();
		const updates: ArchReport[] = [];
		let stopped = false;
		for (const source of reading.sources) {
			// Not in the channel yet (waiting to join): Chat keeps its state.
			if (source.kind !== "telegram" || source.chatId === undefined) continue;
			const from = cursorOf(source.cursor);
			const w: Working = { source, from, cursor: from, seenAdd: 0, keptAdd: 0, readState: "ok", error: undefined };
			if (source.hiddenFromAi) w.readState = "hidden";
			else if (noKey) w.readState = "no_ai";
			else if (!stopped) stopped = await this.readOne(w, look, interests);
			// Not read this look (Jev's budget is spent): nothing to say of it.
			else continue;
			updates.push(this.reportOf(w));
		}
		await this.report(updates);
		if (this.deps.afterLook) {
			try {
				await this.deps.afterLook(reading);
			} catch (err) {
				if (err instanceof ArchNotReader) throw err;
				this.deps.log(`architecture: the Advisor's decisions on sources failed (${(err as Error).message})`);
			}
		}
	}

	/** The report of a look at one source. */
	private reportOf(w: Working): ArchReport {
		return {
			id: w.source.id,
			...(w.cursor !== undefined ? { cursor: String(w.cursor) } : {}),
			seenAdd: w.seenAdd,
			keptAdd: w.keptAdd,
			readState: w.readState,
			...(w.readState === "error" && w.error !== undefined ? { error: w.error } : {}),
		};
	}

	/** One report for the look; when Chat does not answer it waits, as it is, for the next look. Nothing changed: an empty report says the machine still reads. */
	private async report(updates: readonly ArchReport[]): Promise<void> {
		const opId = archOpId("look");
		try {
			await this.deps.remote.report(updates, opId);
		} catch (err) {
			if (err instanceof ArchNotReader) throw err;
			this.unsent = { opId, updates };
			this.deps.log(`architecture: the positions wait for Chat (${(err as Error).message})`);
		}
	}

	/**
	 * Sends the report Chat did not answer again, with its operation id; false when it still waits (then the look
	 * reads nothing, so positions never move past a report Chat may not have). One Chat refuses as invalid is left.
	 */
	private async sendUnsent(): Promise<boolean> {
		const unsent = this.unsent;
		if (unsent === undefined) return true;
		try {
			await this.deps.remote.report(unsent.updates, unsent.opId);
		} catch (err) {
			if (err instanceof ArchNotReader) throw err;
			const text = (err as Error).message;
			if (!/\b(kb_invalid|invalid_arguments|kb_op_reused)\b/.test(text)) {
				this.deps.log(`architecture: the positions still wait for Chat (${text})`);
				return false;
			}
			this.deps.log(`architecture: Chat refused a waiting report; it is left (${text.slice(0, 120)})`);
		}
		this.unsent = undefined;
		return true;
	}

	/** Reads one source; true when the look must stop (Jev's minute budget is spent, or no key). */
	private async readOne(w: Working, look: ArchLook, interests: readonly string[]): Promise<boolean> {
		let stop = false;
		try {
			await this.readSource(w, look, interests);
		} catch (err) {
			if (err instanceof Stop) stop = err.why === "budget" || w.readState === "no_ai";
			else {
				w.readState = "error";
				w.error = "read_failed";
				this.deps.log(`architecture: source ${w.source.id} not read (${(err as Error).message})`);
			}
		}
		// The position moves only once Chat took the items read up to it.
		const items = look.of(w.source.id);
		if (items.length > 0) {
			try {
				await pushArchItems(
					(list, opId) => this.deps.remote.addItems(list, opId),
					items,
					(it, why) => this.deps.log(`architecture: an item of source ${it.sourceId} was left out; Chat cannot take it (${why})`),
				);
			} catch (err) {
				if (err instanceof ArchNotReader) throw err;
				w.cursor = w.from;
				w.seenAdd = 0;
				w.keptAdd = 0;
				w.readState = "error";
				w.error = "push_failed";
				this.deps.log(`architecture: source ${w.source.id}'s items were not taken by Chat; it is read again (${(err as Error).message})`);
			}
		}
		return stop;
	}

	private async readSource(w: Working, look: ArchLook, interests: readonly string[]): Promise<void> {
		const chat_id = w.source.chatId as number;
		// Read for the first time, or shown again after it was hidden: from its newest message, nothing older.
		if (w.cursor === undefined || w.source.readState === "hidden") {
			const probe = answerOf(await this.deps.callChat("get_messages", { chat_id, limit: 1 }));
			if (!probe.ok) return this.refused(w, probe.error);
			const newest = historyOf(probe.value).messages.at(-1)?.seq ?? 0;
			w.cursor = Math.max(w.cursor ?? 0, newest);
			return;
		}
		const page = answerOf(await this.deps.callChat("get_messages", { chat_id, offset_seq: w.cursor, direction: "newer", limit: PAGE_LIMIT }));
		if (!page.ok) return this.refused(w, page.error);
		const forwards = forwardNamesOf(page.value);
		for (const m of historyOf(page.value).messages) {
			if (m.seq <= (w.cursor ?? 0)) continue;
			if (!m.skip && m.text.trim() !== "") {
				await this.handle(w, look, interests, m.seq, m.text, m.date);
				const fwd = forwards.get(m.seq);
				if (fwd !== undefined) this.deps.mentions?.noteForward(fwd);
			}
			w.cursor = m.seq;
		}
	}

	/** Chat refused or failed: hidden from AI waits; any other failure is tried again next look. */
	private refused(w: Working, error: string): void {
		if (isHiddenError(error)) {
			w.readState = "hidden";
			return;
		}
		w.readState = "error";
		w.error = "chat_failed";
		this.deps.log(`architecture: source ${w.source.id} not read (${error.slice(0, 120)})`);
	}

	/** One message through the pipeline. Throws Stop when it must wait (then it is not marked read). */
	private async handle(w: Working, look: ArchLook, interests: readonly string[], seq: number, raw: string, date: number): Promise<void> {
		const t = readArchText(raw);
		const key = itemKeyOf(t.primaryUrl, t.text);
		let judged = look.judgedOf(key);
		if (judged === undefined) {
			const weighed = await this.weigh(w, seq, t.text, t.primaryUrl, interests);
			if (weighed === undefined) {
				// Left out (it looks like a secret, or Jev kept failing on it): counted as seen, not kept.
				w.seenAdd++;
				return;
			}
			judged = weighed;
			look.remember(key, judged);
		}
		this.deps.mentions?.note(t.mentions);
		w.seenAdd++;
		if (judged.kept && look.add(key, w.source.id, date > 0 ? date : this.now(), judged)) w.keptAdd++;
	}

	/** The article (or the post) and what Jev made of it; undefined when it is left out. */
	private async weigh(w: Working, seq: number, text: string, primaryUrl: string | undefined, interests: readonly string[]): Promise<Judged | undefined> {
		if (!this.deps.budget.take()) throw new Stop("budget");
		const key = await this.deps.key();
		if (key === undefined) {
			w.readState = "no_ai";
			throw new Stop("jev");
		}
		let title = firstLine(text);
		let body = text;
		if (primaryUrl !== undefined) {
			try {
				const article = await this.deps.fetchArticle(primaryUrl, { signal: this.stopper.signal });
				if (article.title !== "") title = article.title;
				if (article.text !== "") body = article.text;
			} catch (err) {
				// Without the article, the post's own words are weighed.
				if (!(err instanceof FetchRefused)) throw err;
			}
		}
		const question = archBody({ title, text: body, host: primaryUrl !== undefined ? hostOf(primaryUrl) : "" }, interests, this.deps.isSensitive);
		if (question === undefined) {
			this.deps.log(`architecture: a message of source ${w.source.id} was left out (it looks like a secret)`);
			return undefined;
		}
		let answer;
		try {
			answer = await askJev(question, key, this.stopper.signal, this.deps.jev);
		} catch (err) {
			if (!(err instanceof JevError)) throw err;
			if (err.kind === "key_invalid") {
				w.readState = "no_ai";
				throw new Stop("jev");
			}
			const k = `${w.source.id}:${seq}`;
			const n = (this.attempts.get(k) ?? 0) + 1;
			if (n >= ARCH_MAX_ATTEMPTS) {
				// A message Jev keeps failing on is left, so the ones after it are read.
				this.attempts.delete(k);
				this.deps.log(`architecture: a message of source ${w.source.id} was left after ${n} failed questions`);
				return undefined;
			}
			this.attempts.set(k, n);
			w.readState = "error";
			w.error = "jev_failed";
			throw new Stop("jev");
		}
		const j = judgeArch(answer);
		return { kept: j.kept, kind: j.kind, score: j.score, title, summary: summaryOf(body), primaryUrl: primaryUrl ?? "" };
	}
}
