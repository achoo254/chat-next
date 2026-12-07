// One read-only AI turn of the reply assistant, shared by the chat analysis
// and the role guesses: Claude's sign-in checked first, a read-only ticket
// for tunelo's MCP per try (read-only-scope.ts), the tries under the run's
// deadline, and the answer checked against the shape with every secret
// hidden. Each ticket ends with its try, whatever happens.
import type { z } from "zod";
import { READ_ONLY_MAX_CALLS, readOnlyExposedNames } from "../mcp/read-only-scope.ts";
import type { AnalysisAnswer, AnalysisTurn } from "../providers/claude/analysis-runner.ts";
import type { TurnFiles } from "../providers/claude/files-turn.ts";
import { TurnFailed } from "../providers/claude/turn-failure.ts";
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
/** One try of a turn that reads files: reading takes longer than a few tool calls. */
export const FILES_TURN_TIMEOUT_MS = 4 * 60_000;
/** Claude's agentic turns of a try that reads files: each Read, Grep or Glob is one. */
export const FILES_TURN_MAX_TURNS = 40;
/** A second try starts only with at least this much of the deadline left. */
const RETRY_MIN_MS = 20_000;

export interface ClaudeAccess {
	bin: string;
	accountDir?: string;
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
	/** The machine's Claude and the account picked for it; undefined when nobody is signed in (or it is not installed). */
	claude(): Promise<ClaudeAccess | undefined>;
	issueTicket(label: string): TurnTicket;
	runTurn(turn: AnalysisTurn): Promise<AnalysisAnswer>;
	/** Where a turn's MCP config is written for its run. */
	scratchDir: string;
	now?: () => number;
}

export class SignedOut extends Error {}
/** The answer did not match the shape, twice. */
export class BadAnswer extends Error {}

/** The sign-in a turn needs; throws SignedOut. */
export async function prepareTurn(deps: ReadOnlyTurnDeps): Promise<ClaudeAccess> {
	const claude = await deps.claude();
	if (!claude) throw new SignedOut("no Claude account is signed in on this machine");
	return claude;
}

export interface TurnRequest<T> {
	label: string;
	model: string;
	/** The prompt, from the tools the turn may call. */
	prompt: (tools: readonly string[]) => string;
	schema: z.ZodType<T>;
	/** Puts right what an answer can do without: takes it when no try gives one `schema` takes. */
	lastSchema?: z.ZodType<T>;
	/** The tools the turn may call, as tunelo's MCP names them; the reply assistant's by default (its ticket's scope must match). */
	tools?: readonly string[];
	/** Files the turn may also read (providers/claude/files-turn.ts); none by default. */
	files?: TurnFiles;
}

export interface TurnOutcome<T> {
	value: T;
	toolCalls: number;
	turns: number;
	tries: number;
}

/**
 * The checked answer of at most two tries, all before `deadline`. Each try
 * has a ticket, and so a call budget, of its own: the second can still look
 * things up. The second one carries the shape error of the first. When it
 * fails too, or cannot be made, the newest answer `lastSchema` takes is kept.
 */
export async function runReadOnlyTurn<T>(deps: ReadOnlyTurnDeps, claude: ClaudeAccess, req: TurnRequest<T>, deadline: RunDeadline): Promise<TurnOutcome<T>> {
	const tools = req.tools ?? readOnlyExposedNames();
	const prompt = req.prompt(tools);
	const outcome = { toolCalls: 0, turns: 0 };
	let error: string | undefined;
	let kept: { value: T } | undefined;
	for (let tries = 1; ; tries++) {
		let answer: AnalysisAnswer;
		try {
			answer = await oneTry(error === undefined ? prompt : retryPrompt(prompt, error));
		} catch (err) {
			if (kept) return { value: kept.value, ...outcome, tries };
			throw err;
		}
		outcome.turns += answer.turns;
		const checked = validate(req.schema, answer.text);
		if (checked.ok) return { value: checked.value, ...outcome, tries };
		const mended = req.lastSchema && validate(req.lastSchema, answer.text);
		if (mended?.ok) kept = { value: mended.value };
		if (tries >= 2 || deadline.left() < RETRY_MIN_MS) {
			if (kept) return { value: kept.value, ...outcome, tries };
			throw new BadAnswer("bad-answer");
		}
		error = checked.error;
	}

	async function oneTry(text: string): Promise<AnalysisAnswer> {
		if (deadline.left() < TURN_MIN_MS) throw new DeadlinePassed("no time left for the turn");
		const ticket = deps.issueTicket(req.label);
		try {
			if (!ticket.mcpUrl) throw new TurnFailed("mcp-off");
			return await deps.runTurn({
				bin: claude.bin,
				...(claude.accountDir ? { accountDir: claude.accountDir } : {}),
				model: req.model,
				prompt: text,
				mcpUrl: ticket.mcpUrl,
				ticket: ticket.ticket,
				tools,
				scratchDir: deps.scratchDir,
				timeoutMs: Math.min(req.files ? FILES_TURN_TIMEOUT_MS : TURN_TIMEOUT_MS, deadline.left()),
				maxTurns: req.files ? FILES_TURN_MAX_TURNS : TURN_MAX_TURNS,
				...(req.files ? { files: req.files } : {}),
			});
		} finally {
			outcome.toolCalls += ticket.calls();
			ticket.release();
		}
	}
}
