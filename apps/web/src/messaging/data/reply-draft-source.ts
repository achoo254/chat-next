// Which draft of a reply analysis is in a chat's (or topic's) composer, so the
// message the user sends from it can be recorded (RecordDraftOutcome) as sent
// as is or after an edit. It follows the composer's text (Drafts): the box
// emptied, or its text replaced by another, forgets the draft, and only a
// send records it. Cancelling the reply alone keeps it: its text is still
// there to send. Kept in memory for this tab, with the user's Drafts (a
// change of user starts new ones); the recording loads on use.
import type { Transport } from "@connectrpc/connect";
import type { Drafts } from "./drafts.ts";
import type { ChatSource } from "./source.ts";
import type { ChatStore } from "./store.ts";

export interface DraftSource {
	readonly chatId: number;
	readonly topicId: number;
	readonly analysisId: number;
	/** 0 to 2. */
	readonly draftIndex: number;
	/** The draft as offered. */
	readonly text: string;
}

/** What following a draft and recording its message need from the session. */
export interface DraftDeps {
	readonly drafts: Drafts;
	readonly transport: Transport;
	readonly source: Pick<ChatSource, "events" | "history">;
	readonly store: Pick<ChatStore, "dialog">;
	readonly self: { readonly id: number };
}

/** A message sent from a draft, as the chat's history will show it. */
export interface SentMessage {
	readonly text: string;
	/** The chat's newest message before it. */
	readonly afterSeq: number;
	/** Unix seconds it was sent at the earliest. */
	readonly since: number;
	/** Aborted when it did not go out and its text came back to the composer. */
	readonly signal: AbortSignal;
}

interface Followed {
	/** Null while a message made from the draft is on its way. */
	source: DraftSource | null;
	readonly stop: () => void;
}

const followed = new WeakMap<Drafts, Map<string, Followed>>();
/** Who is told when the draft in a composer changes. */
const watchers = new WeakMap<Drafts, Set<() => void>>();

function changed(drafts: Drafts): void {
	for (const watcher of watchers.get(drafts) ?? []) watcher();
}

/** Calls `watcher` whenever the draft in a composer changes; returns how to stop. */
export function watchDrafts(drafts: Drafts, watcher: () => void): () => void {
	let set = watchers.get(drafts);
	if (set === undefined) {
		set = new Set();
		watchers.set(drafts, set);
	}
	set.add(watcher);
	return () => set.delete(watcher);
}

function keyOf(chatId: number, topicId: number): string {
	return `${chatId}:${topicId}`;
}

/**
 * One change put another text in place of the old one (pasted or typed over it), rather than editing it: less than a
 * fifth of the old text stays around what changed. Taking text away or adding to it always keeps the draft.
 */
function replaced(before: string, after: string): boolean {
	const shorter = Math.min(before.length, after.length);
	let start = 0;
	while (start < shorter && before[start] === after[start]) start++;
	let end = 0;
	while (end < shorter - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
	const kept = start + end;
	return kept < shorter && kept * 5 < before.length;
}

/** Forgets the draft in that composer, if any: its text gives way to another, or the caller recorded what became of it. */
export function forgetDraft(drafts: Drafts, chatId: number, topicId: number): void {
	const key = keyOf(chatId, topicId);
	const entry = followed.get(drafts)?.get(key);
	if (entry === undefined) return;
	entry.stop();
	followed.get(drafts)?.delete(key);
	changed(drafts);
}

/** The draft in that composer; null when it holds none. */
export function draftIn(drafts: Drafts, chatId: number, topicId: number): DraftSource | null {
	return followed.get(drafts)?.get(keyOf(chatId, topicId))?.source ?? null;
}

/** The composer holds `source`'s text from now on: remembered until it is sent, emptied or replaced. */
export function followDraft(deps: DraftDeps, source: DraftSource): void {
	const { drafts } = deps;
	const { chatId, topicId } = source;
	forgetDraft(drafts, chatId, topicId);
	let text = drafts.get(chatId, topicId);
	let sending: { readonly text: string; readonly abort: AbortController } | null = null;
	const off = drafts.subscribe(chatId, (sent) => {
		const before = text;
		text = drafts.get(chatId, topicId);
		// Another topic of the chat.
		if (text === before) return;
		if (sending !== null) {
			if (text !== sending.text) return forgetDraft(drafts, chatId, topicId);
			// It did not go out: the composer holds the draft again.
			sending.abort.abort();
			sending = null;
			entry.source = source;
			changed(drafts);
		} else if (sent !== "") {
			sending = { text: sent, abort: new AbortController() };
			entry.source = null;
			changed(drafts);
			record(deps, source, sent, sending.abort.signal);
		} else if (text === "" || replaced(before, text)) forgetDraft(drafts, chatId, topicId);
	});
	const entry: Followed = { source, stop: off };
	let entries = followed.get(drafts);
	if (entries === undefined) {
		entries = new Map();
		followed.set(drafts, entries);
	}
	entries.set(keyOf(chatId, topicId), entry);
	changed(drafts);
}

/** Records the draft as sent or edited once the message is confirmed. */
function record(deps: DraftDeps, source: DraftSource, text: string, signal: AbortSignal): void {
	const message: SentMessage = {
		text,
		afterSeq: deps.store.dialog(source.chatId)?.dialog.topSeq ?? 0,
		// The message's date comes from the server: a little slack for a clock that runs ahead here.
		since: Math.floor(Date.now() / 1000) - 60,
		signal,
	};
	import("./reply-outcome.ts")
		.then((outcome) => outcome.recordSentDraft(deps, source, message))
		.catch((err: unknown) => console.warn("reply assistant: the draft's outcome was not recorded", err));
}
