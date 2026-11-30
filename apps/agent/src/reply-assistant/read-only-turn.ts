// One read-only AI turn of the reply assistant, shared by the chat analysis
// and the role guesses: the work credentials and Claude's sign-in checked
// first, the run's work facts tools built from the credentials read now, a
// read-only ticket for tunelo's MCP per try (read-only-scope.ts), the tries
// under the run's deadline, and the answer checked against the shape with
// every secret hidden. Each ticket ends with its try and the work facts
// connections with the run, whatever happens.
import type { z } from "zod";
import type { ToolTable } from "../mcp/groups.ts";
import { MIN_GUARDED_CLAUDE_VERSION } from "../mcp/read-only-hooks.ts";
import { READ_ONLY_APP_TOOLS, READ_ONLY_MAX_CALLS, READ_ONLY_MAX_SEARCHES } from "../mcp/read-only-scope.ts";
import type { OnedashDirectSource, WorkCredentials, WorkSources } from "../mcp/work-facts/work-credentials.ts";
import { WORK_FACTS_GROUP, type WorkFactsTools, missingSources } from "../mcp/work-facts/work-facts-tools.ts";
import { versionAtLeast } from "../observatory/install/observatory-install-checks.ts";
import { type AnalysisAnswer, type AnalysisTurn, directToolNames } from "../providers/claude/analysis-runner.ts";
import { ServersUnavailable } from "../providers/claude/gated-run.ts";
import { TurnFailed, type TurnFailure } from "../providers/claude/turn-failure.ts";
import { retryPrompt } from "./analysis-prompt.ts";
import { validate } from "./analysis-schema.ts";
import { DeadlinePassed, type RunDeadline } from "./run-deadline.ts";

/** One try's time; the run's deadline bounds it too. */
export const TURN_TIMEOUT_MS = 90_000;
/** A try needs at least this much of the deadline. */
const TURN_MIN_MS = 1_000;
/**
 * Claude's agentic turns of one try: the call budget plus the answer and one
 * spare. The budget itself is counted call by call (several calls may share
 * one turn).
 */
export const TURN_MAX_TURNS = READ_ONLY_MAX_CALLS + 2;
/**
 * Failures of a try that its direct servers may have caused (too much for the
 * model, a server that holds it up, an answer that cannot be filtered): the
 * next try goes without them. Not the API refusing the account or its limits,
 * nor a claude that does not start: another try would end the same.
 */
const DIRECT_MAY_CAUSE: ReadonlySet<TurnFailure> = new Set(["unfiltered-answer", "claude-error", "claude-exit", "claude-output", "claude-empty", "claude-timeout"]);
/** A second try starts only with at least this much of the deadline left. */
const RETRY_MIN_MS = 20_000;

export interface ClaudeAccess {
	bin: string;
	accountDir?: string;
	/** Claude Code's version, as it says it; unset when unknown. */
	version?: string;
}

/** A read-only ticket of tunelo's MCP for one try. */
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
	/** `direct`: the tools of other servers the try may call, by claude's names for them. */
	issueTicket(label: string, workFacts: ToolTable, direct: readonly string[]): TurnTicket;
	runTurn(turn: AnalysisTurn): Promise<AnalysisAnswer>;
	/** Where a turn's MCP config and hooks are written for its run. */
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
	/** The OneDash servers claude reaches itself: none on a Claude Code too old for the turn's hooks. */
	direct: readonly OnedashDirectSource[];
}

/** The credentials and the sign-in a turn needs; throws NoCredentials or SignedOut. */
export async function prepareTurn(deps: ReadOnlyTurnDeps): Promise<TurnSetup> {
	const creds = await deps.credentials();
	if (!creds.ready) throw new NoCredentials(creds.error || "no work source is usable");
	const claude = await deps.claude();
	if (!claude) throw new SignedOut("no Claude account is signed in on this machine");
	const guarded = claude.version !== undefined && versionAtLeast(claude.version, MIN_GUARDED_CLAUDE_VERSION);
	return { claude, sources: creds.sources, direct: guarded ? creds.sources.onedashDirect : [] };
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
	/** The declared OneDash servers the answer was made without, as the sources a result misses. */
	unused: string[];
}

