// The reply assistant on the machine: a device that opened a Telegram chat
// asks (ChatAnalyze), the machine runs one analysis and tells that device how
// it goes (ChatAnalyzeState); the result itself reaches every device from the
// server. Only on demand, never in the background; one run per chat at a
// time (a second ask of a running chat joins it). Order: work credentials and
// Claude's sign-in first (nothing is counted without them), then
// BeginChatAnalysis (the server applies the chat rules and the daily caps and
// picks the model), the chat read with the machine's sign-in, one read-only
// turn, PutChatAnalysis. The log names the chat, the model, the time and the
// tool calls, never content.
import { CLAUDE_TIER_MODEL } from "../core/model-router.ts";
import { MachineApiError } from "../machine-api.ts";
import { redactMessage } from "../mcp/redact.ts";
import { putOf } from "./analysis-result.ts";
import { analysisPrompt } from "./analysis-prompt.ts";
import { analysisResultSchema } from "./analysis-schema.ts";
import { type ChatCall, ChatRefused, readChatWindow } from "./chat-window.ts";
import { type BeginAnalysis, type ContactRole, type PutAnalysis } from "./reply-machine-api.ts";
import { BadAnswer, NoCredentials, type ReadOnlyTurnDeps, SignedOut, prepareTurn, runReadOnlyTurn } from "./read-only-turn.ts";
import { runContactSuggest } from "./contact-suggest.ts";

export type AnalyzeStatus = "running" | "done" | "failed" | "cap-reached" | "no-credentials" | "not-allowed" | "signed-out";
export type SuggestStatus = "running" | "done" | "failed" | "no-credentials" | "signed-out";

export interface AnalyzeState {
	chatId: number;
	status: AnalyzeStatus;
	/** "failed": a short reason, never content. */
	error: string;
	analysisId: number;
	model: string;
}

export interface SuggestState {
	status: SuggestStatus;
	error: string;
}

export interface ReplyServerApi {
	begin(secret: string, chatId: number, deep: boolean): Promise<BeginAnalysis>;
	put(secret: string, put: PutAnalysis): Promise<number>;
	suggest(secret: string, suggestions: { userId: number; role: ContactRole }[]): Promise<number>;
}

export interface ReplyAssistantDeps extends ReadOnlyTurnDeps {
	/** The machine secret; "" while the machine is not registered. */
	secret(): string;
	/** Chat's MCP with the machine's own sign-in. */
	chat: ChatCall;
	api: ReplyServerApi;
	log(line: string): void;
}

/** What a failure tells the device: the status, and a short reason for "failed". */
export function stateOfError(err: unknown): { status: Exclude<AnalyzeStatus, "running" | "done">; error: string } {
	if (err instanceof NoCredentials) return { status: "no-credentials", error: "" };
	if (err instanceof SignedOut) return { status: "signed-out", error: "" };
	if (err instanceof ChatRefused) return { status: "not-allowed", error: "" };
	if (err instanceof BadAnswer) return { status: "failed", error: "the AI's answer did not match the expected shape" };
	if (err instanceof MachineApiError) {
		const reason = err.reason;
		if (reason === "no_work_credentials") return { status: "no-credentials", error: "" };
		if (reason === "reply_cap_reached") return { status: "cap-reached", error: "" };
		if (reason === "chat_not_telegram" || reason === "chat_hidden_from_ai" || err.code === "not_found" || err.code === "permission_denied") return { status: "not-allowed", error: "" };
		if (reason === "rate_limited") return { status: "failed", error: "too many analyses just now; try again in a minute" };
		if (reason === "run_not_found") return { status: "failed", error: "the run expired before its result was stored" };
		return { status: "failed", error: "the chat server could not be reached" };
	}
	const message = err instanceof Error ? err.message : "";
	if (message === "claude took too long") return { status: "failed", error: "the AI took too long" };
	return { status: "failed", error: "the analysis failed on this machine" };
}

export class ReplyAssistant {
	private readonly running = new Map<number, { listeners: Set<(s: AnalyzeState) => void>; model: string }>();
	private suggesting: Set<(s: SuggestState) => void> | undefined;

