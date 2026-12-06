/**
 * Once a day the machine chosen to read the Architecture sources looks for new
 * Telegram channels worth reading, and hands the good ones to Chat as
 * candidates; the Advisor then decides on them (arch-trial.ts). Nothing here
 * joins a channel or writes anywhere but Chat's candidate list.
 *
 * Where candidates come from: Telegram's search for each of the owner's
 * keywords, channels Telegram calls similar to each active source, and
 * channels the sources keep naming (`@name`, t.me links) or forwarding from
 * (ArchMentions, fed by the reader; a forward carries only a display name, so
 * it is searched and taken only on an exact title match). Sources Chat already
 * has, in any state (rejected, dropped and put off ones too: Chat lists them
 * as known), are left out before anything is sampled.
 *
 * Chat allows 30 Telegram calls an hour; one run makes at most
 * ARCH_SCOUT_MAX_TELEGRAM_CALLS (searches, similar channels and samples
 * together, failed ones counted), and keeps ARCH_SCOUT_MAX_SAMPLED of them
 * for sampling: the search for new channels stops once its share is spent or
 * enough new channels were found.
 *
 * How a candidate is scored: up to ARCH_SAMPLE_POSTS of its posts are read
 * through Chat (kb_arch_telegram_sample, without joining) and each is weighed
 * by Jev with the reader's question (arch-score.ts). Then
 *   score = 100 × kept ratio × original ratio × profile match,
 * where a post is original when it is the channel's own writing rather than a
 * link with a line (arch-text.ts isOriginal), and profile match is
 * 0.5 + 0.5 × the share of posts naming one of the owner's interest names, so
 * a channel on topic but about other technologies is halved, not zeroed. The
 * reason is a short numeric summary written by this code, never by Jev. Only
 * candidates scoring ARCH_SCOUT_MIN_SCORE or more are sent (the server takes
 * at most 10 a day).
 *
 * Beyond Telegram (arch-scout-open.ts): sites, GitHub repositories, Bluesky
 * accounts and subreddits the kept items keep pointing at; each is sampled
 * through its own connector (at most ARCH_SAMPLE_POSTS posts, at most
 * ARCH_SCOUT_MAX_OPEN_SAMPLES candidates a run) and scored the same way.
 *
 * The scout's questions share the Architecture budget and leave
 * SCOUT_RESERVE of each minute's questions to the reader.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writePrivateFile } from "@tunelo/client";
import { JevError, type JevClientOptions } from "../advisor/jev-client.ts";
import type { ArchHttp } from "./arch-fetch.ts";
import { mentionsInterest } from "./arch-profile.ts";
import type { ArchCandidateIn, ArchReading, TelegramChannel, TelegramPost } from "./arch-remote.ts";
import { discoverOpen, hasOpenLeads, type OpenFound } from "./arch-scout-open.ts";
import type { ArchSeenRefs } from "./arch-seen-refs.ts";
import type { ConnectorSet } from "./connectors/connector-set.ts";
import { type ArchJevBudget, archBody, askJev, judgeArch } from "./arch-score.ts";
import { firstLine, isOriginal } from "./arch-text.ts";

export const ARCH_SCOUT_EVERY_MS = 24 * 60 * 60_000;
/** How soon a run whose samples mostly failed is tried again. */
export const ARCH_SCOUT_RETRY_MS = 60 * 60_000;
/** How often the scout checks whether a day has passed. */
const SCOUT_CHECK_MS = 60 * 60_000;
/** How soon after the service starts the scout first looks whether its day's run is due. */
const SCOUT_FIRST_LOOK_MS = 2 * 60_000;
export const ARCH_SAMPLE_POSTS = 20;
/** Fewer readable posts than this: the channel is not scored. */
export const ARCH_SAMPLE_MIN = 5;
/** Lowest score (0–100) a candidate is sent with. */
export const ARCH_SCOUT_MIN_SCORE = 30;
/** Most channels sampled in one run (each costs up to ARCH_SAMPLE_POSTS questions). */
export const ARCH_SCOUT_MAX_SAMPLED = 8;
/** Most Telegram calls of one run (Chat allows 30 an hour), sampling's share included. */
export const ARCH_SCOUT_MAX_TELEGRAM_CALLS = 25;
/** Questions of each minute left to the reader. */
export const SCOUT_RESERVE = 2;
/** A channel named or forwarded from this many times is a candidate. */
const MENTION_MIN = 2;
const MAX_KEYWORDS = 10;
const MAX_SIMILAR_OF = 10;
const MAX_ATTEMPTS = 3;
const WEEK_MS = 7 * 24 * 60 * 60_000;

