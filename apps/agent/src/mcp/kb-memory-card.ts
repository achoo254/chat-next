/**
 * The approval card of kb_memory_apply (the memory check, «Kiểm tra trí nhớ»): every change of the batch, each with
 * its topic, the lines it changes as they were read (their date leads each line), what stays after it, why, and the
 * lines it cites. The user approves the batch as one call: the approval is bound to these exact arguments, and Chat
 * applies nothing when any topic changed since it was read (server/internal/kb/memory_review.go).
 *
 * ApprovalWrite has no field for a list of changes, so `text` carries them as JSON (MemoryCheckCard), which the
 * devices that know kb_memory_apply render in their language; `summary` lists them in English for the others.
 *
 * The card shows every text whole: what the user approves is what goes into the memory. A fact to write that the
 * card would not show as it is (a value redact() hides, an invisible format character) is refused before any card
 * (memoryCheckRefusal), and so is a change of a kind the card cannot name.
 *
 * The AI reads the memory through redact(), so a line holding a value shaped like a secret reaches it with that part
 * as "[hidden]", and it quotes the line (or the topic's title) so. Chat matches quoted lines and titles against the
 * stored text, so before sending the batch the service puts back each such quote as stored (unmaskMemoryCheck): only
 * where hiding the stored text gives exactly the quote, so the AI can only name what it read. The card keeps the
 * masked text.
 */
import { HIDDEN, redact } from "./redact.js";

/** The kinds of change the server applies (server/internal/kb/memory_review.go). */
export const MEMORY_CHECK_KINDS: readonly string[] = ["remove_line", "rewrite_line", "merge_lines", "mark_outdated", "merge_topics", "set_scope"];
/** As many changes as the server takes in one batch. */
const MAX_CHANGES = 20;
/** Unicode format characters (bidi controls, zero-width): a text holding one shows otherwise than it is. */
const FORMAT_CHAR = /\p{Cf}/u;

export interface MemoryCheckLine {
	readonly line: number;
	readonly text: string;
}

export interface MemoryCheckChange {
	readonly kind: string;
	readonly topic: string;
	readonly lines: readonly MemoryCheckLine[];
	/** The fact that stays (rewrite_line, merge_lines); "" for the others. */
	readonly after: string;
	/** merge_topics: the topic whose lines move and which goes to the trash. */
	readonly sourceTopic: string;
	/** set_scope only: the topic's new scope; both "" when it becomes true everywhere. */
	readonly scope?: MemoryCheckScope;
	readonly reason: string;
	readonly evidence: readonly (MemoryCheckLine & { readonly topic: string })[];
}

/** Where a topic is true: one repository (host/owner/name), one machine, or everywhere (both ""). */
export interface MemoryCheckScope {
	readonly repo: string;
	readonly machine: string;
}

export interface MemoryCheckCard {
	readonly changes: readonly MemoryCheckChange[];
}

const SUMMARY_KIND: Readonly<Record<string, string>> = {
	remove_line: "remove",
	rewrite_line: "rewrite",
	merge_lines: "merge lines",
	mark_outdated: "mark as possibly outdated",
	merge_topics: "merge topics",
	set_scope: "set the scope of",
};

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number => (typeof v === "number" && Number.isSafeInteger(v) ? v : 0);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const record = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const shown = (text: string): string => redact(text);

/**
 * Why a kb_memory_apply call is refused before the user is asked; undefined when its card can show it as it is.
 * The server checks the rest (versions, lines, evidence).
 */
export function memoryCheckRefusal(input: Record<string, unknown>): string | undefined {
	const changes = list(input.changes);
	if (changes.length === 0 || changes.length > MAX_CHANGES) return `kb_memory_apply takes 1 to ${MAX_CHANGES} changes: nothing was applied.`;
	for (const [i, value] of changes.entries()) {
		const c = record(value);
		const kind = str(c.kind);
		if (!MEMORY_CHECK_KINDS.includes(kind)) return `Change ${i + 1}: kind must be one of ${MEMORY_CHECK_KINDS.join(", ")}: nothing was applied.`;
		const after = str(c.after);
		if (FORMAT_CHAR.test(after) || redact(after) !== after) {
			return `Change ${i + 1}: after holds what the approval card cannot show as it is (a hidden character or a value shaped like a secret), so it is not written: nothing was applied.`;
		}
		const scope = record(c.scope);
		for (const name of [str(scope.repo), str(scope.machine)]) {
			if (FORMAT_CHAR.test(name) || redact(name) !== name) {
				return `Change ${i + 1}: scope holds what the approval card cannot show as it is (a hidden character or a value shaped like a secret), so it is not written: nothing was applied.`;
			}
		}
	}
	return undefined;
}

/** A topic as stored: its title, and its lines as Chat numbers them from 1 (its text split at "\n", right-trimmed). */
export interface StoredTopic {
	readonly title: string;
	readonly lines: readonly string[];
}

/** The stored topic of a kb_get_document answer; undefined when it is not one. */
export function storedTopic(doc: { title?: unknown; markdown?: unknown }): StoredTopic | undefined {
	if (typeof doc.title !== "string" || typeof doc.markdown !== "string") return undefined;
	return { title: doc.title, lines: doc.markdown.split("\n").map((line) => line.trimEnd()) };
}

/**
 * `text` as an agent reads it in Chat's answer: the answer is JSON from Go, which writes <, > and & as \u003c, \u003e
 * and \u0026, and it is redacted as a whole before it is decoded, so a value after "Bearer" that starts with "<" is
 * not hidden there while it is in the plain text.
 */