	constructor(private readonly deps: ReplyAssistantDeps) {}

	/** Analyses a chat for the device that asked (`report` hears every state of the run). */
	analyze(chatId: number, deep: boolean, report: (state: AnalyzeState) => void): void {
		const state = (s: Partial<AnalyzeState> & { status: AnalyzeStatus }): AnalyzeState => ({ chatId, error: "", analysisId: 0, model: "", ...s });
		if (!Number.isSafeInteger(chatId) || chatId <= 0) return report(state({ status: "failed", error: "not a chat id" }));
		const live = this.running.get(chatId);
		if (live) {
			live.listeners.add(report);
			return report(state({ status: "running", model: live.model }));
		}
		const run = { listeners: new Set([report]), model: "" };
		this.running.set(chatId, run);
		const emit = (s: AnalyzeState) => {
			for (const listener of run.listeners) listener(s);
		};
		void this.run(chatId, deep, run, (s) => emit(state(s))).finally(() => this.running.delete(chatId));
	}

	private async run(chatId: number, deep: boolean, run: { model: string }, emit: (s: Partial<AnalyzeState> & { status: AnalyzeStatus }) => void): Promise<void> {
		const now = this.deps.now ?? Date.now;
		const started = now();
		try {
			const setup = await prepareTurn(this.deps);
			const secret = this.deps.secret();
			if (secret === "") throw new Error("this machine is not registered");
			const begin = await this.deps.api.begin(secret, chatId, deep);
			// The server picks the model (deep, the boss, NOW, within the cap): never decided here.
			run.model = begin.opus ? CLAUDE_TIER_MODEL.strong : CLAUDE_TIER_MODEL.standard;
			emit({ status: "running", model: run.model });
			const window = await readChatWindow(this.deps.chat, chatId, begin.throughSeq);
			const outcome = await runReadOnlyTurn(this.deps, setup, {
				label: `reply analysis ${chatId}`,
				model: run.model,
				prompt: (tools, missing, direct) => analysisPrompt({ begin, chatId, chatTitle: window.title, self: window.self, messages: window.messages, tools, missing, direct }),
				schema: analysisResultSchema,
			});
			const durationMs = now() - started;
			const analysisId = await this.deps.api.put(secret, putOf(begin, outcome.value, { chatId, model: run.model, durationMs }));
			this.deps.log(`reply assistant: chat ${chatId} ${run.model} done in ${durationMs} ms, ${outcome.toolCalls} tool calls, ${outcome.tries} tries${analysisId === 0 ? " (a newer analysis was stored)" : ""}`);
			emit({ status: "done", analysisId, model: run.model });
		} catch (err) {
			const failed = stateOfError(err);
			this.deps.log(redactMessage(`reply assistant: chat ${chatId} ${run.model || "-"} ${failed.status} after ${now() - started} ms (${err instanceof Error ? err.message : String(err)})`));
			emit({ ...failed, model: run.model });
		}
	}

	/** Guesses the roles of the candidates `userIds` for the device that asked; one guess at a time (a second ask joins it). */
	suggest(userIds: readonly number[], report: (state: SuggestState) => void): void {
		if (this.suggesting) {
			this.suggesting.add(report);
			return report({ status: "running", error: "" });
		}
		const listeners = new Set([report]);
		this.suggesting = listeners;
		const emit = (s: SuggestState) => {
			for (const listener of listeners) listener(s);
		};
		emit({ status: "running", error: "" });
		void runContactSuggest(this.deps, userIds)
			.then(
				(stored) => {
					this.deps.log(`reply assistant: ${stored} role guesses stored`);
					emit({ status: "done", error: "" });
				},
				(err: unknown) => {
					const failed = stateOfError(err);
					this.deps.log(redactMessage(`reply assistant: role guesses ${failed.status} (${err instanceof Error ? err.message : String(err)})`));
					const status: SuggestStatus = failed.status === "no-credentials" || failed.status === "signed-out" ? failed.status : "failed";
					emit({ status, error: status === "failed" ? failed.error || "the guesses failed" : "" });
				},
			)
			.finally(() => {
				this.suggesting = undefined;
			});
	}
}
