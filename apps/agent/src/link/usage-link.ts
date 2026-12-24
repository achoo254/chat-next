// The usage requests of a device over the sealed link: the report of a range
// of days, the rules' switches and the digests into the operators' group
// (usage/ops-reports.ts), deleting the ledger; and the hint frame sent
// unasked while a session runs. Only numbers, rule codes, session ids,
// repository keys and days go out (see usage/report.ts).
import type { MessageInitShape } from "@bufbuild/protobuf";
import { type Frame, type FrameSchema, UsageRule } from "@achoo254/chat-proto/remote/remote";
import type { ConfigStore } from "../config.ts";
import type { AuditLog } from "../safety/audit-log.ts";
import type { Catalogs } from "../usage/costs.ts";
import type { Ledger, QuotaWindow } from "../usage/ledger.ts";
import type { OpsReports } from "../usage/ops-reports.ts";
import type { UsageHint } from "../usage/notify.ts";
import { OutcomeReader, outcomeKey } from "../usage/outcomes.ts";
import type { WorkReader } from "../usage/work.ts";
import { type ReportQuery, type UsageReportData, rangeOf, usageReport } from "../usage/report.ts";
import { RULE_CODES, type RuleCode, type RuleSwitches, USAGE_RULES, ruleSwitches } from "../usage/rules.ts";

/** What the machine offers the link for usage. */
export type UsageApi = {
  /** `freshCi`: waits for GitHub's current answer about each repository's CI instead of using the last one. */
  report(q: ReportQuery, opts?: { freshCi?: boolean }): Promise<UsageReportData>;
  rules(): RuleSwitches;
  setRules(changes: Partial<RuleSwitches>, device: string): RuleSwitches;
  /** The digests into the operators' group; undefined where the machine sends none. */
  opsDigest?(): OpsDigestSettings | undefined;
  setOpsDigest?(on: boolean, device: string): OpsDigestSettings | undefined;
  deleteLedger(device: string): Promise<void>;
};

export type OpsDigestSettings = ReturnType<OpsReports["settings"]>;

/**
 * The machine's usage for the link: reports from `ledger`, the switches kept
 * in the config (each change written to the consent log), and deleting the
 * ledger through `deleteLedger` (which stops a scan under way).
 */
export function usageApiOf(o: {
  ledger: Ledger;
  config: ConfigStore;
  audit: AuditLog;
  deleteLedger: () => Promise<void>;
  now?: () => number;
  /** Sessions the report leaves out (lowercased ids): Advisor's own, hidden from the user's statistics. */
  hiddenSessions?: () => ReadonlySet<string>;
  /** The AIs' model catalogs, for costs and the rules. */
  catalogs?: Catalogs;
  /** Reads what the report's sessions left in git; absent: no outcomes. */
  outcomes?: OutcomeReader;
  /** Reads the work the sessions got done on each repository's main branch; absent: none. */
  work?: WorkReader;
  /** The reports into the operators' group; absent: none. */
  opsReports?: OpsReports;
}): UsageApi {
  const rules = () => ruleSwitches(o.config.get().usageRules);
  return {
    report: async (q, opts) => {
      const r = await usageReport(o.ledger, q, rules(), (o.now ?? Date.now)(), o.hiddenSessions?.(), o.catalogs);
      const [found, allWork] = await Promise.all([o.outcomes?.read(r.sessions), o.work?.read(r.spans, rangeOf(q).from, opts?.freshCi)]);
      const work = allWork?.filter((w) => w.day >= q.from && w.day <= q.to);
      return {
        ...r,
        sessions: found
          ? r.sessions.map((s) => {
              const outcome = found.get(outcomeKey(s));
              return outcome ? { ...s, outcome } : s;
            })
          : r.sessions,
        ...(work ? { work } : {}),
      };
    },
    rules,
    setRules: (changes, device) => {
      const detail = Object.entries(changes)
        .map(([code, on]) => `${code} ${on ? "on" : "off"}`)
        .join(", ");
      if (!detail) return rules();
      o.config.update((c) => {
        c.usageRules = { ...c.usageRules, ...changes };
      });
      o.audit.write({ device, action: "usage_rules", path: "", detail });
      return rules();
    },
    opsDigest: () => o.opsReports?.settings(),
    setOpsDigest: (on, device) => {
      const ops = o.opsReports;
      if (!ops) return undefined;
      ops.setEnabled(on);
      o.audit.write({ device, action: "usage_ops_digest", path: "", detail: on ? "on" : "off" });
      return ops.settings();
    },
    deleteLedger: async (device) => {
      await o.deleteLedger();
      o.audit.write({ device, action: "usage_delete", path: "", detail: "" });
    },
  };
}

export type UsageFrame = Extract<Frame["body"], { case: "usageReportRequest" | "usageSettingsGet" | "usageSettingsSet" | "usageDelete" }>;
type Body = NonNullable<MessageInitShape<typeof FrameSchema>["body"]>;

const RULE_WIRE: Record<RuleCode, UsageRule> = {
  context: UsageRule.CONTEXT,
  turns: UsageRule.TURNS,
  mechanical: UsageRule.MECHANICAL,
  subagents: UsageRule.SUBAGENTS,
  cacheMiss: UsageRule.CACHE_MISS,
  subagentModel: UsageRule.SUBAGENT_MODEL,
  bigRead: UsageRule.BIG_READ,
};

/** The rule code of a wire rule; undefined for one this machine does not know. */
export function ruleCodeOf(rule: UsageRule): RuleCode | undefined {
  return RULE_CODES.find((c) => RULE_WIRE[c] === rule);
}

