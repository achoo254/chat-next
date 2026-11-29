// Records what the user did with a draft of a reply analysis
// (RecordDraftOutcome): sent as is, sent after an edit (with how much changed),
// or dropped. A sent draft names the message it became: the composer only
// knows the pending send, so the message's seq is read from the chat's history
// once the server confirmed it (the user's own message with that text).
import type { ChatSource } from "./source.ts";
import type { DraftSource, SentDraftDeps } from "./reply-draft-source.ts";
import type { ReplyAssistantApi } from "./reply-assistant-api.ts";
import { editRatio } from "./reply-analysis.ts";
import { replyAssistantClient } from "./reply-assistant-client.ts";
import { EventKeys } from "@achoo254/chat-core";

/** How long the confirmation of the sent message is waited for. */
const CONFIRM_TIMEOUT_MS = 120_000;
/** Newest messages read to find it. */
const HISTORY_LIMIT = 30;

/** The seq of the user's message with `text` sent since `sinceSeconds`; 0 when it is not in the history yet. */
export function sentSeqIn(messages: readonly { readonly seq: number; readonly fromId: number; readonly text: string; readonly date: number }[], selfId: number, text: string, sinceSeconds: number): number {
	let seq = 0;
	for (const m of messages) if (m.fromId === selfId && m.text.trim() === text.trim() && m.date >= sinceSeconds && m.seq > seq) seq = m.seq;
	return seq;
}

/** Waits for the sent message in the chat's history; 0 after the timeout. */
export function waitSentSeq(source: Pick<ChatSource, "events" | "history">, chatId: number, selfId: number, text: string, sinceSeconds: number): Promise<number> {
	return new Promise((resolve) => {
		let done = false;
		const finish = (seq: number) => {
			if (done) return;
			done = true;
			off();
			clearTimeout(timer);
			resolve(seq);
		};
		const look = () => {
			source.history(chatId, { limit: HISTORY_LIMIT }).then(
				(view) => {
					const seq = sentSeqIn(view.messages, selfId, text, sinceSeconds);
					if (seq !== 0) finish(seq);
				},
				() => undefined,
			);
		};
		const off = source.events.subscribe(EventKeys.history(chatId), look);
		const timer = setTimeout(() => finish(0), CONFIRM_TIMEOUT_MS);
		look();
	});
}

/** The draft became the message `sent`: recorded as sent or edited once the message has its seq. */
export async function recordSent(api: ReplyAssistantApi, source: Pick<ChatSource, "events" | "history">, selfId: number, drafted: DraftSource, sent: string, sentAtSeconds: number): Promise<void> {
	const seq = await waitSentSeq(source, drafted.chatId, selfId, sent, sentAtSeconds);
	if (seq === 0) return;
	const ratio = editRatio(drafted.text, sent);
	await api.recordOutcome({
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

/** recordSent with the session's own client (the composer's way in). */
export function recordSentDraft(deps: SentDraftDeps, drafted: DraftSource, sent: string, sentAtSeconds: number): Promise<void> {
	return recordSent(replyAssistantClient(deps.transport), deps.source, deps.selfId, drafted, sent, sentAtSeconds);
}
