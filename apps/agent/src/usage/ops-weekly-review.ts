// The part of the weekly digest that asks for action (decided by the owner,
// 03/12/2026): useful work on main per 10% of 7-day plan usage against the
// week before, the rework, at most two habits to fix with a concrete change
// (one whose extra cost passed FIX_COST_SHARE of the week's cost, or whose
// rule fired in each of the last FIX_STREAK_WEEKS weeks), and each rule's
// check: fires per 100 sessions over the last 4 weeks against the 4 before.
// A change the digest proposes is made only after the owner agrees.
//
// Numbers, rule codes and shortened repository keys only.
import { type QuotaReading, type SpendRow, spanWork } from "@achoo254/chat-remote-protocol";
import { decimal, repoLabel, whole } from "./ops-digest-text.ts";
import type { UsageReportData } from "./report.ts";
import { RULE_CODES, type RuleCode, USAGE_RULES } from "./rules.ts";

const DAY_MS = 24 * 3_600_000;
const WEEK_MS = 7 * DAY_MS;
/** A habit whose extra cost passed this share of the week's cost is a fix to make. */
export const FIX_COST_SHARE = 0.05;
/** A rule that fired in each of this many last weeks is a fix to make. */
export const FIX_STREAK_WEEKS = 3;
/** Fixes a weekly digest proposes at most. */
export const FIXES_MAX = 2;
/** Sessions each 4-week span needs before a rule's check says anything. */
export const CHECK_MIN_SESSIONS = 20;
/** A rule passes its check when its fires per 100 sessions fell by this share. */
export const CHECK_DROP = 0.2;

/** The concrete change each habit asks for; `repo` is where it fired most. */
const FIX_TEXT: Record<RuleCode, (repo: string) => string> = {
  context: (repo) => `ghi vào CLAUDE.md của ${repo}: compact khi context gần 250 N, mỗi mục tiêu một phiên`,
  turns: (repo) => `tách việc dài ở ${repo} thành nhiều phiên theo phase của plan`,
  mechanical: (repo) => `dùng model chuẩn cho tra cứu, chạy test và lệnh ở ${repo}; giữ model mạnh cho thiết kế`,
  subagents: () => "ghi vào định nghĩa các agent dùng nhiều: trả về tóm tắt ngắn, không chép nguyên văn",
  cacheMiss: (repo) => `nghỉ quá 1 giờ thì compact hoặc mở phiên mới ở ${repo}; không đổi model giữa phiên`,
  subagentModel: () => "khai báo model chuẩn hoặc nhẹ cho các agent tra cứu (scout, Explore) trong .claude/agents",
  bigRead: (repo) => `ghi vào CLAUDE.md của ${repo}: đọc file lớn theo đoạn, log dùng tail hoặc grep`,
};

const dayOf = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

const ratio = (n: number | undefined) => (n === undefined ? "—" : decimal(n, 1));

/** The readings of a report as the shared formula takes them. */
const readingsOf = (r: UsageReportData): QuotaReading[] => r.quota.map((q) => ({ profile: q.profile, at: q.at, ...(q.sevenDay ? { sevenDay: q.sevenDay } : {}) }));

function spendOf(r: UsageReportData): SpendRow[] {
  const byDay = new Map<string, SpendRow>();
  for (const d of r.days) byDay.set(`${d.repoKey}\u0000${d.day}`, { repoKey: d.repoKey, day: d.day, costUsd: 0, mainTurns: d.mainTurns });
  for (const m of r.modelDays) {
    const row = byDay.get(`${m.repoKey}\u0000${m.day}`);
    if (row) row.costUsd += m.costUsd;
  }
  return [...byDay.values()];
}

/**
 * The review lines of the week ending `weekEnd` (Unix ms, exclusive), from a
 * report of the 8 weeks up to it; empty when the report has nothing to say.
 */
