/**
 * Reads the chats the owner marked as intelligence sources and keeps what
 * matters. Every minute each source is asked (get_messages, with the
 * machine's own sign-in to Chat) for messages newer than the last one read; a
 * source read for the first time starts from its newest message and reads
 * nothing older. A chat hidden from AI is never read: Chat refuses it, the
 * source waits (state «hidden») and starts again from its newest message once
 * shown. Text only: a file's name never counts, only the words of a message or
 * caption; the owner's own messages are read too, because the owner shares a
 * post worth keeping by writing it into a chat of their own.
 *
 * A message goes through, in this order: the owner's watchlist (local), a
 * leak check (a message that names the owner's own infrastructure or names and
 * talks of a leak or compromise is written to the flagged folder and goes no
 * further: not to Jev, not to the items), the question to Jev with the owner's
 * own names replaced, then the thresholds (intel-score.ts). The machine reads
 * and keeps; it writes to no chat and takes no action on what it finds.
 */
import type { CallToolResult } from "@modelcontextprotocol/server";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { writePrivateFile } from "@tunelo/client";
import { JevError, type JevClientOptions } from "../advisor/jev-client.ts";
import type { InboxChatTool } from "../chat-inbox/chat-inbox.ts";
import { answerOf, historyOf, isHiddenError } from "../chat-inbox/inbox-messages.ts";
import type { IntelItems } from "./intel-items.ts";
import { ask, intelBody, judge } from "./intel-score.ts";
import type { IntelSources } from "./intel-sources.ts";
import type { IntelSource } from "./intel-store.ts";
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

export interface IntelReaderDeps {
	sources: IntelSources;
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
	/** Where a message that looks like the owner's own data leaking is written; the owner moves it to where their incident records live. */
	/** Where a flagged post goes; asked each time, so a changed setting applies at once. */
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

export class IntelReader {
	private timer: ReturnType<typeof setInterval> | undefined;
	private running: Promise<void> | undefined;
	private readonly stopper = new AbortController();
	private readonly asked: number[] = [];
	private readonly attempts = new Map<string, number>();
	private readonly now: () => number;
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
		this.running ??= this.look().finally(() => {
			this.running = undefined;
		});
		return this.running;
	}

	private async look(): Promise<void> {
		const { sources } = this.deps;
		const list = sources.entries();
		if (list.length === 0) return;
		const state = this.gate();
		if (state !== undefined) {
			for (const s of list) sources.setState(s.chatId, state);
			return;
		}
		for (const source of list) {
			try {
				await this.readSource(source);
			} catch (err) {
				if (err instanceof Stop) {
					if (err.why === "jev") continue;
					return;
				}
				sources.setState(source.chatId, "error");
				this.deps.log(`chat intel: chat ${source.chatId} not read (${(err as Error).message})`);
			}
		}
	}

	/** Why nothing can be read now, or undefined. */
	private gate(): "signed-out" | "no-key" | undefined {
		if (this.deps.account() === "") return "signed-out";
		if (!this.deps.keySet()) return "no-key";
		return undefined;
	}

	private async readSource(source: IntelSource): Promise<void> {
		const { sources, callChat } = this.deps;
		const id = source.chatId;
		const chat_id = Number(id);
		if (source.lastSeenSeq === null) {
			const probe = answerOf(await callChat("get_messages", { chat_id, limit: 1 }));
			if (!probe.ok) return this.refused(id, probe.error);
			sources.setSeen(id, historyOf(probe.value).messages.at(-1)?.seq ?? 0);
			sources.setState(id, "active");
			return;
		}
		const page = answerOf(await callChat("get_messages", { chat_id, offset_seq: source.lastSeenSeq, direction: "newer", limit: PAGE_LIMIT }));
		if (!page.ok) return this.refused(id, page.error);
		sources.setState(id, "active");
		for (const m of historyOf(page.value).messages) {
			if (m.seq <= (sources.entries().find((s) => s.chatId === id)?.lastSeenSeq ?? 0)) continue;
			if (!m.skip && m.text.trim() !== "") await this.handle(id, m.seq, m.text, m.date);
			sources.setSeen(id, m.seq);
		}
	}

	/** Chat refused or failed: a chat hidden from AI waits and starts again from its newest message; any other failure is tried again next look. */
	private refused(id: string, error: string): void {
		if (isHiddenError(error)) {
			this.deps.sources.setSeen(id, null);
			this.deps.sources.setState(id, "hidden");
			return;
		}
		this.deps.sources.setState(id, "error");
		this.deps.log(`chat intel: chat ${id} not read (${error.slice(0, 120)})`);
	}

	/** One message through the pipeline. Throws Stop when it must wait (then it is not marked read). */
	private async handle(chatId: string, seq: number, raw: string, date: number): Promise<void> {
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
			this.deps.sources.setState(chatId, "no-key");
			throw new Stop("jev");
		}
		this.asked.push(this.now());
		let answer;
		try {
			answer = await ask(body, key, this.stopper.signal, this.deps.jev);
		} catch (err) {
			if (!(err instanceof JevError)) throw err;
			if (err.kind === "key_invalid") {
				this.deps.sources.setState(chatId, "no-key");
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
			this.deps.sources.setState(chatId, "error");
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
