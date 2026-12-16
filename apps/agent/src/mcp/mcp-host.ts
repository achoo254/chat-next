/**
 * The service side of `tunelo mcp`: one session per connected MCP client,
 * holding the tunnels it opened and the confirm tokens it was given. A
 * session ends (and its tunnels close) when its client disconnects from the
 * control socket.
 *
 * A client started by a claude session tunelo opened presents that
 * session's ticket. The ticket only names the session (any process of the
 * user can read it): a write of a session runs only with the approval the
 * user gave on the device for that exact call (write-approvals.ts), or
 * when the session runs in its AI's bypass mode. A client started elsewhere
 * (`claude mcp add tunelo -- tunelo mcp`) has no ticket and acts as this OS
 * user and only reads, unless the owner turned writes on for such clients
 * (`tunelo config mcp-local-writes on`, local-writes.ts). A ticket that is no
 * longer live is refused. Every call is logged on the machine (group, tool,
 * outcome; never its arguments). Nothing leaves without redact().
 *
 * Knowledge Base writes are stricter (ToolGroup.writesAlwaysAsk): each one
 * that acts runs only with the user's approval of that exact call, asked on
 * the device by the service when the AI did not ask, in bypass mode too; a
 * client without a ticket never writes to it, whatever its local-writes
 * setting, and a confirm_token is never taken for approval. Only kb_remember
 * runs without a card (the user can undo it for a day), except in a session
 * holding other people's messages. Every Knowledge Base write that acts
 * carries an op_id tunelo keeps on disk (op-log.ts), so a retry is not
 * written twice.
 *
 * A session with a ticket also has the tunelo browser tools
 * (open_browser, request_takeover, virtual_authenticator;
 * remote-browser/browser-tools.ts) and Advisor (advisor_weigh;
 * advisor/advisor-tools.ts), bound to that ticket and its thread.
 */
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { WriteCard } from "../providers/types.ts";
import { type ChatFileSession, type FileStamp, describeFiles } from "./chat-file-tools.js";
import type { SessionSearchSession } from "./session-search-tools.js";
import { type RemoteSessionsSession, SEND_TO_SESSION, sendSchema } from "./remote-session-tools.js";
import type { RemoteSession } from "@achoo254/chat-proto/remote/remote";
import type { SessionHit } from "../core/session-search.ts";
import { bodyExcerpt, cardHeaders, reachesLocal } from "./localman-cards.js";
import {
	GROUP_NAMES,
	type GroupName,
	type McpSession,
	TOOL_GROUPS,
	type ToolGroup,
	ToolTable,
	KB_WRITE_APPROVAL_REASON,
	WRITE_APPROVAL_REASON,
	actsForUser,
	changesData,
	exposedToolName,
	hasAppServer,
	runsInService,
	sessionTool,
	toolGroup,
	toolTables,
} from "./groups.js";
import { type LocalTunnel, LocalTunnels } from "./local-tunnels.js";
import { createMcpContext } from "./mcp-context.js";
import { LOCAL_WRITES_OFF, LocalWritesSetting } from "./local-writes.js";
import { failure } from "./mcp-result.js";
import { OpLog } from "./op-log.js";
import { AppNotGrantedError, RemoteProxy, type RemoteTool, identityAccess } from "./remote-proxy.js";
import { hideSensitiveHeaders, redact, redactMessage } from "./redact.js";
import { SessionTickets } from "./session-tickets.js";
import { CALLS_SPENT, NOT_READ_ONLY, REPLY_SCOPE, ReadOnlyRuns, type ReadOnlyScope, limitResult } from "./read-only-scope.ts";
import type { ToolMode } from "./session-tool-registry.ts";
import { WriteApprovals, approvalKey } from "./write-approvals.js";
import { maskedAsRead, maskedTopicIds, memoryCheckCard, memoryCheckRefusal, memoryCheckSummary, storedTopic, type StoredTopic, unmaskMemoryCheck } from "./kb-memory-card.js";
import { BROWSER_GROUP, BROWSER_TOOLS, registerBrowserTools } from "../remote-browser/browser-tools.ts";
import type { RemoteBrowser } from "../remote-browser/remote-browser.ts";
import { ADVISOR_GROUP, ADVISOR_TOOLS, type AdvisorHooks, registerAdvisorTools } from "../advisor/advisor-tools.ts";
import { filesOf } from "../ai-kit/kit-client.ts";
import { DIR_HINT, KitDirRefused, checkFreshDir, folderRefusal, readPluginDir, withDirArgument, writePluginDir } from "../ai-kit/kit-dir.ts";

interface Entry {
	session: McpSession;
	tables: Map<GroupName, ToolTable>;
	/** The ticket the client presented, if any. */
	ticket?: string;
	/** The tools only a session with a ticket has, by group (browser, Advisor). */
	ticketTools?: Map<string, ToolTable>;
}

/** The groups of tools only a session tunelo opened has, and their tools. */
const TICKET_GROUPS: Readonly<Record<string, readonly string[]>> = {
	[BROWSER_GROUP]: BROWSER_TOOLS,
	[ADVISOR_GROUP]: ADVISOR_TOOLS,
};

const NO_SESSION =
	"This MCP session ended (tunelo restarted); reconnect the MCP client.";
const TICKET_ENDED =
	"This claude session's access to tunelo ended; start a new session.";
/** The kb tools of the user's AI memory: refused in a session the user opened with memory off. */
const MEMORY_TOOLS = ["remember", "memory_index", "memory_review", "memory_apply"];
/** Searching the machine's other sessions is recall too: a session with memory off does not reach them. */
const MEMORY_RECALL_TOOLS = ["search_sessions"];
const SEARCH_NOT_APPROVED = "Other people's messages came into this session, so searching the user's earlier sessions needs the user's approval, and they did not approve it.";

/**
 * A Hành Trình read whose answer holds the user's income or salary: a message from someone else could talk the AI
 * into reading pay and passing it on, so in a session holding other people's messages the user decides.
 */
function readsPay(group: string, tool: string, args: Record<string, unknown>): boolean {
	if (group !== "hanhtrinh") return false;
	// get_plan_progress: an income goal carries its yearly amount, and its progress is income over that amount.
	if (tool === "compare_income_years" || tool === "get_plan_progress") return true;
	return (tool === "get_profile_summary" || tool === "get_assessment_context") && args.include_income === true;
}

/** The security news in the Knowledge Base, written by strangers: read back only in a session that may only read. */
function readsIntel(group: string, tool: string): boolean {
	return group === "kb" && (tool === "intel_list" || tool === "intel_get");
}
const INTEL_READ_ONLY_ONLY =
	"The security news comes from strangers' messages, so it is read only in a chat session whose AI may only read. Open one with read-only access on this machine and ask again.";

/** Not writes, yet asked about on the device in a session holding other people's messages (memoryNeedsApproval). */
function asksWithOthers(group: string, tool: string, args: Record<string, unknown>): boolean {
	// A plugin proposal too: a message could talk the AI into proposing a skill every machine would then run.
	// So is a version written into a folder of the machine, where a session could load it as a skill.
	return (
		(group === "kb" && (tool === "remember" || tool === "kit_propose" || (tool === "kit_get" && args.dir !== undefined))) ||
		(group === "chat" && tool === "search_sessions") ||
		readsPay(group, tool, args)
	);
}

/** The AI kit's tools that take a folder of the machine (`dir`) instead of the files themselves. */
const KIT_DIR_TOOLS: readonly string[] = ["kit_propose", "kit_get"];
/**
 * A kit call naming a folder, made ready: kb_kit_propose's arguments with the folder's files in place of `dir`,
 * or kb_kit_get's without `dir` and the folder its files go to.
 */
