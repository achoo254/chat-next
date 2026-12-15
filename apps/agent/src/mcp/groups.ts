/**
 * The MCP tools of tunelo, by group: a static list, no registry. `tunelo
 * mcp` answers `initialize` and `tools/list` itself and forwards each call
 * over the control socket; the service runs it with its own sign-in, so no
 * token leaves it.
 *
 * - `tunnel`: the tools of the Tunelo CLI 1.x, run in the service.
 * - `chat`, `localman`, `kb`: a few tools of the Chat and Localman MCP
 *   servers, which the service calls with the account's token for that app.
 *   The Knowledge Base lives in Chat: `kb` calls Chat's server, whose names
 *   for its tools carry `kb_` (`serverPrefix`). `chat`
 *   also has `search_sessions` (session-search-tools.ts), which looks in the
 *   machine's other AI sessions, and `send_file`, run in the service (chat-file-tools.ts): it
 *   uploads files of the session's folder with the server's internal upload
 *   tools, which no agent sees.
 *
 * `writeTools` act for the user where others see it (a message, a request,
 * a public tunnel). In a session tunelo opens, they always go through an
 * approval card unless the session runs in its AI's bypass mode (see
 * `needsApproval`). `twoStepTools` are write tools whose server first answers
 * a dry run with a `confirm_token`: only the call carrying it acts, and the
 * token is never the user's approval. A group whose `writesAlwaysAsk` is set
 * (the Knowledge Base) asks on the device for every write, bypass mode
 * included, and no client without a session ticket writes to it.
 */
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { z } from "zod";
import type { AppName } from "../identity/session.ts";
import { failure } from "./mcp-result.js";
import { registerTunnelTools } from "./mcp-server.js";
import type { McpContext } from "./mcp-context.js";
import type { LocalTunnels } from "./local-tunnels.js";
import { type ChatFileSession, registerChatFileTools } from "./chat-file-tools.js";
import { type SessionSearchSession, registerSessionSearchTools } from "./session-search-tools.js";
import { registerChatDraftTools } from "./chat-draft-tools.js";
import { type RemoteSessionsSession, registerRemoteSessionTools } from "./remote-session-tools.js";

export interface ToolAnnotations {
	readOnlyHint?: boolean;
	destructiveHint?: boolean;
	idempotentHint?: boolean;
	openWorldHint?: boolean;
}

export interface ToolConfig {
	title: string;
	description: string;
	inputSchema?: z.ZodObject;
	annotations?: ToolAnnotations;
}

/** A tool's arguments: what its schema parses, nothing without one. */
export type ToolArgs<S> = S extends z.ZodObject ? z.infer<S> : undefined;

/** What tool modules register into: the same shape as `McpServer.registerTool`. */
export interface ToolRegistrar {
	registerTool<S extends z.ZodObject | undefined = undefined>(
		name: string,
		config: ToolConfig & { inputSchema?: S },
		run: (args: ToolArgs<S>) => Promise<CallToolResult>,
	): void;
}

type AnyRun = (args: unknown) => Promise<CallToolResult>;

/** The tools of one group, by name, with their runners. */
export class ToolTable implements ToolRegistrar {
	private readonly tools = new Map<string, { config: ToolConfig; run: AnyRun }>();

	registerTool<S extends z.ZodObject | undefined = undefined>(
		name: string,
		config: ToolConfig & { inputSchema?: S },
		run: (args: ToolArgs<S>) => Promise<CallToolResult>,
	): void {
		// The runner takes what its own schema parses; call() only ever passes
		// it that, so widening the parameter for storage is safe.
		this.tools.set(name, { config, run: run as AnyRun });
	}

	entries(): [string, ToolConfig][] {
		return [...this.tools].map(([name, tool]) => [name, tool.config]);
	}

	/** Validates `args` with the tool's schema, then runs it. */
	async call(name: string, args: unknown): Promise<CallToolResult> {
		const tool = this.tools.get(name);
		if (!tool) return failure(new Error(`Unknown tool ${name}`));
		const schema = tool.config.inputSchema;
		if (!schema) return tool.run(undefined);
		const parsed = schema.safeParse(args ?? {});
		if (!parsed.success) {
			return failure(new Error(`Invalid arguments: ${parsed.error.message}`));
		}
		return tool.run(parsed.data);
	}
}

