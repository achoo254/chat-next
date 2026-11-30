// Why a read-only turn of claude gave no answer: a fixed code, never what
// claude wrote, which may quote the chat and would end up in the log.

/**
 * - "claude-timeout", "claude-start", "claude-exit", "claude-output",
 *   "claude-error", "claude-empty": what went wrong with claude;
 * - "claude-refused": the API refused the account or its rate (sign-in,
 *   limits) or was down, whatever the turn asked;
 * - "direct-unavailable": a direct server cannot be used; nothing was spent;
 * - "unfiltered-answer": the hooks ended the turn, as a direct server's
 *   answer could not be filtered;
 * - "mcp-off": tunelo's MCP endpoint is not running, or claude could not
 *   connect to it in time; nothing was spent.
 */
export type TurnFailure =
	| "claude-timeout"
	| "claude-start"
	| "claude-exit"
	| "claude-output"
	| "claude-error"
	| "claude-empty"
	| "claude-refused"
	| "direct-unavailable"
	| "unfiltered-answer"
	| "mcp-off";

/** A turn without an answer; its message is the code alone. */
export class TurnFailed extends Error {
	constructor(readonly code: TurnFailure) {
		super(code);
	}
}
