// Reports of this machine into the chat's operators' group (owner,
// 29/11/2026), through PostOpsReport with the machine secret:
//
// - the daily digest at 21:00 local time, on a day with AI sessions; a
//   machine off at 21:00 sends it when it is back the same day, never later;
// - the weekly digest on Sunday from 21:00, against the week before;
// - a plan usage warning when a 7-day window passes 80% (once per window),
//   and earlier when it runs WEEK_PACE_MARGIN points ahead of an even pace
//   (once per window)
//   or a 5-hour window fills before it resets at the pace of the last
//   3 hours (once per window), checked at every plan usage reading.
//
// What went out is kept in the config (opsReports), so a restart sends
// nothing twice. The server posts a key once and, among the owner's
// machines, takes the digests from the one the owner switched on on the
// "Hiệu quả" page (`enabled` true), else from the one registered first.
// The texts (ops-digest-text.ts) hold numbers, repository keys and rule
// codes; a warning also names the AI account by its masked email. The
// server adds the machine's name to every report. No AI runs for any of it.
import { createHash } from "node:crypto";
import type { ConfigStore } from "../config.ts";
import { MachineApiError, type OpsReportKind } from "../machine-api.ts";
import { type QuotaPoint, type QuotaWindow, localDay } from "./ledger.ts";
import { weeklyReview } from "./ops-weekly-review.ts";
import { dailyText, digestNumbers, fillsAt, fiveHourQuotaText, weekAhead, weekPaceText, weekQuotaText, weeklyText } from "./ops-digest-text.ts";
import type { ReportQuery, UsageReportData } from "./report.ts";

/** What the config keeps of the reports. */
export type OpsReportsState = {
  /** Unset: on, the machine not chosen; true: on and chosen; false: off. */
  enabled?: boolean;
  /** The last day whose daily digest was handled (sent, or left to another machine), YYYY-MM-DD. */
  lastDaily?: string;
  /** The Monday of the last week whose weekly digest was handled. */
  lastWeekly?: string;
  /** Keys of the warnings handled, with the reset time of their window (Unix ms; dropped once passed). */
  quotaSent?: Record<string, number>;
  /** When the chat server last refused the machine: its owner is not an operator. */
  refusedAt?: number;
  /** When the last report went out, Unix ms. */
  lastSentAt?: number;
};

/** Sends one report; true when the server posted it. */
export type OpsPoster = (body: { kind: OpsReportKind; text: string; key: string; chosen: boolean }) => Promise<boolean>;

/** The hour, local time, from which the day's digest goes out. */
export const DIGEST_HOUR = 21;
/** The 7-day window's share, in percent, from which it is reported. */
export const WEEK_QUOTA_WARN = 80;
/** How often the digests are looked at. */
export const OPS_TICK_MS = 5 * 60_000;
const FIRST_TICK_MS = 60_000;
/** After a refusal (not an operator, an older server): asked again this much later. */
export const OPS_REFUSED_BACKOFF_MS = 6 * 60 * 60_000;
/** After a failure (offline, no operators' group yet, too many reports): tried again this much later. */
export const OPS_RETRY_MS = 30 * 60_000;

export type OpsReportsDeps = {
  config: ConfigStore;
  /** The usage report the "Hiệu quả" page shows (outcomes in, Advisor's sessions out). */
  report: (q: ReportQuery) => Promise<UsageReportData>;
  /** Scans the transcripts so a digest has the last calls. */
  refresh: () => Promise<unknown>;
  /** The plan usage readings in the ledger. */
  quotaPoints: () => readonly QuotaPoint[];
  log: (line: string) => void;
  now?: () => number;
};

/** One plan usage reading of an AI account. */
export type QuotaReading = {
  /** The ledger's profile of the account ("" for the AI's own sign-in). */
  profile: string;
  /** AI account key: the same on every machine signed in to that account (opsAccountKey). */
  accountKey: string;
  /** How a warning names the account: "Claude", "Claude (Max)". */
  accountName: string;
  /** The account's email, masked in the warning; "" when unknown. */
  accountEmail: string;
  usage: { fiveHour?: QuotaWindow; sevenDay?: QuotaWindow };
};

/**
 * The key of an AI account for the server's warnings: 16 hex digits of a
 * hash of the AI and the account's email and organization, so two machines
 * of one account agree, and the full email never leaves the machine. Without an
 * email the machine's own profile stands in (warnings of that account are
 * then not merged across machines).
 */
