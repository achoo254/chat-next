/**
 * The memory sync's calls to the Knowledge Base on Chat's server, made by
 * the service itself with the machine's sign-in (never through a session):
 * kb_remember, kb_memory_review with every scope, kb_memory_apply, and
 * kb_memory_sync_report, which no session's AI is offered.
 *
 * A paused memory, or a server too old to know the scopes (an MCP schema
 * error: an argument it does not allow, a tool it does not have), stops the
 * whole round (SyncStopped): writing a repository's fact as a general one
 * would put it in every session. A fact the server refuses for itself (a full
 * or hidden topic, a secret, a bound) is FactRefused: its file stays.
 */
import { createHash } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { answerOf } from "../chat-inbox/inbox-messages.ts";
import type { ReviewChange } from "./consolidate-changes.ts";

/** The Knowledge Base tools the sync calls, by tunelo's names (Chat serves them as kb_*). */
export type KbMemoryTool = "remember" | "memory_review" | "memory_apply" | "memory_sync_report" | "rules_read" | "rules_put";
export type KbMemoryCall = (tool: KbMemoryTool, args: Record<string, unknown>) => Promise<CallToolResult>;

/**
 * Chat allows one account about two MCP calls a second, shared by every
 * machine and session of the user (server/internal/chatmcp/handler.go). The
 * sync is background work: it keeps to one call a second, so a first round
 * of hundreds of facts never starves the inbox or a session, and a call
 * Chat turns away as too many waits and goes again instead of ending the
 * round.
 */
export const SYNC_CALL_GAP_MS = 1_000;
const RATE_LIMIT_RETRIES = 5;

function rateLimited(err: unknown): boolean {
	return err instanceof Error && err.message.includes("rate_limited");
}

/** An answer that says, rather than throws, that Chat turned the call away as too many. */
function rateLimitedAnswer(result: CallToolResult): boolean {
	return result.isError === true && result.content.some((c) => c.type === "text" && c.text.includes("rate_limited"));
}

/** `call`, one at a time and at most one a `gapMs`, trying again (with growing waits) when Chat says too many. */
export function pacedCall<T extends string = KbMemoryTool>(
	call: (tool: T, args: Record<string, unknown>) => Promise<CallToolResult>,
	gapMs = SYNC_CALL_GAP_MS,
	sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
): (tool: T, args: Record<string, unknown>) => Promise<CallToolResult> {
	let last = 0;
	let queue: Promise<unknown> = Promise.resolve();
	const once = async (tool: T, args: Record<string, unknown>): Promise<CallToolResult> => {
		for (let attempt = 0; ; attempt++) {
			const wait = last + gapMs * (attempt === 0 ? 1 : 2 ** attempt) - Date.now();
			if (wait > 0) await sleep(wait);
			last = Date.now();
			try {
				const result = await call(tool, args);
				if (!rateLimitedAnswer(result) || attempt >= RATE_LIMIT_RETRIES) return result;
			} catch (err) {
				if (!rateLimited(err) || attempt >= RATE_LIMIT_RETRIES) throw err;
			}
		}
	};
	return (tool, args) => {
		const next = queue.then(() => once(tool, args));
		queue = next.catch(() => undefined);
		return next;
	};
}

/** The round cannot go on; `code` is what the machine reports. */
export class SyncStopped extends Error {
	constructor(readonly code: "memory_paused" | "old_server") {
		super(code);
	}
}

/** A batch refused because a topic changed since it was read: read again next round. */
export class MemoryChanged extends Error {}

/** A call that failed otherwise (the network, the server); the message is a code, never memory text. */
export class CallFailed extends Error {
	/** The server's code word (`kb_…`), when it gave one. */
	constructor(
		message: string,
		readonly code?: string,
	) {
		super(message);
	}
}

/** One fact refused by the server for itself: the file stays, the round goes on. */
export class FactRefused extends Error {}

/** One batch of the tidy-up refused by the server for what it holds: that batch is left, the others go on. */
export class BatchRefused extends Error {}

const SCHEMA_ERROR = /additional propert|unknown (?:field|tool|propert)|unexpected (?:field|propert)|tool .*not found|no such tool/i;
/** The server's own refusals of one fact (rpc/kb_service.go kbErrorCodes, chatmcp invalid_arguments). */
const FACT_REFUSALS = new Set(["kb_invalid", "kb_topic_unavailable", "kb_shared", "kb_secret_detected", "kb_sensitive_off", "kb_never_remembered", "kb_memory_remember_only", "kb_too_large", "kb_op_reused", "invalid_arguments"]);

/** The code word a server error starts its message with (chatmcp answers `{"error":{"code","message"}}`). */
function codeOf(error: string): string | undefined {
	let message = error;
	try {
		const parsed = JSON.parse(error) as { error?: { message?: unknown } };
		if (typeof parsed.error?.message === "string") message = parsed.error.message;
	} catch {
		// Plain text.
	}
	return /^\s*(kb_[a-z_]+|invalid_arguments)\b/.exec(message)?.[1];
}

