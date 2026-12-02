/**
 * The approval card of kb_memory_apply (the memory check, «Kiểm tra trí nhớ»): every change of the batch, each with
 * its topic, the lines it changes as they were read (their date leads each line), what stays after it, why, and the
 * lines it cites. The user approves the batch as one call: the approval is bound to these exact arguments, and Chat
 * applies nothing when any topic changed since it was read (server/internal/kb/memory_review.go).
 *
 * ApprovalWrite has no field for a list of changes, so `text` carries them as JSON (MemoryCheckCard), which the
 * devices that know kb_memory_apply render in their language; `summary` lists them in English for the others.
 */
import { redact } from "./redact.js";

/** At most this many characters of one line on the card; the change itself is bound to the whole text. */
const LINE_CHARS = 300;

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
	readonly reason: string;
	readonly evidence: readonly (MemoryCheckLine & { readonly topic: string })[];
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
};

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number => (typeof v === "number" && Number.isSafeInteger(v) ? v : 0);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const record = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const shown = (text: string): string => {
	const cut = redact(text.slice(0, LINE_CHARS));
	return text.length > LINE_CHARS ? `${cut}…` : cut;
};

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
				reason: shown(str(c.reason)),
				evidence: list(c.evidence)
					.map(record)
					.map((e) => ({ topic: shown(titles.get(str(e.topic_id)) ?? ""), line: num(e.line), text: shown(str(e.text)) })),
			};
		}),
	};
}

/** One English line per change, for devices that do not know kb_memory_apply. */
export function memoryCheckSummary(card: MemoryCheckCard): string {
	const n = card.changes.length;
	const items = card.changes.map((c, i) => {
		const kind = SUMMARY_KIND[c.kind] ?? c.kind;
		const where = c.kind === "merge_topics" ? `«${c.sourceTopic}» into «${c.topic}»` : `«${c.topic}» ${c.lines.map((l) => `line ${l.line} (${l.text})`).join(", ")}`;
		const after = c.after !== "" ? ` → ${c.after}` : "";
		const cites = c.evidence.length > 0 ? `; evidence: ${c.evidence.map((e) => e.text).join(" | ")}` : "";
		return `${i + 1}. ${kind} ${where}${after} (${c.reason}${cites})`;
	});
	return redact(`Change your AI memory (${n} ${n === 1 ? "change" : "changes"}, undoable for 24 hours): ${items.join("; ")}`);
}
