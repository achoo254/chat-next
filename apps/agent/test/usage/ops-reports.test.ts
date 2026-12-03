// The reports into the chat's operators' group: the daily digest from 21:00
// on a day with sessions, once (also across a restart), never for a day
// gone by; the weekly digest on Sunday; the plan usage warnings once per
// window; a machine the server refuses or that was switched off sends
// nothing. The texts carry numbers, repository keys and rule codes, and a
// warning the AI account's masked email.
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigStore } from "../../src/config.ts";
import { MachineApiError } from "../../src/machine-api.ts";
import type { QuotaPoint } from "../../src/usage/ledger.ts";
import { change, dailyText, digestNumbers, fillsAt, maskedEmail, repoLabel, short, weekAhead, weeklyText } from "../../src/usage/ops-digest-text.ts";
import { OpsReports, type OpsPoster, opsAccountKey } from "../../src/usage/ops-reports.ts";
import type { DayRow, ReportQuery, ReportSession, UsageReportData } from "../../src/usage/report.ts";
import { tempDir } from "../harness.ts";

const H = 3_600_000;
const at = (d: number, h: number, m = 0) => new Date(2026, 10, d, h, m).getTime();

function day(repoKey: string, d: string, tokens: number, mainTurns: number, extra: Partial<DayRow> = {}): DayRow {
  return {
    repoKey, day: d, input: tokens / 2, cacheRead: tokens / 2, cacheWrite: 0, output: 0, mainTurns, subagentTurns: 0, sessions: 1, appTurns: 0,
    meanContext: 50_000, medianContext: 40_000, p90Context: 90_000, ...extra,
  };
}

function session(id: string, commits: number): ReportSession {
  return {
    provider: "claude", sessionId: id, repoKey: "github.com/achoo254/chat-next", firstAt: 0, lastAt: 0, mainTurns: 1, subagentTurns: 0,
    peakContext: 0, model: "m", costUsd: 0, unpricedTurns: 0, app: false, cwd: "/home/dat/secret-project", outcome: { commits, filesChanged: 1 },
  };
}

function report(q: ReportQuery, days: DayRow[], sessions: ReportSession[] = [], suggestions: UsageReportData["suggestions"] = []): UsageReportData {
  return {
    from: q.from, to: q.to, utcOffsetMinutes: 420, lastScanAt: 1,
    flags: { usageRatio: 1, lowUsageRatio: false, driftRatio: 1, drift: false, unknownTypes: [] },
    days, modelDays: [], sessions, suggestions, quota: [], spans: [],
  };
}

type Sent = Parameters<OpsPoster>[0];

function setup(opts: { now: () => number; reports?: (q: ReportQuery) => UsageReportData; points?: QuotaPoint[]; config?: ConfigStore; post?: OpsPoster }) {
  const config = opts.config ?? new ConfigStore(join(tempDir("ops-reports-"), "config"));
  const sent: Sent[] = [];
  const queries: ReportQuery[] = [];
  const ops = new OpsReports({
    config,
    report: async (q) => {
      queries.push(q);
      return (opts.reports ?? ((r) => report(r, [])))(q);
    },
    refresh: async () => undefined,
    quotaPoints: () => opts.points ?? [],
    log: () => undefined,
    now: opts.now,
  });
  ops.setPoster(
    opts.post ??
      (async (body) => {
        sent.push(body);
        return true;
      }),
  );
  return { ops, config, sent, queries };
}

const busyToday = (q: ReportQuery) =>
  q.from === "2026-11-28"
    ? report(q, [day("github.com/achoo254/chat-next", q.from, 1_000_000, 10)], [session("s0", 1)])
    : report(q, [day("github.com/achoo254/chat-next", q.from, 2_000_000, 30), day("local:notes", q.from, 500_000, 5)], [session("s1", 2), session("s2", 1)], [
        { rule: "context", sessionId: "s1", repoKey: "x", turn: 1, at: 0, value: 1, experimental: false, notifiedAt: 0, excessUsd: 1.5 },
      ]);