/** When the scout last ran, in tunelo's data folder (owner-only). */
export const ARCH_SCOUT_FILE = "arch-scout.json";

/** The channels the sources named or forwarded from since the last run (the reader's MentionSink). */
export class ArchMentions {
	private readonly names = new Map<string, number>();
	private readonly forwards = new Map<string, number>();

	note(usernames: readonly string[]): void {
		for (const n of usernames) this.names.set(n, (this.names.get(n) ?? 0) + 1);
	}

	noteForward(name: string): void {
		this.forwards.set(name, (this.forwards.get(name) ?? 0) + 1);
	}

	/** Usernames and forward names seen at least `min` times, most seen first. */
	frequent(min = MENTION_MIN): { usernames: string[]; forwardNames: string[] } {
		const top = (m: Map<string, number>) =>
			[...m.entries()]
				.filter(([, n]) => n >= min)
				.sort((a, b) => b[1] - a[1])
				.map(([k]) => k);
		return { usernames: top(this.names), forwardNames: top(this.forwards) };
	}

	clear(): void {
		this.names.clear();
		this.forwards.clear();
	}
}

/** The part of the Architecture tools the scout uses (ArchRemote). */
export interface ArchScoutRemote {
	reading(): Promise<ArchReading>;
	addCandidates(list: readonly ArchCandidateIn[]): Promise<void>;
	telegramSearch(query: string): Promise<TelegramChannel[]>;
	telegramSimilar(username: string): Promise<TelegramChannel[]>;
	telegramSample(username: string, limit: number): Promise<TelegramPost[]>;
}

export interface ArchScoutDeps {
	dataDir: string;
	remote: ArchScoutRemote;
	enabled: () => boolean;
	account: () => string;
	keySet: () => boolean;
	key: () => Promise<string | undefined>;
	isSensitive: (path: string) => boolean;
	interests: (keywords: readonly string[]) => string[];
	budget: ArchJevBudget;
	mentions: ArchMentions;
	/** What kept items point at, the connectors to sample with, and the HTTP to find a site's feed; without them only Telegram is searched. */
	open?: { seenRefs: ArchSeenRefs; connectors: ConnectorSet; http: ArchHttp };
	log: (line: string) => void;
	jev?: JevClientOptions;
	now?: () => number;
	/** Waits `ms` (or until `signal` aborts); tests pass one that returns at once. */
	sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
	/** SCOUT_CHECK_MS when unset (tests turn the timer off with 0). */
	checkMs?: number;
}

/** A channel's sample, scored. */
export interface ScoredChannel {
	/** 0–100. */
	score: number;
	reason: string;
	posts: number;
}

/** One sample post, whatever its network. */
export interface SamplePost {
	/** Unix ms; 0 when unknown. */
	date: number;
	title?: string;
	text: string;
	original: boolean;
}

/** Why a run stopped scoring. */
class Halt extends Error {}

/** The Telegram calls one run may still make. */
class CallBudget {
	used = 0;
	constructor(private readonly max: number) {}

	/** Takes one call; false when none is left. */
	take(): boolean {
		if (this.used >= this.max) return false;
		this.used++;
		return true;
	}
}

const realSleep = (ms: number, signal: AbortSignal): Promise<void> =>
	new Promise((resolve) => {
		const t = setTimeout(resolve, ms);
		t.unref?.();
		signal.addEventListener(
			"abort",
			() => {
				clearTimeout(t);
				resolve();
			},
			{ once: true },
		);
	});

/** The numbers of a sample as a short reason, e.g. «kept 12/20, original 15/20, match 8/20, ~9 posts/week». */
export function sampleReason(n: number, kept: number, original: number, matched: number, perWeek: number | undefined): string {
	const freq = perWeek === undefined ? "" : `, ~${perWeek < 1 ? perWeek.toFixed(1) : Math.round(perWeek)} posts/week`;
	return `kept ${kept}/${n}, original ${original}/${n}, match ${matched}/${n}${freq}`;
}

