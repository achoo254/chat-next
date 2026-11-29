// A checked analysis as PutChatAnalysis takes it: the stored result (a JSON
// object of at most 64 KiB, the shape of analysis-schema.ts without the
// profile updates, which go apart), and the profile updates and open items
// of the people the owner keeps a profile of only (the server drops any
// other; sending none spares it).
import type { AnalysisResult } from "./analysis-schema.ts";
import type { BeginAnalysis, PutAnalysis } from "./reply-machine-api.ts";

/** ChatAnalysis.result_json's bound. */
export const RESULT_JSON_MAX_BYTES = 64 * 1024;
const MAX_UPDATES = 50;

/** The stored JSON: the whole result but its profile updates; facts dropped from the end while it is too big. */
export function resultJson(result: AnalysisResult): string {
	const { profile_updates: _kept, ...stored } = result;
	const facts = [...stored.facts];
	for (;;) {
		const json = JSON.stringify({ ...stored, facts });
		if (Buffer.byteLength(json, "utf8") <= RESULT_JSON_MAX_BYTES) return json;
		if (facts.length === 0) throw new Error("the analysis is too large to store");
		facts.pop();
	}
}

export interface RunFacts {
	chatId: number;
	model: string;
	durationMs: number;
}

export function putOf(begin: BeginAnalysis, result: AnalysisResult, run: RunFacts): PutAnalysis {
	const kept = new Set(begin.profiles.map((p) => p.userId));
	return {
		runId: begin.runId,
		chatId: run.chatId,
		throughSeq: begin.throughSeq,
		model: run.model,
		resultJson: resultJson(result),
		durationMs: Math.min(Math.max(0, Math.round(run.durationMs)), 3_600_000),
		profileUpdates: result.profile_updates
			.filter((u) => kept.has(u.user_id))
			.slice(0, MAX_UPDATES)
			.map((u) => ({ userId: u.user_id, aiSummary: u.ai_summary, aiTopics: u.ai_topics })),
		openItems: result.open_items
			.filter((i) => kept.has(i.user_id))
			.slice(0, MAX_UPDATES)
			.map((i) => ({ userId: i.user_id, text: i.text, direction: i.direction, dueAt: i.due_at })),
	};
}