/** A turn that is tried again: what its prompt adds, and the servers claude reaches itself. */
interface Try {
	error?: string;
	direct: readonly OnedashDirectSource[];
}

/**
 * The checked answer of at most two tries, all before `deadline`. Each try
 * has a ticket, and so a call budget, of its own: the second can still look
 * things up. The second one carries the shape error of the first or, when
 * the direct servers may have made it fail, goes without them. A try that
 * ended before any request, as some of them were not connected, spent
 * nothing: it starts again without those, then without any.
 */
export async function runReadOnlyTurn<T>(deps: ReadOnlyTurnDeps, setup: TurnSetup, req: TurnRequest<T>, deadline: RunDeadline): Promise<TurnOutcome<T>> {
	const facts = deps.workFacts(setup.sources);
	try {
		const appTools = Object.entries(READ_ONLY_APP_TOOLS).flatMap(([group, tools]) => (tools ?? []).map((t) => `${group}_${t}`));
		const tools = [...appTools, ...facts.table.entries().map(([name]) => `${WORK_FACTS_GROUP}_${name}`)];
		const outcome = { toolCalls: 0, turns: 0 };
		let next: Try = { direct: setup.direct };
		let restarts = 0;
		for (let tries = 1; ; tries++) {
			const { direct, error } = next;
			const unused = unusedServers(setup.sources, direct);
			const prompt = req.prompt(tools, [...missingSources(setup.sources), ...unused], direct.map((s) => s.name));
			const mayRetry = () => tries < 2 && deadline.left() >= RETRY_MIN_MS;
			if (deadline.left() < TURN_MIN_MS) throw new DeadlinePassed("no time left for the turn");
			const ticket = deps.issueTicket(req.label, facts.table, directToolNames(direct));
			let answer: AnalysisAnswer;
			try {
				if (!ticket.mcpUrl) throw new TurnFailed("mcp-off");
				answer = await deps.runTurn({
					bin: setup.claude.bin,
					...(setup.claude.accountDir ? { accountDir: setup.claude.accountDir } : {}),
					model: req.model,
					prompt: error === undefined ? prompt : retryPrompt(prompt, error),
					mcpUrl: ticket.mcpUrl,
					ticket: ticket.ticket,
					tools,
					scratchDir: deps.scratchDir,
					timeoutMs: Math.min(TURN_TIMEOUT_MS, deadline.left()),
					...(direct.length > 0 ? { direct } : {}),
					maxTurns: direct.length > 0 ? TURN_MAX_TURNS + READ_ONLY_MAX_SEARCHES : TURN_MAX_TURNS,
				});
			} catch (err) {
				if (err instanceof ServersUnavailable && direct.length > 0) {
					const connected = restarts++ === 0 ? direct.filter((s) => !err.servers.includes(s.name)) : [];
					next = { ...next, direct: connected };
					tries--;
					continue;
				}
				if (!(err instanceof TurnFailed) || !DIRECT_MAY_CAUSE.has(err.code) || direct.length === 0 || !mayRetry()) throw err;
				next = { direct: [] };
				continue;
			} finally {
				outcome.toolCalls += ticket.calls();
				ticket.release();
			}
			outcome.turns += answer.turns;
			const checked = validate(req.schema, answer.text);
			if (checked.ok) return { value: checked.value, ...outcome, tries, unused };
			if (!mayRetry()) throw new BadAnswer("bad-answer");
			next = { direct, error: checked.error };
		}
	} finally {
		await facts.close().catch(() => undefined);
	}
}

/** The declared direct servers a try goes without, as sources it misses. */
function unusedServers(sources: WorkSources, direct: readonly OnedashDirectSource[]): string[] {
	return sources.onedashDirect.filter((s) => !direct.includes(s)).map((s) => `OneDash ${s.name}`);
}