/** The score of a sample, 0–100. */
export function channelScore(n: number, kept: number, original: number, matched: number): number {
	if (n <= 0) return 0;
	return Math.round(100 * (kept / n) * (original / n) * (0.5 + 0.5 * (matched / n)));
}

export class ArchScout {
	private timer: ReturnType<typeof setInterval> | undefined;
	private firstLook: ReturnType<typeof setTimeout> | undefined;
	private running: Promise<void> | undefined;
	private readonly stopper = new AbortController();
	private readonly now: () => number;
	private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;

	constructor(private readonly deps: ArchScoutDeps) {
		this.now = deps.now ?? Date.now;
		this.sleep = deps.sleep ?? realSleep;
	}

	start(): void {
		const every = this.deps.checkMs ?? SCOUT_CHECK_MS;
		if (this.timer || every <= 0) return;
		this.timer = setInterval(() => void this.tick(), every);
		this.timer.unref?.();
		// A look soon after the service starts, so restarts (updates) do not keep
		// pushing the day's run back by a whole check interval.
		this.firstLook = setTimeout(() => void this.tick(), Math.min(every, SCOUT_FIRST_LOOK_MS));
		this.firstLook.unref?.();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		if (this.firstLook) clearTimeout(this.firstLook);
		this.timer = undefined;
		this.firstLook = undefined;
		this.stopper.abort();
	}

	/** Runs when a day passed since the last run; runs never overlap. */
	tick(): Promise<void> {
		if (this.now() - this.lastRun() < ARCH_SCOUT_EVERY_MS) return Promise.resolve();
		this.running ??= this.run()
			.then(() => undefined)
			.catch((err: unknown) => this.deps.log(`architecture: the source scout failed (${(err as Error).message})`))
			.finally(() => {
				this.running = undefined;
			});
		return this.running;
	}

	/** One run; returns the candidates sent. Public for tests. */
	async run(): Promise<ArchCandidateIn[]> {
		if (!this.deps.enabled() || this.deps.account() === "" || !this.deps.keySet()) return [];
		const reading = await this.deps.remote.reading();
		if (!reading.reader) return [];
		const telegram = [...reading.known, ...reading.sources, ...reading.candidates].filter((s) => s.kind === "telegram");
		// Nothing to search from yet (no keyword, no source read, no channel named
		// in one): keep the day's run for when there is, instead of spending it on nothing.
		const named = this.deps.mentions.frequent();
		const nothingToSearch =
			reading.keywords.length === 0 &&
			!reading.sources.some((s) => s.kind === "telegram") &&
			named.usernames.length === 0 &&
			named.forwardNames.length === 0 &&
			(this.deps.open === undefined || !hasOpenLeads(this.deps.open.seenRefs));
		if (nothingToSearch) return [];
		this.saveLastRun();
		const known = new Set(telegram.map((s) => s.ref.toLowerCase()));
		const calls = new CallBudget(ARCH_SCOUT_MAX_TELEGRAM_CALLS);
		const found = await this.discover(reading, known, calls);
		const interests = this.deps.interests(reading.keywords);
		const out: ArchCandidateIn[] = [];
		const toSample = found.slice(0, ARCH_SCOUT_MAX_SAMPLED);
		let sampled = 0;
		let failed = 0;
		for (const ch of toSample) {
			if (!calls.take()) break;
			sampled++;
			let scored: ScoredChannel | undefined;
			try {
				scored = await this.score(ch.username, interests);
			} catch (err) {
				if (err instanceof Halt) break;
				this.deps.log(`architecture: a candidate could not be sampled (${(err as Error).message.slice(0, 120)})`);
				failed++;
				continue;
			}
			if (scored === undefined || scored.score < ARCH_SCOUT_MIN_SCORE) continue;
			out.push({ kind: "telegram", ref: ch.username, title: ch.title || ch.username, score: scored.score, sampleReason: scored.reason });
		}
		this.deps.mentions.clear();
		const open = await this.runOpen(reading, interests);
		out.push(...open.proposed);
		if (out.length > 0) await this.deps.remote.addCandidates(out);
		this.deps.log(`architecture: the source scout sampled ${sampled} channels in ${calls.used} Telegram calls and ${open.sampled} other sources, and proposed ${out.length}`);
		// Most samples failed (Chat unreachable, a deploy): the run did not judge
		// the channels, so it is tried again in an hour instead of tomorrow.
		if (sampled > 0 && failed * 2 > sampled) {
			this.saveLastRun(this.now() - ARCH_SCOUT_EVERY_MS + ARCH_SCOUT_RETRY_MS);
			this.deps.log("architecture: the source scout will try again within the hour");
		}
		return out;
	}

