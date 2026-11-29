// The shape of a reply analysis as the AI writes it and as it is stored
// (ChatAnalysis.result_json, read by the clients): who asks, what they need,
// the context, facts with their sources, the sources that could not be
// checked, two or three drafts, and what the run learnt about open items and
// the people the owner keeps. Also the shape of a role guess for candidates.
import { z } from "zod";

const userId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const httpUrl = z
	.string()
	.max(1000)
	.refine((v) => /^https?:\/\//i.test(v), "must be an http(s) link");

export const FACT_SOURCES = ["chat", "kb", "hanhtrinh", "gitlab", "onedash", "kpi", "local_repo", "other"] as const;

export const analysisResultSchema = z.object({
	asker: z.object({
		user_id: userId.optional(),
		name: z.string().max(200),
		/** A short label of who they are to the owner (role, team, project). */
		role: z.string().max(200),
	}),
	/** What they ask, and what they mean beyond the words. */
	intent: z.string().min(1).max(2000),
	context: z.string().max(3000),
	facts: z
		.array(
			z.object({
				text: z.string().min(1).max(1000),
				source: z.enum(FACT_SOURCES),
				/** What was read: an MR, a file, a message seq, a note title. */
				ref: z.string().max(300),
				url: httpUrl.optional(),
			}),
		)
		.max(12),
	/** Sources the run could not use (missing, not connected, failing). */
	missing_sources: z.array(z.string().max(100)).max(10),
	drafts: z
		.array(z.object({ text: z.string().min(1).max(4000), tone: z.string().max(60) }))
		.min(2)
		.max(3),
	open_items: z
		.array(
			z.object({
				user_id: userId,
				text: z.string().min(1).max(500),
				direction: z.enum(["owner_owes", "they_owe"]),
				/** Unix seconds; 0 without a due time. */
				due_at: z.number().int().min(0).max(4_102_444_800),
			}),
		)
		.max(20),
	profile_updates: z
		.array(z.object({ user_id: userId, ai_summary: z.string().max(2000), ai_topics: z.array(z.string().min(1).max(64)).max(20) }))
		.max(20),
});

export type AnalysisResult = z.infer<typeof analysisResultSchema>;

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
