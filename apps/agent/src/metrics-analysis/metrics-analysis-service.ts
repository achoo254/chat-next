// The AI analyses of the owner's metric boards (ADR 0036, phase 7) on this
// machine: every few minutes, while the machine is online and the server
// names it the owner's chosen machine, the boards whose week or month just
// ended (or that the owner asked about now) are analysed one at a time,
// each in one read-only AI turn (reply-assistant/read-only-turn.ts) whose
// ticket may call only the chat's metrics_* tools and keeps what they
// returned. Every number of the answer is checked against that
// (numbers-check.ts): a number nothing accounts for makes the turn run once
// more; still there, the analysis is posted marked «cần xem». The AI is
// the first of the machine's AIs that can run such a turn and is signed in
// (`runners`), never one named here. The server keeps one analysis per
// board and period, so a restart or a second machine posts nothing twice.
import { join } from "node:path";
import type { ModelTier } from "../core/model-router.ts";
import { METRICS_READ_ONLY_TOOLS, readOnlyExposedNames } from "../mcp/read-only-scope.ts";
import type { ReadOnlyRunner } from "../providers/read-only-runners.ts";
import { type ClaudeAccess, type TurnTicket, runReadOnlyTurn } from "../reply-assistant/read-only-turn.ts";
import { RunDeadline } from "../reply-assistant/run-deadline.ts";
import { type AnalysisAnswer, analysisAnswer, analysisPrompt, numbersRetryPrompt, suggestionText } from "./analysis-prompt.ts";
import type { PostAnalysis } from "./metrics-machine-api.ts";
import { unknownNumbers } from "./numbers-check.ts";
import { type AnalysisJob, type JobBoard, dueJobs } from "./schedule.ts";

/** The server calls, with the machine secret. */
export interface MetricsAnalysisApi {
	list(): Promise<{ chosen: boolean; boards: JobBoard[] }>;
	post(a: PostAnalysis): Promise<boolean>;
}

/** A read-only ticket of tunelo's MCP limited to the metrics_* tools, keeping what they returned. */
export interface MetricsTicket extends TurnTicket {
	/** The text of every tool result the try read. */
	texts(): readonly string[];
}

export interface MetricsAnalysisDeps {
	/** The machine's AIs that can run a read-only turn (providers/read-only-runners.ts). */
	runners: () => readonly ReadOnlyRunner[];
	issueTicket(label: string): MetricsTicket;
	/** tunelo's data folder (scratch files). */
	dataDir: string;
	log: (line: string) => void;
	now?: () => number;
}

/** How often the boards are looked at. */
export const METRICS_TICK_MS = 10 * 60_000;
const FIRST_TICK_MS = 2 * 60_000;
/** After a failed analysis, that job waits this long. */
export const METRICS_RETRY_MS = 60 * 60_000;
/** One analysis, both turns and their tries. */
export const ANALYSIS_DEADLINE_MS = 6 * 60_000;
/** The tier of each kind: a month is worth the stronger model. */
const TIER: Readonly<Record<AnalysisJob["kind"], ModelTier>> = { week: "standard", month: "strong" };

/** The outcome of one analysis before it is posted. */
export interface AnalysisDraft {
	answer: AnalysisAnswer;
	needsReview: boolean;
	unknown: string[];
}

export class MetricsAnalysis {
	private api: MetricsAnalysisApi | undefined;
	private timer: ReturnType<typeof setInterval> | undefined;
	private first: ReturnType<typeof setTimeout> | undefined;
	private busy = false;
	/** Jobs that failed, until when they wait. */
	private readonly waitUntil = new Map<string, number>();
	private readonly now: () => number;

	constructor(private readonly deps: MetricsAnalysisDeps) {
		this.now = deps.now ?? Date.now;
	}

	/** Wired once the machine is registered with the chat server (undefined: offline). */
	setApi(api: MetricsAnalysisApi | undefined): void {
		this.api = api;
	}

	start(tickMs = METRICS_TICK_MS, firstMs = FIRST_TICK_MS): void {
		this.first = setTimeout(() => void this.tick(), firstMs);
		this.first.unref?.();
		this.timer = setInterval(() => void this.tick(), tickMs);
		this.timer.unref?.();
	}

	stop(): void {
		clearTimeout(this.first);
		clearInterval(this.timer);
	}