	/** Candidates of the open networks: found, sampled through their connector and scored. */
	private async runOpen(reading: ArchReading, interests: readonly string[]): Promise<{ proposed: ArchCandidateIn[]; sampled: number }> {
		const open = this.deps.open;
		if (open === undefined) return { proposed: [], sampled: 0 };
		const known = [...reading.known, ...reading.sources, ...reading.candidates].map((s) => ({ kind: s.kind, ref: s.ref }));
		const found = await discoverOpen({ ...open, log: this.deps.log }, known, this.stopper.signal);
		const proposed: ArchCandidateIn[] = [];
		let sampled = 0;
		for (const f of found) {
			const conn = open.connectors.get(f.kind);
			if (conn === undefined || conn.missingCredentials() || conn.limitedUntil() > 0) continue;
			sampled++;
			let scored: ScoredChannel | undefined;
			try {
				const res = await conn.poll({ ref: f.ref }, undefined, this.stopper.signal, { sample: true });
				const posts = res.posts.slice(0, ARCH_SAMPLE_POSTS).map((p) => ({ date: p.publishedAt, ...(p.title !== undefined ? { title: p.title } : {}), text: p.text, original: p.original }));
				scored = await this.scorePosts(posts, interests);
			} catch (err) {
				// The run stops before this one was judged: it (and the ones after it) keep their count for the next run.
				if (err instanceof Halt) break;
				this.deps.log(`architecture: a ${f.kind} candidate could not be sampled (${(err as Error).message.slice(0, 120)})`);
				this.forget(open.seenRefs, f);
				continue;
			}
			// Judged (proposed or not): its count starts again.
			this.forget(open.seenRefs, f);
			if (scored === undefined || scored.score < ARCH_SCOUT_MIN_SCORE) continue;
			proposed.push({ kind: f.kind, ref: f.ref, title: f.title, score: scored.score, sampleReason: scored.reason });
		}
		open.seenRefs.save();
		return { proposed, sampled };
	}

	private forget(seen: ArchSeenRefs, f: OpenFound): void {
		seen.forget(f.seen.kind, f.seen.ref);
	}

	/**
	 * New channels, in this order: named or forwarded by the sources, similar to an active source, found by keyword.
	 * Stops searching once ARCH_SCOUT_MAX_SAMPLED new ones were found or only sampling's share of `calls` is left.
	 */
	private async discover(reading: ArchReading, known: Set<string>, calls: CallBudget): Promise<TelegramChannel[]> {
		const out = new Map<string, TelegramChannel>();
		const add = (c: TelegramChannel) => {
			const k = c.username.toLowerCase();
			if (!known.has(k) && !out.has(k)) out.set(k, c);
		};
		const searchShare = ARCH_SCOUT_MAX_TELEGRAM_CALLS - ARCH_SCOUT_MAX_SAMPLED;
		const enough = () => out.size >= ARCH_SCOUT_MAX_SAMPLED || calls.used >= searchShare;
		const safely = async (what: string, f: () => Promise<TelegramChannel[]>): Promise<TelegramChannel[]> => {
			if (enough() || !calls.take()) return [];
			try {
				return await f();
			} catch (err) {
				this.deps.log(`architecture: ${what} failed (${(err as Error).message.slice(0, 120)})`);
				return [];
			}
		};
		const frequent = this.deps.mentions.frequent();
		for (const username of frequent.usernames) add({ username, title: "", participants: 0 });
		for (const name of frequent.forwardNames.slice(0, 5)) {
			const hits = await safely("a Telegram search", () => this.deps.remote.telegramSearch(name));
			const exact = hits.find((h) => h.title.trim().toLowerCase() === name.toLowerCase());
			if (exact) add(exact);
		}
		const active = reading.sources.filter((s) => s.kind === "telegram" && s.state === "active" && s.ref !== "").slice(0, MAX_SIMILAR_OF);
		for (const s of active) for (const c of await safely("similar channels", () => this.deps.remote.telegramSimilar(s.ref))) add(c);
		for (const kw of reading.keywords.slice(0, MAX_KEYWORDS)) for (const c of await safely("a Telegram search", () => this.deps.remote.telegramSearch(kw))) add(c);
		return [...out.values()];
	}