type KitDirCall = { send: Record<string, unknown>; writeTo?: string };
const MEMORY_NOT_APPROVED = "Other people's messages came into this session, so remembering needs the user's approval, and they did not approve it: nothing was remembered.";
const KIT_NOT_APPROVED = "Other people's messages came into this session, so proposing a plugin needs the user's approval, and they did not approve it: nothing was proposed.";
const KIT_WRITE_NOT_APPROVED = "Other people's messages came into this session, so writing a plugin into a folder needs the user's approval, and they did not approve it: nothing was written.";
const PAY_NOT_APPROVED = "Other people's messages came into this session, so reading the user's income or salary needs their approval, and they did not approve it.";
const MEMORY_OFF = "The user turned the AI's memory off for this session: nothing is remembered here, no memory index is loaded and earlier sessions are not searched.";
const ADVISOR_ONLY = "Advisor's session only has advisor_weigh, advisor_git and advisor_grep.";
const WEIGH_ONLY = "In a terminal, tunelo's MCP only has advisor_weigh.";
const NOT_APPROVED =
	"This was not approved on the device: tunelo runs it only after the user approves this exact call.";
const KB_SESSION_ONLY =
	"The Knowledge Base is changed only from a session tunelo opened, with the user's approval on their device: this MCP client only reads it.";
/** How long a card the service puts up for a write waits for the user's answer. */
export const WRITE_ASK_MS = 10 * 60_000;
/** How long a card waits for the name of the chat a message goes to. */
const DESCRIBE_WAIT_MS = 3_000;
const PREVIEW_CHARS = 300;
const SESSION_MESSAGE_NOT_APPROVED = "The user did not approve this message to the other machine's session: nothing was sent.";

/** The card of a message to another machine's session: where it goes, and its start. */
function sessionMessageCard(exposed: string, input: Record<string, unknown>): WriteCard {
	const text = typeof input.text === "string" ? input.text : "";
	const cut = redact(text.slice(0, PREVIEW_CHARS));
	const preview = text.length > PREVIEW_CHARS ? `${cut}… (${text.length} characters)` : cut;
	const where = `session ${String(input.thread ?? "")} on ${String(input.machine ?? "")}`;
	return { summary: redact(`Send to the AI ${where}: ${preview}`), write: { tool: exposed, text: cut, textLength: text.length } };
}

export interface McpHostOptions {
	remote?: RemoteProxy;
	tickets?: SessionTickets;
	approvals?: WriteApprovals;
	/** The groups turned on on this machine; all when unset. */
	enabledGroups?: () => readonly GroupName[] | undefined;
	/** A session (by the label of its ticket) runs in its AI's mode that skips every prompt now. */
	sessionBypassed?: (owner: string) => boolean;
	/** Whether a client without a ticket may run write tools; mcp-local-writes.json when unset. */
	localWrites?: () => boolean;
	/** The tunelo browser; without it a session has no browser tools. */
	browser?: () => RemoteBrowser | undefined;
	/** Advisor (its threads' state, the key, calls the core can stop); without it a session has no Advisor tools. */
	advisor?: () => AdvisorHooks | undefined;
	/** The thread is one of Advisor's own (the core's word): its session gets Advisor's tools only. */
	isAdvisorThread?: (threadId: string) => boolean;
	/**
	 * A session (by the label of its ticket) whose every write the user
	 * approves (a Chat conversation's AI thread): a write that comes without
	 * an approval (its AI never asked, as agy in full access) is asked about
	 * on the device here instead of refused.
	 */
	asksEveryWrite?: (owner: string) => boolean;
	/**
	 * Puts the approval card of such a write on the owner's thread; resolves
	 * true once the user allows it, false when declined, cancelled, the
	 * session ended or `signal` aborted.
	 */
	askWrite?: (owner: string, call: WriteAsk, signal: AbortSignal) => Promise<boolean>;
	/** How long that card waits; WRITE_ASK_MS when unset (tests). */
	writeAskMs?: number;
	/** The working folder of a session's thread (by the label of its ticket): chat_send_file sends files of it only. */
	sessionDir?: (owner: string) => string | undefined;
	/** A session (by the label of its ticket) the user opened with the AI's memory off: no kb_remember, no kb_memory_index. */
	memoryOff?: (owner: string) => boolean;
	/** A session (by the label of its ticket) holding other people's messages (the chat inbox): its kb_remember is asked about on the device. */
	memoryNeedsApproval?: (owner: string) => boolean;
	/** A session (by the label of its ticket) whose AI may only read (the access of its chat); false when it is not a chat session. */
	readsOnly?: (owner: string) => boolean;
	/** Other people's text came into a session (by the label of its ticket): from now on it is a session holding other people's messages. */
	markFromOthers?: (owner: string) => void;
	/** chat_search_sessions of a session (by the label of its ticket): the other sessions' matches; undefined once its thread is gone. */
	searchSessions?: (owner: string, query: string, opts: { chatId?: string; limit: number }) => SessionHit[] | undefined;
	/** Where the user opens a session (by thread id) in AI Agent; undefined before the machine is registered. */
	sessionUrl?: (threadId: string) => string | undefined;
	/** The AI sessions of the account's other machines, for a session (by the label of its ticket): chat_list_remote_sessions and chat_send_to_session. */
	remoteSessions?: {
		list(machine: string): Promise<{ machine: string; sessions: RemoteSession[] }>;
		send(owner: string, machine: string, thread: string, text: string): Promise<{ machine: string; delivered: boolean }>;
		/** The owner let the two sessions talk without asking, and their hourly limit is not reached. */
		mayAutoSend(owner: string, machine: string, thread: string): boolean;
	};
	/** Paths a session may never send from (tunelo's own folders, the user's secrets). */
	isSensitive?: (path: string) => boolean;
	/** The machine's trusted and pinned folders: a session may name a plugin folder inside them (kb_kit_propose, kb_kit_get). */
	machineDirs?: () => readonly string[];
	/** The user's home folder (~/.claude/skills, iCloud's «ENV production»); os.homedir() when unset (tests). */
	home?: string;
	/** The ids of writes sent with an op_id; mcp-write-ops.json in the config folder when unset. */
	ops?: OpLog;
	log?: (line: string) => void;
}

/** A write the service asks the user about itself: the tool as tunelo's MCP serves it, its arguments, and its card. */
export interface WriteAsk {
	name: string;
	input: Record<string, unknown>;
	reason: string;
	card?: WriteCard;
}

/** A tool of an app's MCP server as `tunelo mcp` offers it. */
export interface OfferedTool extends RemoteTool {
	group: GroupName;
	/** The name the client sees (exposedToolName). */
	exposed: string;
}

export class McpHost {
	private readonly sessions = new Map<string, Entry>();
	readonly tickets: SessionTickets;
	readonly approvals: WriteApprovals;
	/** The read-only tickets of reply analyses: their call budget. */
	readonly readOnly = new ReadOnlyRuns();
	private readonly remote: RemoteProxy;
	private readonly ops: OpLog;
	private readonly localWrites: () => boolean;
	private readonly log: (line: string) => void;
	private readonly releaseListeners = new Set<(ticket: string) => void>();
	/** The cards the service put up for writes and waits on, by ticket: they end with it. */
	private readonly asking = new Map<string, Set<AbortController>>();
	/**
	 * The files each chat_send_file card showed (by approvalKey), until its
	 * call is approved; then those the approved call must still match, until
	 * it runs. Both end with their session.
	 */
	private readonly shownFiles = new Map<string, FileStamp[]>();
	private readonly approvedFiles = new Map<string, FileStamp[][]>();
	/**
	 * Where the service serves tunelo's MCP over HTTP to the sessions it opens
	 * (session-mcp-http.ts); undefined until it listens, and on a machine where
	 * it could not: those sessions then start `tunelo mcp` over stdio.
	 */
	httpUrl: string | undefined;
	/**
	 * The endpoint could not take the port the last run held: another program
	 * had it, and may have heard the tickets of CLIs still dialing it. Those
	 * tickets are not taken back (terminalMcpRestore).
	 */
	httpPortMoved = false;