/** State of one MCP client (one `tunelo mcp` process) in the service. */
export interface McpSession {
	context: McpContext;
	/** Tunnels this client opened; they close with the session. */
	tunnels: LocalTunnels;
	/**
	 * A session tunelo opened (it presented a ticket): it has the tools that
	 * work on its thread's folder. `chatFiles` runs them; absent where the
	 * tools are only listed.
	 */
	ticketed?: boolean;
	chatFiles?: ChatFileSession;
	/** Runs chat_search_sessions (the machine's other AI sessions); absent where the tools are only listed. */
	sessionSearch?: SessionSearchSession;
	/** Runs chat_list_remote_sessions and chat_send_to_session; absent where the tools are only listed. */
	remoteSessions?: RemoteSessionsSession;
}

export const GROUP_NAMES = ["tunnel", "chat", "localman", "kb", "hanhtrinh"] as const;
export type GroupName = (typeof GROUP_NAMES)[number];

export interface ToolGroup {
	name: GroupName;
	/** The app whose token the group's calls carry (its resource, the token `aud`). */
	app: AppName;
	/** Every tool of the group an agent may call; anything else is refused. */
	allowedTools: readonly string[];
	writeTools: readonly string[];
	twoStepTools: readonly string[];
	/** Tools whose results may carry the headers of the user's own requests: their secret values are hidden. */
	maskHeaderTools?: readonly string[];
	/** Tools run in the service itself; absent for a group served by its app's MCP server. */
	register?: (tools: ToolRegistrar, session: McpSession) => void;
	/** Set when the group also has tools on its app's MCP server: the ones `register` runs (every other tool goes to the server). */
	localTools?: readonly string[];
	/** Tools of the app's server the service calls itself (RemoteProxy.callInternal): never listed, never called by an agent. */
	internalTools?: readonly string[];
	/** Query parameters of the app's MCP endpoint the group's tools need (not part of the resource, the token `aud`). */
	serverQuery?: Readonly<Record<string, string>>;
	/** What the app's server puts before the group's tool names (Chat serves the Knowledge Base's as `kb_search`); the group's own names have none. */
	serverPrefix?: string;
	/**
	 * Scopes the app's real access token must carry, checked before any request: `write` for the tools in
	 * `writeScoped`, `read` for every other tool and for listing them.
	 */
	tokenScopes?: { read: readonly string[]; write: readonly string[]; writeScoped: readonly string[] };
	/** Every write asks the user on the device, in every mode (bypass included), and needs a session ticket. */
	writesAlwaysAsk?: boolean;
	/**
	 * Tools that change the app's data and take an `op_id`: tunelo sets it on the call that acts (op-log.ts), so a
	 * retry after a lost answer is not written twice. An `op_id` an agent sends is replaced; it is not listed to agents.
	 */
	opIdTools?: readonly string[];
}

/**
 * The Knowledge Base's tools that change it: each acting call asks the user (but remember, which the user can undo for
 * a day, and kit_propose, which ships nothing before a machine's checks and Jev or the owner decide). memory_apply makes
 * the memory check's changes the user agreed to, as one batch on one card; kit_rollback ships an older plugin version.
 */
const KB_WRITE_TOOLS = ["save_note", "update_note", "save_message", "set_tags", "trash", "restore", "memory_apply", "kit_rollback"] as const;

/** The Architecture tools the reader and the source scout call themselves (arch-intel/arch-remote.ts): reads, then writes. */
const ARCH_READ_TOOLS = [
	"arch_reading",
	"arch_telegram_search",
	"arch_telegram_similar",
	"arch_telegram_sample",
	"arch_items_to_translate",
	"arch_items_recent",
	"arch_notes_current",
] as const;
const ARCH_WRITE_TOOLS = ["arch_report", "arch_candidates_add", "arch_decide", "arch_items_add", "arch_items_translate", "arch_notes_save"] as const;
/**
 * The machine's own writes into the Knowledge Base (ADR 0043): the distiller's new documents and merges, the weekly
 * curator's trash and levels, and a new branch's crystal (kb/). Never offered to an AI session.
 */
const CAPTURE_WRITE_TOOLS = ["capture_note", "capture_update", "capture_trash", "capture_classify", "capture_topic_art"] as const;
/**
 * The AI kit's machine tools (ADR 0050, ai-kit/): the proposals to check and their outcome, the publish lease and what the
 * machine runs. Chat offers them to tunelo's own token only; never offered to an AI session.
 */
