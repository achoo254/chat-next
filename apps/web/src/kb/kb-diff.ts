// Two texts of a document compared block by block (a paragraph, a list, a
// table, a code block…), for the history and for merging after a conflict:
// what the newer text added, and what it no longer has.

export type DiffOp = "same" | "added" | "removed";

export interface DiffBlock {
	readonly op: DiffOp;
	readonly text: string;
}

const FENCE_LINE = /^\s*(`{3,}|~{3,})/;
/** Past this many block pairs the comparison stops looking for moves: everything differs. */
const MAX_CELLS = 4_000_000;

/** The blocks of a Markdown text: runs of lines between blank lines, a fenced block whole. */
export function markdownBlocks(markdown: string): string[] {
	const blocks: string[] = [];
	let current: string[] = [];
	let fence = "";
	const end = () => {
		if (current.length > 0) blocks.push(current.join("\n"));
		current = [];
	};
	for (const line of markdown.replace(/\r\n?/g, "\n").split("\n")) {
		const marker = FENCE_LINE.exec(line)?.[1];
		if (marker !== undefined) {
			if (fence === "") fence = marker;
			else if (marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = "";
		}
		if (fence === "" && marker === undefined && line.trim() === "") end();
		else current.push(line);
	}
	end();
	return blocks;
}

/** The blocks of `after` against `before`, in reading order (a removed block where it stood). */
export function diffBlocks(before: string, after: string): DiffBlock[] {
	return diffParts(markdownBlocks(before), markdownBlocks(after));
}

/** The lines of `after` against `before` (a file of code or text), in reading order. */
export function diffLines(before: string, after: string): DiffBlock[] {
	const lines = (text: string): string[] => (text === "" ? [] : text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n"));
	// Within each run of changes the old lines come first, as a line diff reads.
	const out: DiffBlock[] = [];
	let run: DiffBlock[] = [];
	const flush = () => {
		out.push(...run.filter((l) => l.op === "removed"), ...run.filter((l) => l.op === "added"));
		run = [];
	};
	for (const line of diffParts(lines(before), lines(after))) {
		if (line.op === "same") {
			flush();
			out.push(line);
		} else run.push(line);
	}
	flush();
	return out;
}

/** Parts `b` against parts `a` by their longest common subsequence. */
function diffParts(a: readonly string[], b: readonly string[]): DiffBlock[] {
	if (a.length * b.length > MAX_CELLS) return [...a.map((text) => ({ op: "removed" as const, text })), ...b.map((text) => ({ op: "added" as const, text }))];
	// Longest common subsequence, table from the end.
	const width = b.length + 1;
	const lcs = new Uint32Array((a.length + 1) * width);
	for (let i = a.length - 1; i >= 0; i--) {
		for (let j = b.length - 1; j >= 0; j--) {
			lcs[i * width + j] = a[i] === b[j] ? (lcs[(i + 1) * width + j + 1] ?? 0) + 1 : Math.max(lcs[(i + 1) * width + j] ?? 0, lcs[i * width + j + 1] ?? 0);
		}
	}
	const out: DiffBlock[] = [];
	let i = 0;
	let j = 0;
	while (i < a.length || j < b.length) {
		if (i < a.length && j < b.length && a[i] === b[j]) {
			out.push({ op: "same", text: a[i] ?? "" });
			i++;
			j++;
		} else if (j < b.length && (i >= a.length || (lcs[i * width + j + 1] ?? 0) >= (lcs[(i + 1) * width + j] ?? 0))) {
			out.push({ op: "added", text: b[j] ?? "" });
			j++;
		} else {
			out.push({ op: "removed", text: a[i] ?? "" });
			i++;
		}
	}
	return out;
}
