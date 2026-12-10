/**
 * The changes the machine's AI may propose when it tidies the memory, in the
 * shape kb_memory_apply takes (server/internal/chatmcp/tools_kb_memory_review.go),
 * and the checks that keep a wrong one from reaching the server: the AI's
 * answer is only data. A change is kept when its form is right and it cites
 * the topics and lines exactly as they were read (title, version, line text);
 * anything else is dropped, alone, so one bad change does not cost the rest
 * (the server refuses a whole batch for one stale line). Stricter than the
 * server: a line is removed or called outdated only on evidence of its own
 * scope, a repository's or a machine's topic never becomes one of everywhere,
 * and destructive changes are counted against a budget.
 */
import { z } from "zod";
import type { SyncTopic } from "./kb-memory-client.ts";
import { MACHINE_PATTERN, MAX_FACT_CHARS, validRepo } from "./memory-text.ts";

const id = z.string().min(1).max(80);
const version = z.number().int().positive();
const lineRef = z.object({ topic_id: id, version, line: z.number().int().positive(), text: z.string().min(1) });

export const CHANGE_KINDS = ["remove_line", "rewrite_line", "merge_lines", "mark_outdated", "merge_topics", "set_scope"] as const;

const changeSchema = z.object({
	kind: z.enum(CHANGE_KINDS),
	topic_id: id,
	topic: z.string().min(1),
	version,
	lines: z.array(z.number().int().positive()).max(10).optional(),
	before: z.array(z.string()).max(10).optional(),
	after: z.string().optional(),
	source_topic_id: id.optional(),
	source_topic: z.string().optional(),
	source_version: version.optional(),
	scope: z.object({ repo: z.string().optional(), machine: z.string().optional() }).optional(),
	reason: z.string().trim().min(1).max(300),
	evidence: z.array(lineRef).max(5).optional(),
});

export type ReviewChange = z.infer<typeof changeSchema>;

/** The JSON of the AI's answer: the whole answer, or what sits in a code fence or between the outer braces. */
export function jsonOf(text: string): unknown {
	const candidates = [text.trim()];
	const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
	if (fence?.[1]) candidates.push(fence[1].trim());
	const open = text.indexOf("{");
	const close = text.lastIndexOf("}");
	if (open >= 0 && close > open) candidates.push(text.slice(open, close + 1));
	for (const candidate of candidates) {
		try {
			return JSON.parse(candidate) as unknown;
		} catch {
			// The next candidate.
		}
	}
	return undefined;
}

const LEADING_DATE = /^\s*\d{4}-\d{2}-\d{2}\s*:/;
/** The date a memory line starts with ("" for none), as the server reads it (kb/memory_review.go lineDate). */
const LINE_DATE = /^\s*[-*]\s+(\d{4}-\d{2}-\d{2}):/;
const dateOf = (text: string): string => LINE_DATE.exec(text)?.[1] ?? "";
/** The notes the server adds to a line marked outdated (kb/memory_review.go outdatedNote), by language. */
const OUTDATED_NOTES = [(date: string) => `(có thể đã cũ: xem mục ngày ${date})`, (date: string) => `(possibly outdated: see the entry of ${date})`];
/** One line with single spaces and no invisible characters: the server writes `after` as sent or refuses it. */
const oneLine = (text: string): boolean => text === text.split(/\s+/).filter(Boolean).join(" ") && !/\p{Cf}/u.test(text);

function citesAsRead(topic: SyncTopic, line: number, text: string): boolean {
	return topic.lines.some((l) => l.line === line && l.text === text);
}

function refOk(ref: z.infer<typeof lineRef>, topics: ReadonlyMap<string, SyncTopic>): boolean {
	const t = topics.get(ref.topic_id);
	return t !== undefined && t.version === ref.version && citesAsRead(t, ref.line, ref.text);
}

const LINE_COUNT: Partial<Record<ReviewChange["kind"], (n: number) => boolean>> = {
	remove_line: (n) => n >= 1,
	rewrite_line: (n) => n === 1,
	mark_outdated: (n) => n === 1,
	merge_lines: (n) => n >= 2,
};

