// The shape of a reply analysis as the AI writes it: the stored contract
// (ReplyAnalysisJson of @achoo254/chat-remote-protocol, ChatAnalysis.result_json,
// read back by the clients) plus what the run learnt about the people the
// owner keeps (profile_updates, sent apart and never stored in the result).
// Text follows the server's rules (internal/replyassist/wire.go): trimmed, no
// control characters but line breaks and tabs, lengths in characters. In a
// run with name marks (name-marks.ts) they are kept in the texts only the
// owner reads, and nowhere else. Also the shape of a role guess for
// candidates.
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
import { NAME_MAX, type NameMarks } from "./name-marks.ts";

const userId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
/** A user id in the stored result: decimal digits; a number from the AI is taken too. */
const storedUserId = z
	.union([userId, z.string().regex(/^[1-9]\d{0,15}$/, "must be a user id")])
	.transform(String)
	.refine((v) => Number.isSafeInteger(Number(v)), "must be a user id");
/** A control character, or half of a character pair (no valid UTF-8). */
const FORBIDDEN = /[\p{Cc}\p{Cs}]/u;
const FORBIDDEN_IN_LINES = /[^\P{Cc}\n\t]|\p{Cs}/u;

interface TextOptions {
	required?: boolean;
	oneLine?: boolean;
	/** Changes the text once it is trimmed. */
	edit?: (text: string) => string;
	/** Refuses the text with this message. */
	refuse?: { if: (text: string) => boolean; message: string } | undefined;
	/** Its characters, and how they are counted; by default, its code points. */
	length?: { of: (text: string) => number; note: string };
}

/** Trimmed text of at most `max` characters (code points), over several lines unless `oneLine`. */
function text(max: number, opts: TextOptions = {}) {
	return z
		.string()
		.transform((v) => (opts.oneLine ? v : v.replace(/\r\n?/g, "\n")).trim())
		.refine((v) => !(opts.oneLine ? FORBIDDEN : FORBIDDEN_IN_LINES).test(v), "must not hold control characters")
		.refine((v) => opts.refuse?.if(v) !== true, opts.refuse?.message ?? "")
		.transform((v) => opts.edit?.(v) ?? v)
		.refine((v) => (opts.length?.of(v) ?? [...v].length) <= max, `must be at most ${max} characters${opts.length?.note ?? ""}`)
		.refine((v) => !opts.required || v !== "", "must not be empty");
}

/** At most 20 short entries, the empty ones dropped. */
function shortList(entry: z.ZodType<string>) {
	return z
		.array(entry)
		.transform((entries) => entries.filter((e) => e !== ""))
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

/** The bounds of the texts only the owner reads, in characters; the prompt states them. */
export const READ_LIMITS = {
	"asker.summary": 1000,
	"intent.need": 2000,
	"intent.subtext": 2000,
	"context.summary": 3000,
	"context.dm": 2000,
	"context.groups": 2000,
	"text của facts": 1000,
	"text của open_items": 500,
	"repo_prompt.why": 300,
	ai_summary: 2000,
} as const;

/** An id or seq the AI may leave out; anything else it writes there counts as left out. */
const hint = z.preprocess((v) => (typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v), userId.optional().catch(undefined));

export interface SchemaOptions {
	/** The run's name marks, for a run with them. */
	marks?: NameMarks | undefined;
	/** Takes marks out of the texts that hold none rather than refuse them; a text sent as it is refuses them always. */
	repair?: boolean;
}

/** The shape of an answer, for a run with or without name marks. */
export function analysisSchema({ marks, repair = false }: SchemaOptions = {}) {
	const refuse = marks && { if: (v: string) => marks.holdsKey(v), message: "must not hold a name mark ({{u:…}}) nor its key" };
	const broken = marks && { if: (v: string) => marks.hasBroken(v), message: "holds a name mark written wrong: copy each exactly as it is listed" };
	const without = (v: string) => (marks ? marks.plain(marks.mended(v)) : v);
	/** Only the owner reads it. */
	const read = (field: keyof typeof READ_LIMITS, opts: TextOptions = {}) => {
		if (!marks) return text(READ_LIMITS[field], opts);
		const length = { of: (v: string) => marks.length(v), note: `, each name mark counting as ${NAME_MAX}` };
		return text(READ_LIMITS[field], { ...opts, length, ...(repair ? { edit: (v: string) => marks.kept(marks.mended(v)) } : { refuse: broken, edit: (v: string) => marks.kept(v) }) });
	};
	/** Shown as it is. */
	const plain = (max: number, opts: TextOptions = {}) => text(max, repair ? { ...opts, edit: without } : { ...opts, refuse });
	/** Sent to someone else as it is. */
	const sent = (max: number, opts: TextOptions = {}) => text(max, { ...opts, refuse });
	/** No text: without the key, or left out when it may not be refused. */
	const bare = <T extends z.ZodType>(value: T) =>
		z.preprocess((v) => (repair && typeof v === "string" && marks?.holdsKey(v) ? undefined : v), value.refine((v) => typeof v !== "string" || !marks?.holdsKey(v), refuse?.message ?? ""));
	// A topic names no one: the server drops one with a mark.
	const topic = text(64, repair ? { oneLine: true, edit: (v) => (marks?.holdsKey(v) ? "" : v) } : { oneLine: true, refuse });

	/**
	 * The prompt for the AI of a project's repository, when the reply needs what
	 * only that repository holds: the project as the chat names it, why, and the
	 * prompt itself. Null from the AI means none.
	 */
	const repoPrompt = z.preprocess(
		(v) => (v === null ? undefined : v),
		z
			.object({
				project: sent(100, { oneLine: true }),
				why: read("repo_prompt.why", { required: true }),
				prompt: sent(REPLY_ANALYSIS_MAX_REPO_PROMPT, { required: true }),
			})
			.optional(),
	);

	return z.object({
		asker: z.object({
			user_id: storedUserId.optional(),
			name: plain(200),
			role: plain(200),
			projects: shortList(plain(100, { oneLine: true })).optional(),
			summary: read("asker.summary").optional(),
		}),
		intent: z.object({ need: read("intent.need", { required: true }), subtext: read("intent.subtext") }),
		context: z.object({ summary: read("context.summary"), dm: read("context.dm").optional(), groups: read("context.groups").optional() }),
		facts: z
			.array(
				z.object({
					text: read("text của facts", { required: true }),
					source: z.enum(FACT_SOURCES),
					ref: plain(300).optional(),
					url: bare(httpUrl.optional()),
				}),
			)
			.max(REPLY_ANALYSIS_MAX_FACTS),
		missing_sources: z.array(plain(100)).max(10),
		drafts: z
			.array(z.object({ text: sent(4000, { required: true }), tone: sent(60) }))
			.min(REPLY_ANALYSIS_MIN_DRAFTS)
			.max(REPLY_ANALYSIS_MAX_DRAFTS),
		reply_to_seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
		open_items: z
			.array(
				z.object({
					user_id: storedUserId,
					text: read("text của open_items", { required: true }),
					direction: z.enum(["owner_owes", "they_owe"]),
					due_at: bare(dueAt),
					// The item it repeats, and the message that asks for it (analysis-items.ts); never stored.
					existing_id: hint,
					source_seq: hint,
				}),
			)
			.max(20),
		repo_prompt: repoPrompt,
		profile_updates: z
			.array(z.object({ user_id: userId, ai_summary: read("ai_summary"), ai_topics: shortList(topic) }))
			.max(20),
	});
}

export const analysisResultSchema = analysisSchema();

export type AnalysisResult = z.infer<ReturnType<typeof analysisSchema>>;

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
