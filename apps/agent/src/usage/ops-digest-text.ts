// The texts this machine posts into the chat's operators' group
// (ops-reports.ts): the daily and weekly digest of the usage report, and the
// plan usage warnings. Vietnamese, plain text. Numbers, repository keys and
// rule codes, and in a warning the AI, its plan and the account's masked
// email: never a full email, a session's title or id, a path, a model's
// answer or a message. Pure.
import type { QuotaPoint } from "./ledger.ts";
import { SCRATCH_KEY } from "./repo-key.ts";
import { SESSIONS_MAX, type UsageReportData } from "./report.ts";
import { RULE_CODES, type RuleCode } from "./rules.ts";

/** The longest text the chat server takes for a report. */
export const OPS_TEXT_MAX = 2000;
/** Repositories a digest lists. */
const TOP_REPOS = 5;

const pad = (n: number) => String(n).padStart(2, "0");
const WEEKDAYS = ["CN", "T2", "T3", "T4", "T5", "T6", "T7"];

/** A Vietnamese number with a comma for decimals: 1,5. */
export function decimal(n: number, digits = 1): string {
  return (Math.round(n * 10 ** digits) / 10 ** digits).toString().replace(".", ",");
}

/** Whole numbers grouped by dots, as Vietnamese writes them: 12.345. */
export function whole(n: number): string {
  return Math.round(n)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ".");
}

/** Token counts, short, as the "Hiệu quả" page writes them in Vietnamese: 396,5 N, 12,3 Tr. */
export function short(n: number): string {
  const a = Math.abs(n);
  if (a >= 1e9) return `${decimal(n / 1e9)} T`;
  if (a >= 1e6) return `${decimal(n / 1e6)} Tr`;
  if (a >= 1e3) return `${decimal(n / 1e3)} N`;
  return whole(n);
}

/** The change from `before` to `now`: "+25%", "−10%", "như trước", or "mới" from nothing. */
export function change(now: number, before: number): string {
  if (before <= 0) return now > 0 ? "mới" : "như trước";
  const pct = Math.round(((now - before) / before) * 100);
  if (pct === 0) return "như trước";
  return pct > 0 ? `+${pct}%` : `−${-pct}%`;
}

/** A local day YYYY-MM-DD as 29/11/2026; `year` false leaves the year out. */
export function dayLabel(day: string, year = true): string {
  const [y, m, d] = day.split("-");
  return year ? `${d}/${m}/${y}` : `${d}/${m}`;
}