export function opsAccountKey(provider: string, account: { email: string; organization: string } | undefined, fallback: string): string {
  const who = account?.email ? `${account.email.trim().toLowerCase()}\u0000${account.organization}` : `machine:${fallback}`;
  return createHash("sha256").update(`${provider}\u0000${who}`).digest("hex").slice(0, 16);
}

const minuteSeconds = (ms: number) => Math.round(ms / 60_000) * 60;

/** The local day `delta` days from the day of `ms`. */
function dayFrom(ms: number, delta: number): string {
  const d = new Date(ms);
  return localDay(new Date(d.getFullYear(), d.getMonth(), d.getDate() + delta).getTime());
}

/** The server or its answer refused the machine for a while (not an operator, an older server). */
function refusal(err: unknown): "operator" | "server" | undefined {
  if (!(err instanceof MachineApiError)) return undefined;
  if (err.code === "permission_denied") return "operator";
  if (err.code === "unimplemented" || err.code === "404") return "server";
  return undefined;
}

export class OpsReports {
  private post: OpsPoster | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private first: ReturnType<typeof setTimeout> | undefined;
  private busy = false;
  private pausedUntil = 0;
  private lastLog = "";
  private readonly sending = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly deps: OpsReportsDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Wired once the machine is registered with the chat server (undefined: offline). */
  setPoster(post: OpsPoster | undefined): void {
    this.post = post;
  }

  start(tickMs = OPS_TICK_MS, firstMs = FIRST_TICK_MS): void {
    this.first = setTimeout(() => void this.tick(), firstMs);
    this.first.unref?.();
    this.timer = setInterval(() => void this.tick(), tickMs);
    this.timer.unref?.();
  }

  stop(): void {
    clearTimeout(this.first);
    clearInterval(this.timer);
  }

  private state(): OpsReportsState {
    return this.deps.config.get().opsReports ?? {};
  }

  private save(change: (s: OpsReportsState) => void): void {
    this.deps.config.update((c) => {
      const s = { ...c.opsReports };
      change(s);
      c.opsReports = s;
    });
  }

  /** What the "Hiệu quả" page shows. */
  settings(): { enabled: boolean; chosen: boolean; refused: boolean; lastSentAt: number } {
    const s = this.state();
    return { enabled: s.enabled !== false, chosen: s.enabled === true, refused: s.refusedAt !== undefined, lastSentAt: s.lastSentAt ?? 0 };
  }

  /** Switched on (this machine is then the chosen one) or off from a device. */
  setEnabled(on: boolean): void {
    this.save((s) => {
      s.enabled = on;
      // Switched on again: the server is asked again at once.
      if (on) delete s.refusedAt;
    });
    if (on) this.pausedUntil = 0;
  }

  private ready(): OpsPoster | undefined {
    const s = this.state();
    if (s.enabled === false || this.now() < this.pausedUntil) return undefined;
    if (s.refusedAt !== undefined && this.now() < s.refusedAt + OPS_REFUSED_BACKOFF_MS) return undefined;
    return this.post;
  }

  private note(line: string): void {
    if (line !== this.lastLog) this.deps.log(line);
    this.lastLog = line;
  }

  /** Sends one report; true when it was handled (posted, or the server will not post it). Never throws. */
  private async send(post: OpsPoster, kind: OpsReportKind, text: string, key: string): Promise<boolean> {
    const chosen = this.state().enabled === true;
    try {
      const posted = await post({ kind, text, key, chosen: kind !== "quota" && chosen });
      this.save((s) => {
        delete s.refusedAt;
        if (posted) s.lastSentAt = this.now();
      });
      if (posted) this.note(`ops report: ${kind} sent to the operators' group`);
      return true;
    } catch (err) {
      const why = refusal(err);
      if (why === "operator") {
        this.save((s) => (s.refusedAt = this.now()));
        this.note("ops report: the chat server does not take this machine's reports (not an operator); asking again in 6 hours");
      } else if (why === "server") {
        this.pausedUntil = this.now() + OPS_REFUSED_BACKOFF_MS;
        this.note("ops report: the chat server does not take reports yet; asking again in 6 hours");
      } else {
        this.pausedUntil = this.now() + OPS_RETRY_MS;
        this.note(`ops report: ${kind} not sent (${(err as Error).message}); trying again in 30 minutes`);
      }
      return false;
    }
  }

