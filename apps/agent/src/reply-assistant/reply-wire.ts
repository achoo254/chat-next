/**
 * The reply assistant's states as devices get them (ChatAnalyzeState,
 * ContactSuggestState). NO_CREDENTIALS is never sent: a machine needs no
 * work credentials (the value stays in the proto for older clients).
 */
import type { MessageInitShape } from "@bufbuild/protobuf";
import { ChatAnalyzeStatus, type ChatAnalyzeStateSchema, ContactSuggestStatus, type ContactSuggestStateSchema } from "@achoo254/chat-proto/remote/remote";
import type { AnalyzeState, AnalyzeStatus, SuggestState, SuggestStatus } from "./analyze-handler.ts";

const ANALYZE: Readonly<Record<AnalyzeStatus, ChatAnalyzeStatus>> = {
	running: ChatAnalyzeStatus.RUNNING,
	done: ChatAnalyzeStatus.DONE,
	failed: ChatAnalyzeStatus.FAILED,
	"cap-reached": ChatAnalyzeStatus.CAP_REACHED,
	"not-allowed": ChatAnalyzeStatus.NOT_ALLOWED,
	"signed-out": ChatAnalyzeStatus.SIGNED_OUT,
};

const SUGGEST: Readonly<Record<SuggestStatus, ContactSuggestStatus>> = {
	running: ContactSuggestStatus.RUNNING,
	done: ContactSuggestStatus.DONE,
	failed: ContactSuggestStatus.FAILED,
	"signed-out": ContactSuggestStatus.SIGNED_OUT,
};

export function chatAnalyzeStateBody(s: AnalyzeState): MessageInitShape<typeof ChatAnalyzeStateSchema> {
	return { chatId: BigInt(s.chatId), state: ANALYZE[s.status], error: s.error, analysisId: BigInt(s.analysisId), model: s.model };
}

export function contactSuggestStateBody(s: SuggestState): MessageInitShape<typeof ContactSuggestStateSchema> {
	return { state: SUGGEST[s.status], error: s.error };
}

/** A device's chat id (int64 on the wire) as a number; 0 for one past 2^53, which the run refuses. */
export function wireId(id: bigint): number {
	return id > 0n && id <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(id) : 0;
}