	constructor(
		private readonly dir: string,
		private readonly options: McpHostOptions = {},
	) {
		this.tickets = options.tickets ?? new SessionTickets();
		this.approvals = options.approvals ?? new WriteApprovals();
		this.remote = options.remote ?? new RemoteProxy(identityAccess(dir));
		this.ops = options.ops ?? new OpLog(dir);
		this.log = options.log ?? (() => undefined);
		if (options.localWrites) this.localWrites = options.localWrites;
		else {
			const setting = new LocalWritesSetting(dir);
			this.localWrites = () => setting.enabled();
		}
	}

	/** Whether a client presenting `ticket` (or none) may run write tools at all. */
	maySeeWrites(ticket?: string): boolean {
		const scope = ticket === undefined ? undefined : this.tickets.scope(ticket);
		if (scope === "advisor-weigh" || scope === "read-only") return false;
		return (ticket !== undefined && this.tickets.owner(ticket) !== undefined) || this.localWrites();
	}

	private enabled(group: GroupName): boolean {
		const on = this.options.enabledGroups?.() ?? GROUP_NAMES;
		return on.includes(group);
	}

	/**
	 * Starts a session for a client of the Tunelo server `serverUrl`; with
	 * the ticket of the claude session that started the client, if any.
	 */
	open(serverUrl: string, ticket?: string): string {
		if (ticket !== undefined && !this.tickets.owner(ticket)) throw new Error(TICKET_ENDED);
		const id = randomUUID();
		const context = createMcpContext(serverUrl, this.dir);
		const session: McpSession = {
			context,
			tunnels: new LocalTunnels(context),
			...(ticket ? { ticketed: true, chatFiles: this.chatFiles(ticket), sessionSearch: this.sessionSearch(ticket), remoteSessions: this.remoteSessions(ticket) } : {}),
		};
		this.sessions.set(id, { session, tables: toolTables(session), ...(ticket ? { ticket, ticketTools: this.ticketTools(ticket) } : {}) });
		return id;
	}

	/** What chat_send_file needs of the session with `ticket`: its thread's folder, and Chat's server. */
	private chatFiles(ticket: string): ChatFileSession {
		const chat = toolGroup("chat");
		const unavailable = async () => failure(new Error("The chat tools are not available"));
		return {
			dir: () => {
				const owner = this.tickets.owner(ticket);
				return owner === undefined ? undefined : this.options.sessionDir?.(owner);
			},
			isSensitive: (path) => this.options.isSensitive?.(path) ?? true,
			callApp: (tool, args) => (chat ? this.remote.call(chat, tool, args) : unavailable()),
			callInternal: (tool, args) => (chat ? this.remote.callInternal(chat, tool, args) : unavailable()),
			approvedFiles: (args) => {
				const key = approvalKey(ticket, "chat", "send_file", args);
				const waiting = this.approvedFiles.get(key);
				const stamps = waiting?.shift();
				if (waiting && waiting.length === 0) this.approvedFiles.delete(key);
				return stamps;
			},
		};
	}

	/** What chat_search_sessions needs of the session with `ticket`: the core's search for its thread, and Chat's server. */
	private sessionSearch(ticket: string): SessionSearchSession {
		const chat = toolGroup("chat");
		return {
			search: (query, opts) => {
				const owner = this.tickets.owner(ticket);
				return owner === undefined ? undefined : this.options.searchSessions?.(owner, query, opts);
			},
			url: (threadId) => this.options.sessionUrl?.(threadId),
			callApp: (tool, args) => (chat ? this.remote.call(chat, tool, args) : Promise.resolve(failure(new Error("The chat tools are not available")))),
		};
	}

	/** What chat_list_remote_sessions and chat_send_to_session need of the session with `ticket`. */
	private remoteSessions(ticket: string): RemoteSessionsSession {
		const host = () => {
			const remote = this.options.remoteSessions;
			if (!remote) throw new Error("this machine sends no messages to other machines");
			return remote;
		};
		return {
			list: (machine) => host().list(machine),
			send: (machine, thread, text) => {
				const owner = this.tickets.owner(ticket);
				if (owner === undefined) return Promise.reject(new Error(TICKET_ENDED));
				return host().send(owner, machine, thread, text);
			},
		};
	}

	/**
	 * chat_send_to_session asks the user on a device for each message, in every
	 * mode, unless the owner let the two sessions talk without asking.
	 */
	private async sessionMessageRefusal(ticket: string | undefined, who: string, group: ToolGroup, args: Record<string, unknown>): Promise<string | undefined> {
		if (!ticket) return "chat_send_to_session works only in a session tunelo opened";
		const parsed = sendSchema.safeParse(args);
		if (parsed.success && this.options.remoteSessions?.mayAutoSend(who, parsed.data.machine, parsed.data.thread) === true) return undefined;
		const approved = this.approvals.consume(ticket, group.name, SEND_TO_SESSION, args) || (await this.askOnDevice(ticket, who, group, SEND_TO_SESSION, args));
		return approved ? undefined : SESSION_MESSAGE_NOT_APPROVED;
	}

	private ticketTools(ticket: string): Map<string, ToolTable> {
		const tables = new Map<string, ToolTable>();
		const threadId = this.tickets.owner(ticket);
		// A reply analysis reads only: no browser or Advisor.
		if (!threadId || this.tickets.scope(ticket) === "read-only") return tables;
		const session = { key: ticket, threadId };
		const advisor = this.options.advisor?.();
		// The AI's own CLI in a terminal asks Advisor and nothing else: no browser.
		if (this.tickets.scope(ticket) === "advisor-weigh") {
			if (advisor && !this.advisorThread(threadId)) {
				const table = new ToolTable();
				registerAdvisorTools(table, { hooks: advisor, threadId }, "work-session");
				tables.set(ADVISOR_GROUP, table);
			}
			return tables;
		}
		// An Advisor thread's session has Advisor's tools and nothing else (none at all without them).
		if (this.advisorThread(threadId)) {
			if (advisor) {
				const table = new ToolTable();
				registerAdvisorTools(table, { hooks: advisor, threadId });
				tables.set(ADVISOR_GROUP, table);
			}
			return tables;
		}
		const browser = this.options.browser?.();
		if (browser) {
			const table = new ToolTable();
			registerBrowserTools(table, { browser, session });
			tables.set(BROWSER_GROUP, table);
		}
		if (advisor) {
			const table = new ToolTable();
			registerAdvisorTools(table, { hooks: advisor, threadId }, "work-session");
			tables.set(ADVISOR_GROUP, table);
		}
		return tables;
	}

