/**
 * The memory files of the machine's AI tools, rendered from the memory on
 * Chat: the topics of every machine or this one, of no chat, and never a
 * sensitive one.
 *
 * - Claude Code, per synced project: one `kb-<slug>.md` per topic of the
 *   project's repository, of this machine and of everywhere, and one line each
 *   in tunelo's block of MEMORY.md (everything else kept). Claude reads the
 *   first 200 lines of MEMORY.md: past that, the general topics go into one
 *   `kb-global.md` behind one line.
 * - Codex and Antigravity: `<data>/memory-sync/render/global.md` and one
 *   `<repo>.md` per repository, named in tunelo's block of `~/.codex/AGENTS.md`
 *   and `~/.gemini/GEMINI.md` (only where the tool's folder exists).
 *
 * Only tunelo's unchanged files are replaced or removed. A target that fails
 * does not stop the others; its error code alone is reported.
 */
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { SyncTopic } from "./kb-memory-client.ts";
import { errorCode, hasBlock, linesOutsideBlock, readTextIfAny, withBlock, writeTextFile } from "./memory-files.ts";
import type { ClaudeProject } from "./memory-sources.ts";
import { clip, factOfLine, oneLine, parseMemoryFile, readSyncMark, renderMemoryFile, repoSlug, slugOf, untouchedRendering } from "./memory-text.ts";

export const GLOBAL_FILE = "kb-global.md";
const MAX_INDEX_LINES = 200;

export interface RenderResult {
	/** The topics written. */
	written: Set<string>;
	/** The codes of the targets that failed. */
	errors: string[];
}

export function topicsForMachine(topics: readonly SyncTopic[], machine: string): SyncTopic[] {
	return topics.filter((t) => t.chatId === null && !t.sensitive && (t.machine === "" || t.machine === machine));
}

export function topicFileName(t: SyncTopic): string {
	return `kb-${slugOf(t.title)}-${t.id.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8)}.md`;
}

const summaryOf = (t: SyncTopic): string => clip(factOfLine(t.lines.at(-1)?.text ?? t.title), 150);

/** A topic's lines as a bulleted list, dates kept. */
const topicBody = (t: SyncTopic): string => t.lines.map((l) => (/^\s*[-*]\s/.test(l.text) ? l.text.trim() : `- ${l.text.trim()}`)).join("\n");

const section = (t: SyncTopic): string => `## ${oneLine(t.title)}\n\n${topicBody(t)}`;

/** Runs one target's write; a failure is recorded by its code. */
function attempt(errors: string[], write: () => void): void {
	try {
		write();
	} catch (err) {
		errors.push(errorCode(err));
	}
}

/** Writes a rendering unless the file is someone else's or was edited. */
const writeRendering = (path: string, text: string): void =>
	void writeTextFile(path, (old) => (old === undefined || untouchedRendering(parseMemoryFile(old)) ? text : null));

export function renderClaudeProject(project: ClaudeProject, machineTopics: readonly SyncTopic[]): RenderResult {
	const out: RenderResult = { written: new Set(), errors: [] };
	const repo = project.target.kind === "repo" ? project.target.repo : "";
	const scoped = machineTopics.filter((t) => (t.repo !== "" ? t.repo === repo : t.machine !== ""));
	const general = machineTopics.filter((t) => t.repo === "" && t.machine === "");
	const indexPath = join(project.memoryDir, "MEMORY.md");
	let room = MAX_INDEX_LINES;
	let indexOk = true;
	attempt(out.errors, () => {
		indexOk = false;
		room = MAX_INDEX_LINES - linesOutsideBlock(readTextIfAny(indexPath) ?? "") - 3;
		indexOk = true;
	});
	const gather = scoped.length + general.length > room;
	const files = new Map<string, string>();
	const entries: string[] = [];
	const link = (title: string, file: string, summary: string) => `- [${oneLine(title).replace(/\[/g, "(").replace(/\]/g, ")")}](${file}) — ${summary}`;
	for (const t of gather ? scoped : [...scoped, ...general]) {
		files.set(topicFileName(t), renderMemoryFile(t.title, summaryOf(t), { topicId: t.id, version: t.version, repo: t.repo, machine: t.machine }, topicBody(t)));
		entries.push(link(t.title, topicFileName(t), summaryOf(t)));
	}
	if (gather && general.length > 0) {
		const summary = `${general.length} chủ đề trí nhớ chung`;
		files.set(GLOBAL_FILE, renderMemoryFile("Trí nhớ chung", summary, { topicId: "global", version: general.length }, general.map(section).join("\n\n")));
		const kept = Math.max(0, room - 2);
		if (entries.length > kept) entries.splice(kept, entries.length, `- … còn ${entries.length - kept} chủ đề của dự án trong các tệp kb-*.md của thư mục này`);
		entries.unshift(link("Trí nhớ chung", GLOBAL_FILE, summary));
		entries.splice(Math.max(0, room));
	}
	for (const [name, text] of files) attempt(out.errors, () => writeRendering(join(project.memoryDir, name), text));
	for (const t of [...scoped, ...general]) out.written.add(t.id);
	attempt(out.errors, () => removeStale(project.memoryDir, new Set(files.keys())));
	// A MEMORY.md that could not be read (a broken block) is left as it is.
	if (indexOk) attempt(out.errors, () => void writeTextFile(indexPath, (old) => (entries.length > 0 || hasBlock(old ?? "") ? withBlock(old ?? "", entries) : null)));
	return out;
}