const KIT_MACHINE_READ_TOOLS = ["kit_review_queue"] as const;
const KIT_MACHINE_WRITE_TOOLS = ["kit_review_put", "kit_publish_claim", "kit_publish_done", "kit_machine_report"] as const;

export const TOOL_GROUPS: readonly ToolGroup[] = [
	{
		name: "tunnel",
		app: "tunnel",
		allowedTools: [
			"open_http_tunnel",
			"open_tcp_tunnel",
			"list_local_tunnels",
			"close_tunnel",
			"tunnel_status",
			"whoami",
			"list_tunnel_requests",
			"get_tunnel_request",
			"close_local_tunnel_process",
			"list_linked_machines",
			"revoke_linked_machine",
		],
		// Opening a tunnel puts a local port on the internet.
		writeTools: [
			"open_http_tunnel",
			"open_tcp_tunnel",
			"close_tunnel",
			"close_local_tunnel_process",
			"revoke_linked_machine",
		],
		twoStepTools: ["revoke_linked_machine"],
		register: (tools, session) =>
			registerTunnelTools(tools, session.context, session.tunnels),
	},
	{
		// chat-next server/internal/chatmcp/tools_chat.go
		name: "chat",
		app: "chat",
		allowedTools: [
			"get_me",
			"list_chats",
			"get_chat",
			"get_messages",
			// Read-only: the chat inbox reads each forum topic's read position with it (chat-inbox/inbox-triage.ts).
			"get_forum_topics",
			"search_messages",
			"search_users",
			"resolve_username",
			"get_users",
			"list_people",
			"get_contacts",
			// The owner's notes on a chat's people, for drafting replies (chatmcp/tools_profiles.go).
			"get_contact_profiles",
			"send_message",
			"send_media",
			"forward_messages",
			"start_private_chat",
			"send_file",
			// Searches the machine's other AI sessions, run in the service (session-search-tools.ts).
			"search_sessions",
			// A reply draft shown on the chat's panel, sent by nobody (chat-draft-tools.ts).
			"draft_reply",
			// The AI sessions of the account's other machines (remote-session-tools.ts): a send asks the user itself (mcp-host.ts).
			"list_remote_sessions",
			"send_to_session",
			// Read-only monitoring of the server (VictoriaMetrics, VictoriaLogs); the Chat server answers its operators only.
			"infra_status",
			"query_metrics",
			"query_logs",
		],
		writeTools: ["send_message", "send_media", "forward_messages", "start_private_chat", "send_file"],
		twoStepTools: [],
		register: (tools, session) => {
			if (!session.ticketed) return;
			registerChatFileTools(tools, session.chatFiles);
			registerSessionSearchTools(tools, session.sessionSearch);
			registerChatDraftTools(tools);
			registerRemoteSessionTools(tools, session.remoteSessions);
		},
		localTools: ["send_file", "search_sessions", "draft_reply", "list_remote_sessions", "send_to_session"],
		// Bytes never travel in a tool call: send_file PUTs them to the URLs these answer.
		internalTools: ["start_media_upload", "complete_media_upload"],
	},
	{
		// localman-next apps/api: collections, api-client history and proxy, tunelo machines
		name: "localman",
		app: "localman",
		allowedTools: [
			"list_collections",
			"get_collection",
			"search_collections",
			"list_history",
			"get_history_entry",
			"list_machines",
			"list_machine_ports",
			// sharing.listWorkspaces: the workspaces whose collections list_collections reads (workspaceId).
			"list_workspaces",
			"send_request",
			// client.createCollectionNode: adds a request (or folder, example) to a collection.
			"create_collection_node",
		],
		writeTools: ["send_request", "create_collection_node"],
		twoStepTools: [],
		maskHeaderTools: ["list_history", "get_history_entry", "send_request"],
		// Localman serves the mock and client toolsets by default; list_workspaces is in sharing (scope client:read).
		serverQuery: { toolsets: "client,sharing" },
	},
	{
		// chat-next server/internal/chatmcp/tools_kb.go: the Knowledge Base in Chat, read as the user (search
		// looks in the user's own documents unless scope says library or all), its private notes, documents'
		// tags (people's former collections are tags) and trash, and the user's AI memory (remember writes at once, by design: the panel
		// shows it with an undo link). Chat's token carries kb:read and kb:write for the tunelo agent only.
		name: "kb",
		app: "chat",
		serverPrefix: "kb_",
		allowedTools: [
			"search",
			"get_document",
			"recent",
			"list_documents",
			"open_original",
			"memory_index",
			// The memory check («Kiểm tra trí nhớ»), on the user's request: memory_review reads, memory_apply writes.
			"memory_review",
			"memory_apply",
			"save_note",
			"update_note",
			"remember",
			"save_message",
			"set_tags",
			"trash",
			"restore",
			// Security news read back (mcp-host.ts: only a session that may only read, which then holds strangers' text).
			"intel_list",
			"intel_get",
			// The steps and report shape for comparing the news with repositories and chats; it holds no news, so any session may read it.
			"intel_triage_guide",
			// The owner's Claude Code plugins (ADR 0050). A proposal writes at once, like remember: a machine's checks and Jev (or
			// the owner) decide before anything ships. A rollback ships at once, so it is a write tool and asks.
			"kit_list",
			"kit_get",
			"kit_propose",
			"kit_rollback",
		],
		writeTools: KB_WRITE_TOOLS,
		// The call without confirm_token only previews; the one with it saves.
		twoStepTools: ["save_note", "update_note"],
		// The memory sync's report of this machine and the AI rules it syncs (memory-sync/), the hand-over of the security news and the list of its
		// sources with how far each was read (chat-intel/), and the Architecture sources, items, candidates, the Advisor's
		// decisions on them and Telegram's search and samples (arch-intel/): the service calls them itself, no session is offered them.
		internalTools: [
			"memory_sync_report",
			"rules_read",
			"rules_put",
			"intel_add_items",
			"intel_sources_read",
			"intel_sources_report",
			"intel_sources_import",
			...ARCH_READ_TOOLS,
			...ARCH_WRITE_TOOLS,
			...CAPTURE_WRITE_TOOLS,
			"capture_list",
			...KIT_MACHINE_READ_TOOLS,
			...KIT_MACHINE_WRITE_TOOLS,
		],
		tokenScopes: {
			read: ["kb:read"],
			write: ["kb:write"],
			writeScoped: [
				...KB_WRITE_TOOLS,
				"remember",
				"kit_propose",
				"memory_sync_report",
				"rules_put",
				"intel_add_items",
				"intel_sources_report",
				"intel_sources_import",
				...ARCH_WRITE_TOOLS,
				...CAPTURE_WRITE_TOOLS,
				...KIT_MACHINE_WRITE_TOOLS,
			],
		},
		writesAlwaysAsk: true,
		opIdTools: [...KB_WRITE_TOOLS, "remember", "kit_propose"],
	},
	{
		// hanhtrinh-next apps/server/src/mcp: the user's career journey (jobs, income, skills, goals, journal).
		// Every write goes through an approval card: the app has no two-step tools.
		name: "hanhtrinh",
		app: "hanhtrinh",
		allowedTools: [
			"get_profile_summary",
			"compare_income_years",
			"search_history",
			"get_plan_progress",
			"get_artwork_status",
			"get_assessment_context",
			"get_public_cv_link",
			"upsert_position",
			"add_achievement",
			"set_income_year",
			"add_salary_change",
			"upsert_skill",
			"add_certification",
			"add_journal_entry",
			"update_profile",
			"upsert_goal",
			"set_milestone_status",
			"request_artwork",
			"save_assessment",
		],
		writeTools: [
			"upsert_position",
			"add_achievement",
			"set_income_year",
			"add_salary_change",
			"upsert_skill",
			"add_certification",
			"add_journal_entry",
			"update_profile",
			"upsert_goal",
			"set_milestone_status",
			"request_artwork",
			"save_assessment",
		],
		twoStepTools: [],
		// The undo of a quick write (quick-write/quick-write.ts): the service deletes only the record it wrote itself.
		internalTools: ["delete_journal_entry", "delete_achievement"],
	},
];

