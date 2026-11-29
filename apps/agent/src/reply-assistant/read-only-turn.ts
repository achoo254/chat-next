// One read-only AI turn of the reply assistant, shared by the chat analysis
// and the role guesses: the work credentials and Claude's sign-in checked
// first, the run's work facts tools built from the credentials read now, a
// read-only ticket for tunelo's MCP (read-only-scope.ts), the turn under a
// hard deadline, and its answer checked against the shape, with one more try
// carrying the error. The ticket and the work facts connections end with the
// turn, whatever happens.
import type { z } from "zod";
import type { ToolTable } from "../mcp/groups.ts";
import { READ_ONLY_APP_TOOLS, READ_ONLY_MAX_CALLS } from "../mcp/read-only-scope.ts";
import type { WorkCredentials, WorkSources } from "../mcp/work-facts/work-credentials.ts";
import { WORK_FACTS_GROUP, type WorkFactsTools, missingSources } from "../mcp/work-facts/work-facts-tools.ts";
import type { AnalysisAnswer, AnalysisTurn } from "../providers/claude/analysis-runner.ts";
import { retryPrompt } from "./analysis-prompt.ts";
import { validate } from "./analysis-schema.ts";

/** One turn's time; the run's whole deadline bounds both tries. */
export const TURN_TIMEOUT_MS = 90_000;
export const RUN_DEADLINE_MS = 150_000;
/**
 * Claude's agentic turns of one try: the ticket's call budget plus the
 * answer and one spare. It bounds the direct OneDash calls (with claude's
 * own sign-in), which do not pass the ticket's count.
 */
export const TURN_MAX_TURNS = READ_ONLY_MAX_CALLS + 2;
/** A second try starts only with at least this much of the deadline left. */
const RETRY_MIN_MS = 20_000;

export interface ClaudeAccess {
	bin: string;
	accountDir?: string;
}

/** A read-only ticket of tunelo's MCP for one turn. */
export interface TurnTicket {
	ticket: string;
	/** The service's MCP endpoint; undefined while it does not listen. */
	mcpUrl: string | undefined;
	/** Tool calls made so far. */
	calls(): number;
	release(): void;
}

export interface ReadOnlyTurnDeps {
	credentials(): Promise<WorkCredentials>;
	/** The machine's Claude and the account picked for it; undefined when nobody is signed in (or it is not installed). */
	claude(): Promise<ClaudeAccess | undefined>;
	workFacts(sources: WorkSources): WorkFactsTools;
	issueTicket(label: string, workFacts: ToolTable): TurnTicket;
	runTurn(turn: AnalysisTurn): Promise<AnalysisAnswer>;
	/** Where a turn's MCP config is written for its run. */
	scratchDir: string;
	now?: () => number;
}

export class NoCredentials extends Error {}
export class SignedOut extends Error {}
/** The answer did not match the shape, twice. */
export class BadAnswer extends Error {}

export interface TurnSetup {
	claude: ClaudeAccess;
	sources: WorkSources;
}

/** The credentials and the sign-in a turn needs; throws NoCredentials or SignedOut. */
export async function prepareTurn(deps: ReadOnlyTurnDeps): Promise<TurnSetup> {
	const creds = await deps.credentials();
	if (!creds.ready) throw new NoCredentials(creds.error || "no work source is usable");
	const claude = await deps.claude();
	if (!claude) throw new SignedOut("no Claude account is signed in on this machine");
	return { claude, sources: creds.sources };
}

export interface TurnRequest<T> {
	label: string;
	model: string;
	/** The prompt, from the tools the turn may call, the sources it lacks and the OneDash servers claude reaches itself. */
	prompt: (tools: readonly string[], missing: readonly string[], direct: readonly string[]) => string;
	schema: z.ZodType<T>;
}

export interface TurnOutcome<T> {
	value: T;
	toolCalls: number;
	turns: number;
	tries: number;
}

export async function runReadOnlyTurn<T>(deps: ReadOnlyTurnDeps, setup: TurnSetup, req: TurnRequest<T>): Promise<TurnOutcome<T>> {
	const now = deps.now ?? Date.now;
	const deadline = now() + RUN_DEADLINE_MS;
	const facts = deps.workFacts(setup.sources);
	const ticket = deps.issueTicket(req.label, facts.table);
	try {
		const mcpUrl = ticket.mcpUrl;
		if (!mcpUrl) throw new Error("tunelo's MCP endpoint is not running");
		const appTools = Object.entries(READ_ONLY_APP_TOOLS).flatMap(([group, tools]) => (tools ?? []).map((t) => `${group}_${t}`));
		const tools = [...appTools, ...facts.table.entries().map(([name]) => `${WORK_FACTS_GROUP}_${name}`)];
		const direct = setup.sources.onedashDirect;
		const first = req.prompt(tools, missingSources(setup.sources), direct.map((s) => s.name));
		let prompt = first;
		let turns = 0;
		for (let tries = 1; ; tries++) {
			const left = deadline - now();
			const answer = await deps.runTurn({
				bin: setup.claude.bin,
				...(setup.claude.accountDir ? { accountDir: setup.claude.accountDir } : {}),
				model: req.model,
				prompt,
				mcpUrl,
				ticket: ticket.ticket,
				tools,
				scratchDir: deps.scratchDir,
				timeoutMs: Math.max(1_000, Math.min(TURN_TIMEOUT_MS, left)),
				...(direct.length > 0 ? { direct } : {}),
				maxTurns: TURN_MAX_TURNS,
			});
			turns += answer.turns;
			const checked = validate(req.schema, answer.text);
			if (checked.ok) return { value: checked.value, toolCalls: ticket.calls(), turns, tries };
			if (tries >= 2 || deadline - now() < RETRY_MIN_MS) throw new BadAnswer(`the answer did not match the shape (${checked.error.slice(0, 200)})`);
			prompt = retryPrompt(first, checked.error);
		}
	} finally {
		ticket.release();
		await facts.close().catch(() => undefined);
	}
}
