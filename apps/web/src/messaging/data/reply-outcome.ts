// Records what the user did with a draft of a reply analysis
// (RecordDraftOutcome): sent as is, sent after an edit (with how much changed),
// or dropped. A sent draft names the message it became: the composer only
// knows the pending send, so the message's seq is read from the chat's history
// once the server confirmed it (the user's own message with that text, after
// the newest one when it was sent). A file's caption is its message's text.
import type { ChatSource } from "./source.ts";
import type { DraftDeps, DraftSource, SentMessage } from "./reply-draft-source.ts";
import type { ReplyAssistantApi } from "./reply-assistant-api.ts";
import { editRatio } from "./reply-analysis.ts";
import { replyAssistantClient } from "./reply-assistant-client.ts";
import { EventKeys, type StoredMessage } from "@achoo254/chat-core";

/** How long the confirmation of the sent message is waited for: files upload first. */
const CONFIRM_TIMEOUT_MS = 15 * 60_000;
/** Newest messages read to find it. */
const HISTORY_LIMIT = 30;

/** The seq of the user's message `sent` became; 0 when it is not in the history yet. */
export function sentSeqIn(messages: readonly Pick<StoredMessage, "seq" | "fromId" | "text" | "date">[], selfId: number, sent: Omit<SentMessage, "signal">): number {
	const found = messages.filter((m) => m.seq > sent.afterSeq && m.fromId === selfId && m.date >= sent.since && m.text.trim() === sent.text.trim());
	// The first one: the same text may be sent again before this looks.
	return found.reduce((seq, m) => (seq === 0 ? m.seq : Math.min(seq, m.seq)), 0);
}

/** Waits for the sent message in the chat's history; 0 after the timeout, or when it did not go out. */
export function waitSentSeq(source: Pick<ChatSource, "events" | "history">, chatId: number, selfId: number, sent: SentMessage): Promise<number> {
	return new Promise((resolve) => {
		let done = false;
		const finish = (seq: number) => {
			if (done) return;
			done = true;
			off();
			clearTimeout(timer);
			resolve(sent.signal.aborted ? 0 : seq);
		};
		const look = () => {
			source.history(chatId, { limit: HISTORY_LIMIT }).then(
				(view) => {
					const seq = sentSeqIn(view.messages, selfId, sent);
					if (seq !== 0) finish(seq);
				},
				() => undefined,
			);
		};
		const off = source.events.subscribe(EventKeys.history(chatId), look);
		const timer = setTimeout(() => finish(0), CONFIRM_TIMEOUT_MS);
		sent.signal.addEventListener("abort", () => finish(0));
		if (sent.signal.aborted) finish(0);
		else look();
	});
}

/** The draft became the message `sent`: recorded as sent or edited once the message has its seq. */
export async function recordSentDraft(deps: DraftDeps, drafted: DraftSource, sent: SentMessage): Promise<void> {
	const seq = await waitSentSeq(deps.source, drafted.chatId, deps.self.id, sent);
	if (seq === 0) return;
	const ratio = editRatio(drafted.text, sent.text);
	await replyAssistantClient(deps.transport).recordOutcome({
		analysisId: drafted.analysisId,
		draftIndex: drafted.draftIndex,
		outcome: ratio === 0 ? "sent" : "edited",
		editRatio: ratio,
		sentSeq: seq,
		draftText: drafted.text,
	});
}

/** The draft was dropped (another draft or a newer analysis took its place, or the user threw it away). */
export function recordDiscarded(api: ReplyAssistantApi, analysisId: number, draftIndex: number): Promise<void> {
	return api.recordOutcome({ analysisId, draftIndex, outcome: "discarded", editRatio: 0, sentSeq: 0, draftText: "" });
}