/** The tool runs in the service (the group's `register`), not on its app's MCP server. */
export function runsInService(group: ToolGroup, tool: string): boolean {
	return group.register !== undefined && (group.localTools?.includes(tool) ?? true);
}

/** The group has tools on its app's MCP server. */
export function hasAppServer(group: ToolGroup): boolean {
	return group.register === undefined || group.localTools !== undefined;
}

export function toolGroup(name: string): ToolGroup | undefined {
	return TOOL_GROUPS.find((group) => group.name === name);
}

/**
 * The name a client sees for a group's tool. Tunnel tools keep the names of
 * the Tunelo CLI 1.x; the others carry their app, so that two apps never
 * share a name and the agent can tell `chat_send_message` from Localman's.
 */
export function exposedToolName(group: GroupName, tool: string): string {
	return group === "tunnel" ? tool : `${group}_${tool}`;
}

export { SESSION_MCP_SERVER } from "./session-mcp-server.js";

/**
 * The group and tool behind a tool name as tunelo's MCP serves it, such as
 * `chat_send_message`. Each AI names the tool its own way (Claude:
 * `mcp__tunelo__chat_send_message`); its adapter takes that off first.
 */
export function sessionTool(exposed: string): { group: ToolGroup; tool: string } | undefined {
	for (const group of TOOL_GROUPS) {
		for (const tool of group.allowedTools) {
			if (exposedToolName(group.name, tool) === exposed) return { group, tool };
		}
	}
	return undefined;
}