describe("the digest texts", () => {
  it("say numbers, repository keys and rule codes, never a path or session", () => {
    const q = { from: "2026-11-27", to: "2026-11-27" };
    const r = busyToday(q);
    const yesterday = report(q, [day("github.com/achoo254/chat-next", "2026-11-26", 2_000_000, 10)], [session("s0", 1)]);
    const text = dailyText("2026-11-27", digestNumbers(r), digestNumbers(yesterday));
    expect(text).toContain("📊 Hiệu quả dùng AI ngày 27/11/2026");
    expect(text).toContain("Phiên: 2 (hôm trước 1)");
    expect(text).toContain("Token: 2,5 Tr (+25% so với hôm trước)");
    expect(text).toContain("Commit: 3 (hôm trước 1)");
    expect(text).toContain("• achoo254/chat-next: 2 Tr token, 30 lượt chính, ngữ cảnh trung vị 40 N");
    expect(text).toContain("context 1 lần; thói quen tốn nhất: context (~$1,5 giá API)");
    expect(text).not.toMatch(/secret-project|s1|s2/);
    const week = weeklyText("2026-11-23", "2026-11-29", digestNumbers(r), digestNumbers(report(q, [])));
    expect(week).toContain("tuần 23/11–29/11/2026, so với tuần trước");
    expect(week).toContain("Token: 2,5 Tr (mới)");
  });

  it("writes numbers and repository keys short", () => {
    expect(short(396_500)).toBe("396,5 N");
    expect(short(12_340_000)).toBe("12,3 Tr");
    expect(change(90, 100)).toBe("−10%");
    expect(repoLabel("https://github.com/achoo254/chat-next.git")).toBe("achoo254/chat-next");
    expect(repoLabel("git@gitlab.example.com:team/app.git")).toBe("team/app");
    expect(repoLabel("github.com/achoo254/chat-next")).toBe("achoo254/chat-next");
    expect(repoLabel("local:notes")).toBe("local:notes");
  });

  it("projects when a 5-hour window fills, as the page does", () => {
    const resets = at(27, 17);
    const p = (h: number, u: number): QuotaPoint => ({ profile: "", at: at(27, h), via: "scheduled", fiveHour: { utilization: u, resetsAt: resets } });
    expect(fillsAt([p(13, 40), p(14, 60)], "", resets, at(27, 14))).toBe(at(27, 16));
    // Too slow to fill before it resets, or another account's readings.
    expect(fillsAt([p(13, 40), p(14, 45)], "", resets, at(27, 14))).toBeNull();
    expect(fillsAt([p(13, 40), p(14, 60)], "other", resets, at(27, 14))).toBeNull();
  });
});

describe("the daily and weekly digests", () => {
  it("go out from 21:00 on a day with sessions, once, also after a restart", async () => {
    let now = at(27, 20, 55);
    const { ops, config, sent, queries } = setup({ now: () => now, reports: busyToday });
    await ops.tick();
    expect(sent).toEqual([]);
    now = at(27, 21, 2);
    await ops.tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: "daily", key: "2026-11-27", chosen: false });
    expect(queries.slice(0, 2)).toEqual([
      { from: "2026-11-27", to: "2026-11-27" },
      { from: "2026-11-26", to: "2026-11-26" },
    ]);
    await ops.tick();
    const again = setup({ now: () => now, reports: busyToday, config });
    await again.ops.tick();
    expect(sent).toHaveLength(1);
    expect(again.sent).toEqual([]);
    expect(ops.settings()).toMatchObject({ enabled: true, chosen: false, refused: false, lastSentAt: now });
  });

  it("is not sent on a day without sessions, nor the next day for the day before", async () => {
    let now = at(27, 21, 30);
    const quiet = setup({ now: () => now });
    await quiet.ops.tick();
    expect(quiet.sent).toEqual([]);
    // Off at 21:00, back the next morning: yesterday's digest is not sent.
    now = at(28, 8);
    const late = setup({ now: () => now, reports: busyToday });
    await late.ops.tick();
    expect(late.sent).toEqual([]);
  });

  it("adds the weekly digest on Sunday, against the week before", async () => {
    const now = at(29, 21, 1);
    const { ops, sent, queries } = setup({ now: () => now, reports: busyToday });
    await ops.tick();
    expect(sent.map((s) => [s.kind, s.key])).toEqual([
      ["daily", "2026-11-29"],
      ["weekly", "2026-11-23"],
    ]);
    expect(queries).toContainEqual({ from: "2026-11-23", to: "2026-11-29" });
    expect(queries).toContainEqual({ from: "2026-11-16", to: "2026-11-22" });
  });

  it("marks a machine switched on here as chosen, and sends nothing when switched off", async () => {
    const now = at(27, 21, 1);
    const on = setup({ now: () => now, reports: busyToday });
    on.ops.setEnabled(true);
    await on.ops.tick();
    expect(on.sent[0]?.chosen).toBe(true);
    const off = setup({ now: () => now, reports: busyToday });
    off.ops.setEnabled(false);
    await off.ops.tick();
    off.ops.quotaRead({ profile: "", accountKey: "0123456789abcdef", accountName: "Claude", accountEmail: "", usage: { sevenDay: { utilization: 95, resetsAt: now + 48 * H } } });
    expect(off.sent).toEqual([]);
    expect(off.ops.settings()).toMatchObject({ enabled: false, chosen: false });
  });

  it("stops asking a server that refuses the machine, and says so", async () => {
    let calls = 0;
    let now = at(27, 21, 1);
    const { ops } = setup({
      now: () => now,
      reports: busyToday,
      post: async () => {
        calls++;
        throw new MachineApiError("permission_denied", "not_operator: only an operator's machine posts into the operators' group");
      },
    });
    await ops.tick();
    now += 10 * 60_000;
    await ops.tick();
    expect(calls).toBe(1);
    expect(ops.settings().refused).toBe(true);
  });
});

