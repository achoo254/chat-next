// The AIs of this machine that can run one read-only turn for tunelo's own
// work (a metric board analysis): no built-in tool, only tunelo's MCP with
// a read-only ticket, a hard timeout, the answer as text. A turn that names
// files (the «Tình báo» bot's AI check) also reads the allowed folders,
// under the guard of claude/files-turn.ts. An AI is listed
// once its adapter can do that (today the Claude CLI's `-p` mode,
// claude/analysis-runner.ts); the caller takes the first one signed in,
// never one by name.
import { CLAUDE_TIER_MODEL, type ModelTier } from "../core/model-router.ts";
import type { ClaudeAccess } from "../reply-assistant/read-only-turn.ts";
import { CLAUDE_PROVIDER_ID } from "./claude/accounts/paths.ts";
import { type AnalysisAnswer, type AnalysisTurn, runAnalysisTurn } from "./claude/analysis-runner.ts";
import { runFilesTurn } from "./claude/files-turn.ts";
import type { AgentProvider } from "./types.ts";

/** An AI that can run a read-only turn on this machine. */
export interface ReadOnlyRunner {
	/** The provider id, for the log. */
	provider: string;
	/** Its CLI and the account picked; undefined while it is not installed or nobody is signed in. */
	access(): Promise<ClaudeAccess | undefined>;
	/** Its model for a tier. */
	model(tier: ModelTier): string;
	runTurn(turn: AnalysisTurn): Promise<AnalysisAnswer>;
}

/** How to reach each AI's CLI and account (the machine's own lookups). */
export interface RunnerAccess {
	claude: () => Promise<ClaudeAccess | undefined>;
}

/** The read-only runners of the AIs this machine has, in the machine's order of AIs. */
export function readOnlyRunners(providers: readonly AgentProvider[], access: RunnerAccess): ReadOnlyRunner[] {
	return providers.flatMap((p): ReadOnlyRunner[] =>
		p.id === CLAUDE_PROVIDER_ID ? [{ provider: p.id, access: access.claude, model: (tier) => CLAUDE_TIER_MODEL[tier], runTurn: claudeTurn }] : [],
	);
}

/** Claude's turn: `claude -p` with tunelo's MCP only, or, for a turn that may read files, the guarded SDK run of files-turn.ts. */
export function claudeTurn(turn: AnalysisTurn): Promise<AnalysisAnswer> {
	return turn.files ? runFilesTurn(turn, turn.files) : runAnalysisTurn(turn);
}
