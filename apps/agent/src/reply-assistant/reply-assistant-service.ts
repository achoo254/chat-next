// The reply assistant as the machine builds it: its read-only tickets from
// tunelo's MCP host, its turns with the machine's Claude, its server calls
// with the machine secret. Also whether the machine can run analyses now,
// for the heartbeat: it can whenever a Claude account is signed in, as the
// turn needs nothing else of the machine.
import { join } from "node:path";
import type { McpHost } from "../mcp/mcp-host.ts";
import { runAnalysisTurn } from "../providers/claude/analysis-runner.ts";
import { ReplyAssistant } from "./analyze-handler.ts";
import type { ChatCall } from "./chat-window.ts";
import type { ClaudeAccess } from "./read-only-turn.ts";
import { beginChatAnalysis, putChatAnalysis, putContactSuggestions } from "./reply-machine-api.ts";

export interface ReplyAssistantSetup {
	mcp: McpHost;
	/** tunelo's data folder (scratch files). */
	dataDir: string;
	chat: ChatCall;
	claude: () => Promise<ClaudeAccess | undefined>;
	secret: () => string;
	log: (line: string) => void;
}

export interface ReplyAssistantParts {
	assistant: ReplyAssistant;
	/** A Claude account is signed in, so an analysis can run (HeartbeatRequest.work_credentials); false when that cannot be told. */
	canAnalyze: () => Promise<boolean>;
}

/** How long the heartbeat's answer to «can this machine analyse» is kept. */
export const CAN_ANALYZE_TTL_MS = 10 * 60_000;

export function createReplyAssistant(setup: ReplyAssistantSetup): ReplyAssistantParts {
	const { mcp } = setup;
	const assistant = new ReplyAssistant({
		claude: setup.claude,
		issueTicket: (label) => {
			const ticket = mcp.issueReadOnly(label);
			return { ticket, mcpUrl: mcp.httpUrl, calls: () => mcp.readOnly.calls(ticket), release: () => mcp.release(ticket) };
		},
		runTurn: runAnalysisTurn,
		scratchDir: join(setup.dataDir, "reply-assistant"),
		secret: setup.secret,
		chat: setup.chat,
		api: { begin: beginChatAnalysis, put: putChatAnalysis, suggest: putContactSuggestions },
		log: setup.log,
	});
	// The heartbeat asks every minute: it gets the last known answer at once, checked again at most every
	// CAN_ANALYZE_TTL_MS in the background, as finding out runs claude twice.
	let known = false;
	let checkedAt = Number.NEGATIVE_INFINITY;
	let checking: Promise<void> | undefined;
	const canAnalyze = (): Promise<boolean> => {
		if (!checking && Date.now() - checkedAt >= CAN_ANALYZE_TTL_MS) {
			checking = setup
				.claude()
				.then(
					(claude) => {
						known = claude !== undefined;
					},
					() => {
						known = false;
					},
				)
				.finally(() => {
					checkedAt = Date.now();
					checking = undefined;
				});
		}
		return Promise.resolve(known);
	};
	return { assistant, canAnalyze };
}
