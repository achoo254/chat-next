// The shape of a reply analysis as the AI writes it: the stored contract
// (ReplyAnalysisJson of @achoo254/chat-remote-protocol, ChatAnalysis.result_json,
// read back by the clients) plus what the run learnt about the people the
// owner keeps (profile_updates, sent apart and never stored in the result).
// Also the shape of a role guess for candidates.
import type { ReplyAnalysisJson } from "@achoo254/chat-remote-protocol";
import { REPLY_ANALYSIS_MAX_DRAFTS, REPLY_ANALYSIS_MAX_FACTS, REPLY_ANALYSIS_MIN_DRAFTS } from "@achoo254/chat-remote-protocol";
import { z } from "zod";

const userId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
/** A user id in the stored result: decimal digits; a number from the AI is taken too. */
const storedUserId = z
	.union([userId, z.string().regex(/^[1-9]\d{0,15}$/, "must be a user id")])
	.transform(String)
	.refine((v) => Number.isSafeInteger(Number(v)), "must be a user id");
const httpUrl = z
	.string()
	.max(1000)
	.refine((v) => /^https?:\/\//i.test(v), "must be an http(s) link");
/** An ISO 8601 date or date-time; 0, "" or null from the AI mean none. */
const dueAt = z.preprocess(
	(v) => (v === 0 || v === "" || v === null ? undefined : v),
	z
		.string()
		.max(40)
		.refine((v) => /^\d{4}-\d{2}-\d{2}/.test(v) && !Number.isNaN(Date.parse(v)), "must be an ISO 8601 date")
		.optional(),
);

export const FACT_SOURCES = ["chat", "kb", "hanhtrinh", "gitlab", "onedash", "kpi", "local_repo", "other"] as const;

export const analysisResultSchema = z.object({
	asker: z.object({
		user_id: storedUserId.optional(),
		name: z.string().max(200),
		role: z.string().max(200),
		projects: z.array(z.string().min(1).max(100)).max(20).optional(),
		summary: z.string().max(1000).optional(),
	}),
	intent: z.object({ need: z.string().min(1).max(2000), subtext: z.string().max(2000) }),
	context: z.object({ summary: z.string().max(3000), dm: z.string().max(2000).optional(), groups: z.string().max(2000).optional() }),
	facts: z
		.array(
			z.object({
				text: z.string().min(1).max(1000),
				source: z.enum(FACT_SOURCES),
				ref: z.string().max(300).optional(),
				url: httpUrl.optional(),
			}),
		)
		.max(REPLY_ANALYSIS_MAX_FACTS),
	missing_sources: z.array(z.string().max(100)).max(10),
	drafts: z
		.array(z.object({ text: z.string().min(1).max(4000), tone: z.string().max(60) }))
		.min(REPLY_ANALYSIS_MIN_DRAFTS)
		.max(REPLY_ANALYSIS_MAX_DRAFTS),
	reply_to_seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
	open_items: z
		.array(
			z.object({
				user_id: storedUserId,
				text: z.string().min(1).max(500),
				direction: z.enum(["owner_owes", "they_owe"]),
				due_at: dueAt,
			}),
		)
		.max(20),
	profile_updates: z
		.array(z.object({ user_id: userId, ai_summary: z.string().max(2000), ai_topics: z.array(z.string().min(1).max(64)).max(20) }))
		.max(20),
});

export type AnalysisResult = z.infer<typeof analysisResultSchema>;

/** What is stored: the result but its profile updates, held to the shared contract at compile time. */
export type StoredAnalysis = Omit<AnalysisResult, "profile_updates">;
const _matchesContract: (stored: StoredAnalysis) => ReplyAnalysisJson = (stored) => stored;
void _matchesContract;

export const ROLE_GUESSES = ["boss", "colleague", "other_dept", "family", "unknown"] as const;

export const contactSuggestSchema = z.object({
	suggestions: z.array(z.object({ user_id: userId, role: z.enum(ROLE_GUESSES) })).max(50),
});

export type ContactSuggestResult = z.infer<typeof contactSuggestSchema>;

/** The one JSON object of an AI's answer (code fences and text around it tolerated); throws when there is none. */
export function jsonObjectOf(text: string): unknown {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start < 0 || end <= start) throw new Error("the answer holds no JSON object");
	return JSON.parse(text.slice(start, end + 1)) as unknown;
}

/** `text` checked against `schema`: the value, or a short reason the AI can fix. */
export function validate<T>(schema: z.ZodType<T>, text: string): { ok: true; value: T } | { ok: false; error: string } {
	let raw: unknown;
	try {
		raw = jsonObjectOf(text);
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : "not JSON" };
	}
	const parsed = schema.safeParse(raw);
	if (parsed.success) return { ok: true, value: parsed.data };
	const issues = parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
	return { ok: false, error: issues.join("; ") };
}
