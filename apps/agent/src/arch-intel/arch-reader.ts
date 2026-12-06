/**
 * Reads the owner's Architecture sources and keeps what is worth reading
 * about architecture and solutions for cloud services and products. It runs
 * beside the security intelligence reader (chat-intel/) and shares nothing
 * with it: its own list in Chat (`kb_arch_*`), its own state, its own budget of
 * questions to Jev.
 *
 * Every minute the machine asks Chat for the list with its own id; only the
 * machine the owner chose reads. Sources in trial or active are read:
 * - Telegram: a channel the account is in (`chat_id`), through Chat's own MCP
 *   (get_messages) with the machine's sign-in, every look. A chat hidden from
 *   AI is never read (state «hidden») and, once shown again, starts from its
 *   newest message.
 * - RSS/Atom, Hacker News, GitHub releases, Bluesky, Reddit: through their
 *   connector (connectors/), each source at most every 30 or 15 minutes, one
 *   after the other and at most ARCH_CONNECTOR_POLLS_PER_LOOK a look; posts
 *   pass the cheap filter of arch-connector-poll.ts before Jev. Bluesky needs
 *   the owner's app password on this machine: without it the source says
 *   «no_credentials» and nothing is asked.
 * Without an Advisor key nothing is read (state «no_ai»); a source read for
 * the first time only notes its newest message.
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
import { ARCH_CONNECTOR_POLLS_PER_LOOK, ARCH_FEED_MAX_PER_POLL, ARCH_TELEGRAM_JEV_RESERVE, capsPerPoll, ConnectorPolls, passesPrefilter, revisits, type SourceMemory } from "./arch-connector-poll.ts";
import { type Article, FetchRefused, type FetchOptions, resolveShortLink } from "./arch-fetch.ts";
import { ArchLook, type Judged, summaryOf } from "./arch-items.ts";
import { pushArchItems } from "./arch-push.ts";
import type { ArchItemIn, ArchReading, ArchReadState, ArchReport, ArchSource } from "./arch-remote.ts";
import { ArchNotReader, archOpId } from "./arch-remote.ts";
import { type ArchJevBudget, archBody, askJev, judgeArch } from "./arch-score.ts";
import type { KeptRef } from "./arch-seen-refs.ts";
import { canonicalUrl, cut, hostOf, isShortLink, itemKeyOf, postTitleOf, readArchText, slugTitle } from "./arch-text.ts";
import { type Connector, ConnectorError, type ConnectorPost, cursorTime, isoCursor } from "./connectors/connector.ts";
import type { ConnectorSet } from "./connectors/connector-set.ts";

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

/** The cursor of a source whose posts carry no date. */
const EPOCH_ISO = new Date(0).toISOString();

/** Hosts whose pages are the network's own (a release, a thread): the post's own words are weighed, not the page. */
const NETWORK_HOSTS = ["github.com", "reddit.com", "redd.it", "news.ycombinator.com", "bsky.app"];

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
	/** Where a short link (ku.bz, bit.ly…) leads (null: nowhere usable; undefined: try again later); arch-fetch.ts resolveShortLink when unset. */
	resolveLink?: (url: string, opts?: FetchOptions) => Promise<string | null | undefined>;
	mentions?: MentionSink;
	/** The open-network connectors by kind; without them only Telegram sources are read. */
	connectors?: ConnectorSet;
	/** Where the posts handled per open-network source are kept (arch-connector-seen.json); in memory only when unset. */
	dataDir?: string;
	/** Where kept items' hosts, repositories, accounts and subreddits are counted for the scout. */
	seenRefs?: { noteKept(it: KeptRef): void; save(): void };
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
	/** An open-network source's position (ISO), where it started and where it is. */
	readonly fromText: string | undefined;
	textCursor: string | undefined;
	/** Posts handled this look (forgotten again when Chat does not take the items). */
	readonly handledNow: string[];
	/** The look stopped at this source (Jev's budget, no key): it is due again next look. */
	halted: boolean;
}

