/**
 * Sorts the user's inbox (owner, 29/11/2026): while the chat server names
 * this machine to do it (the heartbeat's inbox_triage: the user keeps "Xếp
 * hộp thư bằng AI" on and this is their one machine for it) and the machine
 * keeps an Advisor key, the Telegram and Zalo chats with new messages of
 * other people are weighed by Jev (TypeSafe, with that key) as "needs an
 * answer now", "later" or "only a notice", and the level goes to the server
 * (SetChatInboxLevel). The server holds no key and runs no AI.
 *
 * It hears Chat through the chat inbox's own list_chats of every tick
 * (chat-inbox.ts), never a call of its own; a chat with new messages is read
 * once (get_messages) after they gathered for 30 s, within the tick's calls
 * and at most TRIAGE_READS_PER_MINUTE reads and TRIAGE_JEV_PER_MINUTE
 * questions a minute; Jev is asked one chat at a time off the tick, so the
 * chat inbox's own reads never wait for it. A chat hidden from AI, a muted chat, a chat of any
 * other app, one the user read or answered meanwhile and one already at
 * "now" are never weighed. A forum is read per topic: it is read when Chat
 * counts no unread topic, and is read with its topics (get_forum_topics) so
 * only messages above their own topic's read position go out. Only messages written since the owner turned it
 * on go out (the heartbeat says when, so a message that came before the
 * machine heard of the switch is still weighed); a chat first seen at an
 * inbox level already was weighed before and waits for its next message.
 * With a server that does not say when, only messages that come while it
 * runs are weighed.
 *
 * What goes out: the app, the kind of chat, whether the messages mention or
 * reply to the user, and the newest TRIAGE_MESSAGES messages of other people,
 * each cut to TRIAGE_MESSAGE_CHARS characters, with the people's names
 * replaced by roles ("bạn", "người gửi", "người khác"), through the same
 * guard as Advisor's questions (advisor-outbound.ts): held secrets, JWTs and
 * Bearer values hidden, and a message still shaped like a secret, or naming a
 * sensitive path, left out. The chat's title, ids and file names never go
 * out. Turned off, paused or refused, it forgets what it kept.
 */
import { outboundBody } from "../advisor/advisor-outbound.ts";
import { type JevClientOptions, type WeighBody, weigh } from "../advisor/jev-client.ts";
import { MachineApiError } from "../machine-api.ts";
import {
	type Answer,
	type InboxMessage,
	type PersonNames,
	type TriageDialog,
	answerOf,
	historyOf,
	isHiddenError,
	topicReadsOf,
	triageDialogsOf,
	usersOf,
} from "./inbox-messages.ts";
import type { CallToolResult } from "@modelcontextprotocol/server";

export type InboxLevelPick = "now" | "later" | "info";

/** New messages of a chat gather this long before Jev weighs them once. */
export const TRIAGE_GATHER_MS = 30_000;
/** Reads of Chat (get_messages) the triage makes in a minute at most. */
export const TRIAGE_READS_PER_MINUTE = 12;
/** Questions to Jev in a minute at most. */
export const TRIAGE_JEV_PER_MINUTE = 6;
/** The newest messages of other people Jev reads, and the characters of each. */
export const TRIAGE_MESSAGES = 5;
export const TRIAGE_MESSAGE_CHARS = 300;
/** One chat is never weighed longer than this. */
export const TRIAGE_JEV_TIMEOUT_MS = 8_000;
/** The server does not know the call (an older server): asked again this much later. */
export const TRIAGE_UNSUPPORTED_BACKOFF_MS = 6 * 60 * 60_000;
/** The server says the switch is off or another machine sorts: asked again after this (the heartbeat tells sooner). */
export const TRIAGE_REFUSED_BACKOFF_MS = 5 * 60_000;

/** The apps whose chats are sorted. */
const APPS = new Set(["telegram", "zalo"]);
const LEVELS: readonly InboxLevelPick[] = ["now", "later", "info"];
const MINUTE_MS = 60_000;
/** Messages one read asks for: enough for the newest of others after the user's own. */
const READ_LIMIT = 20;
/** Topics of a forum read with its messages (newest first): those of READ_LIMIT messages fit unless many are pinned. */
const TOPICS_LIMIT = 100;

