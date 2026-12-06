/**
 * The AI sessions this machine keeps on disk, read as plain turns for the
 * session distiller (session-distill.ts): Claude Code's transcripts
 * (`<claude home>/projects/<key>/<session>.jsonl`, every account's home) and
 * Codex's (`~/.codex/sessions/<y>/<m>/<d>/rollout-*.jsonl`). Only what the
 * user and the AI wrote is kept, a tool call by its name only; a tool's
 * output (files, command results) never is. Nothing here leaves the machine.
 */
import { closeSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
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

/** Largest transcript file read; a longer one is read from its last bytes only. */
export const TRANSCRIPT_MAX_BYTES = 8 * 1024 * 1024;

function files(dir: string, keep: (name: string) => boolean): string[] {
	try {
		return readdirSync(dir, { withFileTypes: true })
			.filter((e) => e.isFile() && keep(e.name))
			.map((e) => join(dir, e.name));
	} catch {
		return [];
	}
}

function dirs(dir: string): string[] {
	try {
		return readdirSync(dir, { withFileTypes: true })
			.filter((e) => e.isDirectory())
			.map((e) => join(dir, e.name));
	} catch {
		return [];
	}
}

/**
 * The sessions of every Claude home and of Codex, newest first, at most
 * `limit`, each written to last at least `idleMs` ago (one still going is
 * left for later). A transcript reached twice (a profile linking the
 * machine's folder) counts once.
 */
export function findSessions(claudeHomes: readonly string[], codexHome: string, opts: { limit: number; idleMs: number; now: number }): SessionRef[] {
	const found = new Map<string, SessionRef>();
	const add = (tool: SessionTool, path: string, id: string) => {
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
		for (const project of dirs(join(home, "projects"))) {
			for (const path of files(project, (n) => n.endsWith(".jsonl"))) add("claude", path, basename(path, ".jsonl"));
		}
	}
	for (const year of dirs(join(codexHome, "sessions"))) {
		for (const month of dirs(year)) {
			for (const day of dirs(month)) {
				for (const path of files(day, (n) => n.startsWith("rollout-") && n.endsWith(".jsonl"))) add("codex", path, basename(path, ".jsonl").replace(/^rollout-/, ""));
			}
		}
	}
	return [...found.values()].sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, opts.limit);
}

/** The file's text, its last TRANSCRIPT_MAX_BYTES when longer (the first, cut line dropped). */
function readTail(path: string): string {
	const size = statSync(path).size;
	if (size <= TRANSCRIPT_MAX_BYTES) return readFileSync(path, "utf8");
	const fd = openSync(path, "r");
	try {
		const buf = Buffer.alloc(TRANSCRIPT_MAX_BYTES);
		readSync(fd, buf, 0, TRANSCRIPT_MAX_BYTES, size - TRANSCRIPT_MAX_BYTES);
		const text = buf.toString("utf8");
		return text.slice(text.indexOf("\n") + 1);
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

/** Claude Code's transcript: the main thread's user and assistant turns (no side chain, no tool result, no system note). */
export function parseClaudeTranscript(text: string): Transcript {
	const out: Transcript = { cwd: "", turns: [] };
	for (const line of text.split("\n")) {
		const r = record(line);
		if (r === undefined || r.isSidechain === true || r.isMeta === true) continue;
		if (out.cwd === "" && str(r.cwd) !== "") out.cwd = str(r.cwd);
		const type = str(r.type);
		if (type !== "user" && type !== "assistant") continue;
		const message = r.message as Record<string, unknown> | undefined;
		const body = contentText(message?.content).trim();
		// A user line holding only tool results, or a command's own echo, says nothing the user wrote.
		if (body === "" || body.startsWith("<command-") || body.startsWith("<local-command")) continue;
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
	const text = readTail(session.path);
	return session.tool === "claude" ? parseClaudeTranscript(text) : parseCodexTranscript(text);
}
