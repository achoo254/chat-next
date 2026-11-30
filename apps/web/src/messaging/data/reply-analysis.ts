// The result of a reply analysis as the AI box shows it. The machine writes it
// as a JSON object (ChatAnalysis.result_json) of the shared ReplyAnalysisJson
// contract (@achoo254/chat-remote-protocol): asker, intent {need, subtext},
// context {summary, dm, groups}, facts with sources, missing_sources, drafts
// with their tone, reply_to_seq, the prompt for a repository's AI and what
// the owner pasted back from it. Read leniently: a key missing or of another
// type leaves its part empty, never fails the card. Every text is shown as
// plain text, never as HTML.
import { REPLY_ANALYSIS_MAX_CONTEXT, REPLY_ANALYSIS_MAX_REPO_PROMPT, type ReplyAnalysisJson } from "@achoo254/chat-remote-protocol";
import type { ContactRole } from "./reply-assistant-api.ts";

export interface AnalysisAsker {
	readonly userId: number;
	readonly name: string;
	readonly role: ContactRole;
	readonly projects: readonly string[];
	readonly summary: string;
}

export interface AnalysisFact {
	readonly text: string;
	/** Where it was read ("chat", "kb", "localman"; older results may say "gitlab"), what was read, and its link (http/https only). */
	readonly source: string;
	readonly ref: string;
	readonly url: string;
}

export interface AnalysisDraft {
	readonly text: string;
	/** Short, detailed, putting off…; "" when the analysis names none. */
	readonly tone: string;
	/** The message the draft answers; 0 when the analysis names none. */
	readonly replyToSeq: number;
}

/** What to ask the AI working in a project's repository, when only that repository can tell. */
export interface AnalysisRepoPrompt {
	/** The project as the chat names it; "" when it does not. */
	readonly project: string;
	readonly why: string;
	readonly prompt: string;
}

export interface AnalysisResult {
	readonly asker: AnalysisAsker;
	/** What they need, and what they mean without saying it. */
	readonly intent: string;
	readonly subtext: string;
	/** The summary, then the private chat and the shared groups around the question. */
	readonly context: readonly string[];
	readonly facts: readonly AnalysisFact[];
	/** Sources the run could not use. */
	readonly missingSources: readonly string[];
	readonly drafts: readonly AnalysisDraft[];
	/** Null when the reply needs nothing only a repository holds. */
	readonly repoPrompt: AnalysisRepoPrompt | null;
	/** What the owner pasted back for this run; "" for none. */
	readonly pastedContext: string;
}

const ROLES: Readonly<Record<string, ContactRole>> = {
	boss: "boss",
	colleague: "colleague",
	other_dept: "other_dept",
	family: "family",
};

const MAX_FACTS = 12;
const MAX_DRAFTS = 3;

/** A contract object as it may arrive: every key unknown until checked. */
type Loose<T> = { readonly [K in keyof T]?: unknown };

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

function whole(value: unknown): number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

/** A user id written as decimal digits. */
function userIdOf(value: unknown): number {
	return typeof value === "string" && /^[1-9]\d{0,15}$/.test(value) ? whole(Number(value)) : 0;
}

function strings(value: unknown): string[] {
	return Array.isArray(value) ? value.map(text).filter((v) => v !== "") : [];
}

function list(value: unknown): Loose<Record<string, unknown>>[] {
	return Array.isArray(value) ? value.filter(isObject) : [];
}

/** Only links a browser opens as pages: a result never makes a javascript: or data: link. */
export function safeUrl(value: string): string {
	try {
		const url = new URL(value);
		return url.protocol === "https:" || url.protocol === "http:" ? url.href : "";
	} catch {
		return "";
	}
}

function asker(value: unknown): AnalysisAsker {
	const o: Loose<ReplyAnalysisJson["asker"]> = isObject(value) ? value : {};
	return { userId: userIdOf(o.user_id), name: text(o.name), role: ROLES[text(o.role)] ?? "", projects: strings(o.projects), summary: text(o.summary) };
}

function fact(o: Loose<ReplyAnalysisJson["facts"][number]>): AnalysisFact {
	return { text: text(o.text), source: text(o.source), ref: text(o.ref), url: safeUrl(text(o.url)) };
}

function draft(o: Loose<ReplyAnalysisJson["drafts"][number]>, replyToSeq: number): AnalysisDraft {
	return { text: text(o.text), tone: text(o.tone), replyToSeq };
}

/** The repository prompt; null without a prompt to copy. */
function repoPrompt(value: unknown): AnalysisRepoPrompt | null {
	if (!isObject(value)) return null;
	const o: Loose<NonNullable<ReplyAnalysisJson["repo_prompt"]>> = value;
	const prompt = text(o.prompt).slice(0, REPLY_ANALYSIS_MAX_REPO_PROMPT);
	return prompt === "" ? null : { project: text(o.project), why: text(o.why), prompt };
}

/** The result of `json`; null when it is no JSON object at all. */
export function parseAnalysis(json: string): AnalysisResult | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(json);
	} catch {
		return null;
	}
	if (!isObject(parsed)) return null;
	const root: Loose<ReplyAnalysisJson> = parsed;
	const intent: Loose<ReplyAnalysisJson["intent"]> = isObject(root.intent) ? root.intent : {};
	const context: Loose<ReplyAnalysisJson["context"]> = isObject(root.context) ? root.context : {};
	const replyTo = whole(root.reply_to_seq);
	return {
		asker: asker(root.asker),
		intent: text(intent.need),
		subtext: text(intent.subtext),
		context: [text(context.summary), text(context.dm), text(context.groups)].filter((line) => line !== ""),
		facts: list(root.facts)
			.map(fact)
			.filter((f) => f.text !== "")
			.slice(0, MAX_FACTS),
		missingSources: strings(root.missing_sources),
		drafts: list(root.drafts)
			.map((d) => draft(d, replyTo))
			.filter((d) => d.text !== "")
			.slice(0, MAX_DRAFTS),
		repoPrompt: repoPrompt(root.repo_prompt),
		pastedContext: text(root.pasted_context).slice(0, REPLY_ANALYSIS_MAX_CONTEXT),
	};
}

/** Levenshtein distance of two texts, by code point. */
function distance(a: readonly string[], b: readonly string[]): number {
	let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
	for (let i = 1; i <= a.length; i++) {
		const row = [i];
		for (let j = 1; j <= b.length; j++) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			row.push(Math.min((previous[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, (previous[j - 1] ?? 0) + cost));
		}
		previous = row;
	}
	return previous[b.length] ?? 0;
}

/** How much the sent text differs from the draft: edit distance over the draft's length, 0 to 1. */
export function editRatio(draftText: string, sent: string): number {
	const a = [...draftText.trim()];
	const b = [...sent.trim()];
	if (a.length === 0) return b.length === 0 ? 0 : 1;
	return Math.min(1, distance(a, b) / a.length);
}
