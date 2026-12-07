// A metric board analysis on the machine: only when the server names this
// machine, one read-only turn whose ticket reaches the metrics_* tools
// only, every number checked (unknown numbers: one more turn, then «cần
// xem»), posted once per period.
import { describe, expect, test } from "vitest";
import type { AnalysisTurn } from "../../src/providers/claude/analysis-runner.ts";
import type { ReadOnlyRunner } from "../../src/providers/read-only-runners.ts";
import { METRICS_READ_ONLY_TOOLS, METRICS_SCOPE, ReadOnlyRuns, readOnlyAllows } from "../../src/mcp/read-only-scope.ts";
import { MetricsAnalysis, type MetricsAnalysisApi } from "../../src/metrics-analysis/metrics-analysis-service.ts";
import type { PostAnalysis } from "../../src/metrics-analysis/metrics-machine-api.ts";
import type { JobBoard } from "../../src/metrics-analysis/schedule.ts";

// Every number below is made up.
const MONDAY_9AM = Date.UTC(2026, 11, 7, 2);
const SERIES = JSON.stringify({ series: [{ id: 3, name: "Doanh thu", points: [{ period_start: "2026-11-23", value: "640" }, { period_start: "2026-11-30", value: "704" }] }] });

const board: JobBoard = { boardId: 4, name: "Bảng thử", weekly: true, monthly: false, requestedAt: 0, lastWeekStart: "", lastMonthStart: "", lastWrittenAt: 0 };

function answer(markdown: string): string {
	return JSON.stringify({ markdown, suggestions: [{ text: "Giữ nhịp", reason: "Tăng 10% so tuần trước" }], sources_used: [9], sources_missing: [] });
}

/** A machine with a fake AI whose answers are `answers`, in turn; its tool results are SERIES. */
function machine(answers: string[], api: MetricsAnalysisApi) {
	const turns: AnalysisTurn[] = [];
	const runner: ReadOnlyRunner = {
		provider: "fake-ai",
		access: async () => ({ bin: "/bin/fake" }),
		model: (tier) => `model-${tier}`,
		runTurn: async (turn) => {
			turns.push(turn);
			return { text: answers.shift() ?? "{}", turns: 1 };
		},
	};
	const log: string[] = [];
	const svc = new MetricsAnalysis({
		runners: () => [runner],
		issueTicket: () => ({ ticket: "t", mcpUrl: "http://127.0.0.1:1/mcp", calls: () => 1, texts: () => [SERIES], release: () => undefined }),
		dataDir: "/tmp/tunelo-metrics-test",
		log: (l) => log.push(l),
		now: () => MONDAY_9AM,
	});
	svc.setApi(api);
	return { svc, turns, log };
}

function server(boards: JobBoard[], chosen = true) {
	const posts: PostAnalysis[] = [];
	const api: MetricsAnalysisApi = {
		list: async () => ({ chosen, boards }),
		post: async (a) => {
			const first = !posts.some((p) => p.boardId === a.boardId && p.kind === a.kind && p.periodStart === a.periodStart);
			posts.push(a);
			return first;
		},
	};
	return { api, posts };
}

describe("the metric board analysis", () => {
	test("its ticket reaches the metrics_* tools only, and keeps what they returned", () => {
		expect(readOnlyAllows("chat", "metrics_series", METRICS_READ_ONLY_TOOLS)).toBe(true);
		for (const [group, tool] of [["chat", "get_messages"], ["chat", "search_messages"], ["chat", "send_message"], ["kb", "get_document"], ["localman", "list_history"]]) {
			expect(readOnlyAllows(group ?? "", tool ?? "", METRICS_READ_ONLY_TOOLS), `${group} ${tool}`).toBe(false);
		}
		const runs = new ReadOnlyRuns();
		runs.start("t", METRICS_SCOPE);
		expect(runs.allows("t", "chat", "get_messages")).toBe(false);
		expect(runs.allows("t", "chat", "metrics_boards")).toBe(true);
		runs.keep("t", { content: [{ type: "text", text: SERIES }] });
		expect(runs.texts("t")).toEqual([SERIES]);
		runs.start("r");
		runs.keep("r", { content: [{ type: "text", text: SERIES }] });
		expect(runs.texts("r")).toEqual([]);
	});

	test("posts the week once, with the metrics tools as the turn's only tools and the AI the machine picked", async () => {
		const { api, posts } = server([board]);
		const { svc, turns } = machine([answer("Doanh thu 704 tr, tăng 10% so với 640 tr.")], api);
		await svc.tick();
		expect(posts).toEqual([expect.objectContaining({ boardId: 4, kind: "week", periodStart: "2026-11-30", needsReview: false, sourcesUsed: [9] })]);
		expect(posts[0]?.suggestions).toEqual(["Giữ nhịp (Lý do: Tăng 10% so tuần trước)"]);
		expect(turns).toHaveLength(1);
		expect(turns[0]?.tools).toEqual(["chat_metrics_boards", "chat_metrics_series", "chat_metrics_alerts", "chat_metrics_suggestions"]);
		expect(turns[0]?.model).toBe("model-standard");
		// A metric analysis reads no file: its turn stays on `claude -p` with tunelo's MCP only.
		expect(turns[0]?.files).toBeUndefined();
	});

	test("an unknown number: one more turn; still there: posted for review", async () => {
		const once = server([board]);
		const fixed = machine([answer("Doanh thu 712 tr."), answer("Doanh thu 704 tr.")], once.api);
		await fixed.svc.tick();
		expect(fixed.turns).toHaveLength(2);
		expect(fixed.turns[1]?.prompt).toContain("712");
		expect(once.posts[0]?.needsReview).toBe(false);

		const twice = server([board]);
		const stuck = machine([answer("Doanh thu 712 tr."), answer("Doanh thu 719 tr.")], twice.api);
		await stuck.svc.tick();
		expect(stuck.turns).toHaveLength(2);
		expect(twice.posts).toEqual([expect.objectContaining({ needsReview: true, markdown: "Doanh thu 719 tr." })]);
	});

	test("does nothing on a machine the server did not choose, nor for a period already analysed", async () => {
		const other = server([board], false);
		const a = machine([answer("x")], other.api);
		await a.svc.tick();
		expect(a.turns).toEqual([]);
		const done = server([{ ...board, lastWeekStart: "2026-11-30" }]);
		const b = machine([answer("x")], done.api);
		await b.svc.tick();
		expect(b.turns).toEqual([]);
		expect(done.posts).toEqual([]);
	});

	test("a failed analysis waits an hour instead of running at every tick", async () => {
		const { api, posts } = server([board]);
		const { svc, turns, log } = machine(["not json", "still not json"], api);
		await svc.tick();
		await svc.tick();
		expect(posts).toEqual([]);
		expect(turns).toHaveLength(2);
		expect(log.some((l) => l.includes("failed"))).toBe(true);
	});
});
