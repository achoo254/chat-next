// A checked analysis as PutChatAnalysis takes it: the stored result (a JSON
// object of at most 64 KiB, the shared ReplyAnalysisJson contract: the shape
// of analysis-schema.ts without the profile updates, which go apart), and the
// profile updates and open items of the people the owner keeps a profile of
// only (the server drops any other; sending none spares it).
import type { AnalysisResult, StoredAnalysis } from "./analysis-schema.ts";
import type { BeginAnalysis, PutAnalysis } from "./reply-machine-api.ts";

/** ChatAnalysis.result_json's bound. */
export const RESULT_JSON_MAX_BYTES = 64 * 1024;
const MAX_UPDATES = 50;

/** The stored JSON: the whole result but its profile updates; facts dropped from the end while it is too big. */
export function resultJson(result: AnalysisResult): string {
	const { profile_updates: _kept, ...stored } = result;
	const facts = [...stored.facts];
	for (;;) {
		const json = JSON.stringify({ ...stored, facts } satisfies StoredAnalysis);
		if (Buffer.byteLength(json, "utf8") <= RESULT_JSON_MAX_BYTES) return json;
		if (facts.length === 0) throw new Error("the analysis is too large to store");
		facts.pop();
	}
}

/** The message the drafts answer: the AI's pick when it is one of this run's, else the newest waiting one, else none. */
export function replyToSeqOf(begin: BeginAnalysis, picked: number | undefined): number | undefined {
	if (picked !== undefined && picked <= begin.throughSeq) return picked;
	const waiting = begin.pendingSeqs.filter((seq) => seq > 0 && seq <= begin.throughSeq);
	return waiting.length > 0 ? Math.max(...waiting) : undefined;
}

/** Unix seconds of an ISO due date; 0 without one or when it does not read. */
function dueSeconds(dueAt: string | undefined): number {
	const ms = dueAt === undefined ? Number.NaN : Date.parse(dueAt);
	return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
}

export interface RunFacts {
	chatId: number;
	model: string;
	durationMs: number;
}

export function putOf(begin: BeginAnalysis, result: AnalysisResult, run: RunFacts): PutAnalysis {
	const kept = new Set(begin.profiles.map((p) => p.userId));
	const replyTo = replyToSeqOf(begin, result.reply_to_seq);
	const { reply_to_seq: _picked, ...rest } = result;
	return {
		runId: begin.runId,
		chatId: run.chatId,
		throughSeq: begin.throughSeq,
		model: run.model,
		resultJson: resultJson(replyTo === undefined ? rest : { ...rest, reply_to_seq: replyTo }),
		durationMs: Math.min(Math.max(0, Math.round(run.durationMs)), 3_600_000),
		profileUpdates: result.profile_updates
			.filter((u) => kept.has(u.user_id))
			.slice(0, MAX_UPDATES)
			.map((u) => ({ userId: u.user_id, aiSummary: u.ai_summary, aiTopics: u.ai_topics })),
		openItems: result.open_items
			.filter((i) => kept.has(Number(i.user_id)))
			.slice(0, MAX_UPDATES)
			.map((i) => ({ userId: Number(i.user_id), text: i.text, direction: i.direction, dueAt: dueSeconds(i.due_at) })),
	};
}
