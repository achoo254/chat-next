// The result of a reply analysis as the AI box shows it. The machine writes it
// as a JSON object (ChatAnalysis.result_json) whose keys the machine and the
// clients share: asker, intent, context, facts (with sources), drafts. Read
// leniently: a key missing or of another shape leaves its section empty, never
// fails the card, so an older or newer machine still shows what it can.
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
	/** Where it comes from ("MR !42", "OneDash"), and its link when it has one (http/https only). */
	readonly source: string;
	readonly url: string;
}

export interface AnalysisDraft {
	readonly text: string;
	/** The message the draft answers; 0 when the analysis names none. */
	readonly replyToSeq: number;
}

export interface AnalysisResult {
	readonly asker: AnalysisAsker;
	/** What they need, and what they mean without saying it. */
	readonly intent: string;
	readonly subtext: string;
	/** The private chat and the shared groups around the question. */
	readonly context: readonly string[];
	readonly facts: readonly AnalysisFact[];
	readonly drafts: readonly AnalysisDraft[];
}

const ROLES: Readonly<Record<string, ContactRole>> = {
	boss: "boss",
	colleague: "colleague",
	other_dept: "other_dept",
	family: "family",
};

type Json = Readonly<Record<string, unknown>>;

function isObject(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The first string among `keys` of an object (or the value itself when it is a string). */
function pick(value: unknown, keys: readonly string[]): string {
	if (typeof value === "string") return value.trim();
	if (!isObject(value)) return "";
	for (const key of keys) {
		const found = value[key];
		if (typeof found === "string" && found.trim() !== "") return found.trim();
	}
	return "";
}

function whole(value: unknown): number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function strings(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => v.trim()) : [];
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
	const o = isObject(value) ? value : {};
	return {
		userId: whole(o.user_id ?? o.userId),
		name: pick(o, ["name", "display_name"]),
		role: ROLES[pick(o, ["role"])] ?? "",
		projects: strings(o.projects),
		summary: pick(value, ["summary", "who", "text"]),
	};
}

function fact(value: unknown): AnalysisFact | null {
	const text = pick(value, ["text", "fact", "claim"]);
	if (text === "") return null;
	const source = isObject(value) ? value.source : undefined;
	const sourceObject = isObject(source) ? source : null;
	return {
		text,
		source: sourceObject !== null ? pick(sourceObject, ["title", "name", "label"]) : pick(isObject(value) ? value : {}, ["source", "source_title"]),
		url: safeUrl(sourceObject !== null ? pick(sourceObject, ["url", "link"]) : pick(isObject(value) ? value : {}, ["url", "link", "source_url"])),
	};
}

function draft(value: unknown, fallbackReply: number): AnalysisDraft | null {
	const text = pick(value, ["text", "draft"]);
	if (text === "") return null;
	const own = isObject(value) ? whole(value.reply_to_seq ?? value.replyToSeq) : 0;
	return { text, replyToSeq: own || fallbackReply };
}

/** The context as lines: one text, a list, or an object with a summary, the private chat and the groups. */
function contextLines(value: unknown): string[] {
	if (typeof value === "string") return value.trim() === "" ? [] : [value.trim()];
	if (!isObject(value)) return strings(value);
	return ["summary", "dm", "private", "groups", "group"]
		.flatMap((key) => (Array.isArray(value[key]) ? strings(value[key]) : [pick(value, [key])]))
		.filter((line) => line !== "");
}

/** The result of `json`; null when it is no JSON object at all. */
export function parseAnalysis(json: string): AnalysisResult | null {
	let root: unknown;
	try {
		root = JSON.parse(json);
	} catch {
		return null;
	}
	if (!isObject(root)) return null;
	const intent = root.intent;
	const context = root.context;
	const replyTo = whole(root.reply_to_seq ?? root.replyToSeq ?? (isObject(root.asker) ? root.asker.seq : undefined));
	return {
		asker: asker(root.asker),
		intent: pick(intent, ["need", "summary", "text", "intent"]),
		subtext: isObject(intent) ? pick(intent, ["subtext", "hidden", "implicit", "between_the_lines"]) : "",
		context: contextLines(context),
		facts: (Array.isArray(root.facts) ? root.facts : []).map(fact).filter((f): f is AnalysisFact => f !== null),
		drafts: (Array.isArray(root.drafts) ? root.drafts : [])
			.map((d) => draft(d, replyTo))
			.filter((d): d is AnalysisDraft => d !== null)
			.slice(0, 3),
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