const QUESTION =
	"New messages arrived in a chat of a busy solo developer (context: the app, private chat, group or channel, whether they mention or reply to him, " +
	"and the newest messages of other people, oldest first, names replaced by roles: 'bạn' is him, 'người gửi' wrote the newest message, 'người khác' anyone else). " +
	"How soon does he need to answer?";

const OPTIONS = [
	"now: someone waits for his answer or decision soon: a direct question or request to him, a problem, something due today",
	"later: worth an answer, but it can wait a few hours or until tomorrow",
	"info: nothing to answer: a notice, news, an ad, an automatic message, small talk he only needs to read",
] as const;

/** Calls a tool of Chat's MCP with the machine's sign-in (the chat inbox's). */
export type CallChat = (tool: "get_messages" | "get_forum_topics", args: Record<string, unknown>) => Promise<CallToolResult>;

/** Who is signed in to Chat: the user the roles are about. */
export interface TriageSelf {
	id: number;
	names: PersonNames;
}

/** The chat inbox's second listener (chat-inbox.ts): it hears every list_chats page. */
export interface InboxListener {
	/** Whether it wants Chat read now. */
	active(): boolean;
	/** It stopped being active: whatever it kept of Chat is dropped, so nothing that came meanwhile is weighed later. */
	reset(): void;
	/** One list_chats answer of this tick, who is signed in, and the calls the tick has left; returns the calls left. */
	heard(listing: unknown, self: TriageSelf, call: CallChat, budget: number): Promise<number>;
}

export interface InboxTriageDeps {
	/** The chat server names this machine to sort the inbox (the newest heartbeat), and an Advisor key is kept (cheap: no key is opened). */
	enabled: () => boolean;
	/** When the owner turned sorting on, Unix ms (the newest heartbeat); 0 when the server does not say. */
	since?: () => number;
	/** The key, opened only when a chat is weighed. */
	key: () => Promise<string | undefined>;
	isSensitive: (path: string) => boolean;
	/** Sends the level; false when the server kept none (the user read the chat meanwhile). */
	submit: (body: { chatId: number; level: InboxLevelPick; probability: number }) => Promise<boolean>;
	log: (line: string) => void;
	/** Jev's client options (tests). */
	jev?: JevClientOptions;
	now?: () => number;
	/** TRIAGE_GATHER_MS when unset (tests shorten it). */
	gatherMs?: number;
}

/** A chat with new messages waiting to be weighed. */
interface Pending {
	since: number;
	dialog: TriageDialog;
}