  /** Sends the digests that are due. One round at a time; never throws. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.digests();
    } catch (err) {
      this.note(`ops report: digest not written (${(err as Error).message})`);
    } finally {
      this.busy = false;
    }
  }

  private async digests(): Promise<void> {
    const now = this.now();
    const date = new Date(now);
    if (date.getHours() < DIGEST_HOUR || !this.ready()) return;
    const today = localDay(now);
    const s = this.state();
    if (s.lastDaily !== today) {
      const r = await this.fresh({ from: today, to: today });
      if (r) {
        const yesterday = dayFrom(now, -1);
        const before = await this.deps.report({ from: yesterday, to: yesterday });
        const post = this.ready();
        if (post && (await this.send(post, "daily", dailyText(today, digestNumbers(r), digestNumbers(before)), today))) {
          this.save((st) => (st.lastDaily = today));
        }
      }
    }
    if (date.getDay() !== 0) return;
    const monday = dayFrom(now, -6);
    if (this.state().lastWeekly === monday) return;
    const week = await this.fresh({ from: monday, to: today });
    if (!week) {
      // A week without a session by Sunday evening: no digest.
      this.save((st) => (st.lastWeekly = monday));
      return;
    }
    const before = await this.deps.report({ from: dayFrom(now, -13), to: dayFrom(now, -7) });
    // Eight weeks for the work per plan usage, the fixes and the rules' checks.
    const long = await this.deps.report({ from: dayFrom(now, -55), to: today });
    const end = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
    const post = this.ready();
    if (post && (await this.send(post, "weekly", weeklyText(monday, today, digestNumbers(week), digestNumbers(before), weeklyReview(long, end)), monday))) {
      this.save((st) => (st.lastWeekly = monday));
    }
  }

  /** The report of `q` after a scan; undefined when it has no AI call. */
  private async fresh(q: ReportQuery): Promise<UsageReportData | undefined> {
    await this.deps.refresh();
    const r = await this.deps.report(q);
    return r.days.length > 0 ? r : undefined;
  }

  /**
   * Checks a plan usage reading against both thresholds and sends the
   * warnings due. Never throws (sent in the background).
   */
  quotaRead(reading: QuotaReading): void {
    const post = this.ready();
    if (!post) return;
    const now = this.now();
    const due: { key: string; resetsAt: number; text: string }[] = [];
    const week = reading.usage.sevenDay;
    if (week && week.resetsAt > now && week.utilization >= WEEK_QUOTA_WARN) {
      due.push({
        key: `${reading.accountKey}:7d:${minuteSeconds(week.resetsAt)}`,
        resetsAt: week.resetsAt,
        text: weekQuotaText(reading.accountName, reading.accountEmail, week.utilization, week.resetsAt),
      });
    }
    // Ahead of an even pace before 80%: warned early, once per window.
    const ahead = week && week.utilization < WEEK_QUOTA_WARN ? weekAhead(week.utilization, week.resetsAt, now) : null;
    if (week && ahead) {
      due.push({
        key: `${reading.accountKey}:7dpace:${minuteSeconds(week.resetsAt)}`,
        resetsAt: week.resetsAt,
        text: weekPaceText(reading.accountName, reading.accountEmail, week.utilization, ahead.even, ahead.fillsAt, week.resetsAt),
      });
    }
    const five = reading.usage.fiveHour;
    if (five && five.resetsAt > now) {
      const points = [...this.deps.quotaPoints(), { profile: reading.profile, at: now, via: "user" as const, fiveHour: five }];
      const fills = fillsAt(points, reading.profile, five.resetsAt, now);
      if (fills !== null) {
        due.push({
          key: `${reading.accountKey}:5h:${minuteSeconds(five.resetsAt)}`,
          resetsAt: five.resetsAt,
          text: fiveHourQuotaText(reading.accountName, reading.accountEmail, five.utilization, fills, five.resetsAt),
        });
      }
    }
    const sent = this.state().quotaSent ?? {};
    for (const d of due) {
      if (sent[d.key] !== undefined || this.sending.has(d.key)) continue;
      this.sending.add(d.key);
      void this.send(post, "quota", d.text, d.key)
        .then((handled) => {
          if (!handled) return;
          this.save((s) => {
            const kept = Object.fromEntries(Object.entries(s.quotaSent ?? {}).filter(([, resets]) => resets > this.now()));
            s.quotaSent = { ...kept, [d.key]: d.resetsAt };
          });
        })
        .catch((err: unknown) => this.note(`ops report: warning not kept (${(err as Error).message})`))
        .finally(() => this.sending.delete(d.key));
    }
  }
}