describe("the plan usage warnings", () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it("warn once when the 7-day window passes 80%", async () => {
    const now = at(27, 10);
    const { ops, config, sent } = setup({ now: () => now });
    const reading = (u: number) => ({ profile: "", accountKey: "0123456789abcdef", accountName: "Claude (max)", accountEmail: "nguyenan@example.com", usage: { sevenDay: { utilization: u, resetsAt: now + 50 * H + 17_000 } } });
    ops.quotaRead(reading(79));
    await flush();
    expect(sent).toEqual([]);
    ops.quotaRead(reading(83));
    ops.quotaRead(reading(83));
    await flush();
    ops.quotaRead(reading(85));
    await flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: "quota", chosen: false, key: `0123456789abcdef:7d:${Math.round((now + 50 * H) / 60_000) * 60}` });
    expect(sent[0]?.text).toContain("Hạn mức 7 ngày của Claude (max) đã dùng 83%");
    expect(sent[0]?.text).toContain("\nTài khoản: ng…an@\u2060example\u2060.com");
    expect(sent[0]?.text).not.toContain("nguyenan");
    // After a restart too.
    const again = setup({ now: () => now, config });
    again.ops.quotaRead(reading(90));
    await flush();
    expect(again.sent).toEqual([]);
  });

  it("warn once, early, when the 7-day window runs 15 points ahead of an even pace", async () => {
    const now = at(27, 10);
    // Two days into the window: the even pace is 28.6%.
    const resets = now + 5 * 24 * H;
    const { ops, sent } = setup({ now: () => now });
    const reading = (u: number) => ({ profile: "", accountKey: "0123456789abcdef", accountName: "Claude", accountEmail: "", usage: { sevenDay: { utilization: u, resetsAt: resets } } });
    ops.quotaRead(reading(43));
    await flush();
    expect(sent).toEqual([]);
    ops.quotaRead(reading(50));
    await flush();
    ops.quotaRead(reading(60));
    await flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: "quota", key: `0123456789abcdef:7dpace:${Math.round(resets / 60_000) * 60}` });
    expect(sent[0]?.text).toContain("Hạn mức 7 ngày của Claude đang dùng nhanh: đã 50%, nhịp đều tới giờ là 29%. Theo nhịp này sẽ hết khoảng");
    // The 80% warning is its own, once.
    ops.quotaRead(reading(81));
    await flush();
    expect(sent.map((x) => x.key.split(":")[1])).toEqual(["7dpace", "7d"]);
  });

  it("tells the even share and when the window fills, only when ahead", () => {
    const resets = 7 * 24 * H;
    expect(weekAhead(40, resets, 2 * 24 * H)).toBeNull();
    expect(weekAhead(60, resets, 2 * 24 * H)).toEqual({ even: (100 * 2) / 7, fillsAt: (2 * 24 * H * 100) / 60 });
    expect(weekAhead(50, resets, resets)).toBeNull();
  });

  it("warn once when the 5-hour window fills before it resets", async () => {
    const now = at(27, 14);
    const resets = at(27, 17);
    const points: QuotaPoint[] = [{ profile: "", at: at(27, 13), via: "scheduled", fiveHour: { utilization: 40, resetsAt: resets } }];
    const { ops, sent } = setup({ now: () => now, points });
    ops.quotaRead({ profile: "", accountKey: "0123456789abcdef", accountName: "Claude", accountEmail: "", usage: { fiveHour: { utilization: 60, resetsAt: resets } } });
    await flush();
    ops.quotaRead({ profile: "", accountKey: "0123456789abcdef", accountName: "Claude", accountEmail: "", usage: { fiveHour: { utilization: 61, resetsAt: resets } } });
    await flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toBe("⚠️ Hạn mức 5 giờ của Claude sẽ đầy khoảng 16:00 theo nhịp 3 giờ qua (đang 60%), trước lúc đặt lại 17:00.\nTài khoản: chưa rõ");
  });

  it("mask the account's email and tell similar accounts apart", () => {
    const shown = (email: string) => maskedEmail(email).replaceAll("\u2060", "");
    expect(shown("nguyenan@example.com")).toBe("ng…an@example.com");
    expect(shown("tranbinh@example.com")).toBe("tr…nh@example.com");
    expect(shown(" dat@mail.example.com ")).toBe("d…@mail.example.com");
    expect(shown("a@b.vn")).toBe("a…@b.vn");
    for (const none of ["", "no-email", "@example.com", "dat@"]) expect(maskedEmail(none)).toBe("");
  });

  it("key an AI account the same on every machine, without its email", () => {
    const a = opsAccountKey("claude", { email: "Dat@Example.com", organization: "o" }, "m1:");
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(opsAccountKey("claude", { email: "dat@example.com", organization: "o" }, "m2:")).toBe(a);
    expect(opsAccountKey("claude", { email: "", organization: "" }, "m1:")).not.toBe(opsAccountKey("claude", { email: "", organization: "" }, "m2:"));
  });
});
