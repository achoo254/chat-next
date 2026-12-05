/**
 * Reads the chats the owner marked as intelligence sources and keeps what
 * matters. The list, how far each chat was read and which machine reads
 * live in Chat's Knowledge Base (ADR 0041): every minute the machine asks
 * for the list with its own id, and only the machine the owner chose reads.
 * It needs an Advisor key to weigh what it reads; without one it reads
 * nothing and every source says «no_ai». Each source is asked (get_messages,
 * with the machine's own sign-in to Chat) for messages newer than the last
 * one read; a source read for the first time starts from its newest message
 * and reads nothing older. Each source's position and state go back to Chat
 * as soon as it is read (one call per source that changed, never one per
 * message), so a machine chosen next reads on from there; a report Chat did
 * not take waits in an owner-only file (`chat-intel-pending.json`) and goes
 * first at the next look. A position never goes back. A chat hidden from AI is
 * never read: the list says so, Chat refuses it anyway, and the source waits
 * (state «hidden») and jumps to its newest message once shown. Text
 * only: a file's name never counts, only the words of a message or caption;
 * the owner's own messages are read too, because the owner shares a post
 * worth keeping by writing it into a chat of their own.
 *
 * A machine that kept its own list before (chat-intel.json) hands it over
 * once, when the account has no source yet, then renames the file.
 *
 * A message goes through, in this order: the owner's watchlist (local), a
 * leak check (a message that names the owner's own infrastructure or names and
 * talks of a leak or compromise is written to the flagged folder and goes no
 * further: not to Jev, not to the items), the question to Jev with the owner's
 * own names replaced, then the thresholds (intel-score.ts). The machine reads
 * and keeps; it writes to no chat and takes no action on what it finds.
 */
import type { CallToolResult } from "@modelcontextprotocol/server";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writePrivateFile } from "@tunelo/client";
import { JevError, type JevClientOptions } from "../advisor/jev-client.ts";
import type { InboxChatTool } from "../chat-inbox/chat-inbox.ts";
import { answerOf, historyOf, isHiddenError } from "../chat-inbox/inbox-messages.ts";
import type { IntelItems } from "./intel-items.ts";
import { ask, intelBody, judge } from "./intel-score.ts";
import { NotReader, type IntelImported, type IntelReading, type IntelSource, type IntelSourceUpdate, type IntelState, type LegacyIntelSource } from "./intel-sources.ts";
import { looksLikeLeak, pointsAtPrimarySource, readText } from "./intel-text.ts";
import { matchWatchlist, redactWatchlist, type Watchlist, type WatchKind } from "./intel-watchlist.ts";

/** Sources are looked at this often. */
export const INTEL_POLL_MS = 60_000;
/** Messages one look reads of a source. */
const PAGE_LIMIT = 30;
/** Questions to Jev in a minute at most; messages beyond it wait for the next look. */
export const INTEL_JEV_PER_MINUTE = 6;
/** A message Jev could not be asked about is tried this many times, then left. */
const MAX_ATTEMPTS = 3;
const MINUTE_MS = 60_000;

const OWN_KINDS: readonly WatchKind[] = ["domain", "ip", "brand", "product"];

/** Reports Chat did not take yet, in tunelo's data folder (owner-only). */
export const INTEL_PENDING_FILE = "chat-intel-pending.json";

/** The list in Chat (IntelSourcesClient). */
export interface IntelSourcesRemote {
	read(): Promise<IntelReading>;
	report(updates: readonly IntelSourceUpdate[]): Promise<void>;
	import(list: readonly LegacyIntelSource[], hasAi: boolean): Promise<IntelImported>;
}

/** The list the machine kept on its own before (LegacyIntelStore). */
export interface LegacyIntelList {
	load(): LegacyIntelSource[];
	retire(): void;
}