	async call(
		id: string,
		groupName: string,
		tool: string,
		args: Record<string, unknown>,
	): Promise<CallToolResult> {
		const entry = this.sessions.get(id);
		if (!entry) return failure(new Error(NO_SESSION));
		const who = entry.ticket ? this.tickets.owner(entry.ticket) : "local";
		if (!who) return failure(new Error(TICKET_ENDED));
		if (entry.ticket && this.tickets.scope(entry.ticket) === "read-only") return this.callReadOnly(entry.ticket, who, groupName, tool, args);
		// Advisor's own session reads only: none of Chat's, Localman's, the tunnels' or the browser's tools.
		if (entry.ticket && groupName !== ADVISOR_GROUP && this.advisorThread(who)) {
			this.log(`mcp ${who}: ${groupName} ${tool} refused (Advisor's session)`);
			return failure(new Error(ADVISOR_ONLY));
		}
		if (entry.ticket && this.tickets.scope(entry.ticket) === "advisor-weigh" && (groupName !== ADVISOR_GROUP || tool !== "advisor_weigh")) {
			this.log(`mcp ${who}: ${groupName} ${tool} refused (terminal: advisor_weigh only)`);
			return failure(new Error(WEIGH_ONLY));
		}
		if (Object.hasOwn(TICKET_GROUPS, groupName)) return this.callTicketTool(entry, who, groupName, tool, args);
		const group = toolGroup(groupName);
		if (!group || !this.enabled(group.name)) {
			return failure(new Error(`The ${groupName} tools are off on this machine`));
		}
		if (!group.allowedTools.includes(tool)) {
			return failure(new Error(`${tool} is not a tool tunelo offers`));
		}
		// No ticket (any process of the user): it never changes the Knowledge Base, local writes on or not.
		if (group.writesAlwaysAsk === true && !entry.ticket && (actsForUser(group, tool, args) || changesData(group, tool, args))) {
			this.log(`mcp ${who}: ${group.name} ${tool} refused (no session ticket)`);
			return failure(new Error(KB_SESSION_ONLY));
		}
		const memoryTool = (group.name === "kb" && MEMORY_TOOLS.includes(tool)) || (group.name === "chat" && MEMORY_RECALL_TOOLS.includes(tool));
		if (memoryTool && entry.ticket && this.options.memoryOff?.(who) === true) {
			this.log(`mcp ${who}: ${group.name} ${tool} refused (memory off for this session)`);
			return failure(new Error(MEMORY_OFF));
		}
		// A kit call naming a folder: the folder is checked (and read) before anyone is asked; the approval stays bound to the call as the AI made it.
		let kitDir: KitDirCall | undefined;
		if (group.name === "kb" && KIT_DIR_TOOLS.includes(tool) && args.dir !== undefined) {
			const prepared = this.kitDirCall(entry.ticket ? who : undefined, tool, args);
			if (typeof prepared === "string") {
				this.log(`mcp ${who}: kb ${tool} refused (folder)`);
				return failure(new Error(prepared));
			}
			kitDir = prepared;
		}
		// Other people's messages came into this session: a message could talk its AI into remembering something, or into
		// reading the user's other sessions, so the user decides.
		if (asksWithOthers(group.name, tool, args) && entry.ticket && this.options.memoryNeedsApproval?.(who) === true) {
			const ticket = entry.ticket;
			const approved = this.approvals.consume(ticket, group.name, tool, args) || (await this.askOnDevice(ticket, who, group, tool, args));
			if (!approved) {
				this.log(`mcp ${who}: ${group.name} ${tool} refused (not approved)`);
				const why =
					group.name === "hanhtrinh"
						? PAY_NOT_APPROVED
						: tool === "remember"
							? MEMORY_NOT_APPROVED
							: tool === "kit_propose"
								? KIT_NOT_APPROVED
								: tool === "kit_get"
									? KIT_WRITE_NOT_APPROVED
									: SEARCH_NOT_APPROVED;
				return failure(new Error(why));
			}
		}
		// The security news is strangers' text: only a chat session that may only read gets it, and it holds other people's messages from then on.
		if (readsIntel(group.name, tool)) {
			if (!entry.ticket || this.options.readsOnly?.(who) !== true) {
				this.log(`mcp ${who}: ${group.name} ${tool} refused (not a read-only session)`);
				return failure(new Error(INTEL_READ_ONLY_ONLY));
			}
			this.options.markFromOthers?.(who);
		}
		// The memory check's card must show the batch as it will be written, or no card is put up.
		const unshowable = group.name === "kb" && tool === "memory_apply" ? memoryCheckRefusal(args) : undefined;
		if (unshowable) {
			this.log(`mcp ${who}: kb memory_apply refused (cannot be shown as it is)`);
			return failure(new Error(unshowable));
		}
		if (group.name === "chat" && tool === SEND_TO_SESSION) {
			const refused = await this.sessionMessageRefusal(entry.ticket, who, group, args);
			if (refused) {
				this.log(`mcp ${who}: chat ${tool} refused (not approved)`);
				return failure(new Error(refused));
			}
		}
		const refusal = await this.writeRefusal(entry.ticket, who, group, tool, args);
		if (refusal) {
			this.log(redactMessage(`mcp ${who}: ${group.name} ${tool} refused (not approved)`));
			return failure(new Error(refusal));
		}
		const table = entry.tables.get(group.name);
		const sent = kitDir ? kitDir.send : group.name === "kb" && tool === "memory_apply" ? await this.unmaskedMemoryCheck(group, args) : args;
		const result = kitDir?.writeTo !== undefined
			? await this.kitGetInto(group, sent, kitDir.writeTo)
			: !runsInService(group, tool)
			? await this.remoteCall(group, tool, sent)
			: table
				? await table.call(tool, args)
				: failure(new Error(`${exposedToolName(group.name, tool)} works only in a session tunelo opened`));
		this.log(redactMessage(`mcp ${who}: ${group.name} ${tool} ${result.isError ? "failed" : "ok"}`));
		return this.clean(group, tool, result);
	}

	/**
	 * A kit call naming a folder (`dir`) made ready, or why it is refused: only a session tunelo opened (`owner`) names
	 * one, inside the folders folderRefusal allows. kb_kit_propose gets the folder's files in place of `dir`; kb_kit_get
	 * a folder that is new or empty, written once the server answers.
	 */
	private kitDirCall(owner: string | undefined, tool: string, args: Record<string, unknown>): KitDirCall | string {
		const { dir, ...rest } = args;
		if (owner === undefined) return "dir works only in a session tunelo opened: send files instead";
		if (typeof dir !== "string" || dir === "") return "dir must be an absolute path to a folder on this machine";
		if (tool === "kit_propose" && rest.files !== undefined) return "send either dir or files, not both";
		const refused = folderRefusal(dir, {
			home: this.options.home ?? homedir(),
			configDir: this.dir,
			sessionDir: this.options.sessionDir?.(owner),
			machineDirs: this.options.machineDirs?.() ?? [],
			isSensitive: (path) => this.options.isSensitive?.(path) ?? true,
		});
		if (refused) return refused;
		try {
			if (tool === "kit_propose") return { send: { ...rest, files: readPluginDir(dir) } };
			checkFreshDir(dir);
			return { send: rest, writeTo: dir };
		} catch (err) {
			if (err instanceof KitDirRefused) return err.message;
			return `the folder ${dir} could not be read: ${err instanceof Error ? err.message : String(err)}`;
		}
	}

	/**
	 * kb_kit_get into a folder: the version's files as stored (not redacted: the server refuses a plugin holding a
	 * secret) written there, and the answer without their content, with the paths written instead.
	 */
	private async kitGetInto(group: ToolGroup, args: Record<string, unknown>, dir: string): Promise<CallToolResult> {
		const result = await this.remote.readUnredacted(group, "kit_get", args);
		const first = result.content[0];
		if (result.isError || first?.type !== "text") return result;
		try {
			const { files, ...meta } = JSON.parse(first.text) as Record<string, unknown>;
			const written = writePluginDir(dir, filesOf(files));
			return { content: [{ type: "text", text: JSON.stringify({ ...meta, dir, written }, null, 2) }] };
		} catch (err) {
			const why = err instanceof Error ? err.message : String(err);
			return failure(new Error(`the version could not be written into ${dir} (${why}); files written before the problem stay there`));
		}
	}

	/**
	 * The approved memory check as Chat must get it: the titles and lines the AI quoted masked, put back as stored. A topic that
	 * cannot be read now keeps its quotes, and Chat refuses the batch as before.
	 */
	private async unmaskedMemoryCheck(group: ToolGroup, args: Record<string, unknown>): Promise<Record<string, unknown>> {
		const stored = new Map<string, StoredTopic>();
		for (const id of maskedTopicIds(args)) {
			try {
				const result = await this.remote.readUnredacted(group, "get_document", { id });
				const first = result.content[0];
				if (result.isError || first?.type !== "text") continue;
				const topic = storedTopic(JSON.parse(first.text) as { title?: unknown; markdown?: unknown });
				if (topic) stored.set(id, topic);
			} catch {
				// Kept as quoted.
			}
		}
		return stored.size === 0 ? args : unmaskMemoryCheck(args, stored, (text) => maskedAsRead(text, (json) => this.remote.redact(json)));
	}

