// The read-only ticket of a reply analysis (TicketScope "read-only"): its AI
// turn may call exactly the tools named here, by group, and nothing else:
// no write tool (Localman's send_request and create_collection_node
// included), no tool that writes at once without being a write tool (kb's
// remember), no recall of the user's other AI sessions, no secrets, browser
// or Advisor. The list is written out on purpose instead of derived from
// `writeTools`, so a tool an app adds later stays out until it is named here.
// Each ticket also has a budget of tool calls, and every result is cut to a
// size, so one turn cannot read without end. A turn gets a ticket of its own.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { exposedToolName, type GroupName } from "./groups.ts";

/** The tools of the app servers' groups a read-only ticket may call. */
export const READ_ONLY_APP_TOOLS: Readonly<Partial<Record<GroupName, readonly string[]>>> = {
	chat: ["get_me", "list_chats", "get_chat", "get_messages", "search_messages", "get_users", "get_forum_topics", "search_users", "resolve_username", "list_people", "get_contacts"],
	// The Knowledge Base in Chat (kb_* on its server): its reads; open_original only names a document to open.
	kb: ["search", "get_document", "list_spaces", "recent", "list_documents", "open_original", "memory_index"],
	hanhtrinh: ["get_profile_summary", "compare_income_years", "search_history", "get_plan_progress", "get_artwork_status", "get_assessment_context"],
	// The headers of the user's own requests in list_history and get_history_entry are masked like any session's (groups.ts maskHeaderTools).
	localman: ["list_collections", "get_collection", "search_collections", "list_history", "get_history_entry", "list_machines", "list_machine_ports", "list_workspaces"],
};

/**
 * The tools of a metric board analysis's ticket (metrics-analysis/): the
 * chat's read-only metrics_* tools only, which answer numbers and names and
 * never a message or a file.
 */
export const METRICS_READ_ONLY_TOOLS: Readonly<Partial<Record<GroupName, readonly string[]>>> = {
	chat: ["metrics_boards", "metrics_series", "metrics_alerts", "metrics_suggestions"],
};

/**
 * The tools of the «Tình báo» bot's AI check (intel-triage/): the chat's
 * message search only, to see whether the owner's chats already mention
 * what a news item names. The item and the machine's dependency names come
 * in the prompt; no file, no write tool.
 */
export const INTEL_TRIAGE_READ_ONLY_TOOLS: Readonly<Partial<Record<GroupName, readonly string[]>>> = {
	chat: ["search_messages"],
};

/** What a read-only ticket may call, and whether its results are kept for the run to check. */
export interface ReadOnlyScope {
	tools: Readonly<Partial<Record<GroupName, readonly string[]>>>;
	maxCalls: number;
	/** The text of each result the turn read is kept (ReadOnlyRuns.texts). */
	keepResults: boolean;
}

/** Tool calls one ticket (one turn) may make. */
export const READ_ONLY_MAX_CALLS = 8;

/** The reply assistant's scope. */
export const REPLY_SCOPE: ReadOnlyScope = { tools: READ_ONLY_APP_TOOLS, maxCalls: READ_ONLY_MAX_CALLS, keepResults: false };
/** A metric board analysis's scope: its results are kept, as every number it writes is checked against them. */
export const METRICS_SCOPE: ReadOnlyScope = { tools: METRICS_READ_ONLY_TOOLS, maxCalls: READ_ONLY_MAX_CALLS, keepResults: true };
/** An AI check of a news item's scope. */
export const INTEL_TRIAGE_SCOPE: ReadOnlyScope = { tools: INTEL_TRIAGE_READ_ONLY_TOOLS, maxCalls: READ_ONLY_MAX_CALLS, keepResults: false };
/** Characters of one result an AI turn reads; the rest is cut with a note. */
export const READ_ONLY_RESULT_MAX_CHARS = 16 * 1024;

export const CALLS_SPENT = `This analysis has used its ${READ_ONLY_MAX_CALLS} tool calls: answer now with what you have, and name what you could not check.`;
export const NOT_READ_ONLY = "This analysis may only read: this tool is not one it may call.";

/** Whether a read-only ticket of `tools` (the reply assistant's by default) may call `tool` of `group`. */
export function readOnlyAllows(group: string, tool: string, tools = READ_ONLY_APP_TOOLS): boolean {
	const names = Object.hasOwn(tools, group) ? tools[group as GroupName] : undefined;
	return names?.includes(tool) ?? false;
}

/** Every tool name (as tunelo's MCP serves it) a read-only ticket of `tools` may call: the AI's own allow list. */
export function readOnlyExposedNames(tools = READ_ONLY_APP_TOOLS): string[] {
	return Object.entries(tools).flatMap(([group, names]) => (names ?? []).map((tool) => exposedToolName(group as GroupName, tool)));
}

/** `text` cut to `max` characters, saying so. */
export function cutText(text: string, max = READ_ONLY_RESULT_MAX_CHARS): string {
	return text.length > max ? `${text.slice(0, max)}\n… (cut at ${READ_ONLY_RESULT_MAX_CHARS} characters: ask for less)` : text;
}

/** A result cut to READ_ONLY_RESULT_MAX_CHARS of text overall. */
export function limitResult(result: CallToolResult): CallToolResult {
	let left = READ_ONLY_RESULT_MAX_CHARS;
	const content = result.content.flatMap((item) => {
		if (item.type !== "text") return [];
		if (left <= 0) return [];
		const text = cutText(item.text, left);
		left -= item.text.length;
		return [{ ...item, text }];
	});
	return { ...result, content };
}

/** The live read-only tickets, what each may call, the tool calls each has made and, when kept, what they read. */
export class ReadOnlyRuns {
	private readonly runs = new Map<string, { calls: number; scope: ReadOnlyScope; texts: string[] }>();

	start(ticket: string, scope: ReadOnlyScope = REPLY_SCOPE): void {
		this.runs.set(ticket, { calls: 0, scope, texts: [] });
	}

	/** Whether the ticket's run may call `tool` of `group` (false for no run). */
	allows(ticket: string, group: string, tool: string): boolean {
		const run = this.runs.get(ticket);
		return run !== undefined && readOnlyAllows(group, tool, run.scope.tools);
	}

	/** Keeps the text a call of the run read, when its scope keeps results. */
	keep(ticket: string, result: CallToolResult): void {
		const run = this.runs.get(ticket);
		if (!run?.scope.keepResults) return;
		for (const item of result.content) if (item.type === "text") run.texts.push(item.text);
	}

	/** The texts the run's calls read (kept ones only). */
	texts(ticket: string): readonly string[] {
		return this.runs.get(ticket)?.texts ?? [];
	}

	/**
	 * Counts one call; false once the run's budget is spent (or the ticket is
	 * no run). It checks and counts in one step of the one service process, so
	 * calls made at the same time never pass the budget together.
	 */
	take(ticket: string): boolean {
		const run = this.runs.get(ticket);
		if (!run || run.calls >= run.scope.maxCalls) return false;
		run.calls++;
		return true;
	}

	calls(ticket: string): number {
		return this.runs.get(ticket)?.calls ?? 0;
	}

	end(ticket: string): void {
		this.runs.delete(ticket);
	}
}