/** Removes tunelo's unchanged `kb-*.md` files whose topic is gone. */
function removeStale(memoryDir: string, keep: ReadonlySet<string>): void {
	if (!existsSync(memoryDir)) return;
	for (const name of readdirSync(memoryDir).filter((n) => n.startsWith("kb-") && n.endsWith(".md") && !keep.has(n))) {
		const file = parseMemoryFile(readTextIfAny(join(memoryDir, name)) ?? "");
		if (readSyncMark(file.fields) && untouchedRendering(file)) rmSync(join(memoryDir, name), { force: true });
	}
}

export const renderFolder = (dataDir: string): string => join(dataDir, "memory-sync", "render");

export function renderOtherTools(dataDir: string, home: string, machineTopics: readonly SyncTopic[]): RenderResult {
	const out: RenderResult = { written: new Set(), errors: [] };
	const targets = [
		...(existsSync(join(home, ".codex")) ? [join(home, ".codex", "AGENTS.md")] : []),
		...(existsSync(join(home, ".gemini")) ? [join(home, ".gemini", "GEMINI.md")] : []),
	];
	if (targets.length === 0) return out;
	const folder = renderFolder(dataDir);
	const byRepo = new Map<string, SyncTopic[]>();
	for (const t of machineTopics) if (t.repo !== "") byRepo.set(t.repo, [...(byRepo.get(t.repo) ?? []), t]);
	const repos = [...byRepo.keys()].sort();
	const intro = "Trí nhớ đồng bộ từ Knowledge của Chat bởi tunelo. Chỉ đọc: sửa trên trang Trí nhớ, tệp này được viết lại.";
	const fileText = (heading: string, topics: readonly SyncTopic[]) => [`# ${heading}`, "", intro, "", ...topics.map((t) => `${section(t)}\n`)].join("\n");
	const files = new Map([["global.md", fileText("Trí nhớ chung", machineTopics.filter((t) => t.repo === ""))]]);
	for (const repo of repos) files.set(`${repoSlug(repo)}.md`, fileText(`Trí nhớ của repo ${repo}`, byRepo.get(repo) ?? []));
	for (const [name, text] of files) attempt(out.errors, () => void writeTextFile(join(folder, name), () => text));
	attempt(out.errors, () => {
		for (const name of readdirSync(folder)) if (name.endsWith(".md") && !files.has(name)) rmSync(join(folder, name), { force: true });
	});
	const block = [
		"## Trí nhớ đồng bộ (tunelo)",
		"",
		"Trí nhớ của người dùng, đồng bộ từ Knowledge của Chat. Đọc trước khi làm việc; chỉ đọc, không sửa các tệp này.",
		`- Mọi nơi: ${join(folder, "global.md")}`,
		...repos.map((repo) => `- Khi làm trong repo có remote origin \`${repo}\`: ${join(folder, `${repoSlug(repo)}.md`)}`),
	];
	for (const path of targets) attempt(out.errors, () => void writeTextFile(path, (old) => withBlock(old ?? "", block)));
	if (out.errors.length < targets.length + files.size) for (const t of machineTopics) out.written.add(t.id);
	return out;
}