export interface IntelReaderDeps {
	/** tunelo's data folder, where reports Chat did not take wait. */
	dataDir: string;
	sources: IntelSourcesRemote;
	/** The former local list, handed over once; absent in tests that need none. */
	legacy?: LegacyIntelList;
	/** The machine serves the Knowledge Base tools and is registered with Chat. */
	enabled: () => boolean;
	items: IntelItems;
	watchlist: Watchlist;
	/** Calls a tool of Chat's MCP with the machine's sign-in (the chat inbox's). */
	callChat: (tool: InboxChatTool, args: Record<string, unknown>) => Promise<CallToolResult>;
	/** Who is signed in to Chat on the machine; "" for nobody. */
	account: () => string;
	/** An Advisor key is kept (cheap: no key is opened). */
	keySet: () => boolean;
	/** The key, opened only when a message is weighed. */
	key: () => Promise<string | undefined>;
	isSensitive: (path: string) => boolean;
	/** Where a message that looks like the owner's own data leaking is written; asked each time, so a changed setting applies at once. */
	flaggedDir: () => string;
	log: (line: string) => void;
	jev?: JevClientOptions;
	now?: () => number;
	/** INTEL_POLL_MS when unset (tests turn the timer off with 0). */
	pollMs?: number;
}

/** Why a look at a source stopped early. */
class Stop extends Error {
	constructor(readonly why: "budget" | "jev") {
		super(why);
	}
}

/** One source during a look: where it stands now, and whether that changed. */
interface Working {
	readonly source: IntelSource;
	seenSeq: number | null;
	state: IntelState;
	error: string | undefined;
}

export class IntelReader {
	private timer: ReturnType<typeof setInterval> | undefined;
	private running: Promise<void> | undefined;
	private readonly stopper = new AbortController();
	private readonly asked: number[] = [];
	private readonly attempts = new Map<string, number>();
	private readonly now: () => number;
	/** The former local list was handed over (or there was none): it is not looked at again. */
	private migrated = false;
	/** Messages written to the flagged folder since the service started. */
	flagged = 0;

	constructor(private readonly deps: IntelReaderDeps) {
		this.now = deps.now ?? Date.now;
	}