	/** Looks at the boards once and runs what is due; never rejects. */
	async tick(): Promise<void> {
		const api = this.api;
		if (!api || this.busy) return;
		this.busy = true;
		try {
			const { chosen, boards } = await api.list();
			if (!chosen) return;
			const now = this.now();
			for (const job of dueJobs(boards, now)) {
				const key = `${job.boardId}:${job.kind}:${job.periodStart}:${job.requested ? "now" : ""}`;
				if ((this.waitUntil.get(key) ?? 0) > now) continue;
				try {
					await this.run(job, api);
					this.waitUntil.delete(key);
				} catch (err) {
					this.waitUntil.set(key, this.now() + METRICS_RETRY_MS);
					this.deps.log(`metrics analysis: board ${job.boardId} ${job.kind} ${job.periodStart} failed (${err instanceof Error ? err.message : String(err)})`);
				}
			}
		} catch (err) {
			// Offline, metric boards off for the owner, an older server: tried again at the next tick.
			this.deps.log(`metrics analysis: boards not read (${err instanceof Error ? err.message : String(err)})`);
		} finally {
			this.busy = false;
		}
	}

	private async run(job: AnalysisJob, api: MetricsAnalysisApi): Promise<void> {
		const draft = await this.analyse(job);
		const stored = await api.post({
			boardId: job.boardId,
			kind: job.kind,
			periodStart: job.periodStart,
			markdown: draft.answer.markdown,
			suggestions: draft.answer.suggestions.map(suggestionText),
			sourcesUsed: draft.answer.sources_used,
			needsReview: draft.needsReview,
		});
		this.deps.log(
			`metrics analysis: board ${job.boardId} ${job.kind} ${job.periodStart} ${stored ? "posted" : "already there"}${draft.needsReview ? `, needs review (${draft.unknown.length} unknown numbers)` : ""}`,
		);
	}

	/** One analysis: a turn, and one more when its numbers do not all check. */
	async analyse(job: AnalysisJob): Promise<AnalysisDraft> {
		const picked = await this.pickRunner();
		if (!picked) throw new Error("no AI that can analyse is signed in on this machine");
		const { runner, access } = picked;
		const tools = readOnlyExposedNames(METRICS_READ_ONLY_TOOLS);
		const deadline = new RunDeadline(this.now, ANALYSIS_DEADLINE_MS);
		const label = `metrics ${job.boardId} ${job.kind} ${job.periodStart}`;
		const turn = async (prompt: string): Promise<{ answer: AnalysisAnswer; texts: string[] }> => {
			const texts: string[] = [];
			const outcome = await runReadOnlyTurn(
				{
					claude: runner.access,
					issueTicket: (l) => {
						const ticket = this.deps.issueTicket(l);
						return {
							...ticket,
							release: () => {
								texts.push(...ticket.texts());
								ticket.release();
							},
						};
					},
					runTurn: runner.runTurn,
					scratchDir: join(this.deps.dataDir, "metrics-analysis"),
					now: this.now,
				},
				access,
				{ label, model: runner.model(TIER[job.kind]), prompt: () => prompt, schema: analysisAnswer, tools },
				deadline,
			);
			return { answer: outcome.value, texts };
		};
		const prompt = analysisPrompt(job, tools);
		const first = await turn(prompt);
		const firstUnknown = unknownNumbers(answerText(first.answer), first.texts);
		if (firstUnknown.length === 0) return { answer: first.answer, needsReview: false, unknown: [] };
		// Once more, saying which numbers matched nothing; what the first try read counts too.
		try {
			const again = await turn(numbersRetryPrompt(prompt, firstUnknown));
			const unknown = unknownNumbers(answerText(again.answer), [...first.texts, ...again.texts]);
			return { answer: again.answer, needsReview: unknown.length > 0, unknown };
		} catch (err) {
			this.deps.log(`metrics analysis: the second turn failed (${err instanceof Error ? err.message : String(err)}); the first is kept for review`);
			return { answer: first.answer, needsReview: true, unknown: firstUnknown };
		}
	}

	private async pickRunner(): Promise<{ runner: ReadOnlyRunner; access: ClaudeAccess } | undefined> {
		for (const runner of this.deps.runners()) {
			const access = await runner.access().catch(() => undefined);
			if (access) return { runner, access };
		}
		return undefined;
	}
}

/** Everything of an answer the owner reads, where its numbers are. */
export function answerText(a: AnalysisAnswer): string {
	return [a.markdown, ...a.suggestions.map(suggestionText)].join("\n");
}