/** A write tool of tunelo's MCP, whatever the input. */
export function isWriteTool(exposed: string): boolean {
	const found = sessionTool(exposed);
	return found !== undefined && found.group.writeTools.includes(found.tool);
}

/** A tool of tunelo's MCP that changes something: a write tool, or one that changes data at once (kb remember, the memory the AI keeps for the user, is the one exception). */
export function changesSomething(exposed: string): boolean {
	const found = sessionTool(exposed);
	if (found === undefined) return false;
	const { group, tool } = found;
	if (group.writeTools.includes(tool)) return true;
	// A message to another machine's session asks the user itself (mcp-host.ts), yet it reaches out all the same.
	if (group.name === "chat" && tool === "send_to_session") return true;
	return (group.opIdTools?.includes(tool) ?? false) && !(group.name === "kb" && tool === "remember");
}

/**
 * Whether this call acts for the user (and so needs the user's approval):
 * a write tool, and for a two-step tool only the call that carries the
 * `confirm_token` (the dry run before it changes nothing, so the user is
 * asked once).
 */
export function actsForUser(group: ToolGroup, tool: string, input: unknown): boolean {
	if (!group.writeTools.includes(tool)) return false;
	return !group.twoStepTools.includes(tool) || confirmTokenOf(input) !== "";
}

/** Why a write's approval card asks (English; devices word their own from ApprovalWrite). */
export const WRITE_APPROVAL_REASON = "It acts as you in Chat, Localman or on the internet: tunelo asks you every time.";
/** Why a Knowledge Base write's card asks, whatever mode the session runs in. */
export const KB_WRITE_APPROVAL_REASON = "It changes your Knowledge Base: tunelo asks you for every change, in every mode of the session.";

/** The `confirm_token` of a two-step tool's call; "" when it carries none (the dry run). */
export function confirmTokenOf(input: unknown): string {
	const token = (input as { confirm_token?: unknown } | null)?.confirm_token;
	return typeof token === "string" ? token : "";
}

/** The call changes the app's data now: one of the group's `opIdTools`, and for a two-step tool only the call with its confirm_token. */
export function changesData(group: ToolGroup, tool: string, input: unknown): boolean {
	if (!group.opIdTools?.includes(tool)) return false;
	return !group.twoStepTools.includes(tool) || confirmTokenOf(input) !== "";
}

/** The tool's name on its app's server. */
export function serverToolName(group: ToolGroup, tool: string): string {
	return `${group.serverPrefix ?? ""}${tool}`;
}

/** The group's own name of a tool its app's server lists; undefined for a tool that is not the group's. */
export function groupToolName(group: ToolGroup, serverName: string): string | undefined {
	const prefix = group.serverPrefix ?? "";
	if (!serverName.startsWith(prefix)) return undefined;
	const tool = serverName.slice(prefix.length);
	return group.allowedTools.includes(tool) ? tool : undefined;
}

/** actsForUser, for a tool name as tunelo's MCP serves it. */
export function needsApproval(exposed: string, input: unknown): boolean {
	const found = sessionTool(exposed);
	return found !== undefined && actsForUser(found.group, found.tool, input);
}

/** The tools of every group served in the service, for one session. */
export function toolTables(session: McpSession): Map<GroupName, ToolTable> {
	const tables = new Map<GroupName, ToolTable>();
	for (const group of TOOL_GROUPS) {
		if (!group.register) continue;
		const table = new ToolTable();
		group.register(table, session);
		tables.set(group.name, table);
	}
	return tables;
}
