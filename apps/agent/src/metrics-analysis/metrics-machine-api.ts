// The metric board analyses' calls to the chat server with the machine
// secret (MachineAgentService: ListMetricsAnalysisJobs,
// PostMetricsAnalysis), in Connect JSON. Only the analysis goes up: never a
// tool's raw answer.
import { call } from "../machine-api.ts";
import type { AnalysisKind, JobBoard } from "./schedule.ts";

const KIND_WIRE: Readonly<Record<AnalysisKind, string>> = { week: "METRIC_ANALYSIS_KIND_WEEK", month: "METRIC_ANALYSIS_KIND_MONTH" };

function num(value: unknown): number {
	const n = typeof value === "string" ? Number(value) : value;
	return typeof n === "number" && Number.isSafeInteger(n) ? n : 0;
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");

/** The boards this machine analyses; chosen false: another machine of the owner does. */
export async function listMetricsAnalysisJobs(secret: string): Promise<{ chosen: boolean; boards: JobBoard[] }> {
	const r = await call<{ chosen?: unknown; boards?: unknown }>("ListMetricsAnalysisJobs", {}, secret);
	const boards = Array.isArray(r.boards) ? r.boards : [];
	return {
		chosen: r.chosen === true,
		boards: boards.flatMap((b: unknown) => {
			if (typeof b !== "object" || b === null) return [];
			const x = b as Record<string, unknown>;
			const boardId = num(x.boardId);
			if (boardId <= 0) return [];
			return [
				{
					boardId,
					name: str(x.name),
					weekly: x.weekly === true,
					monthly: x.monthly === true,
					requestedAt: num(x.requestedAt) * 1000,
					lastWeekStart: str(x.lastWeekStart),
					lastMonthStart: str(x.lastMonthStart),
					lastWrittenAt: num(x.lastWrittenAt) * 1000,
				},
			];
		}),
	};
}

export interface PostAnalysis {
	boardId: number;
	kind: AnalysisKind;
	periodStart: string;
	markdown: string;
	suggestions: string[];
	sourcesUsed: number[];
	needsReview: boolean;
}

/** Posts an analysis; false when the server kept one of that period already. */
export async function postMetricsAnalysis(secret: string, a: PostAnalysis): Promise<boolean> {
	const r = await call<{ stored?: unknown }>(
		"PostMetricsAnalysis",
		{
			boardId: a.boardId,
			kind: KIND_WIRE[a.kind],
			periodStart: a.periodStart,
			markdown: a.markdown,
			suggestions: a.suggestions,
			sourcesUsed: a.sourcesUsed,
			needsReview: a.needsReview,
		},
		secret,
	);
	return r.stored === true;
}