export function maskedAsRead(text: string, redactText: (text: string) => string): string {
	const json = JSON.stringify(text).replace(/[<>&]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
	try {
		const read: unknown = JSON.parse(redactText(json));
		return typeof read === "string" ? read : redactText(text);
	} catch {
		return redactText(text);
	}
}

/** The topics the batch quotes with a hidden part (a title, a line before, a cited line), to read as stored. */
export function maskedTopicIds(input: Record<string, unknown>): string[] {
	const ids = new Set<string>();
	for (const c of list(input.changes).map(record)) {
		if (str(c.topic).includes(HIDDEN) || list(c.before).some((text) => str(text).includes(HIDDEN))) ids.add(str(c.topic_id));
		if (str(c.source_topic).includes(HIDDEN)) ids.add(str(c.source_topic_id));
		for (const e of list(c.evidence).map(record)) if (str(e.text).includes(HIDDEN)) ids.add(str(e.topic_id));
	}
	ids.delete("");
	return [...ids];
}

/**
 * The batch with every title and line the AI quoted masked put back as stored (`stored`: topic id → its stored
 * topic), where `mask` (the redaction its reads went through) of the stored text is the quote; any other quote is
 * sent as it is, and Chat refuses the batch when it does not match.
 */
export function unmaskMemoryCheck(
	input: Record<string, unknown>,
	stored: ReadonlyMap<string, StoredTopic>,
	mask: (text: string) => string,
): Record<string, unknown> {
	const back = (text: string | undefined, quote: string): string =>
		quote.includes(HIDDEN) && text !== undefined && text !== quote && mask(text) === quote.trimEnd() ? text : quote;
	const restore = (topicId: string, line: unknown, quote: string): string => back(stored.get(topicId)?.lines[num(line) - 1], quote);
	const title = (topicId: string, quote: unknown): unknown => (typeof quote === "string" ? back(stored.get(topicId)?.title, quote) : quote);
	const changes = list(input.changes).map((value) => {
		const c = record(value);
		const topicId = str(c.topic_id);
		const lines = list(c.lines);
		const out: Record<string, unknown> = { ...c };
		if ("topic" in c) out.topic = title(topicId, c.topic);
		if ("source_topic" in c) out.source_topic = title(str(c.source_topic_id), c.source_topic);
		if (Array.isArray(c.before)) out.before = c.before.map((text, j) => (typeof text === "string" ? restore(topicId, lines[j], text) : text));
		if (Array.isArray(c.evidence)) {
			out.evidence = c.evidence.map((value) => {
				const e = record(value);
				return typeof e.text === "string" ? { ...e, text: restore(str(e.topic_id), e.line, e.text) } : value;
			});
		}
		return out;
	});
	return { ...input, changes };
}

/** The card's changes, read from the call's arguments as the AI sent them. */
export function memoryCheckCard(input: Record<string, unknown>): MemoryCheckCard {
	const changes = list(input.changes).map(record);
	// A cited line names only its topic's id: the card names it by a title the batch gives that id.
	const titles = new Map<string, string>();
	for (const c of changes) {
		titles.set(str(c.topic_id), str(c.topic));
		if (str(c.source_topic_id) !== "") titles.set(str(c.source_topic_id), str(c.source_topic));
	}
	return {
		changes: changes.map((c) => {
			const before = list(c.before);
			return {
				kind: str(c.kind),
				topic: shown(str(c.topic)),
				lines: list(c.lines).map((n, i) => ({ line: num(n), text: shown(str(before[i])) })),
				after: shown(str(c.after)),
				sourceTopic: shown(str(c.source_topic)),
				...(str(c.kind) === "set_scope" ? { scope: { repo: str(record(c.scope).repo), machine: str(record(c.scope).machine) } } : {}),
				reason: shown(str(c.reason)),
				evidence: list(c.evidence)
					.map(record)
					.map((e) => ({ topic: shown(titles.get(str(e.topic_id)) ?? ""), line: num(e.line), text: shown(str(e.text)) })),
			};
		}),
	};
}

/** A scope in English: "the repository …", "the machine …", or "everywhere". */
function scopeWords(scope: MemoryCheckScope): string {
	if (scope.repo !== "" && scope.machine !== "") return `the repository ${scope.repo} on the machine ${scope.machine}`;
	if (scope.repo !== "") return `the repository ${scope.repo}`;
	if (scope.machine !== "") return `the machine ${scope.machine}`;
	return "everywhere";
}

/** One English line per change, for devices that do not know kb_memory_apply. */
export function memoryCheckSummary(card: MemoryCheckCard): string {
	const n = card.changes.length;
	const items = card.changes.map((c, i) => {
		const kind = SUMMARY_KIND[c.kind] ?? c.kind;
		const where =
			c.kind === "merge_topics"
				? `«${c.sourceTopic}» into «${c.topic}»`
				: c.kind === "set_scope"
					? `«${c.topic}» to ${scopeWords(c.scope ?? { repo: "", machine: "" })}`
					: `«${c.topic}» ${c.lines.map((l) => `line ${l.line} (${l.text})`).join(", ")}`;
		const after = c.after !== "" ? ` → ${c.after}` : "";
		const cites = c.evidence.length > 0 ? `; evidence: ${c.evidence.map((e) => e.text).join(" | ")}` : "";
		return `${i + 1}. ${kind} ${where}${after} (${c.reason}${cites})`;
	});
	return redact(`Change your AI memory (${n} ${n === 1 ? "change" : "changes"}, undoable for 24 hours): ${items.join("; ")}`);
}