	start(): void {
		const every = this.deps.pollMs ?? INTEL_POLL_MS;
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
				if (err instanceof NotReader) this.deps.log("chat intel: another machine was chosen to read the sources; this one stops");
				else this.deps.log(`chat intel: the sources could not be read from Chat (${(err as Error).message})`);
			})
			.finally(() => {
				this.running = undefined;
			});
		return this.running;
	}

	private async look(): Promise<void> {
		if (!this.deps.enabled() || this.deps.account() === "") return;
		await this.migrate();
		let reported = await this.sendPending();
		const reading = await this.deps.sources.read();
		if (!reading.reader) return;
		// A report still waiting is newer than what Chat says.
		const waiting = new Map(this.loadPending().map((u) => [u.chatId, u] as const));
		const work: Working[] = reading.sources.map((source) => {
			const w = waiting.get(source.chatId);
			return { source, seenSeq: w?.seenSeq ?? source.seenSeq, state: w?.state ?? source.state, error: w?.error };
		});
		const noKey = !this.deps.keySet();
		for (const w of work) {
			let stop = false;
			if (noKey) w.state = "no_ai";
			else stop = await this.readOne(w);
			if (await this.report(w)) reported = true;
			if (stop) break;
		}
		// Nothing changed: one empty report tells Chat the machine is still reading.
		if (!reported) await this.deps.sources.report([]);
	}

	/** Reads one source; true when the look must stop (Jev's minute budget is spent). */
	private async readOne(w: Working): Promise<boolean> {
		try {
			await this.readSource(w);
		} catch (err) {
			if (err instanceof Stop) return err.why === "budget";
			w.state = "error";
			w.error = "read_failed";
			this.deps.log(`chat intel: chat ${w.source.chatId} not read (${(err as Error).message})`);
		}
		return false;
	}

	/** Sends what a look changed of one source; a report Chat does not take waits in the pending file. True when it went. */
	private async report(w: Working): Promise<boolean> {
		const s = w.source;
		if (w.seenSeq === s.seenSeq && w.state === s.state && w.error === undefined) return false;
		const update: IntelSourceUpdate = { chatId: s.chatId, seenSeq: w.seenSeq, state: w.state, ...(w.error !== undefined ? { error: w.error } : {}) };
		try {
			await this.deps.sources.report([update]);
			this.savePending(this.loadPending().filter((u) => u.chatId !== s.chatId));
			return true;
		} catch (err) {
			if (err instanceof NotReader) throw err;
			this.savePending([...this.loadPending().filter((u) => u.chatId !== s.chatId), update]);
			this.deps.log(`chat intel: chat ${s.chatId}'s position waits for Chat (${(err as Error).message})`);
			return false;
		}
	}

	/** Sends the reports a look before could not; true when some went. A machine chosen elsewhere drops them. */
	private async sendPending(): Promise<boolean> {
		const pending = this.loadPending();
		if (pending.length === 0) return false;
		try {
			await this.deps.sources.report(pending);
		} catch (err) {
			if (!(err instanceof NotReader)) return false;
			this.savePending([]);
			throw err;
		}
		this.savePending([]);
		return true;
	}

	private pendingFile(): string {
		return join(this.deps.dataDir, INTEL_PENDING_FILE);
	}

	/** The reports waiting; none when the file is missing or broken. */
	private loadPending(): IntelSourceUpdate[] {
		try {
			const raw = JSON.parse(readFileSync(this.pendingFile(), "utf8")) as unknown;
			const list = typeof raw === "object" && raw !== null && Array.isArray((raw as { updates?: unknown }).updates) ? (raw as { updates: unknown[] }).updates : [];
			return list.flatMap((u) => {
				if (typeof u !== "object" || u === null) return [];
				const { chatId, seenSeq, state, error } = u as Record<string, unknown>;
				if (typeof chatId !== "string" || !/^[1-9]\d{0,15}$/.test(chatId)) return [];
				if (state !== "ok" && state !== "hidden" && state !== "no_ai" && state !== "error") return [];
				const seq = typeof seenSeq === "number" && Number.isSafeInteger(seenSeq) && seenSeq >= 0 ? seenSeq : null;
				return [{ chatId, seenSeq: seq, state, ...(typeof error === "string" ? { error } : {}) }];
			});
		} catch {
			return [];
		}
	}

	private savePending(updates: readonly IntelSourceUpdate[]): void {
		try {
			if (updates.length === 0) {
				rmSync(this.pendingFile(), { force: true });
				return;
			}
			mkdirSync(this.deps.dataDir, { recursive: true, mode: 0o700 });
			writePrivateFile(this.pendingFile(), `${JSON.stringify({ version: 1, updates }, null, 2)}\n`);
		} catch (err) {
			this.deps.log(`chat intel: ${INTEL_PENDING_FILE} not written (${(err as Error).message})`);
		}
	}

	/** Hands the former local list over once; the file is renamed when Chat took it or already had a list. */
	private async migrate(): Promise<void> {
		const legacy = this.deps.legacy;
		if (this.migrated || !legacy) return;
		const list = legacy.load();
		if (list.length === 0) {
			this.migrated = true;
			return;
		}
		try {
			const done = await this.deps.sources.import(list, this.deps.keySet());
			legacy.retire();
			this.migrated = true;
			this.deps.log(
				done.already
					? "chat intel: the account already had sources in Chat; this machine's former list was set aside"
					: `chat intel: ${done.imported} sources moved to Chat (${done.skipped} left out)${done.readerSet ? ", and this machine reads them" : ""}`,
			);
		} catch (err) {
			// Tried again at the next look; the file stays where it is.
			this.deps.log(`chat intel: the former list was not handed over (${(err as Error).message})`);
		}
	}

	private async readSource(w: Working): Promise<void> {
		const { callChat } = this.deps;
		const id = w.source.chatId;
		if (w.source.hiddenFromAi) return this.hidden(w);
		const chat_id = Number(id);
		// Read for the first time, or shown again after it was hidden: from its newest message, nothing older.
		if (w.seenSeq === null || w.source.state === "hidden") {
			const probe = answerOf(await callChat("get_messages", { chat_id, limit: 1 }));
			if (!probe.ok) return this.refused(w, probe.error);
			const newest = historyOf(probe.value).messages.at(-1)?.seq ?? 0;
			w.seenSeq = Math.max(w.seenSeq ?? 0, newest);
			this.ok(w);
			return;
		}
		const page = answerOf(await callChat("get_messages", { chat_id, offset_seq: w.seenSeq, direction: "newer", limit: PAGE_LIMIT }));
		if (!page.ok) return this.refused(w, page.error);
		this.ok(w);
		for (const m of historyOf(page.value).messages) {
			if (m.seq <= (w.seenSeq ?? 0)) continue;
			if (!m.skip && m.text.trim() !== "") await this.handle(w, m.seq, m.text, m.date);
			w.seenSeq = m.seq;
		}
	}

	private ok(w: Working): void {
		w.state = "ok";
		w.error = undefined;
	}

	/** A chat hidden from AI waits; its position stays, and once shown it jumps to its newest message. */
	private hidden(w: Working): void {
		w.state = "hidden";
		w.error = undefined;
	}

	/** Chat refused or failed: hidden from AI waits; any other failure is tried again next look. */
	private refused(w: Working, error: string): void {
		if (isHiddenError(error)) return this.hidden(w);
		w.state = "error";
		w.error = "chat_failed";
		this.deps.log(`chat intel: chat ${w.source.chatId} not read (${error.slice(0, 120)})`);
	}

	/** One message through the pipeline. Throws Stop when it must wait (then it is not marked read). */
	private async handle(w: Working, seq: number, raw: string, date: number): Promise<void> {
		const chatId = w.source.chatId;
		const at = date > 0 ? date : this.now();
		const t = readText(raw);
		const terms = this.deps.watchlist.terms(this.now());
		const hits = matchWatchlist(raw, t.named, terms);
		const own = hits.some((h) => OWN_KINDS.includes(h.kind));
		if (own && looksLikeLeak(raw)) {
			this.flag(chatId, at, t.text);
			return;
		}
		const body = intelBody(redactWatchlist(t.text, terms), this.deps.isSensitive);
		if (body === undefined) {
			this.deps.log(`chat intel: a message of chat ${chatId} was left out (it looks like a secret)`);
			return;
		}
		const cutoff = this.now() - MINUTE_MS;
		while (this.asked.length > 0 && (this.asked[0] ?? 0) < cutoff) this.asked.shift();
		if (this.asked.length >= INTEL_JEV_PER_MINUTE) throw new Stop("budget");
		const key = await this.deps.key();
		if (key === undefined) {
			w.state = "no_ai";
			throw new Stop("jev");
		}
		this.asked.push(this.now());
		let answer;
		try {
			answer = await ask(body, key, this.stopper.signal, this.deps.jev);
		} catch (err) {
			if (!(err instanceof JevError)) throw err;
			if (err.kind === "key_invalid") {
				w.state = "no_ai";
				throw new Stop("jev");
			}
			const k = `${chatId}:${seq}`;
			const n = (this.attempts.get(k) ?? 0) + 1;
			if (n >= MAX_ATTEMPTS) {
				// A message Jev keeps failing on is left, so the ones after it are read.
				this.attempts.delete(k);
				this.deps.log(`chat intel: a message of chat ${chatId} was left after ${n} failed questions`);
				return;
			}
			this.attempts.set(k, n);
			w.state = "error";
			w.error = "jev_failed";
			throw new Stop("jev");
		}
		const j = judge(answer, hits);
		if (j.dropped) return;
		this.deps.items.add({ at, chatId, category: j.category, score: j.score, sourced: pointsAtPrimarySource(raw), text: t.text, cves: t.cves, entities: t.entities, linkHosts: t.linkHosts, touched: [...new Set(hits.map((h) => h.kind))] });
	}

	/** A message that looks like the owner's own data leaking: written to the flagged folder, owner-only, and nowhere else. */
	private flag(chatId: string, at: number, text: string): void {
		try {
			const dir = this.deps.flaggedDir();
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			writePrivateFile(join(dir, `flagged-${at}-${chatId}.txt`), `${new Date(at).toISOString()}\nchat ${chatId}\n\n${text}\n`);
			this.flagged++;
			this.deps.log("chat intel: a message that looks like a leak of the owner's own data was set aside, not weighed");
		} catch (err) {
			this.deps.log(`chat intel: a flagged message could not be written (${(err as Error).message}); it is dropped`);
		}
	}
}
