/**
 * Writing the files AI tools read their memory from without losing what
 * anyone else wrote there. A write goes to a temporary file beside the real
 * target (links resolved), with the old file's mode and line ends, and is
 * renamed over it only if the target did not change meanwhile (computed again
 * once, then left for the next round). Nothing is ever written inside a git
 * repository. In a shared file (MEMORY.md, AGENTS.md, GEMINI.md) only the
 * block between tunelo's marks changes; a broken block is left alone.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export const BLOCK_START = "<!-- tunelo:kb-memory:start -->";
export const BLOCK_END = "<!-- tunelo:kb-memory:end -->";

/** A write refused on purpose; `code` is what the sync reports. */
export class SyncFileError extends Error {
	constructor(readonly code: "target_in_repo" | "block_broken") {
		super(code);
	}
}

/** The short code of a failure, never its path or text. */
export const errorCode = (err: unknown): string => {
	const code = (err as { code?: unknown } | undefined)?.code;
	return typeof code === "string" && /^[A-Za-z_]{1,48}$/.test(code) ? code : "error";
};

export function readTextIfAny(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw err;
	}
}

function insideGitRepo(dir: string): boolean {
	for (let d = dir; ; d = dirname(d)) {
		if (existsSync(join(d, ".git"))) return true;
		if (dirname(d) === d) return false;
	}
}

/** The file a write really reaches (links resolved); refused inside a git repository. */
function realTarget(path: string): string {
	if (insideGitRepo(dirname(path))) throw new SyncFileError("target_in_repo");
	mkdirSync(dirname(path), { recursive: true });
	const real = existsSync(path) ? realpathSync(path) : join(realpathSync(dirname(path)), basename(path));
	if (insideGitRepo(dirname(real))) throw new SyncFileError("target_in_repo");
	return real;
}

const eolOf = (text: string | undefined): string => (text?.includes("\r\n") ? "\r\n" : "\n");

export type WriteOutcome = "written" | "same" | "kept" | "skipped";

/**
 * Writes what `compute` makes of the current text (LF line ends, given back
 * in the old file's); `null` leaves the file as it is ("kept").
 */
export function writeTextFile(path: string, compute: (old: string | undefined) => string | null): WriteOutcome {
	const real = realTarget(path);
	for (let attempt = 0; attempt < 2; attempt++) {
		const old = readTextIfAny(real);
		const made = compute(old);
		if (made === null) return "kept";
		const next = made.replace(/\r\n/g, "\n").replace(/\n/g, eolOf(old));
		if (next === old) return "same";
		const tmp = join(dirname(real), `.${basename(real)}.tunelo-${randomBytes(4).toString("hex")}.tmp`);
		try {
			writeFileSync(tmp, next, "utf8");
			if (old !== undefined) chmodSync(tmp, statSync(real).mode & 0o777);
			if (readTextIfAny(real) === old) {
				renameSync(tmp, real);
				return "written";
			}
		} finally {
			rmSync(tmp, { force: true });
		}
	}
	return "skipped";
}

/** Where tunelo's block is: none, or start and end each once, in order; anything else throws block_broken. */
function blockSpan(text: string): { start: number; end: number } | undefined {
	const starts = text.split(BLOCK_START).length - 1;
	const ends = text.split(BLOCK_END).length - 1;
	if (starts === 0 && ends === 0) return undefined;
	const start = text.indexOf(BLOCK_START);
	const end = text.indexOf(BLOCK_END);
	if (starts !== 1 || ends !== 1 || end < start) throw new SyncFileError("block_broken");
	return { start, end: end + BLOCK_END.length };
}

/** `text` (LF) with the block holding `lines`, or without it when there are none; a new block goes at the end. */
export function withBlock(text: string, lines: readonly string[]): string {
	const lf = text.replace(/\r\n/g, "\n");
	const block = lines.length === 0 ? "" : [BLOCK_START, ...lines, BLOCK_END].join("\n");
	const span = blockSpan(lf);
	if (span) {
		const before = lf.slice(0, span.start);
		const after = lf.slice(span.end);
		return block !== "" ? before + block + after : (before.replace(/\n+$/, "\n") + after.replace(/^\n+/, "")).replace(/^\n+/, "");
	}
	if (block === "") return lf;
	return lf.trim() === "" ? `${block}\n` : `${lf.replace(/\n*$/, "")}\n\n${block}\n`;
}

/** Whether the text has tunelo's block (throws block_broken for a broken one). */
export const hasBlock = (text: string): boolean => blockSpan(text.replace(/\r\n/g, "\n")) !== undefined;

/** `text` without tunelo's block (and its marks). */
export const outsideBlock = (text: string): string => withBlock(text, []).replace(/\n+$/, "");

/** Lines of `text` outside tunelo's block. */
export function linesOutsideBlock(text: string): number {
	const lf = outsideBlock(text);
	return lf === "" ? 0 : lf.split("\n").length;
}

/** `text` without the lines whose every Markdown link points at `fileName`; each kept line keeps its own line end. */
export function withoutLinksTo(text: string, fileName: string): string {
	const target = (href: string) => href.replace(/^\.\//, "").replace(/#.*$/, "");
	return text
		.split(/(?<=\n)/)
		.filter((line) => {
			const links = [...line.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => target(m[1] ?? ""));
			return links.length === 0 || links.some((l) => l !== fileName);
		})
		.join("")
		.replace(/\r?\n$/, (eol) => (text.endsWith(eol) ? eol : ""));
}

/** Moves a file to `target` (or the next free name beside it), across drives too. */
export function moveAside(source: string, target: string): void {
	let to = target;
	const dot = target.lastIndexOf(".");
	for (let n = 1; existsSync(to); n++) to = dot > target.lastIndexOf("/") && dot > target.lastIndexOf("\\") ? `${target.slice(0, dot)}-${n}${target.slice(dot)}` : `${target}-${n}`;
	mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
	try {
		renameSync(source, to);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
		if (statSync(source).isDirectory()) {
			cpSync(source, to, { recursive: true, errorOnExist: true });
			rmSync(source, { recursive: true });
		} else {
			copyFileSync(source, to);
			unlinkSync(source);
		}
	}
}
