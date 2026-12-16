// The files of two versions of a plugin side by side for «Bộ AI»: which
// were added, removed or changed, and the lines that changed in a text file.
import type { KbAiKitFile } from "./kb-api.ts";
import { diffLines, type DiffBlock } from "./kb-diff.ts";

export type FileChange = "added" | "removed" | "changed" | "same";

export interface FileEntry {
	readonly path: string;
	/** "same" too when there is nothing to compare with (one version shown alone). */
	readonly change: FileChange;
	readonly before: KbAiKitFile | null;
	readonly after: KbAiKitFile | null;
}

function sameFile(a: KbAiKitFile, b: KbAiKitFile): boolean {
	return a.binary === b.binary && a.executable === b.executable && a.size === b.size && a.text === b.text;
}

/** Every file of `after` (and those `before` had but `after` dropped), by path; with no `before`, every file is "same". */
export function fileEntries(before: readonly KbAiKitFile[] | null, after: readonly KbAiKitFile[]): FileEntry[] {
	const old = new Map((before ?? []).map((f) => [f.path, f]));
	const out: FileEntry[] = after.map((f) => {
		const was = old.get(f.path) ?? null;
		const change: FileChange = before === null ? "same" : was === null ? "added" : sameFile(was, f) ? "same" : "changed";
		return { path: f.path, change, before: was, after: f };
	});
	const kept = new Set(after.map((f) => f.path));
	for (const f of before ?? []) if (!kept.has(f.path)) out.push({ path: f.path, change: "removed", before: f, after: null });
	return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** How many files changed in each way. */
export function changeCounts(entries: readonly FileEntry[]): Readonly<Record<FileChange, number>> {
	const counts: Record<FileChange, number> = { added: 0, removed: 0, changed: 0, same: 0 };
	for (const e of entries) counts[e.change]++;
	return counts;
}

/** The first file worth opening: the first one changed in any way, else the first one. */
export function firstShown(entries: readonly FileEntry[]): string {
	return (entries.find((e) => e.change !== "same") ?? entries[0])?.path ?? "";
}

/** The lines of one entry against its older text; binary files have none. */
export function entryLines(entry: FileEntry): DiffBlock[] {
	if (entry.before?.binary === true || entry.after?.binary === true) return [];
	return diffLines(entry.before?.text ?? "", entry.after?.text ?? "");
}

/** A line of a shown diff, or a run of unchanged lines folded away. */
export type DiffRow = { readonly kind: "line"; readonly op: DiffBlock["op"]; readonly text: string } | { readonly kind: "gap"; readonly count: number };

/** The changed lines with `context` unchanged lines around each change; longer unchanged runs fold into a gap. */
export function foldedRows(lines: readonly DiffBlock[], context = 3): DiffRow[] {
	const near = lines.map(() => false);
	lines.forEach((l, i) => {
		if (l.op === "same") return;
		for (let j = Math.max(0, i - context); j <= Math.min(lines.length - 1, i + context); j++) near[j] = true;
	});
	const out: DiffRow[] = [];
	let gap = 0;
	lines.forEach((l, i) => {
		if (l.op === "same" && near[i] !== true) {
			gap++;
			return;
		}
		if (gap > 0) out.push({ kind: "gap", count: gap });
		gap = 0;
		out.push({ kind: "line", op: l.op, text: l.text });
	});
	if (gap > 0) out.push({ kind: "gap", count: gap });
	return out;
}
