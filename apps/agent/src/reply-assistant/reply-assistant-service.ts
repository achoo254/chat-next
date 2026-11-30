// The reply assistant as the machine builds it: its read-only tickets from
// tunelo's MCP host, its work facts from the work credentials folder (read
// again at every run), its turns with the machine's Claude, its server calls
// with the machine secret. Also whether the machine has work credentials for
// the heartbeat (work-credentials-flag.ts).
//
// The service never looks into that folder before a copy of tunelo, which can
// be killed, found it ready; every run starts with a check of its own. Only
// then does the run read the values here, as the copy never prints one, and
// only from what that check found usable: asynchronously, a few files at once
// and for a bounded time, so a folder that stops answering in between fails
// the run and holds up nothing else.
import { join } from "node:path";
import type { McpHost } from "../mcp/mcp-host.ts";
import { statusInChild } from "../mcp/work-facts/work-credentials-status.ts";
import { readWorkCredentialsFolder, WORK_CREDENTIALS_FILE } from "../mcp/work-facts/work-credentials-setting.ts";
import { type WorkCredentials, loadWorkCredentials } from "../mcp/work-facts/work-credentials.ts";
import type { FolderGate } from "../mcp/work-facts/work-folder-access.ts";
import { workFactsTools } from "../mcp/work-facts/work-facts-tools.ts";
import { watchFiles } from "../providers/claude/accounts/settings-watch.ts";
import { runAnalysisTurn } from "../providers/claude/analysis-runner.ts";
import { ReplyAssistant } from "./analyze-handler.ts";
import type { ChatCall } from "./chat-window.ts";
import type { ClaudeAccess } from "./read-only-turn.ts";
import { beginChatAnalysis, putChatAnalysis, putContactSuggestions } from "./reply-machine-api.ts";
import { WorkCredentialsFlag } from "./work-credentials-flag.ts";

export interface ReplyAssistantSetup {
	mcp: McpHost;
	/** tunelo's config folder (the work credentials setting) and data folder (scratch files). */
	configDir: string;
	dataDir: string;
	isSensitive: (path: string) => boolean;
	/** Where tunelo may enter (MacFolders). */
	folders: FolderGate;
	chat: ChatCall;
	claude: () => Promise<ClaudeAccess | undefined>;
	secret: () => string;
	log: (line: string) => void;
}

export interface ReplyAssistantParts {
	assistant: ReplyAssistant;
	/** The machine has work credentials (HeartbeatRequest.work_credentials): the answer kept, without waiting. */
	workCredentialsReady: () => boolean;
	/** Watches the folder set and calls `onChange` when workCredentialsReady() changes; undefined to stop. */
	watchWorkCredentials: (onChange: (() => void) | undefined) => void;
}

export function createReplyAssistant(setup: ReplyAssistantSetup): ReplyAssistantParts {
	const { mcp } = setup;
	const flag = new WorkCredentialsFlag({ folder: () => readWorkCredentialsFolder(setup.configDir), check: () => statusInChild(setup.configDir) });
	const credentials = async (): Promise<WorkCredentials> => {
		const checked = await flag.refresh();
		if (checked.ready) return loadWorkCredentials(setup.configDir, setup.folders, checked.sources);
		return { folder: checked.folder, sources: { onedash: [], onedashDirect: [], localRepos: [] }, status: checked.sources, error: checked.error, ready: false };
	};
	const assistant = new ReplyAssistant({
		credentials,
		claude: setup.claude,
		workFacts: (sources) => workFactsTools(sources, { isSensitive: setup.isSensitive, folders: setup.folders }),
		issueTicket: (label, table, direct) => {
			const ticket = mcp.issueReadOnly(label, table, direct);
			return { ticket, mcpUrl: mcp.httpUrl, calls: () => mcp.readOnly.calls(ticket), release: () => mcp.release(ticket) };
		},
		runTurn: runAnalysisTurn,
		scratchDir: join(setup.dataDir, "reply-assistant"),
		secret: setup.secret,
		chat: setup.chat,
		api: { begin: beginChatAnalysis, put: putChatAnalysis, suggest: putContactSuggestions },
		log: setup.log,
	});
	let unwatch: (() => void) | undefined;
	const watchWorkCredentials = (onChange: (() => void) | undefined): void => {
		unwatch?.();
		unwatch = onChange ? watchFiles(setup.configDir, [WORK_CREDENTIALS_FILE], () => void flag.refresh(), setup.log) : undefined;
		flag.onChange(onChange);
	};
	return { assistant, workCredentialsReady: () => flag.ready(), watchWorkCredentials };
}
