// The read-only ticket of a reply analysis (TicketScope "read-only"): its AI
// turn may call exactly the tools named here, by group, and nothing else:
// no write tool, no tool that writes at once without being a write tool
// (kb's remember), no recall of the user's other AI sessions, no secrets,
// browser or Advisor. The list is written out on purpose instead of derived
// from `writeTools`, so a tool an app adds later stays out until it is named
// here. Each run also has a budget of tool calls, and every result is cut to
// a size, so one turn cannot read without end.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { exposedToolName, type GroupName } from "./groups.ts";
import type { ToolTable } from "./groups.ts";
import { WORK_FACTS_GROUP, WORK_FACTS_TOOLS } from "./work-facts/work-facts-tools.ts";

/** The tools of the app servers' groups a read-only ticket may call. */
export const READ_ONLY_APP_TOOLS: Readonly<Partial<Record<GroupName, readonly string[]>>> = {
	chat: ["get_me", "list_chats", "get_chat", "get_messages", "search_messages", "get_users", "get_forum_topics", "search_users", "resolve_username", "list_people", "get_contacts"],
	kb: ["search", "get_document", "list_spaces", "recent", "memory_index"],
	hanhtrinh: ["get_profile_summary", "compare_income_years", "search_history", "get_plan_progress", "get_artwork_status", "get_assessment_context"],
};

/** Tool calls one run may make. */
export const READ_ONLY_MAX_CALLS = 8;
/** Characters of one result an AI turn reads; the rest is cut with a note. */
export const READ_ONLY_RESULT_MAX_CHARS = 16 * 1024;

export const CALLS_SPENT = `This analysis has used its ${READ_ONLY_MAX_CALLS} tool calls: answer now with what you have, and name what you could not check.`;
export const NOT_READ_ONLY = "This analysis may only read: this tool is not one it may call.";

/** Whether a read-only ticket may call `tool` of `group`. */
export function readOnlyAllows(group: string, tool: string): boolean {
	if (group === WORK_FACTS_GROUP) return WORK_FACTS_TOOLS.includes(tool);
	const names = Object.hasOwn(READ_ONLY_APP_TOOLS, group) ? READ_ONLY_APP_TOOLS[group as GroupName] : undefined;
	return names?.includes(tool) ?? false;
}

/** Every tool name (as tunelo's MCP serves it) a read-only ticket may call: the AI's own allow list. */
export function readOnlyExposedNames(): string[] {
	const app = Object.entries(READ_ONLY_APP_TOOLS).flatMap(([group, tools]) => (tools ?? []).map((tool) => exposedToolName(group as GroupName, tool)));
	return [...app, ...WORK_FACTS_TOOLS.map((tool) => `${WORK_FACTS_GROUP}_${tool}`)];
}

/** A result cut to READ_ONLY_RESULT_MAX_CHARS of text overall. */
export function limitResult(result: CallToolResult): CallToolResult {
	let left = READ_ONLY_RESULT_MAX_CHARS;
	const content = result.content.flatMap((item) => {
		if (item.type !== "text") return [];
		if (left <= 0) return [];
		const text = item.text.length > left ? `${item.text.slice(0, left)}\n… (cut at ${READ_ONLY_RESULT_MAX_CHARS} characters: ask for less)` : item.text;
		left -= item.text.length;
		return [{ ...item, text }];
	});
	return { ...result, content };
}

interface Run {
	calls: number;
	maxCalls: number;
	workFacts?: ToolTable;
}

/** The live read-only tickets: their call budget and their work facts tools. */
export class ReadOnlyRuns {
	private readonly runs = new Map<string, Run>();

	start(ticket: string, opts: { workFacts?: ToolTable; maxCalls?: number } = {}): void {
		this.runs.set(ticket, { calls: 0, maxCalls: opts.maxCalls ?? READ_ONLY_MAX_CALLS, ...(opts.workFacts ? { workFacts: opts.workFacts } : {}) });
	}

	/** Counts one call; false once the run's budget is spent (or the ticket is no run). */
	take(ticket: string): boolean {
		const run = this.runs.get(ticket);
		if (!run || run.calls >= run.maxCalls) return false;
		run.calls++;
		return true;
	}

	calls(ticket: string): number {
		return this.runs.get(ticket)?.calls ?? 0;
	}

	workFacts(ticket: string): ToolTable | undefined {
		return this.runs.get(ticket)?.workFacts;
	}

	end(ticket: string): void {
		this.runs.delete(ticket);
	}
}