	/** The owner left a group's tools on on this machine. */
	groupOn(groupName: GroupName): boolean {
		return this.enabled(groupName);
	}

	/**
	 * A tool of an app's server, called by the service itself for the user (a
	 * quick write typed on one of their devices): the machine's sign-in, the
	 * group's switch and the tool list as for a session, the result redacted;
	 * no session, no ticket, no approval card. Never a tool run in the service.
	 */
	async serviceCall(groupName: GroupName, tool: string, args: Record<string, unknown>): Promise<CallToolResult> {
		const group = toolGroup(groupName);
		if (!group || !this.enabled(group.name)) return failure(new Error(`The ${groupName} tools are off on this machine`));
		if (!group.allowedTools.includes(tool) || runsInService(group, tool)) return failure(new Error(`${tool} is not a tool of ${groupName}'s server`));
		const result = await this.remoteCall(group, tool, args);
		this.log(redactMessage(`mcp service: ${group.name} ${tool} ${result.isError ? "failed" : "ok"}`));
		return this.clean(group, tool, result);
	}

	/** One of a group's internal tools (ToolGroup.internalTools), for the service itself; its answer stays in the service. */
	async serviceCallInternal(groupName: GroupName, tool: string, args: Record<string, unknown>): Promise<CallToolResult> {
		const group = toolGroup(groupName);
		if (!group || !this.enabled(group.name)) return failure(new Error(`The ${groupName} tools are off on this machine`));
		const result = await this.remote.callInternal(group, tool, args);
		this.log(redactMessage(`mcp service: ${group.name} ${tool} ${result.isError ? "failed" : "ok"}`));
		return result;
	}

	/**
	 * A ticket for one read-only AI turn (`label` names it in the log): it may
	 * call only the tools of `scope` (read-only-scope.ts; the reply
	 * assistant's by default). Released like any ticket.
	 */
	issueReadOnly(label: string, scope: ReadOnlyScope = REPLY_SCOPE): string {
		const ticket = this.tickets.issue(label, "read-only");
		this.readOnly.start(ticket, scope);
		return ticket;
	}

	/**
	 * A call of a read-only ticket: an allowed read within the run's budget,
	 * its result cleaned as any session's (secrets hidden, Localman's request
	 * headers masked) and cut.
	 */
	private async callReadOnly(ticket: string, who: string, groupName: string, tool: string, args: Record<string, unknown>): Promise<CallToolResult> {
		if (!this.readOnly.allows(ticket, groupName, tool)) {
			this.log(`mcp ${who}: ${groupName} ${tool} refused (read-only analysis)`);
			return failure(new Error(NOT_READ_ONLY));
		}
		if (!this.readOnly.take(ticket)) return failure(new Error(CALLS_SPENT));
		const group = toolGroup(groupName);
		if (!group || !this.enabled(group.name)) return failure(new Error(`The ${groupName} tools are off on this machine`));
		const result = limitResult(this.clean(group, tool, await this.remote.call(group, tool, args)));
		this.log(redactMessage(`mcp ${who}: ${groupName} ${tool} ${result.isError ? "failed" : "ok"}`));
		return result;
	}

	/** A browser or Advisor tool: only for a session tunelo opened; its result never holds a secret value (redact). */
	private async callTicketTool(entry: Entry, who: string, group: string, tool: string, args: Record<string, unknown>): Promise<CallToolResult> {
		if (!TICKET_GROUPS[group]?.includes(tool)) return failure(new Error(`${tool} is not a tool tunelo offers`));
		const table = entry.ticketTools?.get(group);
		if (!table) return failure(new Error(`The ${group} tools are only offered in a session tunelo opened.`));
		const result = await table.call(tool, args);
		this.log(redactMessage(`mcp ${who}: ${group} ${tool} ${result.isError ? "failed" : "ok"}`));
		return { ...result, content: result.content.map((item) => (item.type === "text" ? { ...item, text: redact(item.text) } : item)) };
	}

	/** The thread is an Advisor thread (its session gets Advisor's tools only). */
	private advisorThread(threadId: string): boolean {
		// Asked of the core itself; Advisor's hooks only where the core is not wired (tests).
		const isAdvisor = this.options.isAdvisorThread;
		if (isAdvisor) return isAdvisor(threadId);
		return this.options.advisor?.()?.sessionDir?.(threadId) !== undefined;
	}

	/**
	 * A call of an app's server. A write of a group that takes op_ids (changesData) goes with the op_id op-log.ts
	 * gives it, never one an agent sent: the same as an earlier write whose answer was lost, so it is not written twice.
	 */
	private async remoteCall(group: ToolGroup, tool: string, args: Record<string, unknown>): Promise<CallToolResult> {
		if (!changesData(group, tool, args)) return this.remote.call(group, tool, args);
		const { op_id: _ignored, ...rest } = args;
		let opId: string;
		try {
			opId = this.ops.begin(`${group.name} ${tool}`, rest);
		} catch (err) {
			this.log(redactMessage(`mcp: ${group.name} ${tool} not sent: its op id could not be recorded (${err instanceof Error ? err.message : String(err)})`));
			return failure(new Error("tunelo could not record this write's id on the machine, so nothing was sent: try again."));
		}
		const result = await this.remote.call(group, tool, { ...rest, op_id: opId });
		try {
			this.ops.finish(opId, result.isError !== true);
		} catch {
			// Left pending on disk: read back as unknown, so the same write later reuses its id. Harmless.
		}
		return result;
	}

	/** Why a write may not run now; undefined when it may (or is no write). */
	private async writeRefusal(ticket: string | undefined, who: string, group: ToolGroup, tool: string, args: Record<string, unknown>): Promise<string | undefined> {
		if (!actsForUser(group, tool, args)) return undefined;
		// A group whose every write asks (the Knowledge Base): no client without a ticket, no bypass mode.
		const always = group.writesAlwaysAsk === true;
		if (!ticket) return always ? KB_SESSION_ONLY : this.localWrites() ? undefined : LOCAL_WRITES_OFF;
		if (!always && this.options.sessionBypassed?.(who) === true) return undefined;
		// Approved already: the AI asked the device for this exact call (exactly one card).
		const approved =
			this.approvals.consume(ticket, group.name, tool, args) ||
			((always || this.options.asksEveryWrite?.(who) === true) && (await this.askOnDevice(ticket, who, group, tool, args)));
		if (!approved) return NOT_APPROVED;
		return this.holdShownFiles(ticket, group, tool, args);
	}

	/**
	 * An approved chat_send_file runs only on the files its card showed: they
	 * are kept for the run to compare. Refused when no card listed them.
	 */
	private holdShownFiles(ticket: string, group: ToolGroup, tool: string, args: Record<string, unknown>): string | undefined {
		if (group.name !== "chat" || tool !== "send_file") return undefined;
		const key = approvalKey(ticket, group.name, tool, args);
		const shown = this.shownFiles.get(key);
		if (!shown) return "The approval card did not list these files, so nothing was sent: call chat_send_file again.";
		this.shownFiles.delete(key);
		this.approvedFiles.set(key, [...(this.approvedFiles.get(key) ?? []), shown]);
		return undefined;
	}