/** A post through the pipeline, whatever its source. */
interface Post {
	/** Keys Jev's failed attempts on it. */
	attemptKey: string;
	title: string;
	text: string;
	primaryUrl: string | undefined;
	/** Whether the primary article is fetched (not when it is the network's own page). */
	fetch: boolean;
	/** Unix ms; 0 when unknown. */
	date: number;
	socialScore: number;
	links: readonly string[];
	author?: KeptRef["author"];
}

/** Short links remembered at most; past it the memory starts again. */
const SHORT_LINKS_KEPT = 2_000;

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
	/** Short links already followed, to where they lead ("" for nowhere usable); a failure that may pass is not kept. */
	private readonly shortLinks = new Map<string, string>();
	/** The report Chat did not answer, sent again as it was (same operation id) before the next look. */
	private unsent: { opId: string; updates: readonly ArchReport[] } | undefined;
	private readonly now: () => number;
	private readonly polls: ConnectorPolls;

	constructor(private readonly deps: ArchReaderDeps) {
		this.now = deps.now ?? Date.now;
		this.polls = new ConnectorPolls(deps.dataDir, deps.log);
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
		// Telegram's sources first; the open networks after, with what Jev's minute has left.
		for (const source of reading.sources) {
			if (source.kind !== "telegram") continue;
			// Not in the channel yet (waiting to join): Chat keeps its state.
			if (source.chatId === undefined) continue;
			const w = this.working(source);
			if (source.hiddenFromAi) w.readState = "hidden";
			else if (noKey) w.readState = "no_ai";
			else if (!stopped) stopped = await this.readOne(w, look, interests, () => this.readSource(w, look, interests));
			// Not read this look (Jev's budget is spent): nothing to say of it.
			else continue;
			updates.push(this.reportOf(w));
		}
		let polled = 0;
		for (const source of reading.sources) {
			if (source.kind === "telegram") continue;
			const conn = this.deps.connectors?.get(source.kind);
			if (conn === undefined || !this.polls.due(source.id, source.kind, this.now()) || conn.limitedUntil() > 0) continue;
			const w = this.working(source);
			if (noKey) w.readState = "no_ai";
			else if (conn.missingCredentials()) {
				w.readState = "error";
				w.error = "no_credentials";
			} else if (!stopped && polled < ARCH_CONNECTOR_POLLS_PER_LOOK) {
				polled++;
				stopped = await this.readOne(w, look, interests, () => this.readConnector(w, conn, look, interests));
				// Every post of the poll handled and taken: what the poll learnt (a feed's ETag) may be used next time.
				if (!w.halted && w.readState === "ok") conn.commit?.({ ref: source.ref });
			} else continue;
			if (!w.halted) this.polls.of(source.id).polledAt = this.now();
			updates.push(this.reportOf(w));
		}
		this.polls.save(new Set(reading.sources.filter((x) => x.kind !== "telegram").map((x) => x.id)));
		this.deps.seenRefs?.save();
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

	private working(source: ArchSource): Working {
		if (source.kind !== "telegram") {
			return { source, from: undefined, cursor: undefined, fromText: source.cursor, textCursor: source.cursor, seenAdd: 0, keptAdd: 0, readState: "ok", error: undefined, handledNow: [], halted: false };
		}
		const from = cursorOf(source.cursor);
		return { source, from, cursor: from, fromText: undefined, textCursor: undefined, seenAdd: 0, keptAdd: 0, readState: "ok", error: undefined, handledNow: [], halted: false };
	}

	/** The report of a look at one source. */
	private reportOf(w: Working): ArchReport {
		const cursor = w.source.kind === "telegram" ? (w.cursor !== undefined ? String(w.cursor) : undefined) : w.textCursor;
		return {
			id: w.source.id,
			...(cursor !== undefined ? { cursor } : {}),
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

	/** Reads one source with `read`; true when the look must stop (Jev's minute budget is spent, or no key). */
	private async readOne(w: Working, look: ArchLook, interests: readonly string[], read: () => Promise<void>): Promise<boolean> {
		let stop = false;
		try {
			await read();
		} catch (err) {
			if (err instanceof Stop) {
				w.halted = true;
				stop = err.why === "budget" || w.readState === "no_ai";
			} else if (err instanceof ConnectorError) {
				w.readState = "error";
				w.error = err.code;
				this.deps.log(`architecture: source ${w.source.id} not read (${err.message})`);
			} else {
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
				w.textCursor = w.fromText;
				const mem = this.polls.of(w.source.id);
				for (const id of w.handledNow) {
					mem.handled.delete(id);
					mem.counted.delete(id);
				}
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

	/** One Telegram message through the pipeline. Throws Stop when it must wait (then it is not marked read). */
	private async handle(w: Working, look: ArchLook, interests: readonly string[], seq: number, raw: string, date: number): Promise<void> {
		const t = readArchText(raw);
		await this.pipe(w, look, interests, { attemptKey: `${w.source.id}:${seq}`, title: postTitleOf(t.text, t.primaryUrl), text: t.text, primaryUrl: t.primaryUrl, fetch: true, date, socialScore: 0, links: t.links });
		this.deps.mentions?.note(t.mentions);
		w.seenAdd++;
	}

	/**
	 * One post through the pipeline: weighed once per look by its item key, kept items added once per source.
	 * Throws Stop when it must wait. A post left out (it looks like a secret, or Jev kept failing on it) is done with.
	 */
	private async pipe(w: Working, look: ArchLook, interests: readonly string[], post: Post): Promise<void> {
		const p = await this.followShortLink(post);
		const key = itemKeyOf(p.primaryUrl, p.text);
		let judged = look.judgedOf(key);
		if (judged === undefined) {
			const weighed = await this.weigh(w, p, interests);
			if (weighed === undefined) return;
			judged = weighed;
			look.remember(key, judged);
		}
		if (judged.kept && look.add(key, w.source.id, p.date > 0 ? p.date : this.now(), judged, p.socialScore)) {
			w.keptAdd++;
			this.deps.seenRefs?.noteKept({ itemKey: key, primaryUrl: judged.primaryUrl, links: p.links, ...(p.author !== undefined ? { author: p.author } : {}) });
		}
	}

	/**
	 * The post with its primary link replaced by where a short link leads, so the item is keyed, merged and
	 * fetched by the article itself; a short link that leads nowhere else stays as it is.
	 */
	private async followShortLink(p: Post): Promise<Post> {
		const short = p.primaryUrl;
		if (short === undefined || !isShortLink(short)) return p;
		let end = this.shortLinks.get(short);
		if (end === undefined) {
			const resolve = this.deps.resolveLink ?? resolveShortLink;
			const answer = await resolve(short, { signal: this.stopper.signal });
			if (answer === undefined) return p;
			end = answer ?? "";
			if (this.shortLinks.size >= SHORT_LINKS_KEPT) this.shortLinks.clear();
			this.shortLinks.set(short, end);
		}
		if (end === "") return p;
		// A title made of the short link's code ("MG7jhf Q7") is made again from the article's link.
		const title = p.title === cut(slugTitle(short), 200) ? slugTitle(end) || p.title : p.title;
		return { ...p, title, primaryUrl: end, links: [end, ...p.links.filter((l) => l !== end)] };
	}

	/**
	 * One poll of an open-network source. The first poll only notes where the source is. Then its posts newer than
	 * the cursor, oldest first (and, for kinds whose posts keep gaining points, ones not handled yet that the
	 * network still lists), each counted as seen once; those passing the filter go through the pipeline. The cursor
	 * moves past each post done with, so a look stopped midway goes on from there.
	 */
	private async readConnector(w: Working, conn: Connector, look: ArchLook, interests: readonly string[]): Promise<void> {
		const mem = this.polls.of(w.source.id);
		const res = await conn.poll({ ref: w.source.ref }, w.fromText, this.stopper.signal);
		if (w.fromText === undefined) {
			for (const post of res.posts) {
				mem.handled.add(post.id);
				mem.counted.add(post.id);
			}
			mem.warm = true;
			// A feed without dates has no newest time: the start of time, so its next posts (new ids) are read.
			w.textCursor = res.cursor ?? EPOCH_ISO;
			return;
		}
		const from = isoCursor(w.fromText) ?? 0;
		const again = revisits(conn.kind) && mem.warm;
		// At the cursor's own time too (two posts of one second): the handled ones are known by id. A post without a
		// date is new when its id is.
		let posts = res.posts.filter((p) => !mem.handled.has(p.id) && (p.publishedAt === 0 || p.publishedAt >= from || again)).sort((a, b) => a.publishedAt - b.publishedAt);
		if (capsPerPoll(conn.kind) && posts.length > ARCH_FEED_MAX_PER_POLL) {
			// A feed that published a lot at once: its newest entries only.
			for (const old of posts.slice(0, posts.length - ARCH_FEED_MAX_PER_POLL)) this.done(w, mem, old);
			posts = posts.slice(-ARCH_FEED_MAX_PER_POLL);
		}
		mem.warm = true;
		for (const post of posts) {
			if (!mem.counted.has(post.id)) {
				mem.counted.add(post.id);
				w.seenAdd++;
			}
			if (!passesPrefilter(conn.kind, post, interests)) {
				// Not worth a question now: one that may still gain points is looked at again.
				if (!revisits(conn.kind)) this.done(w, mem, post);
				else this.moveCursor(w, post);
				continue;
			}
			await this.pipe(w, look, interests, this.postOf(w, post));
			this.done(w, mem, post);
		}
		// Nothing newer came: the poll's own position (a feed's newest entry may be older than one already read).
		const polledTo = cursorTime(isoCursor(res.cursor) ?? 0, this.now());
		if (posts.length === 0 && polledTo > from) w.textCursor = new Date(polledTo).toISOString();
	}

	/** Moves the cursor to a post's time, never past now + FUTURE_SLACK_MS (a post dated in the future hides nothing). */
	private moveCursor(w: Working, post: ConnectorPost): void {
		const at = cursorTime(post.publishedAt, this.now());
		if (at > (isoCursor(w.textCursor) ?? 0)) w.textCursor = new Date(at).toISOString();
	}

	private done(w: Working, mem: SourceMemory, post: ConnectorPost): void {
		mem.handled.add(post.id);
		w.handledNow.push(post.id);
		this.moveCursor(w, post);
	}

	/** A connector's post as the pipeline takes it. */
	private postOf(w: Working, post: ConnectorPost): Post {
		const primaryUrl = post.url !== undefined ? canonicalUrl(post.url) : undefined;
		const host = primaryUrl !== undefined ? hostOf(primaryUrl) : "";
		const own = NETWORK_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
		const text = readArchText(post.title !== undefined && !post.text.startsWith(post.title) ? `${post.title}\n\n${post.text}` : post.text);
		return {
			attemptKey: `${w.source.id}:${post.id}`,
			title: post.title ?? postTitleOf(text.text, primaryUrl),
			text: text.text,
			primaryUrl,
			fetch: !own,
			date: post.publishedAt,
			socialScore: post.socialScore,
			links: [...(primaryUrl !== undefined ? [primaryUrl] : []), ...(post.links ?? []), ...text.links],
			...(post.author !== undefined ? { author: post.author } : {}),
		};
	}

	/** The article (or the post) and what Jev made of it; undefined when it is left out. */
	private async weigh(w: Working, p: Post, interests: readonly string[]): Promise<Judged | undefined> {
		const { text, primaryUrl } = p;
		// The open networks leave ARCH_TELEGRAM_JEV_RESERVE of each minute's questions to Telegram's sources.
		if (!this.deps.budget.take(w.source.kind === "telegram" ? 0 : ARCH_TELEGRAM_JEV_RESERVE)) throw new Stop("budget");
		const key = await this.deps.key();
		if (key === undefined) {
			w.readState = "no_ai";
			throw new Stop("jev");
		}
		let title = p.title;
		let body = text;
		if (primaryUrl !== undefined && p.fetch) {
			try {
				const article = await this.deps.fetchArticle(primaryUrl, { signal: this.stopper.signal });
				if (article.title !== "") title = article.title;
				if (article.text !== "") body = article.text;
			} catch (err) {
				// Without the article, the post's own words are weighed.
				if (!(err instanceof FetchRefused)) throw err;
			}
		}
		const question = archBody({ title, text: body, host: primaryUrl !== undefined ? hostOf(primaryUrl) : "" }, interests);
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
			const k = p.attemptKey;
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