export function weeklyReview(long: UsageReportData, weekEnd: number): string[] {
  const lines: string[] = [];
  const weekStart = weekEnd - WEEK_MS;
  const lastDay = dayOf(weekEnd - 1);
  const readings = readingsOf(long);
  const spend = spendOf(long);

  // Useful work per plan usage.
  if (long.work !== undefined) {
    const work = long.work;
    const now = spanWork(work, spend, readings, dayOf(weekStart), lastDay, weekStart, weekEnd);
    const before = spanWork(work, spend, readings, dayOf(weekStart - WEEK_MS), dayOf(weekStart - 1), weekStart - WEEK_MS, weekStart);
    const unchecked = now.repos.filter((r) => r.aiCommits > 0 && !r.ciChecked).map((r) => repoLabel(r.repoKey));
    const ci = unchecked.length > 0 ? ` (chưa kiểm CI ở ${unchecked.join(", ")}: chưa bị revert là tính có ích)` : "";
    lines.push(
      `Việc có ích: ${whole(now.useful)}/${whole(now.aiCommits)} commit${ci} · ${ratio(now.per10)} việc mỗi 10% hạn mức 7 ngày (tuần trước ${ratio(before.per10)}) · hạn mức đã dùng ${whole(now.quotaPercent)}%`,
    );
    if (now.reverted > 0 || now.reworked > 0) lines.push(`Bị revert: ${whole(now.reverted)} · làm lại trong 72 giờ: ${whole(now.reworked)} (tuần trước ${whole(before.reworked)})`);
  }

  // Fixes to make: at most two, costliest first.
  const weekCost = spend.filter((s) => s.day >= dayOf(weekStart) && s.day <= lastDay).reduce((n, s) => n + s.costUsd, 0);
  const firedIn = (code: RuleCode, from: number, to: number) => long.suggestions.filter((s) => s.rule === code && s.at >= from && s.at < to);
  const fixes = RULE_CODES.map((code) => {
    const week = firedIn(code, weekStart, weekEnd);
    const excess = week.reduce((n, s) => n + s.excessUsd, 0);
    const streak = Array.from({ length: FIX_STREAK_WEEKS }, (_, i) => firedIn(code, weekStart - i * WEEK_MS, weekEnd - i * WEEK_MS).length > 0).every(Boolean);
    const costly = weekCost > 0 && excess / weekCost > FIX_COST_SHARE;
    const byRepo = new Map<string, number>();
    for (const s of week) byRepo.set(s.repoKey, (byRepo.get(s.repoKey) ?? 0) + 1);
    const repo = [...byRepo.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? "";
    return { code, excess, due: week.length > 0 && (costly || streak), why: costly ? `tốn thêm ${whole((100 * excess) / weekCost)}% chi phí tuần` : `${FIX_STREAK_WEEKS} tuần liền`, repo };
  })
    .filter((f) => f.due)
    .sort((a, b) => b.excess - a.excess)
    .slice(0, FIXES_MAX);
  if (fixes.length > 0) {
    lines.push("Việc cần sửa (anh duyệt rồi agent mới sửa):");
    for (const f of fixes) lines.push(`• ${f.code} (${f.why}): ${FIX_TEXT[f.code](repoLabel(f.repo))}`);
  }

  // Each rule's check, once both 4-week spans have enough sessions.
  const split = weekEnd - 4 * WEEK_MS;
  const start = weekEnd - 8 * WEEK_MS;
  const sessionsIn = (from: number, to: number) => long.spans.filter((s) => s.firstAt >= from && s.firstAt < to).length;
  const recent = sessionsIn(split, weekEnd);
  const earlier = sessionsIn(start, split);
  if (recent >= CHECK_MIN_SESSIONS && earlier >= CHECK_MIN_SESSIONS) {
    const checks = RULE_CODES.flatMap((code) => {
      const a = (100 * firedIn(code, start, split).length) / earlier;
      const b = (100 * firedIn(code, split, weekEnd).length) / recent;
      if (a === 0 && b === 0) return [];
      const verdict = a > 0 && b <= a * (1 - CHECK_DROP) ? "giảm, có tác dụng" : "chưa giảm, xem lại ngưỡng";
      const tag = USAGE_RULES[code].experimental ? " [thử nghiệm]" : "";
      return [`• ${code}${tag}: ${decimal(a)} → ${decimal(b)} lần/100 phiên, ${verdict}`];
    });
    if (checks.length > 0) lines.push("Phép thử luật (4 tuần trước → 4 tuần gần nhất):", ...checks);
  }
  return lines;
}
