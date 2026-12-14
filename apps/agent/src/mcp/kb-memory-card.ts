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
 */
import { redact } from "./redact.js";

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
