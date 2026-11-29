// The reply assistant as the machine builds it: its read-only tickets from
// tunelo's MCP host, its work facts from the work credentials folder (read
// again at every run), its turns with the machine's Claude, its server calls
// with the machine secret. Also whether the machine has work credentials for
// the heartbeat, checked at most once a minute.
import { join } from "node:path";
import type { McpHost } from "../mcp/mcp-host.ts";
import { loadWorkCredentials } from "../mcp/work-facts/work-credentials.ts";
import { workFactsTools } from "../mcp/work-facts/work-facts-tools.ts";
import { runAnalysisTurn } from "../providers/claude/analysis-runner.ts";
import { ReplyAssistant } from "./analyze-handler.ts";
import type { ChatCall } from "./chat-window.ts";
import type { ClaudeAccess } from "./read-only-turn.ts";
import { beginChatAnalysis, putChatAnalysis, putContactSuggestions } from "./reply-machine-api.ts";

const READY_TTL_MS = 60_000;

export interface ReplyAssistantSetup {
	mcp: McpHost;
	/** tunelo's config folder (the work credentials setting) and data folder (scratch files). */
	configDir: string;
	dataDir: string;
	isSensitive: (path: string) => boolean;
	chat: ChatCall;
	claude: () => Promise<ClaudeAccess | undefined>;
	secret: () => string;
	log: (line: string) => void;
}

export interface ReplyAssistantParts {
	assistant: ReplyAssistant;
	/** The machine has work credentials now (HeartbeatRequest.work_credentials). */
	workCredentialsReady: () => Promise<boolean>;
}

export function createReplyAssistant(setup: ReplyAssistantSetup): ReplyAssistantParts {
	const { mcp } = setup;
	const assistant = new ReplyAssistant({
		credentials: () => loadWorkCredentials(setup.configDir),
		claude: setup.claude,
		workFacts: (sources) => workFactsTools(sources, { isSensitive: setup.isSensitive }),
		issueTicket: (label, table) => {
			const ticket = mcp.issueReadOnly(label, table);
			return { ticket, mcpUrl: mcp.httpUrl, calls: () => mcp.readOnly.calls(ticket), release: () => mcp.release(ticket) };
		},
		runTurn: runAnalysisTurn,
		scratchDir: join(setup.dataDir, "reply-assistant"),
		secret: setup.secret,
		chat: setup.chat,
		api: { begin: beginChatAnalysis, put: putChatAnalysis, suggest: putContactSuggestions },
		log: setup.log,
	});
	let cached: { at: number; ready: boolean } | undefined;
	const workCredentialsReady = async (): Promise<boolean> => {
		if (cached && Date.now() - cached.at < READY_TTL_MS) return cached.ready;
		const ready = (await loadWorkCredentials(setup.configDir).catch(() => undefined))?.ready === true;
		cached = { at: Date.now(), ready };
		return ready;
	};
	return { assistant, workCredentialsReady };
}
