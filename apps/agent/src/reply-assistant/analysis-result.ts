// A checked analysis as PutChatAnalysis takes it: the stored result (a JSON
// object of at most 64 KiB as Postgres writes it, the shared ReplyAnalysisJson contract: the shape
// of analysis-schema.ts without the profile updates, which go apart), and the
// profile updates and open items of the people the owner keeps a profile of
// only (the server drops any other; sending none spares it). The whole
// request fits the server's bound, measured as it is sent: the stored JSON is
// a string inside it, so its quotes and line breaks count twice.
import { REPLY_ANALYSIS_MIN_DRAFTS } from "@achoo254/chat-remote-protocol";
import type { AnalysisResult, StoredAnalysis } from "./analysis-schema.ts";
import { type BeginAnalysis, type PutAnalysis, putBody } from "./reply-machine-api.ts";

/** The bound of a stored result, in the text form Postgres gives its jsonb (chat_analyses.result). */
export const RESULT_JSON_MAX_BYTES = 64 * 1024;
/** Sources a result names as missing, at most (analysis-schema.ts). */
const MAX_MISSING = 10;
/** The bound of a machine request's body (server internal/machineapi maxRequestBytes). */
export const PUT_MAX_BYTES = 96 * 1024;
const MAX_UPDATES = 50;

/** The stored JSON: the whole result but its profile updates. */
export function resultJson(result: AnalysisResult): string {
	const { profile_updates: _kept, ...stored } = result;
	return JSON.stringify(stored satisfies StoredAnalysis);
}

function bytes(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

/** The separators of a JSON value: the ":" of each key, and the "," between keys and between items. */
function separators(value: unknown): number {
	if (typeof value !== "object" || value === null) return 0;
	const children: unknown[] = Array.isArray(value) ? value : Object.values(value);
	const own = Math.max(0, children.length - 1) + (Array.isArray(value) ? 0 : children.length);
	return children.reduce<number>((sum, child) => sum + separators(child), own);
}

/**
 * The bytes of `json` (JSON.stringify's own output) as Postgres writes it
 * back from jsonb: a space after each separator, and the rest the same, as
 * both escape the same characters, the keys are unique and the numbers are
 * whole. The order of keys changes, which adds nothing.
 */
export function jsonbTextBytes(json: string): number {
	return bytes(json) + separators(JSON.parse(json));
}

/**
 * `result` with one thing less, the least needed first: a fact, an open
 * item, what only adds to the answer, and last a source named as missing.
 * What is never dropped (who asks, what they need, the summary, two drafts)
 * always fits, at 4 bytes a character or an escape. Undefined when nothing
 * is left to drop.
 */
function withLess(result: AnalysisResult): AnalysisResult | undefined {
	if (result.facts.length > 0) return { ...result, facts: result.facts.slice(0, -1) };
	if (result.open_items.length > 0) return { ...result, open_items: result.open_items.slice(0, -1) };
	const { asker, context } = result;
	if (asker.projects || asker.summary) return { ...result, asker: { ...asker, projects: undefined, summary: undefined } };
	if (context.dm || context.groups) return { ...result, context: { summary: context.summary } };
	if (result.drafts.length > REPLY_ANALYSIS_MIN_DRAFTS) return { ...result, drafts: result.drafts.slice(0, -1) };
	if (result.missing_sources.length > 0) return { ...result, missing_sources: result.missing_sources.slice(0, -1) };
	return undefined;
}

/** `result` naming the sources it was made without, whether the AI named them or not; those come first. */
export function withMissing(result: AnalysisResult, unused: readonly string[]): AnalysisResult {
	const known = new Set(unused.map((name) => name.toLowerCase()));
	const named = result.missing_sources.filter((name) => !known.has(name.toLowerCase()));
	return { ...result, missing_sources: [...unused, ...named].slice(0, MAX_MISSING) };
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

/** The request that stores `result`, within every bound: profile updates are dropped first when the whole is too big, then as withLess() says. */
export function putOf(begin: BeginAnalysis, result: AnalysisResult, run: RunFacts): PutAnalysis {
	let kept = result;
	for (;;) {
		const put = fullPut(begin, kept, run);
		const storedFits = jsonbTextBytes(put.resultJson) <= RESULT_JSON_MAX_BYTES;
		if (storedFits && bytes(JSON.stringify(putBody(put))) <= PUT_MAX_BYTES) return put;
		const less = storedFits && put.profileUpdates.length > 0 ? { ...kept, profile_updates: kept.profile_updates.slice(0, -1) } : withLess(kept);
		if (!less) throw new Error("the analysis is too large to store");
		kept = less;
	}
}

function fullPut(begin: BeginAnalysis, result: AnalysisResult, run: RunFacts): PutAnalysis {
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