	/** Takes a question of the shared budget, leaving the reader its share; waits for one. */
	private async slot(): Promise<void> {
		while (!this.deps.budget.take(SCOUT_RESERVE)) {
			if (this.stopper.signal.aborted) throw new Halt();
			await this.sleep(Math.max(1_000, this.deps.budget.waitMs()), this.stopper.signal);
		}
	}

	/** Samples and scores one channel; undefined when too few posts could be read. Throws Halt when the run must stop. */
	async score(username: string, interests: readonly string[]): Promise<ScoredChannel | undefined> {
		const posts = await this.deps.remote.telegramSample(username, ARCH_SAMPLE_POSTS);
		return this.scorePosts(
			posts.map((p) => ({ date: p.date, text: p.text, original: isOriginal(p.text) })),
			interests,
		);
	}

	/** Scores a sample; undefined when too few posts could be read. Throws Halt when the run must stop. */
	async scorePosts(sample: readonly SamplePost[], interests: readonly string[]): Promise<ScoredChannel | undefined> {
		const posts = sample.filter((p) => p.text.trim() !== "").slice(0, ARCH_SAMPLE_POSTS);
		if (posts.length < ARCH_SAMPLE_MIN) return undefined;
		let n = 0;
		let kept = 0;
		let original = 0;
		let matched = 0;
		for (const post of posts) {
			const body = archBody({ title: post.title ?? firstLine(post.text), text: post.text, host: "" }, interests);
			if (body === undefined) continue;
			const judged = await this.weigh(body);
			if (judged === undefined) continue;
			n++;
			if (judged) kept++;
			if (post.original) original++;
			if (mentionsInterest(`${post.title ?? ""}\n${post.text}`, interests)) matched++;
		}
		if (n < ARCH_SAMPLE_MIN) return undefined;
		const dates = posts.map((p) => p.date).filter((d) => d > 0);
		const span = dates.length >= 2 ? Math.max(...dates) - Math.min(...dates) : 0;
		const perWeek = span > 0 ? (dates.length - 1) / (span / WEEK_MS) : undefined;
		return { score: channelScore(n, kept, original, matched), reason: sampleReason(n, kept, original, matched, perWeek), posts: n };
	}

	/** Whether Jev keeps a post; undefined when it could not say after MAX_ATTEMPTS tries. */
	private async weigh(body: Parameters<typeof askJev>[0]): Promise<boolean | undefined> {
		for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
			await this.slot();
			const key = await this.deps.key();
			if (key === undefined) throw new Halt();
			try {
				return judgeArch(await askJev(body, key, this.stopper.signal, this.deps.jev)).kept;
			} catch (err) {
				if (!(err instanceof JevError)) throw err;
				if (err.kind === "key_invalid" || err.kind === "interrupted") throw new Halt();
			}
		}
		return undefined;
	}

	private file(): string {
		return join(this.deps.dataDir, ARCH_SCOUT_FILE);
	}

	/** When the scout last ran (Unix ms); 0 when never or the file is broken. */
	lastRun(): number {
		try {
			const raw = JSON.parse(readFileSync(this.file(), "utf8")) as unknown;
			const at = typeof raw === "object" && raw !== null ? (raw as { lastRunAt?: unknown }).lastRunAt : undefined;
			return typeof at === "number" && Number.isFinite(at) ? at : 0;
		} catch {
			return 0;
		}
	}

	private saveLastRun(at: number = this.now()): void {
		try {
			mkdirSync(this.deps.dataDir, { recursive: true, mode: 0o700 });
			writePrivateFile(this.file(), `${JSON.stringify({ version: 1, lastRunAt: at })}\n`);
		} catch (err) {
			this.deps.log(`architecture: ${ARCH_SCOUT_FILE} not written (${(err as Error).message})`);
		}
	}
}
