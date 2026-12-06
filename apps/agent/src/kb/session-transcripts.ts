/**
 * The AI sessions this machine keeps on disk, read as plain turns for the
 * session distiller (session-distill.ts): Claude Code's transcripts
 * (`<claude home>/projects/<key>/<session>.jsonl`, every account's home) and
 * Codex's (`<codex home>/sessions/<y>/<m>/<d>/rollout-*.jsonl`). Only what the
 * user typed and what the AI answered is kept, a tool call by its name only:
 * never a tool's or a subagent's output, a hook's note, a shell's output or
 * the summary Claude Code writes when it compacts. Nothing here leaves the
 * machine.
 */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, type Dirent } from "node:fs";
import { basename, join } from "node:path";

export type SessionTool = "claude" | "codex";

export interface SessionRef {
	tool: SessionTool;
	path: string;
	/** The session id (the transcript's file name for Claude Code, the rollout's id for Codex). */
	id: string;
	/** Last written, Unix milliseconds. */
	mtimeMs: number;
}

export interface Turn {
	role: "user" | "assistant";
	text: string;
}

export interface Transcript {
	/** The working folder the session ran in; "" when it records none. */
	cwd: string;
	turns: Turn[];
}

/** A transcript longer than HEAD + TAIL bytes is read from its start and its end only. */
export const TRANSCRIPT_HEAD_BYTES = 2 * 1024 * 1024;
export const TRANSCRIPT_TAIL_BYTES = 6 * 1024 * 1024;

/** An entry's kind, a link followed (a profile's folders are junctions to the machine's). */
function kindOf(dir: string, e: Dirent): "file" | "dir" | undefined {
	if (e.isFile()) return "file";
	if (e.isDirectory()) return "dir";
	if (!e.isSymbolicLink()) return undefined;
	try {
		const s = statSync(join(dir, e.name));
		return s.isFile() ? "file" : s.isDirectory() ? "dir" : undefined;
	} catch {
		return undefined;
	}
}

function entries(dir: string, want: "file" | "dir"): string[] {
	try {
		return readdirSync(dir, { withFileTypes: true })
			.filter((e) => kindOf(dir, e) === want)
			.map((e) => join(dir, e.name));
	} catch {
		return [];
	}
}

/**
 * The sessions of every Claude home and of Codex, newest first, at most
 * `limit`, each written to last at least `idleMs` ago (one still going is
 * left for later) and not in `exclude` (by id, lower case). A transcript
 * reached twice (a profile linking the machine's folder) counts once.
 */
export function findSessions(
	claudeHomes: readonly string[],
	codexHome: string,
	opts: { limit: number; idleMs: number; now: number; exclude?: ReadonlySet<string> },
): SessionRef[] {
	const found = new Map<string, SessionRef>();
	const add = (tool: SessionTool, path: string, id: string) => {
		if (opts.exclude?.has(id.toLowerCase())) return;
		let real: string;
		let mtimeMs: number;
		try {
			real = realpathSync(path);
			mtimeMs = statSync(real).mtimeMs;
		} catch {
			return;
		}
		if (opts.now - mtimeMs < opts.idleMs || found.has(real)) return;
		found.set(real, { tool, path: real, id, mtimeMs });
	};
	for (const home of claudeHomes) {
		for (const project of entries(join(home, "projects"), "dir")) {
			for (const path of entries(project, "file")) if (path.endsWith(".jsonl")) add("claude", path, basename(path, ".jsonl"));
		}
	}
	for (const year of entries(join(codexHome, "sessions"), "dir")) {
		for (const month of entries(year, "dir")) {
			for (const day of entries(month, "dir")) {
				for (const path of entries(day, "file")) {
					const name = basename(path);
					if (name.startsWith("rollout-") && name.endsWith(".jsonl")) add("codex", path, basename(name, ".jsonl").replace(/^rollout-/, ""));
				}
			}
		}
	}
	return [...found.values()].sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, opts.limit);
}

/**
 * The AI session ids of tunelo's own threads that are never distilled: a Chat
 * conversation's session (its chat may be hidden from AI or have memory off,
 * and it may hold other people's messages), an Advisor thread, any thread
 * opened with memory off or that took in other people's messages. Read from
 * `<data dir>/threads/<id>/meta.json`; lower case.
 */
export function tuneloKeptSessions(dataDir: string): Set<string> {
	const out = new Set<string>();
	for (const thread of entries(join(dataDir, "threads"), "dir")) {
		const path = join(thread, "meta.json");
		if (!existsSync(path)) continue;
		try {
			const meta = JSON.parse(readFileSync(path, "utf8")) as { chatId?: string; kind?: string; memoryOff?: boolean; fromOthers?: boolean; segments?: { sessionId?: string }[] };
			if (meta.chatId === undefined && meta.kind !== "advisor" && meta.memoryOff !== true && meta.fromOthers !== true) continue;
			for (const seg of meta.segments ?? []) if (seg.sessionId) out.add(seg.sessionId.toLowerCase());
		} catch {
			// A thread whose meta cannot be read keeps nothing out; its sessions are judged like any other.
		}
	}
	return out;
}