const window = (w?: QuotaWindow) =>
  w ? { utilization: Math.max(0, Math.min(100, Math.round(w.utilization))), resetsAt: BigInt(Math.max(0, Math.round(w.resetsAt))) } : undefined;

const big = (n: number) => BigInt(Math.max(0, Math.round(n)));

export function usageSuggestionBody(s: Omit<UsageHint, "provider"> & { notifiedAt: number }) {
  return {
    rule: RULE_WIRE[s.rule],
    sessionId: s.sessionId,
    repoKey: s.repoKey,
    turn: s.turn,
    at: big(s.at),
    value: big(s.value),
    experimental: s.experimental,
    notifiedAt: big(s.notifiedAt),
    excessUsd: s.excessUsd,
  };
}

export function usageReportBody(r: UsageReportData) {
  return {
    from: r.from,
    to: r.to,
    utcOffsetMinutes: r.utcOffsetMinutes,
    lastScanAt: big(r.lastScanAt),
    shape: {
      usageRatio: r.flags.usageRatio,
      lowUsageRatio: r.flags.lowUsageRatio,
      driftRatio: r.flags.driftRatio,
      drift: r.flags.drift,
      unknownTypes: r.flags.unknownTypes.length,
    },
    days: r.days.map((d) => ({
      repoKey: d.repoKey,
      day: d.day,
      inputTokens: big(d.input),
      cacheReadTokens: big(d.cacheRead),
      cacheWriteTokens: big(d.cacheWrite),
      outputTokens: big(d.output),
      mainTurns: d.mainTurns,
      subagentTurns: d.subagentTurns,
      sessions: d.sessions,
      appTurns: d.appTurns,
      meanContext: big(d.meanContext),
      medianContext: big(d.medianContext),
      p90Context: big(d.p90Context),
    })),
    modelDays: r.modelDays.map((m) => ({
      repoKey: m.repoKey,
      day: m.day,
      model: m.model,
      inputTokens: big(m.input),
      cacheReadTokens: big(m.cacheRead),
      cacheWriteTokens: big(m.cacheWrite),
      outputTokens: big(m.output),
      mainTurns: m.mainTurns,
      subagentTurns: m.subagentTurns,
      costUsd: m.costUsd,
      priced: m.priced,
    })),
    sessions: r.sessions.map((s) => ({
      provider: s.provider,
      sessionId: s.sessionId,
      repoKey: s.repoKey,
      firstAt: big(s.firstAt),
      lastAt: big(s.lastAt),
      mainTurns: s.mainTurns,
      subagentTurns: s.subagentTurns,
      peakContext: big(s.peakContext),
      model: s.model,
      costUsd: s.costUsd,
      unpricedTurns: s.unpricedTurns,
      app: s.app,
      outcomeKnown: s.outcome !== undefined,
      commits: s.outcome?.commits ?? 0,
      filesChanged: s.outcome?.filesChanged ?? 0,
    })),
    suggestions: r.suggestions.map(usageSuggestionBody),
    work: (r.work ?? []).map((w) => ({ repoKey: w.repoKey, day: w.day, aiCommits: w.aiCommits, useful: w.useful, reverted: w.reverted, reworked: w.reworked, ciChecked: w.ciChecked })),
    workRead: r.work !== undefined,
    quota: r.quota.map((q) => {
      const fiveHour = window(q.fiveHour);
      const sevenDay = window(q.sevenDay);
      return { profileId: q.profile, at: big(q.at), scheduled: q.via === "scheduled", ...(fiveHour ? { fiveHour } : {}), ...(sevenDay ? { sevenDay } : {}) };
    }),
  };
}

export function usageSettingsBody(on: RuleSwitches, ops?: OpsDigestSettings) {
  return {
    rules: RULE_CODES.map((c) => ({ rule: RULE_WIRE[c], enabled: on[c], experimental: USAGE_RULES[c].experimental })),
    ...(ops ? { opsDigest: { enabled: ops.enabled, chosen: ops.chosen, refused: ops.refused, lastSentAt: big(ops.lastSentAt) } } : {}),
  };
}

/** Answers one usage request; errors go back to the caller (they become an Error frame). */
export async function handleUsage(api: UsageApi, id: string, b: UsageFrame, send: (id: string, body: Body) => void, device: string): Promise<void> {
  switch (b.case) {
    case "usageReportRequest": {
      const v = b.value;
      const report = await api.report({ from: v.from, to: v.to, ...(v.repoKey ? { repoKey: v.repoKey } : {}) });
      return send(id, { case: "usageReport", value: usageReportBody(report) });
    }
    case "usageSettingsGet":
      return send(id, { case: "usageSettings", value: usageSettingsBody(api.rules(), api.opsDigest?.()) });
    case "usageSettingsSet": {
      // Rules this machine does not know (a newer device) are left out.
      const changes: Partial<RuleSwitches> = {};
      for (const r of b.value.rules) {
        const code = ruleCodeOf(r.rule);
        if (code) changes[code] = r.enabled;
      }
      const rules = api.setRules(changes, device);
      const v = b.value.opsDigest;
      const ops = v === undefined ? api.opsDigest?.() : api.setOpsDigest?.(v, device);
      return send(id, { case: "usageSettings", value: usageSettingsBody(rules, ops) });
    }
    case "usageDelete":
      await api.deleteLedger(device);
      return send(id, { case: "ack", value: {} });
  }
}