/** A role for each person a chat's messages name. */
function rolesOf(messages: readonly InboxMessage[], self: TriageSelf): (id: number) => string {
	const newest = messages.at(-1)?.fromId ?? 0;
	return (id) => (id === self.id ? "bạn" : id === newest ? "người gửi" : "người khác");
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The message text with every known name of a person replaced by their role
 * (longer names first, so "Lan Anh" goes before "Lan"). Names under two
 * characters are left: they would hit ordinary words.
 */
export function withRoles(text: string, names: readonly { name: string; role: string }[]): string {
	let out = text;
	for (const { name, role } of [...names].sort((a, b) => b.name.length - a.name.length)) {
		if ([...name].length < 2) continue;
		out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(name)}(?![\\p{L}\\p{N}_])`, "giu"), role);
	}
	return out;
}

/** Cuts `text` to `max` characters, marking a cut with "…". */
function cut(text: string, max: number): string {
	const chars = [...text];
	return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}

/**
 * What Jev reads of a chat: the newest messages of other people (oldest
 * first), names replaced by roles, each cut; undefined when nothing is left
 * to send. Exported for tests.
 */
export function triageBody(dialog: TriageDialog, messages: readonly InboxMessage[], users: ReadonlyMap<number, PersonNames>, self: TriageSelf, isSensitive: (path: string) => boolean): WeighBody | undefined {
	const role = rolesOf(messages, self);
	const names: { name: string; role: string }[] = [];
	const add = (person: PersonNames | undefined, r: string) => {
		if (!person) return;
		if (person.name) names.push({ name: person.name, role: r });
		if (person.username) names.push({ name: `@${person.username}`, role: r }, { name: person.username, role: r });
	};
	add(self.names, "bạn");
	for (const [id, person] of users) add(person, role(id));
	for (const m of messages) if (m.from) names.push({ name: m.from, role: role(m.fromId) });
	const lines = messages
		// A file goes as "[tệp]": its name may name a person.
		.map((m) => ({ from: role(m.fromId), text: cut(withRoles([m.media.startsWith("[tệp") ? "[tệp]" : m.media, m.text].filter((p) => p !== "").join(" "), names), TRIAGE_MESSAGE_CHARS) }))
		.filter((line) => line.text.trim() !== "");
	const ask = (kept: typeof lines): WeighBody => ({
		kind: "decision",
		question: QUESTION,
		options: [...OPTIONS],
		context: JSON.stringify({
			app: dialog.app,
			chat: dialog.type,
			mentions_or_replies_you: dialog.mentions > 0,
			messages: kept,
		}),
	});
	// A message shaped like a secret (or naming a sensitive path) is left out; the others still go.
	const safe = lines.filter((line) => outboundBody(ask([line]), isSensitive).ok);
	if (safe.length === 0) return undefined;
	const out = outboundBody(ask(safe), isSensitive);
	return out.ok ? out.body : undefined;
}

/** The server refused the call: why, as the reason before ":" of its message. */
function refusal(err: unknown): string {
	if (!(err instanceof MachineApiError)) return "";
	if (err.code === "unimplemented" || err.code === "404") return "unsupported";
	return err.code === "permission_denied" || err.code === "failed_precondition" || err.code === "not_found" ? err.reason || err.code : "";
}

/** A chat read and ready for Jev. */
interface Question {
	dialog: TriageDialog;
	body: WeighBody;
}

export class InboxTriage implements InboxListener {
	/** The newest seq of each chat the triage accounted for. */
	private readonly seen = new Map<string, number>();
	private readonly pending = new Map<string, Pending>();
	/** Chats read and waiting for Jev, asked one at a time off the chat inbox's tick. */
	private readonly questions: Question[] = [];
	private asking: Promise<void> | undefined;
	private readonly readsAt: number[] = [];
	private readonly jevAt: number[] = [];
	private pausedUntil = 0;
	private readonly now: () => number;
	private readonly gatherMs: number;
	private readonly stopper = new AbortController();
	private lastLog = "";

	constructor(private readonly deps: InboxTriageDeps) {
		this.now = deps.now ?? Date.now;
		this.gatherMs = deps.gatherMs ?? TRIAGE_GATHER_MS;
	}

	active(): boolean {
		return !this.stopper.signal.aborted && this.now() >= this.pausedUntil && this.deps.enabled();
	}

	reset(): void {
		this.seen.clear();
		this.pending.clear();
		this.questions.length = 0;
	}

	/** Stops weighing; a question under way is dropped. */
	stop(): void {
		this.stopper.abort();
		this.reset();
	}

	/** Resolves once every chat read so far was weighed (tests). */
	async idle(): Promise<void> {
		while (this.asking) await this.asking;
	}

	async heard(listing: unknown, self: TriageSelf, call: CallChat, budget: number): Promise<number> {
		if (!this.active()) {
			// Off (or paused): starts over from what Chat holds then, never from what came meanwhile.
			this.reset();
			return budget;
		}
		const at = this.now();
		const starting = this.seen.size === 0;
		let before = 0;
		for (const dialog of triageDialogsOf(listing, Math.floor(at / 1000))) if (this.note(dialog, self, at)) before++;
		// Why the first round weighs fewer chats than are unread.
		if (starting && before > 0) this.say(`inbox: sorting starts; ${before} chats with unread messages from before are left as they are`);
		for (const [chatId, item] of [...this.pending]) {
			// A forum is read with its topics' read positions too: two calls.
			const cost = item.dialog.forum ? 2 : 1;
			if (budget < cost) break;
			if (at - item.since < this.gatherMs) continue;
			// The questions waiting count against the minute's questions, so nothing is read that cannot be asked.
			const room = TRIAGE_JEV_PER_MINUTE - this.questions.length;
			if (!this.within(this.readsAt, TRIAGE_READS_PER_MINUTE, at) || !this.within(this.jevAt, room, at)) break;
			let page: Answer;
			let topics: Answer | undefined;
			try {
				page = answerOf(await call("get_messages", { chat_id: Number(chatId), limit: READ_LIMIT }));
				if (item.dialog.forum && page.ok) topics = answerOf(await call("get_forum_topics", { chat_id: Number(chatId), limit: TOPICS_LIMIT }));
			} catch (err) {
				// Chat could not be reached: the chat stays waiting for the next tick.
				this.say(`inbox: chat ${chatId} not read (${(err as Error).message.slice(0, 200)})`);
				break;
			}
			budget -= topics ? 2 : 1;
			this.readsAt.push(at);
			if (topics && !topics.ok) {
				// Without the topics' positions nothing of the forum is known to be unread: read again after the next gathering.
				this.say(`inbox: the topics of chat ${chatId} not read (${topics.error.slice(0, 200)})`);
				item.since = at;
				continue;
			}
			this.pending.delete(chatId);
			const question = this.question(item.dialog, page, self, topics?.ok ? topicReadsOf(topics.value) : undefined);
			if (question) this.questions.push(question);
		}
		if (this.questions.length > 0) this.ask();
		return budget;
	}

	/** Messages written before this (Unix ms, whole seconds as Chat dates them) never go out; 0 when unknown. */
	private sinceMs(): number {
		const since = this.deps.since?.() ?? 0;
		return since > 0 ? Math.floor(since / 1000) * 1000 : 0;
	}

	/**
	 * One chat of the list: starts it, or keeps it for weighing when others
	 * wrote since; true for a chat first seen unread whose messages are left
	 * as they are (written before sorting was on, or levelled already).
	 */
	private note(dialog: TriageDialog, self: TriageSelf, at: number): boolean {
		const { chatId } = dialog;
		const last = this.seen.get(chatId);
		this.seen.set(chatId, dialog.topSeq);
		// A forum is read per topic: its chat-wide position need not move when a topic is read.
		const read = (dialog.forum ? dialog.unread === 0 : dialog.readSeq >= dialog.topSeq) && !dialog.unreadMark;
		const skip = !APPS.has(dialog.app) || dialog.hidden || dialog.muted || read || dialog.topFromId === self.id || dialog.level === "now";
		if (skip) {
			// Read, answered, hidden, muted or "now" already: nothing waits to be weighed.
			this.pending.delete(chatId);
			return false;
		}
		const item = this.pending.get(chatId);
		if (item) {
			item.dialog = dialog;
			return false;
		}
		if (last === undefined) {
			// First seen (just started, or the chat just came onto the list's page): weighed
			// when its newest message came after the owner turned sorting on, unless it has a level already.
			const since = this.sinceMs();
			if (since === 0 || dialog.level !== "none" || dialog.topDate < since) return true;
		} else if (dialog.topSeq <= last) return false;
		this.pending.set(chatId, { since: at, dialog });
		return false;
	}

	/** What Jev is asked of one chat from its newest page; undefined when nothing of it may go out. */
	private question(dialog: TriageDialog, page: Answer, self: TriageSelf, topicReads?: ReadonlyMap<number, number>): Question | undefined {
		if (!page.ok) {
			// A chat hidden from AI meanwhile: nothing of it goes out.
			this.say(isHiddenError(page.error) ? `inbox: chat ${dialog.chatId} is hidden from AI, not weighed` : `inbox: chat ${dialog.chatId} not read (${page.error.slice(0, 200)})`);
			return undefined;
		}
		const { messages } = historyOf(page.value);
		// A message written while sorting was off never goes out, even unread.
		const since = this.sinceMs();
		// In a forum a message is unread above its own topic's position; one of a topic not listed is never sent.
		const unread = (m: InboxMessage) => (dialog.forum ? m.seq > (topicReads?.get(m.topicId) ?? Number.POSITIVE_INFINITY) : m.seq > dialog.readSeq);
		const others = messages.filter((m) => !m.skip && m.fromId !== self.id && unread(m) && m.date >= since).slice(-TRIAGE_MESSAGES);
		if (others.length === 0) {
			this.say(`inbox: chat ${dialog.chatId} not weighed: no new message of others above the read position`);
			return undefined;
		}
		const body = triageBody(dialog, others, usersOf(page.value), self, this.deps.isSensitive);
		if (!body) {
			this.say(`inbox: chat ${dialog.chatId} not weighed: its messages look like they hold a secret`);
			return undefined;
		}
		return { dialog, body };
	}

	/** Asks Jev the waiting questions one at a time, off the tick, so the chat inbox's reads never wait for it. */
	private ask(): void {
		this.asking ??= this.askAll().finally(() => {
			this.asking = undefined;
		});
	}

	private async askAll(): Promise<void> {
		for (let q = this.questions.shift(); q; q = this.questions.shift()) {
			if (!this.active()) return this.reset();
			const stop = await this.weighChat(q);
			if (stop) return;
		}
	}

	/** Weighs one chat and sends its level; true when the triage must stop for now. */
	private async weighChat({ dialog, body }: Question): Promise<boolean> {
		let key: string | undefined;
		try {
			key = await this.deps.key();
		} catch {
			key = undefined;
		}
		if (!key) {
			this.say("inbox: the Advisor key could not be opened");
			// Weighed again at the next tick, with what came meanwhile.
			for (const q of [{ dialog, body }, ...this.questions]) this.pending.set(q.dialog.chatId, { since: 0, dialog: q.dialog });
			this.questions.length = 0;
			return true;
		}
		this.jevAt.push(this.now());
		let pick: { level: InboxLevelPick; probability: number } | undefined;
		try {
			const answer = await weigh(body, key, this.stopper.signal, { timeoutMs: TRIAGE_JEV_TIMEOUT_MS, ...this.deps.jev });
			const level = LEVELS[answer.choice];
			if (level) pick = { level, probability: answer.probabilities[answer.choice] ?? 0 };
		} catch (err) {
			this.say(`inbox: Jev did not weigh chat ${dialog.chatId} (${(err as Error).message})`);
			return false;
		}
		if (!pick) return false;
		try {
			if (!(await this.deps.submit({ chatId: Number(dialog.chatId), ...pick }))) this.say(`inbox: the server kept no level for chat ${dialog.chatId} (read meanwhile)`);
		} catch (err) {
			const why = refusal(err);
			if (why === "unsupported") {
				this.pause(TRIAGE_UNSUPPORTED_BACKOFF_MS);
				this.say("inbox: the chat server does not take inbox levels; asking again in 6 hours");
				return true;
			}
			if (why === "inbox_triage_off" || why === "not_inbox_machine") {
				this.pause(TRIAGE_REFUSED_BACKOFF_MS);
				this.say(`inbox: the chat server does not ask this machine to sort the inbox (${why})`);
				return true;
			}
			this.say(`inbox: the level of chat ${dialog.chatId} was not sent (${(err as Error).message.slice(0, 200)})`);
		}
		return false;
	}

	private pause(ms: number): void {
		this.pausedUntil = this.now() + ms;
		this.reset();
	}

	/** Drops the times older than a minute; whether another fits under `max`. */
	private within(times: number[], max: number, at: number): boolean {
		while (times.length > 0 && at - (times[0] ?? 0) >= MINUTE_MS) times.shift();
		return times.length < max;
	}

	/** A line that repeats every round (the server offline) is logged once. */
	private say(line: string): void {
		if (line !== this.lastLog) this.deps.log(line);
		this.lastLog = line;
	}
}