/** The change cites what was read and follows the server's rules for its kind. */
function changeOk(c: ReviewChange, topics: ReadonlyMap<string, SyncTopic>): boolean {
	const t = topics.get(c.topic_id);
	if (!t || t.title !== c.topic || t.version !== c.version || t.chatId !== null) return false;
	if (!(c.evidence ?? []).every((ref) => refOk(ref, topics))) return false;
	// Evidence for dropping a line comes from its own topic or one of the same scope.
	const sameScope = (id: string) => topics.get(id)?.repo === t.repo && topics.get(id)?.machine === t.machine;
	if ((c.kind === "remove_line" || c.kind === "mark_outdated") && !(c.evidence ?? []).every((e) => sameScope(e.topic_id))) return false;
	const lines = c.lines ?? [];
	const before = c.before ?? [];
	const counts = LINE_COUNT[c.kind];
	if (counts) {
		if (!counts(lines.length) || before.length !== lines.length || new Set(lines).size !== lines.length) return false;
		if (!lines.every((n, i) => citesAsRead(t, n, before[i] ?? ""))) return false;
		// A line is not evidence for a change of itself.
		if ((c.evidence ?? []).some((e) => e.topic_id === t.id && lines.includes(e.line))) return false;
	} else if (lines.length > 0 || before.length > 0) return false;
	if (c.kind === "rewrite_line" || c.kind === "merge_lines") {
		const after = c.after ?? "";
		if (after === "" || !oneLine(after) || LEADING_DATE.test(after) || Array.from(after).length > MAX_FACT_CHARS) return false;
	} else if (c.after !== undefined && c.after.trim() !== "") return false;
	// Outdated only by a later dated line.
	if (c.kind === "mark_outdated") {
		const date = dateOf(before[0] ?? "");
		const later = (c.evidence ?? []).reduce((m, e) => (dateOf(e.text) > m ? dateOf(e.text) : m), "");
		if (date === "" || later <= date) return false;
		// Already marked by that later line: marking it again only repeats the note.
		if (OUTDATED_NOTES.some((note) => (before[0] ?? "").includes(note(later)))) return false;
	}
	if ((c.kind === "remove_line" || c.kind === "mark_outdated") && (c.evidence ?? []).length === 0) return false;
	if (c.kind === "merge_topics") {
		const s = c.source_topic_id === undefined ? undefined : topics.get(c.source_topic_id);
		if (!s || s.id === t.id || s.title !== c.source_topic || s.version !== c.source_version) return false;
		if (s.repo !== t.repo || s.machine !== t.machine || s.sensitive !== t.sensitive || s.chatId !== null) return false;
	}
	if (c.kind === "set_scope") {
		const repo = c.scope?.repo?.trim().toLowerCase() ?? "";
		const machine = c.scope?.machine?.trim().toLowerCase() ?? "";
		if (!c.scope || (repo !== "" && validRepo(repo) === undefined) || (machine !== "" && !MACHINE_PATTERN.test(machine))) return false;
		if (repo === t.repo && machine === t.machine) return false;
		// Narrowing or moving between a repository and a machine only: widening to everywhere is the owner's call.
		if ((t.repo !== "" || t.machine !== "") && repo === "" && machine === "") return false;
	}
	return true;
}

/** The changes of the AI's answer worth sending, in the server's shape; the count of those dropped. */
export function changesOf(answer: string, read: readonly SyncTopic[]): { changes: ReviewChange[]; dropped: number } {
	const value = jsonOf(answer);
	const list: unknown[] = Array.isArray(value)
		? value
		: typeof value === "object" && value !== null && Array.isArray((value as { changes?: unknown }).changes)
			? ((value as { changes: unknown[] }).changes)
			: [];
	const topics = new Map(read.map((t) => [t.id, t]));
	const changes: ReviewChange[] = [];
	let dropped = value === undefined ? 1 : 0;
	for (const raw of list) {
		const parsed = changeSchema.safeParse(raw);
		if (parsed.success && changeOk(parsed.data, topics)) changes.push(parsed.data);
		else dropped++;
	}
	return { changes, dropped };
}

/** The topics a change touches (the one changed, the one merged in, the ones it cites). */
export function topicsOf(c: ReviewChange): string[] {
	return [c.topic_id, ...(c.source_topic_id ? [c.source_topic_id] : []), ...(c.evidence ?? []).map((e) => e.topic_id)];
}