/** The answer as JSON, or the failure as one of the errors above (the AI kit's tools read their answers here too). */
export function valueOf(tool: string, result: CallToolResult): unknown {
	const answer = answerOf(result);
	if (answer.ok) return answer.value;
	const code = codeOf(answer.error);
	if (code === "kb_memory_paused") throw new SyncStopped("memory_paused");
	if (code === "kb_memory_changed") throw new MemoryChanged(code);
	if (code === undefined && SCHEMA_ERROR.test(answer.error)) throw new SyncStopped("old_server");
	if (tool === "remember" && code !== undefined && FACT_REFUSALS.has(code)) throw new FactRefused(code);
	if (tool === "memory_apply" && code !== undefined && FACT_REFUSALS.has(code)) throw new BatchRefused(code);
	throw new CallFailed(`${tool}: ${code ?? "failed"}`, code);
}

/** The idempotency key of a sync write: the same content gives the same key, so a retry is not written twice. */
function opId(kind: string, content: unknown): string {
	return `sync:${kind}:${createHash("sha256").update(JSON.stringify(content)).digest("hex").slice(0, 40)}`;
}

export interface RememberArgs {
	topic: string;
	fact: string;
	/** "" for a fact of every repository. */
	repo: string;
	/** "" for a fact of every machine. */
	machine: string;
	/**
	 * What the key also rests on: the topic's version as read and the source
	 * read. The server answers a key it saw within 30 days without writing, so
	 * a fact removed and written again must come with a new key.
	 */
	salt: string;
}

export async function remember(call: KbMemoryCall, args: RememberArgs): Promise<void> {
	const input: Record<string, unknown> = { topic: args.topic, fact: args.fact, lang: "vi" };
	if (args.repo !== "") input.repo = args.repo;
	if (args.machine !== "") input.machine = args.machine;
	input.op_id = opId("remember", { ...input, salt: args.salt });
	valueOf("remember", await call("remember", input));
}

/** A memory line as the review reads it. */
export interface TopicLine {
	line: number;
	date: string;
	text: string;
}

/** A memory topic of any scope. */
export interface SyncTopic {
	id: string;
	title: string;
	version: number;
	chatId: number | null;
	sensitive: boolean;
	repo: string;
	machine: string;
	lines: TopicLine[];
	linesLeftOut: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

function topicOf(raw: unknown): SyncTopic | undefined {
	if (!isRecord(raw) || typeof raw.id !== "string" || raw.id === "" || typeof raw.version !== "number") return undefined;
	const lines = Array.isArray(raw.lines)
		? raw.lines.flatMap((l): TopicLine[] => (isRecord(l) && typeof l.line === "number" && typeof l.text === "string" ? [{ line: l.line, date: str(l.date), text: l.text }] : []))
		: [];
	return {
		id: raw.id,
		title: str(raw.title),
		version: raw.version,
		chatId: typeof raw.chat_id === "number" ? raw.chat_id : null,
		sensitive: raw.sensitive === true,
		repo: str(raw.repo),
		machine: str(raw.machine),
		lines,
		linesLeftOut: typeof raw.lines_left_out === "number" ? raw.lines_left_out : 0,
	};
}

/** Pages read at most in one go (20 topics each). */
const MAX_PAGES = 500;

/** Every memory topic of every scope, page after page. */
export async function readAllTopics(call: KbMemoryCall): Promise<SyncTopic[]> {
	const topics: SyncTopic[] = [];
	let offset = 0;
	for (let page = 0; page < MAX_PAGES; page++) {
		const value = valueOf("memory_review", await call("memory_review", { all_scopes: true, offset, limit: 20 }));
		if (!isRecord(value)) throw new CallFailed("memory_review: not an object");
		if (value.paused === true) throw new SyncStopped("memory_paused");
		for (const raw of Array.isArray(value.topics) ? value.topics : []) {
			const topic = topicOf(raw);
			if (topic) topics.push(topic);
		}
		const next = typeof value.next_offset === "number" ? value.next_offset : 0;
		if (next <= offset) break;
		offset = next;
	}
	return topics;
}

/** Applies one batch of changes the machine's AI proposed (MemoryChanged when a topic moved on). */
export async function applyChanges(call: KbMemoryCall, changes: readonly ReviewChange[]): Promise<void> {
	valueOf("memory_apply", await call("memory_apply", { changes, op_id: opId("apply", changes) }));
}

export interface SyncReport {
	machine: string;
	tools: string[];
	stage: "seen" | "harvest" | "render" | "consolidate";
	count?: number;
	error?: string;
	want_lease?: boolean;
}

/** Records what the machine did; with want_lease, whether it now holds the lease to tidy the memory. */
export async function reportSync(call: KbMemoryCall, report: SyncReport): Promise<{ lease: boolean }> {
	const value = valueOf("memory_sync_report", await call("memory_sync_report", { ...report }));
	return { lease: isRecord(value) && value.lease === true };
}
