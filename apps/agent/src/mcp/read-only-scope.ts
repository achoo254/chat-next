// The read-only ticket of a reply analysis (TicketScope "read-only"): its AI
// turn may call exactly the tools named here, by group, and nothing else:
// no write tool, no tool that writes at once without being a write tool
// (kb's remember), no recall of the user's other AI sessions, no secrets,
// browser or Advisor. The list is written out on purpose instead of derived
// from `writeTools`, so a tool an app adds later stays out until it is named
// here. Each ticket also has a budget of tool calls, and every result is cut
// to a size, so one turn cannot read without end. A turn gets a ticket of its
// own; calls that go straight to another MCP server count in the same budget
// (read-only-hooks.ts).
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

/** Tool calls one ticket (one turn) may make, those to another MCP server included. */
export const READ_ONLY_MAX_CALLS = 8;
/**
 * Schemas of direct tools are loaded by searching: at most this many searches
 * a turn, of at most this many tools each. They read no data, so they are
 * counted apart from the calls; together they bound what they add to every
 * later request (a schema is a few KB).
 */
export const READ_ONLY_MAX_SEARCHES = 3;
export const READ_ONLY_SEARCH_TOOLS = 5;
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

interface Run {
	calls: number;
	maxCalls: number;
	workFacts?: ToolTable;
	/** The tools of other MCP servers the turn may call, by the AI's name for them (`mcp__<server>__<tool>`). */
	direct: ReadonlySet<string>;
	/** Searches for those tools' schemas made so far. */
	searches: number;
	/** The filtered answers of those tools the turn was given. */
	filtered: Set<string>;
}

/** The live read-only tickets: their call budget, their work facts tools and the direct tools they may call. */
export class ReadOnlyRuns {
	private readonly runs = new Map<string, Run>();

	start(ticket: string, opts: { workFacts?: ToolTable; maxCalls?: number; direct?: readonly string[] } = {}): void {
		this.runs.set(ticket, { calls: 0, maxCalls: opts.maxCalls ?? READ_ONLY_MAX_CALLS, direct: new Set(opts.direct ?? []), searches: 0, filtered: new Set(), ...(opts.workFacts ? { workFacts: opts.workFacts } : {}) });
	}

	/**
	 * Counts one call; false once the run's budget is spent (or the ticket is
	 * no run). It checks and counts in one step of the one service process, so
	 * calls made at the same time never pass the budget together.
	 */
	take(ticket: string): boolean {
		const run = this.runs.get(ticket);
		if (!run || run.calls >= run.maxCalls) return false;
		run.calls++;
		return true;
	}

	calls(ticket: string): number {
		return this.runs.get(ticket)?.calls ?? 0;
	}

	/** Counts one search, as take() counts a call; false for a turn without direct tools. */
	takeSearch(ticket: string): boolean {
		const run = this.runs.get(ticket);
		if (!run || run.direct.size === 0 || run.searches >= READ_ONLY_MAX_SEARCHES) return false;
		run.searches++;
		return true;
	}

	/** The turn may call this tool of another MCP server. */
	allowsDirect(ticket: string, tool: string): boolean {
		return this.runs.get(ticket)?.direct.has(tool) ?? false;
	}

	/** Keeps a filtered answer the turn is given. */
	keepFiltered(ticket: string, text: string): void {
		this.runs.get(ticket)?.filtered.add(text);
	}

	wasFiltered(ticket: string, text: string): boolean {
		return this.runs.get(ticket)?.filtered.has(text) ?? false;
	}

	workFacts(ticket: string): ToolTable | undefined {
		return this.runs.get(ticket)?.workFacts;
	}

	end(ticket: string): void {
		this.runs.delete(ticket);
	}
}
