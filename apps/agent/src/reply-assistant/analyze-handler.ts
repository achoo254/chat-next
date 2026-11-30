// The reply assistant on the machine: a device that opened a Telegram chat
// asks (ChatAnalyze), the machine runs one analysis and tells that device how
// it goes (ChatAnalyzeState); the result itself reaches every device from the
// server. Only on demand, never in the background; one run per chat at a
// time. A second ask of a running chat joins it when it asks for the same
// (deep or not, the same pasted context), else it runs after it
// (run-lanes.ts). Order: the pasted context checked and Claude's sign-in
// first (nothing is counted without them), then BeginChatAnalysis (the
// server applies the chat rules and the daily caps and picks the model), the
// chat read with the machine's sign-in, one read-only turn, PutChatAnalysis
// with the pasted context echoed as given. The log names the chat, the model,
// the time, the tool calls and a failure's fixed code (run-failure.ts), never
// content.
import { REPLY_ANALYSIS_MAX_CONTEXT } from "@achoo254/chat-remote-protocol";
import { CLAUDE_TIER_MODEL } from "../core/model-router.ts";
import { putOf } from "./analysis-result.ts";
import { analysisPrompt } from "./analysis-prompt.ts";
import { withoutRepeats } from "./analysis-items.ts";
import { analysisSchema, pastedContextSchema } from "./analysis-schema.ts";
import { NameMarks } from "./name-marks.ts";
import { type ChatCall, readChatWindow } from "./chat-window.ts";
import { type BeginAnalysis, type ContactRole, type PutAnalysis } from "./reply-machine-api.ts";
import { type ReadOnlyTurnDeps, prepareTurn, runReadOnlyTurn } from "./read-only-turn.ts";
import { candidateIds, runContactSuggest } from "./contact-suggest.ts";
import { RunDeadline } from "./run-deadline.ts";
import { failureOf } from "./run-failure.ts";
import { RunLanes } from "./run-lanes.ts";

export type AnalyzeStatus = "running" | "done" | "failed" | "cap-reached" | "not-allowed" | "signed-out";
export type SuggestStatus = "running" | "done" | "failed" | "signed-out";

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

/** The lane of role guesses; chats' lanes are named by their id. */
const SUGGEST_LANE = "suggest";
const SUGGEST_BUSY = "other role guesses are running; try again in a minute";
const ANALYZE_BUSY = "other analyses of this chat are running; try again in a minute";
const PASTED_REFUSED = `the pasted context must be at most ${REPLY_ANALYSIS_MAX_CONTEXT} characters, without control characters`;

export class ReplyAssistant {
	private readonly analyses = new RunLanes<AnalyzeState>();
	private readonly guesses = new RunLanes<SuggestState>();

	constructor(private readonly deps: ReplyAssistantDeps) {}

	/**
	 * Analyses a chat for the device that asked (`report` hears every state of
	 * the run), with `context`, what the owner pasted back from a repository's
	 * AI ("" for none).
	 */
	analyze(chatId: number, deep: boolean, context: string, report: (state: AnalyzeState) => void): void {
		const state = (s: Partial<AnalyzeState> & { status: AnalyzeStatus }): AnalyzeState => ({ chatId, error: "", analysisId: 0, model: "", ...s });
		if (!Number.isSafeInteger(chatId) || chatId <= 0) return report(state({ status: "failed", error: "not a chat id" }));
		const pasted = pastedContextSchema.safeParse(context);
		if (!pasted.success) return report(state({ status: "failed", error: PASTED_REFUSED }));
		const params = JSON.stringify([deep, pasted.data]);
		const taken = this.analyses.ask(String(chatId), params, report, state({ status: "running" }), (emit) => this.run(chatId, deep, pasted.data, (s) => emit(state(s))));
		if (!taken) report(state({ status: "failed", error: ANALYZE_BUSY }));
	}

	private async run(chatId: number, deep: boolean, pastedContext: string, emit: (s: Partial<AnalyzeState> & { status: AnalyzeStatus }) => void): Promise<void> {
		const now = this.deps.now ?? Date.now;
		const started = now();
		const deadline = new RunDeadline(now);
		let model = "";
		try {
			const claude = await deadline.within(prepareTurn(this.deps));
			const secret = this.deps.secret();
			if (secret === "") throw new Error("this machine is not registered");
			const begin = await this.deps.api.begin(secret, chatId, deep);
			// The server picks the model (deep, the boss, NOW, within the cap): never decided here.
			model = begin.opus ? CLAUDE_TIER_MODEL.strong : CLAUDE_TIER_MODEL.standard;
			emit({ status: "running", model });
			const window = await deadline.within(readChatWindow(this.deps.chat, chatId, begin.throughSeq));
			const marks = begin.marksKey === "" ? undefined : new NameMarks(begin.marksKey, window.self.id, new Set(begin.people.map((p) => p.userId)));
			const request = {
				label: `reply analysis ${chatId}`,
				model,
				prompt: (tools: readonly string[]) =>
					analysisPrompt({ begin, chatId, chatTitle: window.title, self: window.self, messages: window.messages, tools, pastedContext, marks }),
				schema: analysisSchema({ marks }),
				...(marks ? { lastSchema: analysisSchema({ marks, repair: true }) } : {}),
			};
			const outcome = await runReadOnlyTurn(this.deps, claude, request, deadline);
			const durationMs = now() - started;
			const analysisId = await this.deps.api.put(secret, putOf(begin, withoutRepeats(begin, chatId, window.messages, outcome.value), { chatId, model, durationMs, pastedContext }));
			this.deps.log(`reply assistant: chat ${chatId} ${model} done in ${durationMs} ms, ${outcome.toolCalls} tool calls, ${outcome.tries} tries${analysisId === 0 ? " (a newer analysis was stored)" : ""}`);
			emit({ status: "done", analysisId, model });
		} catch (err) {
			const { status, error, code } = failureOf(err);
			this.deps.log(`reply assistant: chat ${chatId} ${model || "-"} ${status} after ${now() - started} ms (${code})`);
			emit({ status, error, model });
		}
	}

	/** Guesses the roles of the candidates `userIds` for the device that asked; one list at a time. */
	suggest(userIds: readonly number[], report: (state: SuggestState) => void): void {
		const ids = candidateIds(userIds);
		if (ids.length === 0) return report({ status: "failed", error: "no candidate to guess" });
		const params = [...ids].sort((a, b) => a - b).join(",");
		const taken = this.guesses.ask(SUGGEST_LANE, params, report, { status: "running", error: "" }, (emit) => this.guess(ids, emit));
		if (!taken) report({ status: "failed", error: SUGGEST_BUSY });
	}

	private async guess(ids: readonly number[], emit: (state: SuggestState) => void): Promise<void> {
		try {
			const stored = await runContactSuggest(this.deps, ids);
			this.deps.log(`reply assistant: ${stored} role guesses stored`);
			emit({ status: "done", error: "" });
		} catch (err) {
			const { status, error, code } = failureOf(err);
			this.deps.log(`reply assistant: role guesses ${status} (${code})`);
			if (status === "signed-out") return emit({ status, error: "" });
			emit({ status: "failed", error: error || "the guesses failed" });
		}
	}
}