function readRange(fd: number, start: number, length: number): string {
	const buf = Buffer.alloc(length);
	const n = readSync(fd, buf, 0, length, start);
	return buf.subarray(0, n).toString("utf8");
}

/** The file's text; a long one as its first and last bytes, the lines cut at either edge dropped. */
function readHeadAndTail(path: string): string {
	const size = statSync(path).size;
	if (size <= TRANSCRIPT_HEAD_BYTES + TRANSCRIPT_TAIL_BYTES) return readFileSync(path, "utf8");
	const fd = openSync(path, "r");
	try {
		const head = readRange(fd, 0, TRANSCRIPT_HEAD_BYTES);
		const tail = readRange(fd, size - TRANSCRIPT_TAIL_BYTES, TRANSCRIPT_TAIL_BYTES);
		return `${head.slice(0, head.lastIndexOf("\n"))}\n${tail.slice(tail.indexOf("\n") + 1)}`;
	} finally {
		closeSync(fd);
	}
}

function record(line: string): Record<string, unknown> | undefined {
	try {
		const v: unknown = JSON.parse(line);
		return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** The words of a message's content: its text blocks, a tool call as `[tool: Name]`; a tool's result never. */
function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block === null || typeof block !== "object") continue;
		const b = block as Record<string, unknown>;
		const type = str(b.type);
		if (type === "text" || type === "input_text" || type === "output_text") parts.push(str(b.text));
		else if (type === "tool_use") parts.push(`[tool: ${str(b.name)}]`);
	}
	return parts.join("\n").trim();
}

/** User lines Claude Code writes itself: a background task's result, a shell's input and output, a hook's note. */
const MACHINE_WRITTEN = /^<(task-notification|bash-input|bash-stdout|bash-stderr|user-prompt-submit-hook|local-command-stdout|local-command-stderr|local-command-caveat)>/;
/** Notes the harness puts inside a user's turn; they are not the user's words. */
const REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;

/** A slash command's line: its arguments, the part the user typed; "" when it has none. */
function commandArgs(body: string): string {
	const m = /<command-args>([\s\S]*?)<\/command-args>/.exec(body);
	return m?.[1]?.trim() ?? "";
}

/** Claude Code's transcript: the main thread's user and assistant turns. */
export function parseClaudeTranscript(text: string): Transcript {
	const out: Transcript = { cwd: "", turns: [] };
	for (const line of text.split("\n")) {
		const r = record(line);
		if (r === undefined) continue;
		if (out.cwd === "" && str(r.cwd) !== "") out.cwd = str(r.cwd);
		if (r.isSidechain === true || r.isMeta === true || r.isCompactSummary === true || r.isVisibleInTranscriptOnly === true || r.toolUseResult !== undefined) continue;
		const type = str(r.type);
		if (type !== "user" && type !== "assistant") continue;
		const message = r.message as Record<string, unknown> | undefined;
		let body = contentText(message?.content).replace(REMINDER, "").trim();
		if (MACHINE_WRITTEN.test(body)) continue;
		if (body.startsWith("<command-")) body = commandArgs(body);
		if (body === "") continue;
		out.turns.push({ role: type, text: body });
	}
	return out;
}

/** Codex's rollout: its session_meta's cwd, then the user and assistant messages. */
export function parseCodexTranscript(text: string): Transcript {
	const out: Transcript = { cwd: "", turns: [] };
	for (const line of text.split("\n")) {
		const r = record(line);
		const payload = r?.payload as Record<string, unknown> | undefined;
		if (r === undefined || payload === undefined) continue;
		if (str(r.type) === "session_meta" && out.cwd === "") out.cwd = str(payload.cwd);
		if (str(r.type) !== "response_item" || str(payload.type) !== "message") continue;
		const role = str(payload.role);
		if (role !== "user" && role !== "assistant") continue;
		const body = contentText(payload.content).trim();
		// Codex puts its own instructions and environment notes in user messages.
		if (body === "" || body.startsWith("<environment_context>") || body.startsWith("<user_instructions>") || body.startsWith("# AGENTS.md")) continue;
		out.turns.push({ role, text: body });
	}
	return out;
}

export function readTranscript(session: SessionRef): Transcript {
	const text = readHeadAndTail(session.path);
	return session.tool === "claude" ? parseClaudeTranscript(text) : parseCodexTranscript(text);
}
