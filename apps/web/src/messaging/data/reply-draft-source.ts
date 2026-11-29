// Which draft of a reply analysis is in a chat's composer, so the message the
// user sends from it can be recorded (RecordDraftOutcome) as sent as is or
// after an edit. Kept in memory for this tab only and tiny on purpose: the
// composer is in the first screen's bundle, the recording loads on use.
import type { Transport } from "@connectrpc/connect";
import type { ChatSource } from "./source.ts";

export interface DraftSource {
	readonly chatId: number;
	readonly topicId: number;
	readonly analysisId: number;
	/** 0 to 2. */
	readonly draftIndex: number;
	/** The draft as offered. */
	readonly text: string;
}

const sources = new Map<string, DraftSource>();

function keyOf(chatId: number, topicId: number): string {
	return `${chatId}:${topicId}`;
}

/** Remembers the draft put in a composer; returns the one it replaces (null for none or the same draft). */
export function setDraftSource(source: DraftSource): DraftSource | null {
	const key = keyOf(source.chatId, source.topicId);
	const previous = sources.get(key) ?? null;
	sources.set(key, source);
	if (previous === null || (previous.analysisId === source.analysisId && previous.draftIndex === source.draftIndex)) return null;
	return previous;
}

/** The draft in that composer, forgotten here: the caller records what became of it. */
export function takeDraftSource(chatId: number, topicId: number): DraftSource | null {
	const key = keyOf(chatId, topicId);
	const source = sources.get(key) ?? null;
	sources.delete(key);
	return source;
}

export function peekDraftSource(chatId: number, topicId: number): DraftSource | null {
	return sources.get(keyOf(chatId, topicId)) ?? null;
}

/** What recording a sent draft needs from the session. */
export interface SentDraftDeps {
	readonly transport: Transport;
	readonly source: Pick<ChatSource, "events" | "history">;
	readonly selfId: number;
}

/**
 * The composer sent `text` in that chat: when it came from a draft, records it as sent or edited
 * once the message is confirmed. The recording code loads only then.
 */
export function noteSent(deps: SentDraftDeps, chatId: number, topicId: number, text: string): void {
	const drafted = takeDraftSource(chatId, topicId);
	if (drafted === null) return;
	// The message's date comes from the server: a little slack for a clock that runs ahead here.
	const since = Math.floor(Date.now() / 1000) - 60;
	import("./reply-outcome.ts")
		.then((outcome) => outcome.recordSentDraft(deps, drafted, text, since))
		.catch(() => undefined);
}
