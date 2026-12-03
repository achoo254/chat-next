// The weekly review: work per plan usage, at most two fixes by the owner's
// thresholds, and each rule's 4-week check.
import { describe, expect, it } from "vitest";
import { weeklyReview } from "../../src/usage/ops-weekly-review.ts";
import type { ReportSuggestion, UsageReportData } from "../../src/usage/report.ts";
import type { RuleCode } from "../../src/usage/rules.ts";

const DAY = 24 * 3_600_000;
const END = new Date(2026, 11, 7).getTime(); // the Monday after the week
const day = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const REPO = "github.com/team/app";

function report(over: Partial<UsageReportData>): UsageReportData {
  return {
    from: day(END - 56 * DAY), to: day(END - DAY), utcOffsetMinutes: 420, lastScanAt: 1,
    flags: { usageRatio: 1, lowUsageRatio: false, driftRatio: 1, drift: false, unknownTypes: [] },
    days: [], modelDays: [], sessions: [], suggestions: [], quota: [], spans: [], ...over,
  };
}
const fire = (rule: RuleCode, at: number, excessUsd = 0): ReportSuggestion => ({ rule, sessionId: "s", repoKey: REPO, turn: 1, at, value: 1, experimental: false, notifiedAt: 0, excessUsd });

describe("the weekly review", () => {
  it("tells useful work per 10% of plan usage against the week before, and the rework", () => {
    const lines = weeklyReview(
      report({
        work: [
          { repoKey: REPO, day: day(END - 3 * DAY), aiCommits: 10, useful: 8, reverted: 1, reworked: 2, ciChecked: true },
          { repoKey: REPO, day: day(END - 10 * DAY), aiCommits: 4, useful: 4, reverted: 0, reworked: 0, ciChecked: true },
        ],
        quota: [
          { profile: "", at: END - 14 * DAY, via: "scheduled", sevenDay: { utilization: 0, resetsAt: END + DAY } },
          { profile: "", at: END - 8 * DAY, via: "scheduled", sevenDay: { utilization: 20, resetsAt: END + DAY } },
          { profile: "", at: END - 2 * DAY, via: "scheduled", sevenDay: { utilization: 60, resetsAt: END + DAY } },
        ],
      }),
      END,
    );
    expect(lines[0]).toBe("Việc có ích: 8/10 commit · 2 việc mỗi 10% hạn mức 7 ngày (tuần trước 2) · hạn mức đã dùng 40%");
    expect(lines[1]).toBe("Bị revert: 1 · làm lại trong 72 giờ: 2 (tuần trước 0)");
  });

  it("names the repositories whose ci was not checked", () => {
    const lines = weeklyReview(
      report({
        work: [
          { repoKey: REPO, day: day(END - 3 * DAY), aiCommits: 2, useful: 2, reverted: 0, reworked: 0, ciChecked: true },
          { repoKey: "gitlabs.example.vn/team/panel", day: day(END - 3 * DAY), aiCommits: 3, useful: 3, reverted: 0, reworked: 0, ciChecked: false },
        ],
      }),
      END,
    );
    expect(lines[0]).toBe("Việc có ích: 5/5 commit (chưa kiểm CI ở team/panel: chưa bị revert là tính có ích) · — việc mỗi 10% hạn mức 7 ngày (tuần trước —) · hạn mức đã dùng 0%");
  });

  it("proposes at most two fixes: costly over 5% of the week's cost, or 3 weeks in a row", () => {
    const days = [{ repoKey: REPO, day: day(END - 2 * DAY), input: 0, cacheRead: 0, cacheWrite: 0, output: 0, mainTurns: 10, subagentTurns: 0, sessions: 1, appTurns: 0, meanContext: 0, medianContext: 0, p90Context: 0 }];
    const modelDays = [{ repoKey: REPO, day: day(END - 2 * DAY), model: "m", input: 0, cacheRead: 0, cacheWrite: 0, output: 0, mainTurns: 10, subagentTurns: 0, costUsd: 100, priced: true }];
    const suggestions = [
      fire("context", END - 2 * DAY, 20), // 20%: due
      fire("turns", END - 2 * DAY, 3), // 3%, once: not due
      fire("bigRead", END - 2 * DAY, 1),
      fire("bigRead", END - 9 * DAY, 1),
      fire("bigRead", END - 16 * DAY, 1), // 3 weeks running: due
      fire("cacheMiss", END - 2 * DAY, 10), // 10%: due, but third
    ];
    const lines = weeklyReview(report({ days, modelDays, suggestions }), END);
    expect(lines).toEqual([
      "Việc cần sửa (anh duyệt rồi agent mới sửa):",
      "• context (tốn thêm 20% chi phí tuần): ghi vào CLAUDE.md của team/app: compact khi context gần 250 N, mỗi mục tiêu một phiên",
      "• cacheMiss (tốn thêm 10% chi phí tuần): nghỉ quá 1 giờ thì compact hoặc mở phiên mới ở team/app; không đổi model giữa phiên",
    ]);
  });

  it("checks each rule over 4 weeks against the 4 before, once both have 20 sessions", () => {
    const spans = [...Array.from({ length: 20 }, (_, i) => END - 40 * DAY + i), ...Array.from({ length: 25 }, (_, i) => END - 10 * DAY + i)].map((firstAt) => ({ repoKey: REPO, cwd: "", firstAt, lastAt: firstAt }));
    const suggestions = [...Array.from({ length: 4 }, () => fire("context", END - 40 * DAY)), fire("context", END - 5 * DAY), fire("bigRead", END - 40 * DAY), fire("bigRead", END - 5 * DAY)];
    const lines = weeklyReview(report({ spans, suggestions }), END);
    expect(lines.slice(-3)).toEqual(["Phép thử luật (4 tuần trước → 4 tuần gần nhất):", "• context: 20 → 4 lần/100 phiên, giảm, có tác dụng", "• bigRead: 5 → 4 lần/100 phiên, giảm, có tác dụng"]);
    // Too few sessions: no check.
    expect(weeklyReview(report({ spans: spans.slice(15), suggestions }), END).some((l) => l.startsWith("Phép thử"))).toBe(false);
  });
});