/** What one batch already does, to keep out a change the server would refuse the whole batch for. */
interface BatchUse {
	/** `topic:line` changed by a change of the batch. */
	changed: Set<string>;
	/** `topic:line` removed by the batch. */
	removed: Set<string>;
	/** `topic:line` cited as evidence. */
	cited: Set<string>;
	/** Topics merged (either side) or given a scope. */
	reshaped: Set<string>;
}

const at = (topic: string, line: number) => `${topic}:${line}`;

/** The lines a change removes: every line of remove_line, all but the first of merge_lines. */
function removedBy(c: ReviewChange): number[] {
	const lines = c.lines ?? [];
	if (c.kind === "remove_line") return lines;
	if (c.kind === "merge_lines") return lines.filter((n) => n !== Math.min(...lines));
	return [];
}

/** The change fits a batch that already does `use`: no line changed twice, no cited line removed, a topic merged or scoped once. */
function fits(c: ReviewChange, use: BatchUse): boolean {
	if ((c.lines ?? []).some((n) => use.changed.has(at(c.topic_id, n)))) return false;
	if ((c.evidence ?? []).some((e) => use.removed.has(at(e.topic_id, e.line)))) return false;
	if (removedBy(c).some((n) => use.cited.has(at(c.topic_id, n)))) return false;
	if (c.kind === "merge_topics" || c.kind === "set_scope") {
		if ([c.topic_id, c.source_topic_id].some((id) => id !== undefined && use.reshaped.has(id))) return false;
	}
	return true;
}

function record(c: ReviewChange, use: BatchUse): void {
	for (const n of c.lines ?? []) use.changed.add(at(c.topic_id, n));
	for (const n of removedBy(c)) use.removed.add(at(c.topic_id, n));
	for (const e of c.evidence ?? []) use.cited.add(at(e.topic_id, e.line));
	if (c.kind === "merge_topics" || c.kind === "set_scope") {
		use.reshaped.add(c.topic_id);
		if (c.source_topic_id !== undefined) use.reshaped.add(c.source_topic_id);
	}
}

/**
 * Batches the server takes: at most `max` changes each, a topic in one batch
 * only (a batch applied moves its topics' versions on), and nothing in a
 * batch the server refuses the whole batch for. A change that does not fit
 * waits for the next round, when the memory is read again.
 */
export function batchesOf(changes: readonly ReviewChange[], max = 20): ReviewChange[][] {
	const batches: ReviewChange[][] = [];
	const uses: BatchUse[] = [];
	/** The batch each topic went into. */
	const taken = new Map<string, number>();
	for (const c of changes) {
		const touched = topicsOf(c);
		const owners = new Set(touched.flatMap((t) => (taken.has(t) ? [taken.get(t) ?? -1] : [])));
		// A change joining two batches waits for the next round, when the memory is read again.
		if (owners.size > 1) continue;
		let index = owners.size === 1 ? ([...owners][0] ?? -1) : batches.findIndex((b) => b.length < max);
		if (index < 0) {
			index = batches.push([]) - 1;
			uses.push({ changed: new Set(), removed: new Set(), cited: new Set(), reshaped: new Set() });
		}
		const batch = batches[index];
		const use = uses[index];
		if (!batch || !use || batch.length >= max || !fits(c, use)) continue;
		batch.push(c);
		record(c, use);
		for (const t of touched) taken.set(t, index);
	}
	return batches.filter((b) => b.length > 0);
}

const DESTRUCTIVE = new Set<ReviewChange["kind"]>(["remove_line", "rewrite_line", "merge_lines", "merge_topics"]);

/** The change rewrites or removes what was there. */
export const isDestructive = (c: ReviewChange): boolean => DESTRUCTIVE.has(c.kind);

/** The changes within `budget` destructive ones (the rest dropped and counted); the others always pass. */
export function withinBudget(changes: readonly ReviewChange[], budget: number): { kept: ReviewChange[]; over: number; destructive: number } {
	const kept: ReviewChange[] = [];
	let destructive = 0;
	let over = 0;
	for (const c of changes) {
		if (!DESTRUCTIVE.has(c.kind)) kept.push(c);
		else if (destructive < budget) {
			kept.push(c);
			destructive++;
		} else over++;
	}
	return { kept, over, destructive };
}