/** A local moment as "T4 03/12 10:00". */
export function momentLabel(ms: number): string {
  const d = new Date(ms);
  return `${WEEKDAYS[d.getDay()] ?? ""} ${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** A local clock time, "15:40". */
export function clockLabel(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * A repository key as a digest names it: the path of its remote without the
 * host, scheme or ".git" (achoo254/chat-next); `local:…` and `scratch` as
 * they are.
 */
export function repoLabel(key: string): string {
  if (key === SCRATCH_KEY || key.startsWith("local:")) return key;
  let rest = key.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*\//i, "");
  if (rest === key) rest = key.replace(/^[^@/]+@[^:/]+:/, "");
  if (rest === key) rest = key.replace(/^[^/]+\.[^/]+\//, "");
  return rest.replace(/\.git$/, "").replace(/\/+$/, "") || key;
}

/** What a digest says of one range. */
export type DigestNumbers = {
  /** Sessions with a call in the range; `sessionsCapped` when the report listed only the first SESSIONS_MAX. */
  sessions: number;
  sessionsCapped: boolean;
  mainTurns: number;
  subagentTurns: number;
  tokens: number;
  /** Mean context per main-session call; 0 without a call. */
  meanContext: number;
  /** Commits the listed sessions left in git. */
  commits: number;
  /** Repositories by tokens, most first. */
  repos: { key: string; tokens: number; mainTurns: number; medianContext: number }[];
  /** Suggestions of the rules switched on, by rule. */
  suggestions: Partial<Record<RuleCode, number>>;
  /** What each rule's habit cost at API prices, dollars. */
  excessUsd: Partial<Record<RuleCode, number>>;
};

/** The numbers of a report (every repository). */
export function digestNumbers(r: UsageReportData): DigestNumbers {
  const repos = new Map<string, DigestNumbers["repos"][number]>();
  let mainTurns = 0;
  let subagentTurns = 0;
  let tokens = 0;
  let context = 0;
  for (const d of r.days) {
    const t = d.input + d.cacheRead + d.cacheWrite + d.output;
    mainTurns += d.mainTurns;
    subagentTurns += d.subagentTurns;
    tokens += t;
    context += d.meanContext * d.mainTurns;
    const repo = repos.get(d.repoKey) ?? { key: d.repoKey, tokens: 0, mainTurns: 0, medianContext: 0 };
    repo.tokens += t;
    // Over several days the medians of its days, weighted by their calls.
    repo.medianContext += d.medianContext * d.mainTurns;
    repo.mainTurns += d.mainTurns;
    repos.set(d.repoKey, repo);
  }
  const suggestions: Partial<Record<RuleCode, number>> = {};
  const excessUsd: Partial<Record<RuleCode, number>> = {};
  for (const s of r.suggestions) {
    suggestions[s.rule] = (suggestions[s.rule] ?? 0) + 1;
    excessUsd[s.rule] = (excessUsd[s.rule] ?? 0) + s.excessUsd;
  }
  return {
    sessions: r.sessions.length,
    sessionsCapped: r.sessions.length >= SESSIONS_MAX,
    mainTurns,
    subagentTurns,
    tokens,
    meanContext: mainTurns > 0 ? Math.round(context / mainTurns) : 0,
    commits: r.sessions.reduce((n, s) => n + (s.outcome?.commits ?? 0), 0),
    repos: [...repos.values()]
      .map((repo) => ({ ...repo, medianContext: repo.mainTurns > 0 ? Math.round(repo.medianContext / repo.mainTurns) : 0 }))
      .sort((a, b) => b.tokens - a.tokens || a.key.localeCompare(b.key)),
    suggestions,
    excessUsd,
  };
}

const sessionsText = (n: DigestNumbers) => (n.sessionsCapped ? `${n.sessions}+` : whole(n.sessions));

/** The share of calls made by subagents, "12%". */
function subagentShare(n: DigestNumbers): string {
  const all = n.mainTurns + n.subagentTurns;
  return all > 0 ? `${Math.round((100 * n.subagentTurns) / all)}%` : "0%";
}

/** "context 4 lần, turns 2 lần; thói quen tốn nhất: context (~$3,20 giá API)"; "" without a suggestion. */
function rulesLine(n: DigestNumbers, before?: DigestNumbers): string {
  const fired = RULE_CODES.filter((c) => (n.suggestions[c] ?? 0) > 0);
  const total = fired.reduce((s, c) => s + (n.suggestions[c] ?? 0), 0);
  const was = before ? RULE_CODES.reduce((s, c) => s + (before.suggestions[c] ?? 0), 0) : undefined;
  if (fired.length === 0) return was ? `Gợi ý luật: không lần nào (trước đó ${whole(was)})` : "";
  const parts = fired.map((c) => `${c} ${whole(n.suggestions[c] ?? 0)} lần`).join(", ");
  let line = `Gợi ý luật đã bật: ${parts}`;
  if (was !== undefined) line += ` (tổng ${whole(total)}, trước đó ${whole(was)})`;
  const costly = [...fired].sort((a, b) => (n.excessUsd[b] ?? 0) - (n.excessUsd[a] ?? 0))[0];
  const cost = costly ? (n.excessUsd[costly] ?? 0) : 0;
  if (costly && cost > 0) line += `; thói quen tốn nhất: ${costly} (~$${decimal(cost, 2)} giá API)`;
  return line;
}

/** Cuts a text to OPS_TEXT_MAX characters at a line. */
function fit(lines: string[]): string {
  const out: string[] = [];
  let size = 0;
  for (const l of lines) {
    if (size + l.length + 1 > OPS_TEXT_MAX) break;
    out.push(l);
    size += l.length + 1;
  }
  return out.join("\n");
}

/** The daily digest of `day` against the day before. */
export function dailyText(day: string, today: DigestNumbers, yesterday: DigestNumbers): string {
  const lines = [
    `📊 Hiệu quả dùng AI ngày ${dayLabel(day)}`,
    `Phiên: ${sessionsText(today)} (hôm trước ${sessionsText(yesterday)}) · lượt chính ${whole(today.mainTurns)} · phiên con ${whole(today.subagentTurns)} lượt (${subagentShare(today)})`,
    `Token: ${short(today.tokens)} (${change(today.tokens, yesterday.tokens)} so với hôm trước) · ngữ cảnh trung bình mỗi lượt ${short(today.meanContext)}`,
    `Commit: ${whole(today.commits)} (hôm trước ${whole(yesterday.commits)})`,
  ];
  if (today.repos.length > 0) lines.push("Repo tốn token nhất:");
  for (const r of today.repos.slice(0, TOP_REPOS)) {
    lines.push(`• ${repoLabel(r.key)}: ${short(r.tokens)} token, ${whole(r.mainTurns)} lượt chính, ngữ cảnh trung vị ${short(r.medianContext)}`);
  }
  const rules = rulesLine(today);
  if (rules) lines.push(rules);
  return fit(lines);
}

/** The weekly digest of the week starting `monday` (to `sunday`) against the week before; `review` (ops-weekly-review.ts) follows the totals. */
export function weeklyText(monday: string, sunday: string, week: DigestNumbers, before: DigestNumbers, review: readonly string[] = []): string {
  const prior = new Map(before.repos.map((r) => [r.key, r.tokens]));
  const lines = [
    `📈 Hiệu quả dùng AI tuần ${dayLabel(monday, false)}–${dayLabel(sunday)}, so với tuần trước`,
    `Phiên: ${sessionsText(week)} (tuần trước ${sessionsText(before)})`,
    `Lượt chính: ${whole(week.mainTurns)} (${change(week.mainTurns, before.mainTurns)}) · phiên con ${subagentShare(week)} số lượt (tuần trước ${subagentShare(before)})`,
    `Token: ${short(week.tokens)} (${change(week.tokens, before.tokens)})`,
    `Ngữ cảnh trung bình mỗi lượt: ${short(week.meanContext)} (tuần trước ${short(before.meanContext)})`,
    `Commit: ${whole(week.commits)} (tuần trước ${whole(before.commits)})`,
    ...review,
  ];
  if (week.repos.length > 0) lines.push("Repo tốn token nhất:");
  for (const r of week.repos.slice(0, TOP_REPOS)) {
    lines.push(`• ${repoLabel(r.key)}: ${short(r.tokens)} token (${change(r.tokens, prior.get(r.key) ?? 0)}), ngữ cảnh trung vị ${short(r.medianContext)}`);
  }
  const rules = rulesLine(week, before);
  if (rules) lines.push(rules);
  return fit(lines);
}

/** Takes no space; keeps the chat from linking what it joins. */
const WORD_JOINER = "\u2060";

/**
 * An email with the middle of its name left out: "ng…an@example.com"; a name of
 * 4 characters or fewer keeps only its first. A word joiner follows the "@"
 * and precedes each dot of the domain: without them the chat would link
 * "an@example.com", someone else's address, or mention "@example".
 */
export function maskedEmail(email: string): string {
  const trimmed = email.trim();
  const at = trimmed.lastIndexOf("@");
  if (at <= 0 || at === trimmed.length - 1) return "";
  const name = Array.from(trimmed.slice(0, at));
  const masked = name.length <= 4 ? `${name[0]}…` : `${name.slice(0, 2).join("")}…${name.slice(-2).join("")}`;
  return `${masked}@${WORD_JOINER}${trimmed.slice(at + 1).replaceAll(".", `${WORD_JOINER}.`)}`;
}

/** The line of a warning that tells the AI account; the chat server adds the machine's name below it. */
function accountLine(email: string): string {
  return `Tài khoản: ${maskedEmail(email) || "chưa rõ"}`;
}

/** The warning of a 7-day window past the threshold. */
export function weekQuotaText(account: string, email: string, utilization: number, resetsAt: number): string {
  return `⚠️ Hạn mức 7 ngày của ${account} đã dùng ${Math.round(utilization)}%, đặt lại ${momentLabel(resetsAt)}.\n${accountLine(email)}`;
}

/** Points of 7-day plan usage above the even pace (d/7 of the window at day d) before the pace warning. */
export const WEEK_PACE_MARGIN = 15;
const WEEK_MS = 7 * 24 * 3_600_000;

/**
 * A 7-day window used faster than an even pace: past WEEK_PACE_MARGIN points
 * above it, the even share by now and when it would fill at its mean pace so
 * far (null when that is after it resets); null when on pace.
 */
export function weekAhead(utilization: number, resetsAt: number, now: number): { even: number; fillsAt: number | null } | null {
  const start = resetsAt - WEEK_MS;
  const elapsed = now - start;
  if (elapsed <= 0 || now >= resetsAt) return null;
  const even = (100 * elapsed) / WEEK_MS;
  if (utilization <= even + WEEK_PACE_MARGIN) return null;
  const fills = start + (100 * elapsed) / utilization;
  return { even, fillsAt: fills < resetsAt ? fills : null };
}

/** The warning of a 7-day window used faster than an even pace. */
export function weekPaceText(account: string, email: string, utilization: number, even: number, fillsAt: number | null, resetsAt: number): string {
  const fill = fillsAt === null ? "" : ` Theo nhịp này sẽ hết khoảng ${momentLabel(fillsAt)}, trước lúc đặt lại ${momentLabel(resetsAt)}.`;
  return `⚠️ Hạn mức 7 ngày của ${account} đang dùng nhanh: đã ${Math.round(utilization)}%, nhịp đều tới giờ là ${Math.round(even)}%.${fill}\n${accountLine(email)}`;
}

/** The warning of a 5-hour window that fills before it resets. */
export function fiveHourQuotaText(account: string, email: string, utilization: number, fillsAt: number, resetsAt: number): string {
  const warning =
    utilization >= 100
      ? `⚠️ Hạn mức 5 giờ của ${account} đã đầy, đặt lại lúc ${clockLabel(resetsAt)}.`
      : `⚠️ Hạn mức 5 giờ của ${account} sẽ đầy khoảng ${clockLabel(fillsAt)} theo nhịp 3 giờ qua (đang ${Math.round(utilization)}%), trước lúc đặt lại ${clockLabel(resetsAt)}.`;
  return `${warning}\n${accountLine(email)}`;
}

/**
 * When the 5-hour window of `profile` that resets at `resetsAt` reaches 100%
 * at the pace of its readings of the last 3 hours, as the "Hiệu quả" page
 * computes it; null when it does not rise, has too few readings, or fills
 * only after it resets.
 */
export function fillsAt(points: readonly QuotaPoint[], profile: string, resetsAt: number, now: number): number | null {
  const window = points
    .filter((p) => p.profile === profile && p.fiveHour !== undefined && p.fiveHour.resetsAt === resetsAt && p.at >= now - 3 * 3_600_000 && p.at <= now)
    .sort((a, b) => a.at - b.at);
  const first = window[0];
  const last = window[window.length - 1];
  if (!first?.fiveHour || !last?.fiveHour || first === last) return null;
  if (last.fiveHour.utilization >= 100) return last.at;
  const rise = last.fiveHour.utilization - first.fiveHour.utilization;
  const span = last.at - first.at;
  if (rise <= 0 || span <= 0) return null;
  const at = last.at + ((100 - last.fiveHour.utilization) * span) / rise;
  return at < resetsAt ? at : null;
}
