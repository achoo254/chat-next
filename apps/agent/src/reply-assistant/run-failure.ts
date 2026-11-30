// How a run that failed is told: to the device as a state and a short reason,
// to the log as a fixed code. Neither ever holds what an error says, which may
// quote the chat or the AI's answer.
import { MachineApiError } from "../machine-api.ts";
import { TurnFailed } from "../providers/claude/analysis-runner.ts";
import { ChatRefused } from "./chat-window.ts";
import { BadAnswer, NoCredentials, SignedOut } from "./read-only-turn.ts";
import { DeadlinePassed } from "./run-deadline.ts";

export type FailedStatus = "failed" | "cap-reached" | "no-credentials" | "not-allowed" | "signed-out";

export interface RunFailure {
	status: FailedStatus;
	/** "failed": a short reason, never content. */
	error: string;
	/** For the log: one of a fixed set. */
	code: string;
}

/** A word the server may name an error with, and nothing longer. */
const SERVER_WORD = /^([a-z_]{1,40}|\d{3})$/;

const failed = (code: string, error: string): RunFailure => ({ status: "failed", error, code });
const UNEXPECTED_SHAPE = "the AI's answer did not match the expected shape";
const TOO_LONG = "the AI took too long";

export function failureOf(err: unknown): RunFailure {
	if (err instanceof NoCredentials) return { status: "no-credentials", error: "", code: "no-credentials" };
	if (err instanceof SignedOut) return { status: "signed-out", error: "", code: "signed-out" };
	if (err instanceof ChatRefused) return { status: "not-allowed", error: "", code: "chat-refused" };
	if (err instanceof BadAnswer) return failed("bad-answer", UNEXPECTED_SHAPE);
	if (err instanceof DeadlinePassed) return failed("deadline", TOO_LONG);
	if (err instanceof TurnFailed) return failed(err.code, err.code === "claude-timeout" ? TOO_LONG : "the analysis failed on this machine");
	if (err instanceof MachineApiError) return serverFailure(err);
	return failed("other", "the analysis failed on this machine");
}

function serverFailure(err: MachineApiError): RunFailure {
	const word = [err.reason, err.code].find((w) => SERVER_WORD.test(w)) ?? "unknown";
	const code = `server-${word}`;
	switch (err.reason) {
		case "no_work_credentials":
			return { status: "no-credentials", error: "", code };
		case "reply_cap_reached":
			return { status: "cap-reached", error: "", code };
		case "chat_not_telegram":
		case "chat_hidden_from_ai":
			return { status: "not-allowed", error: "", code };
		case "rate_limited":
			return failed(code, "too many analyses just now; try again in a minute");
		case "run_not_found":
			return failed(code, "the run expired before its result was stored");
	}
	if (err.code === "not_found" || err.code === "permission_denied") return { status: "not-allowed", error: "", code };
	// The server reads the result's fields more strictly than the machine did.
	if (err.code === "invalid_argument") return failed(code, UNEXPECTED_SHAPE);
	return failed(code, "the chat server could not be reached");
}