	/** The card of a write its AI ran without asking, put up by the service; true once the user allows it in time. */
	private async askOnDevice(ticket: string, who: string, group: ToolGroup, tool: string, args: Record<string, unknown>): Promise<boolean> {
		const ask = this.options.askWrite;
		if (!ask) return false;
		const exposed = exposedToolName(group.name, tool);
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), this.options.writeAskMs ?? WRITE_ASK_MS);
		const waiting = this.asking.get(ticket) ?? new Set<AbortController>();
		waiting.add(controller);
		this.asking.set(ticket, waiting);
		try {
			const card = await this.describeWrite(exposed, args, ticket).catch(() => undefined);
			if (controller.signal.aborted) return false;
			const reason = group.writesAlwaysAsk === true ? KB_WRITE_APPROVAL_REASON : WRITE_APPROVAL_REASON;
			return await ask(who, { name: exposed, input: args, reason, ...(card ? { card } : {}) }, controller.signal);
		} catch {
			return false;
		} finally {
			clearTimeout(timer);
			waiting.delete(controller);
			if (waiting.size === 0 && this.asking.get(ticket) === waiting) this.asking.delete(ticket);
		}
	}

	/** A result as it may leave the service. */
	private clean(group: ToolGroup, tool: string, result: CallToolResult): CallToolResult {
		const masks = group.maskHeaderTools?.includes(tool) ?? false;
		const content = result.content.map((item) =>
			item.type === "text"
				? { ...item, text: this.remote.redact(masks ? hideSensitiveHeaders(item.text) : item.text) }
				: item,
		);
		return { ...result, content };
	}

	/** The user approved this call of a tool (as tunelo's MCP names it) on the device: it may run once. */
	approve(ticket: string, exposed: string, input: unknown): void {
		const found = sessionTool(exposed);
		if (found) this.approvals.grant(ticket, found.group.name, found.tool, input);
	}

	/**
	 * What a client presenting a live `ticket` may list (session-tool-registry.ts);
	 * undefined for an unknown or ended ticket.
	 */
	toolMode(ticket: string): ToolMode | undefined {
		const threadId = this.tickets.owner(ticket);
		if (threadId === undefined) return undefined;
		if (this.tickets.scope(ticket) === "advisor-weigh") return "weigh";
		if (this.tickets.scope(ticket) === "read-only") return "readonly";
		return this.advisorThread(threadId) ? "advisor" : "session";
	}

	/** Calls `listener` with each ticket as it ends; returns how to stop. */
	onRelease(listener: (ticket: string) => void): () => void {
		this.releaseListeners.add(listener);
		return () => {
			this.releaseListeners.delete(listener);
		};
	}

	/**
	 * Ends a ticket known by its hash (one taken back after a restart,
	 * SessionTickets.restore): as release once it was presented, else it is
	 * simply forgotten (nothing was held for it).
	 */
	releaseHash(hash: string): void {
		const ticket = this.tickets.ticketOf(hash);
		if (ticket !== undefined) this.release(ticket);
		else this.tickets.revokeHash(hash);
	}

	/** Ends a session's ticket and its approvals not spent. */
	release(ticket: string): void {
		this.tickets.revoke(ticket);
		this.readOnly.end(ticket);
		for (const controller of this.asking.get(ticket) ?? []) controller.abort();
		this.asking.delete(ticket);
		for (const files of [this.shownFiles, this.approvedFiles]) {
			for (const key of [...files.keys()]) if (key.startsWith(`${ticket}\n`)) files.delete(key);
		}
		for (const listener of this.releaseListeners) listener(ticket);
		this.approvals.forget(ticket);
		this.options.browser?.()?.endSession(ticket);
	}

	/**
	 * What a write's approval card shows: the chat a message goes to (by
	 * name when Chat answers in time) and the start of the text, or the
	 * method and URL of a request, the files of the machine sent (of the
	 * session with `ticket`); devices word it from `write`, `summary` is the
	 * English line for those that cannot ("" to keep their default).
	 * Undefined for a call that is no write of tunelo's MCP.
	 */
	async describeWrite(exposed: string, input: Record<string, unknown>, ticket?: string): Promise<WriteCard | undefined> {
		const found = sessionTool(exposed);
		// kb_remember, chat_search_sessions and the pay reads of Hành Trình are no write tools, yet a session holding other people's messages asks about them (memoryNeedsApproval).
		if (found?.group.name === "chat" && found.tool === SEND_TO_SESSION) return sessionMessageCard(exposed, input);
		if (!found || (!found.group.writeTools.includes(found.tool) && !asksWithOthers(found.group.name, found.tool, input))) return undefined;
		const text = (v: unknown) => (typeof v === "string" ? v : "");
		if (readsPay(found.group.name, found.tool, input)) {
			return { summary: `Read your income or salary in Hành Trình: ${found.tool}`, write: { tool: exposed, text: found.tool, textLength: found.tool.length } };
		}
		if (found.group.name === "chat" && (found.tool === "send_message" || found.tool === "send_file")) {
			const chatId = typeof input.chat_id === "number" ? input.chat_id : Number(input.chat_id);
			const chat = await this.chatName(found.group, chatId);
			const members = chat?.members ? ` (${chat.members} members)` : "";
			const to = chat ? `«${chat.title}»${members}` : `chat ${String(input.chat_id)}`;
			const body = text(found.tool === "send_file" ? input.caption : input.text);
			const cut = redact(body.slice(0, PREVIEW_CHARS));
			const preview = body.length > PREVIEW_CHARS ? `${cut}… (${body.length} characters)` : cut;
			const write = {
				tool: exposed,
				chatId: Number.isSafeInteger(chatId) ? BigInt(chatId) : 0n,
				chatTitle: redact(chat?.title ?? ""),
				chatMembers: chat?.members ?? 0,
				text: cut,
				textLength: body.length,
			};
			if (found.tool === "send_message") return { summary: redact(`Send to ${to}: ${preview}`), write };
			const owner = ticket === undefined ? undefined : this.tickets.owner(ticket);
			const dir = owner === undefined ? undefined : this.options.sessionDir?.(owner);
			const paths = Array.isArray(input.paths) ? input.paths.filter((p): p is string => typeof p === "string") : [];
			const { files, stamps } = await describeFiles(dir, paths, (p) => this.options.isSensitive?.(p) ?? true);
			// What the approved call must still find: kept with the session's ticket.
			if (ticket !== undefined) this.shownFiles.set(approvalKey(ticket, "chat", "send_file", input), stamps);
			const listed = files.map((f) => (f.problem ? `${f.name} (cannot be sent: ${f.problem})` : `${f.name} (${f.size} bytes)`)).join(", ");
			return { summary: redact(`Send ${files.length === 1 ? "1 file" : `${files.length} files`} to ${to}: ${listed}${preview ? ` — ${preview}` : ""}`), write: { ...write, files } };
		}
		if (found.group.name === "kb") return this.describeKbWrite(found.group, found.tool, exposed, input);
		if (found.group.name === "chat" && found.tool === "search_sessions") {
			const query = redact(text(input.query).slice(0, PREVIEW_CHARS));
			return { summary: redact(`Search your earlier AI sessions on this machine for «${query}»`), write: { tool: exposed, text: query, textLength: text(input.query).length } };
		}
		if (found.group.name === "localman" && found.tool === "send_request") {
			const method = text(input.method).toUpperCase() || "GET";
			const url = redact(text(input.url));
			const body = text(input.body);
			const headers = cardHeaders(headerList(input.headers, "name"));
			const local = reachesLocal(text(input.url));
			return {
				summary: redact(`${method} ${url}${local ? " (through your machine)" : ""}`),
				write: { tool: exposed, method, url, headers, text: bodyExcerpt(body), textLength: body.length, reachesLocal: local },
			};
		}
		if (found.group.name === "localman" && found.tool === "create_collection_node") {
			const collectionId = text(input.collectionId);
			const collectionName = (await this.collectionName(found.group, collectionId)) ?? "";
			const draft = (typeof input.draft === "object" && input.draft !== null ? input.draft : {}) as Record<string, unknown>;
			const title = redact(text(input.name));
			const kind = text(input.kind) || "request";
			const method = text(draft.method).toUpperCase();
			const url = redact(text(draft.url));
			const enabled = Array.isArray(draft.headers) ? draft.headers.filter((h) => (h as { enabled?: unknown } | null)?.enabled !== false) : [];
			const into = collectionName ? `«${collectionName}»` : `collection ${collectionId}`;
			return {
				summary: redact(`Save the ${kind} «${title}» to ${into}${method || url ? `: ${method} ${url}`.trimEnd() : ""}`),
				write: { tool: exposed, title, method, url, headers: cardHeaders(headerList(enabled, "key")), collectionId, collectionName: redact(collectionName) },
			};
		}
		if (found.group.name === "hanhtrinh") {
			// The card names the change and shows its fields, so the owner sees what goes into the career record.
			const fields = redact(JSON.stringify(input));
			const cut = fields.length > PREVIEW_CHARS ? `${fields.slice(0, PREVIEW_CHARS)}… (${fields.length} characters)` : fields;
			return {
				summary: redact(`Change your Hành Trình record (${found.tool}): ${cut}`),
				write: { tool: exposed, text: fields.slice(0, PREVIEW_CHARS), textLength: fields.length },
			};
		}
		return { summary: "", write: { tool: exposed } };
	}

	/** The title (with its members) or the peer's name of a chat; undefined when Chat does not say in time. */
	private async chatName(group: ToolGroup, chatId: number): Promise<{ title: string; members: number } | undefined> {
		if (!Number.isFinite(chatId)) return undefined;
		const answer = (await this.readForCard(group, "get_chat", { chat_id: chatId })) as
			| { chat?: { title?: string; member_count?: number; peer_user_id?: number | string }; users?: { id?: number | string; name?: string; username?: string }[] }
			| undefined;
		// A one-to-one chat has no title: it is named after the other person (peer_user_id), never after the caller.
		const peerId = answer?.chat?.peer_user_id;
		const peer = peerId === undefined ? undefined : answer?.users?.find((u) => String(u.id) === String(peerId));
		const name = answer?.chat?.title || peer?.name || (peer?.username ? `@${peer.username}` : "");
		if (!name) return undefined;
		const count = answer?.chat?.member_count;
		return { title: name, members: answer?.chat?.title && typeof count === "number" ? count : 0 };
	}

	/**
	 * The card of a Knowledge Base write: what changes, read from the Knowledge Base where the call names only
	 * ids (the document's title and link, the message saved), and the tag a new document gets (sent as the
	 * collection name: people's collections became tags; an old `space` or `collection` value is read as one).
	 * Each read waits DESCRIBE_WAIT_MS at most; the card then shows the ids. The approval stays bound to the exact call.
	 */
	private async describeKbWrite(group: ToolGroup, tool: string, exposed: string, input: Record<string, unknown>): Promise<WriteCard> {
		const text = (v: unknown) => (typeof v === "string" ? v : "");
		const excerpt = (body: string) => {
			const cut = redact(body.slice(0, PREVIEW_CHARS));
			return { cut, line: body.length > PREVIEW_CHARS ? `${cut}… (${body.length} characters)` : cut };
		};
		const quoted = (name: string, fallback: string) => (name !== "" ? `«${name}»` : fallback);
		const tagged = (tag: string) => (tag !== "" ? `, tagged «${tag}»` : "");
		switch (tool) {
			case "save_note": {
				const title = redact(text(input.title));
				const tag = redact(text(input.tag) || text(input.space));
				const body = excerpt(text(input.markdown));
				// The note is private, always (kb_save_note in Chat).
				return {
					summary: redact(`Save a private note «${title}» to your Knowledge Base${tagged(tag)}: ${body.line}`),
					write: { tool: exposed, title, space: "", collectionName: tag, visibility: "private", text: body.cut, textLength: text(input.markdown).length },
				};
			}
			case "update_note": {
				const doc = await this.kbDocument(group, text(input.id));
				const named = redact(text(input.title) || doc?.title || "");
				const body = excerpt(text(input.markdown));
				const replace = text(input.mode) === "replace";
				// Only the user's own notes that nobody else reads are changed (kb_update_note in Chat).
				return {
					summary: redact(`${replace ? "Rewrite" : "Add to"} your private note ${quoted(named, text(input.id))}: ${body.line}`),
					write: { tool: exposed, title: named, url: doc?.url ?? "", space: "", visibility: "private", text: body.cut, textLength: text(input.markdown).length },
				};
			}
			case "remember": {
				const topic = redact(text(input.topic));
				const fact = redact(text(input.fact).slice(0, PREVIEW_CHARS));
				return {
					summary: redact(`Remember under «${topic}» in your private memory: ${fact}`),
					write: { tool: exposed, title: topic, space: "", visibility: "private", text: fact, textLength: text(input.fact).length },
				};
			}
			case "kit_propose": {
				const name = redact(text(input.name));
				const files = typeof input.dir === "string" ? `the files of the folder ${input.dir}` : `${Array.isArray(input.files) ? input.files.length : 0} files`;
				const summary = excerpt(text(input.summary));
				return {
					summary: redact(`Propose a new version of the AI kit plugin «${name}» (${files}), checked by a machine and Jev before it ships: ${summary.line}`),
					write: { tool: exposed, title: name, space: "", visibility: "private", text: summary.cut, textLength: text(input.summary).length },
				};
			}
			case "kit_get": {
				const name = redact(text(input.name));
				const version = text(input.version) || "latest";
				const dir = redact(text(input.dir));
				return {
					summary: redact(`Write the files of the AI kit plugin «${name}» (version ${version}) into the folder ${dir}`),
					write: { tool: exposed, title: name, space: "", visibility: "private", text: dir, textLength: dir.length },
				};
			}
			case "kit_rollback": {
				const name = redact(text(input.name));
				const to = redact(text(input.to_version));
				return {
					summary: redact(`Roll the AI kit plugin «${name}» back to version ${to}: every machine installs that version's files after the next publish`),
					write: { tool: exposed, title: name, space: "", visibility: "private", text: to, textLength: to.length },
				};
			}
			case "save_message": {
				const chatId = typeof input.chat_id === "number" ? input.chat_id : Number(input.chat_id);
				const seq = typeof input.seq === "number" ? input.seq : Number(input.seq);
				const chatGroup = toolGroup("chat");
				const [chat, message] = chatGroup ? await Promise.all([this.chatName(chatGroup, chatId), this.chatMessage(chatGroup, chatId, seq)]) : [undefined, undefined];
				const tag = redact(text(input.tag) || text(input.collection));
				const body = excerpt(message ?? "");
				const what = input.file === true ? "the file of a message" : "a message";
				const from = chat ? `«${chat.title}»` : `chat ${String(input.chat_id)}`;
				const shelf = text(input.scope) === "library" ? "your Library" : "your Knowledge Base";
				return {
					summary: redact(`Save ${what} of ${from} (#${String(input.seq)}) to ${shelf}${tagged(tag)}${body.line ? `: ${body.line}` : ""}`),
					write: {
						tool: exposed,
						chatId: Number.isSafeInteger(chatId) ? BigInt(chatId) : 0n,
						chatTitle: redact(chat?.title ?? ""),
						chatMembers: chat?.members ?? 0,
						title: redact(text(input.title)),
						collectionName: tag,
						visibility: "private",
						text: body.cut,
						textLength: (message ?? "").length,
					},
				};
			}
			case "set_tags": {
				const doc = await this.kbDocument(group, text(input.id));
				const tags = Array.isArray(input.tags) ? input.tags.filter((t): t is string => typeof t === "string") : [];
				const list = redact(tags.join(", "));
				return {
					summary: redact(`Set the tags of ${quoted(doc?.title ?? "", text(input.id))} to ${tags.length === 0 ? "none" : list}${doc ? ` (now: ${doc.tags.join(", ") || "none"})` : ""}`),
					write: { tool: exposed, title: redact(doc?.title ?? ""), url: doc?.url ?? "", text: list, textLength: tags.length },
				};
			}
			case "memory_apply": {
				const card = memoryCheckCard(input);
				const json = JSON.stringify(card);
				return { summary: memoryCheckSummary(card), write: { tool: exposed, title: "", space: "", visibility: "private", text: json, textLength: json.length } };
			}
			case "trash":
			case "restore": {
				const doc = await this.kbDocument(group, text(input.id));
				const named = quoted(doc?.title ?? "", text(input.id));
				return {
					summary: redact(tool === "trash" ? `Move ${named} to the trash (restorable for 30 days)` : `Restore ${named} from the trash`),
					write: { tool: exposed, title: redact(doc?.title ?? ""), url: doc?.url ?? "" },
				};
			}
			default:
				return { summary: "", write: { tool: exposed } };
		}
	}

	/** A Knowledge Base document's title, Chat link and tags; undefined when it does not say in time. */
	private async kbDocument(group: ToolGroup, id: string): Promise<{ title: string; url: string; tags: string[] } | undefined> {
		if (id === "") return undefined;
		const answer = (await this.readForCard(group, "get_document", { id })) as { title?: unknown; url?: unknown; tags?: unknown } | undefined;
		if (typeof answer?.title !== "string") return undefined;
		const tags = Array.isArray(answer.tags) ? answer.tags.filter((t): t is string => typeof t === "string") : [];
		return { title: answer.title, url: typeof answer.url === "string" ? answer.url : "", tags };
	}

	/** The text of message `seq` of a chat (a file's name when it has no text); undefined when Chat does not say in time. */
	private async chatMessage(group: ToolGroup, chatId: number, seq: number): Promise<string | undefined> {
		if (!Number.isSafeInteger(chatId) || !Number.isSafeInteger(seq) || seq <= 0) return undefined;
		const answer = (await this.readForCard(group, "get_messages", { chat_id: chatId, offset_seq: seq + 1, direction: "older", limit: 1 })) as
			| { messages?: { seq?: unknown; text?: unknown; media?: { file_name?: unknown } }[] }
			| undefined;
		const message = answer?.messages?.find((m) => String(m.seq) === String(seq));
		if (!message) return undefined;
		if (typeof message.text === "string" && message.text !== "") return message.text;
		return typeof message.media?.file_name === "string" ? message.media.file_name : undefined;
	}

	/** The name of a Localman collection; undefined when Localman does not say in time. */
	private async collectionName(group: ToolGroup, collectionId: string): Promise<string | undefined> {
		if (collectionId === "") return undefined;
		const answer = (await this.readForCard(group, "get_collection", { collectionId })) as { name?: unknown } | undefined;
		return typeof answer?.name === "string" && answer.name !== "" ? answer.name : undefined;
	}

	/** A read tool's JSON answer for a card, if it comes within DESCRIBE_WAIT_MS; undefined otherwise. */
	private async readForCard(group: ToolGroup, tool: string, args: Record<string, unknown>): Promise<unknown> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<undefined>((resolve) => {
			timer = setTimeout(() => resolve(undefined), DESCRIBE_WAIT_MS);
		});
		try {
			const result = await Promise.race([this.remote.call(group, tool, args), late]);
			const first = result?.content[0];
			if (!result || result.isError || first?.type !== "text") return undefined;
			return JSON.parse(first.text) as unknown;
		} catch {
			return undefined;
		} finally {
			clearTimeout(timer);
		}
	}

	/**
	 * The tools of the app servers' groups that are on, for `tunelo mcp` to
	 * list; a group whose server cannot be reached now is left out, with why.
	 * A group the machine's sign-in does not cover yet (Hành Trình on a machine
	 * signed in before it, or the Knowledge Base on one whose Chat token lacks
	 * kb:read) is listed all the same, as for any other app: each of its tools
	 * answers what to do (run `tunelo login` once), which the AI can tell the
	 * user, instead of vanishing without a word. The Knowledge Base's writes
	 * (remember included) are listed only to a session tunelo opened.
	 */
	async remoteTools(ticket?: string): Promise<{ tools: OfferedTool[]; unavailable: { group: GroupName; reason: string }[]; writes: boolean }> {
		if (ticket !== undefined && this.tickets.scope(ticket) === "advisor-weigh") return { tools: [], unavailable: [], writes: false };
		const writes = this.maySeeWrites(ticket);
		const sessionWrites = writes && ticket !== undefined && this.tickets.owner(ticket) !== undefined;
		const hidden = (group: ToolGroup, name: string): boolean =>
			group.writesAlwaysAsk === true
				? !sessionWrites && (group.writeTools.includes(name) || (group.opIdTools?.includes(name) ?? false))
				: !writes && group.writeTools.includes(name);
		const groups = TOOL_GROUPS.filter((g) => hasAppServer(g) && this.enabled(g.name));
		const settled = await Promise.allSettled(groups.map((g) => this.remote.tools(g)));
		const tools: OfferedTool[] = [];
		const unavailable: { group: GroupName; reason: string }[] = [];
		settled.forEach((outcome, i) => {
			const group = groups[i];
			if (!group) return;
			if (outcome.status === "fulfilled") {
				for (const tool of outcome.value) {
					if (hidden(group, tool.name)) continue;
					tools.push({ ...withKitDir(group, tool), group: group.name, exposed: exposedToolName(group.name, tool.name) });
				}
			} else if (outcome.reason instanceof AppNotGrantedError) {
				for (const name of group.allowedTools) {
					if (runsInService(group, name) || hidden(group, name)) continue;
					tools.push({
						name,
						description: `Not available on this machine yet. ${outcome.reason.message}`,
						inputSchema: { type: "object" },
						group: group.name,
						exposed: exposedToolName(group.name, name),
					});
				}
			} else {
				const reason = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
				unavailable.push({ group: group.name, reason: redactMessage(reason) });
			}
		});
		return { tools, unavailable, writes };
	}

	/** Lists the app servers' tools ahead of a session that will ask for them. */
	warm(): void {
		void this.remoteTools().catch(() => undefined);
	}

	/** Ends a session: every tunnel it opened closes. */
	end(id: string): void {
		const entry = this.sessions.get(id);
		if (!entry) return;
		this.sessions.delete(id);
		entry.session.tunnels.closeAll();
	}

	endAll(): void {
		for (const id of [...this.sessions.keys()]) this.end(id);
		void this.remote.close();
	}

	/** Tunnels every session holds. */
	tunnels(): LocalTunnel[] {
		return [...this.sessions.values()].flatMap((entry) =>
			entry.session.tunnels.list(),
		);
	}

	/** Closes a tunnel of any session; false when none has that id. */
	closeTunnel(tunnelId: string): boolean {
		for (const entry of this.sessions.values()) {
			if (entry.session.tunnels.close(tunnelId)) return true;
		}
		return false;
	}
}

/** kb_kit_propose and kb_kit_get as a session sees them: they also take a folder of the machine (`dir`). */
function withKitDir(group: ToolGroup, tool: RemoteTool): RemoteTool {
	if (group.name !== "kb" || (tool.name !== "kit_propose" && tool.name !== "kit_get")) return tool;
	return { ...tool, description: `${tool.description}${DIR_HINT}`, inputSchema: withDirArgument(tool.name, tool.inputSchema) };
}

/** `{name, value}` pairs from a request's headers, the name under `nameKey` (`name` for a send, `key` for a saved request's rows). */
function headerList(value: unknown, nameKey: "name" | "key"): { name: string; value: string }[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((entry) => {
		const row = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : {};
		const name = row[nameKey];
		return typeof name === "string" && name !== "" ? [{ name, value: typeof row.value === "string" ? row.value : "" }] : [];
	});
}
