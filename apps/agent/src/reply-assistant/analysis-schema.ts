// The shape of a reply analysis as the AI writes it: the stored contract
// (ReplyAnalysisJson of @achoo254/chat-remote-protocol, ChatAnalysis.result_json,
// read back by the clients) plus what the run learnt about the people the
// owner keeps (profile_updates, sent apart and never stored in the result).
// Text follows the server's rules (internal/replyassist/wire.go): trimmed, no
// control characters but line breaks and tabs, lengths in characters. Also
// the shape of a role guess for candidates.
import type { ReplyAnalysisJson } from "@achoo254/chat-remote-protocol";
import {
	REPLY_ANALYSIS_MAX_CONTEXT,
	REPLY_ANALYSIS_MAX_DRAFTS,
	REPLY_ANALYSIS_MAX_FACTS,
	REPLY_ANALYSIS_MAX_REPO_PROMPT,
	REPLY_ANALYSIS_MIN_DRAFTS,
} from "@achoo254/chat-remote-protocol";
import { z } from "zod";
import { redact } from "../mcp/redact.ts";

const userId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
/** A user id in the stored result: decimal digits; a number from the AI is taken too. */
const storedUserId = z
	.union([userId, z.string().regex(/^[1-9]\d{0,15}$/, "must be a user id")])
	.transform(String)
	.refine((v) => Number.isSafeInteger(Number(v)), "must be a user id");
/** A control character, or half of a character pair (no valid UTF-8). */
const FORBIDDEN = /[\p{Cc}\p{Cs}]/u;
const FORBIDDEN_IN_LINES = /[^\P{Cc}\n\t]|\p{Cs}/u;

/** Trimmed text of at most `max` characters (code points), over several lines unless `oneLine`. */
function text(max: number, opts: { required?: boolean; oneLine?: boolean } = {}) {
	return z
		.string()
		.transform((v) => (opts.oneLine ? v : v.replace(/\r\n?/g, "\n")).trim())
		.refine((v) => !(opts.oneLine ? FORBIDDEN : FORBIDDEN_IN_LINES).test(v), "must not hold control characters")
		.refine((v) => [...v].length <= max, `must be at most ${max} characters`)
		.refine((v) => !opts.required || v !== "", "must not be empty");
}

/** At most 20 short entries, the empty ones dropped. */
function shortList(max: number) {
	return z
		.array(text(max, { oneLine: true }))
		.transform((entries) => entries.filter((entry) => entry !== ""))
		.refine((entries) => entries.length <= 20, "must hold at most 20 entries");
}

/** 2100-01-01T00:00:00Z in Unix seconds: the latest due date the server takes. */
export const MAX_DUE_AT = 4_102_444_800;

const httpUrl = z
	.string()
	.max(1000)
	.refine((v) => !FORBIDDEN.test(v), "must not hold control characters")
	.refine((v) => /^https?:\/\//i.test(v), "must be an http(s) link");
/** An ISO 8601 date or date-time; 0, "" or null from the AI mean none. */
const dueAt = z.preprocess(
	(v) => (v === 0 || v === "" || v === null ? undefined : v),
	z
		.string()
		.max(40)
		.refine((v) => !FORBIDDEN.test(v), "must not hold control characters")
		.refine((v) => /^\d{4}-\d{2}-\d{2}/.test(v) && !Number.isNaN(Date.parse(v)), "must be an ISO 8601 date")
		.refine((v) => !(Date.parse(v) / 1000 > MAX_DUE_AT), "must not be after 2100-01-01")
		.optional(),
);

export const FACT_SOURCES = ["chat", "kb", "hanhtrinh", "localman", "other"] as const;

/**
 * The prompt for the AI of a project's repository, when the reply needs what
 * only that repository holds: the project as the chat names it, why, and the
 * prompt itself. Null from the AI means none.
 */
const repoPrompt = z.preprocess(
	(v) => (v === null ? undefined : v),
	z
		.object({
			project: text(100, { oneLine: true }),
			why: text(300, { required: true }),
			prompt: text(REPLY_ANALYSIS_MAX_REPO_PROMPT, { required: true }),
		})
		.optional(),
);

/**
 * What the owner pasted back from a repository's AI (ChatAnalyze.context),
 * checked as the stored text is: trimmed, line breaks made "\n", no other
 * control character, at most REPLY_ANALYSIS_MAX_CONTEXT characters.
 */
/** What the owner pasted: Unicode line and paragraph separators are line breaks (each line is quoted), and known secrets are hidden. */
export const pastedContextSchema = z
	.string()
	.transform((v) => v.replace(/[\u2028\u2029\u0085]/g, "\n"))
	.pipe(text(REPLY_ANALYSIS_MAX_CONTEXT))
	.transform((v) => redact(v));

export const analysisResultSchema = z.object({
	asker: z.object({
		user_id: storedUserId.optional(),
		name: text(200),
		role: text(200),
		projects: shortList(100).optional(),
		summary: text(1000).optional(),
	}),
	intent: z.object({ need: text(2000, { required: true }), subtext: text(2000) }),
	context: z.object({ summary: text(3000), dm: text(2000).optional(), groups: text(2000).optional() }),
	facts: z
		.array(
			z.object({
				text: text(1000, { required: true }),
				source: z.enum(FACT_SOURCES),
				ref: text(300).optional(),
				url: httpUrl.optional(),
			}),
		)
		.max(REPLY_ANALYSIS_MAX_FACTS),
	missing_sources: z.array(text(100)).max(10),
	drafts: z
		.array(z.object({ text: text(4000, { required: true }), tone: text(60) }))
		.min(REPLY_ANALYSIS_MIN_DRAFTS)
		.max(REPLY_ANALYSIS_MAX_DRAFTS),
	reply_to_seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
	open_items: z
		.array(
			z.object({
				user_id: storedUserId,
				text: text(500, { required: true }),
				direction: z.enum(["owner_owes", "they_owe"]),
				due_at: dueAt,
			}),
		)
		.max(20),
	repo_prompt: repoPrompt,
	profile_updates: z
		.array(z.object({ user_id: userId, ai_summary: text(2000), ai_topics: shortList(64) }))
		.max(20),
});

export type AnalysisResult = z.infer<typeof analysisResultSchema>;

/**
 * What is stored: the result but its profile updates, and what the owner
 * pasted for the run (set by the machine, never by the AI: a pasted_context
 * in the AI's answer is dropped as any unknown key), held to the shared
 * contract at compile time.
 */
export type StoredAnalysis = Omit<AnalysisResult, "profile_updates"> & { pasted_context?: string };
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

/** `value` with every secret in its strings hidden. On the parsed value: hiding in the JSON text could break it, or miss an escaped secret. */
function redactStrings(value: unknown): unknown {
	if (typeof value === "string") return redact(value);
	if (Array.isArray(value)) return value.map(redactStrings);
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, redactStrings(child)]));
}

/**
 * `text` checked against `schema`, with every secret hidden: the value, or a
 * short reason the AI can fix (for its next try only: it may quote the
 * answer). Hiding changes lengths, so the shape is checked again after it.
 */
export function validate<T>(schema: z.ZodType<T>, text: string): { ok: true; value: T } | { ok: false; error: string } {
	let raw: unknown;
	try {
		raw = jsonObjectOf(text);
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : "not JSON" };
	}
	const first = schema.safeParse(raw);
	const parsed = first.success ? schema.safeParse(redactStrings(first.data)) : first;
	if (parsed.success) return { ok: true, value: parsed.data };
	const issues = parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
	return { ok: false, error: issues.join("; ") };
}
