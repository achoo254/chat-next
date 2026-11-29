// Levels the alerts of the operators' group (owner, 29/11/2026): the server
// holds no TypeSafe key, so a new alert that is not critical waits about
// 30 s for a machine of the operator. While this machine keeps an Advisor
// key, it asks the server for the waiting alerts every few seconds, has
// Jev (TypeSafe, with that key) pick urgent, watch or minor for each, and
// sends the pick and its probability back; the server keeps its own rule
// (a critical label stays urgent, an unsure pick is watch) and posts the
// alert by its label when no level arrives in time.
//
// Only the alert's name, severity label, summary, host, app and count go
// out, through the same guard as Advisor's questions: an alert that looks
// like it holds a secret or a sensitive path is not sent (the label then
// decides). Without a key nothing is asked of the server at all.
import { outboundBody } from "../advisor/advisor-outbound.ts";
import { type JevClientOptions, weigh } from "../advisor/jev-client.ts";
import { type AlertLevel, type AlertToTriage, MachineApiError } from "../machine-api.ts";

/** How often a machine with a key asks for waiting alerts. */
export const TRIAGE_POLL_MS = 5_000;
/** After the server refuses the machine (not an operator, an older server): asked again this much later. */
export const TRIAGE_REFUSED_BACKOFF_MS = 6 * 60 * 60_000;
/** One alert is never weighed longer than this: the server waits about 30 s in all. */
export const TRIAGE_JEV_TIMEOUT_MS = 6_000;

const LEVELS: readonly AlertLevel[] = ["urgent", "watch", "minor"];

const QUESTION =
  "A monitoring alert fired on the personal servers of a solo developer who runs a few small web apps (context: name, severity label, summary, host, app, how many alerts in the group). " +
  "How much does it need him right now? He reads urgent alerts at once, even at night; watch alerts silently when he next looks; minor alerts once an hour in a digest.";

const OPTIONS = [
  "urgent: users are affected now or soon: an app or the server is down, data may be lost, a disk or memory is about to run out, a backup or certificate is failing",
  "watch: something degraded that may get worse and should be looked at today, but users are not hurt yet",
  "minor: noise or a self-healing blip: a short spike, a slow request, a check that flaps, nothing to do now",
] as const;

/** Jev's level of one alert and its probability, or undefined when it cannot be weighed. Never throws. */
export async function levelAlert(
  alert: AlertToTriage,
  key: string,
  isSensitive: (path: string) => boolean,
  signal: AbortSignal,
  opts: JevClientOptions = {},
): Promise<{ level: AlertLevel; probability: number } | undefined> {
  const { name, severity, summary, host, app, count } = alert;
  const out = outboundBody(
    { kind: "decision", question: QUESTION, options: [...OPTIONS], context: JSON.stringify({ name, severity, summary, host, app, count }) },
    isSensitive,
  );
  if (!out.ok) return undefined;
  try {
    const answer = await weigh(out.body, key, signal, { timeoutMs: TRIAGE_JEV_TIMEOUT_MS, ...opts });
    const level = LEVELS[answer.choice];
    if (!level) return undefined;
    return { level, probability: answer.probabilities[answer.choice] ?? 0 };
  } catch {
    return undefined;
  }
}

export type AlertTriageDeps = {
  /** Whether the machine keeps an Advisor key now (cheap: no key is opened). */
  keySet: () => boolean;
  /** The key, opened only when there is an alert to weigh. */
  key: () => Promise<string | undefined>;
  isSensitive: (path: string) => boolean;
  list: () => Promise<AlertToTriage[]>;
  submit: (body: { id: number; level: AlertLevel; probability: number }) => Promise<boolean>;
  log: (line: string) => void;
  /** Jev's client options (tests). */
  jev?: JevClientOptions;
  now?: () => number;
};

/** The server says this machine may not level alerts, or does not know the call: stop asking for a while. */
function refused(err: unknown): boolean {
  return err instanceof MachineApiError && (err.code === "permission_denied" || err.code === "unimplemented" || err.code === "404");
}

/**
 * One round: no key, no call; otherwise list the waiting alerts and send a
 * level for each one Jev could weigh. Returns whether the server refused
 * the machine. Never throws.
 */
export async function triageRound(deps: AlertTriageDeps, signal: AbortSignal): Promise<{ refused: boolean }> {
  if (!deps.keySet()) return { refused: false };
  let alerts: AlertToTriage[];
  try {
    alerts = await deps.list();
  } catch (err) {
    if (refused(err)) return { refused: true };
    deps.log(`alert triage: the waiting alerts could not be read (${(err as Error).message})`);
    return { refused: false };
  }
  if (alerts.length === 0) return { refused: false };
  let key: string | undefined;
  try {
    key = await deps.key();
  } catch {
    deps.log("alert triage: the Advisor key could not be opened");
    return { refused: false };
  }
  if (!key) return { refused: false };
  for (const alert of alerts) {
    if (signal.aborted) break;
    const pick = await levelAlert(alert, key, deps.isSensitive, signal, deps.jev);
    if (!pick) continue;
    try {
      await deps.submit({ id: alert.id, ...pick });
    } catch (err) {
      if (refused(err)) return { refused: true };
      deps.log(`alert triage: the level was not sent (${(err as Error).message})`);
    }
  }
  return { refused: false };
}

/** Runs a round every TRIAGE_POLL_MS (one at a time); the result stops it. */
export function startAlertTriage(deps: AlertTriageDeps, pollMs = TRIAGE_POLL_MS): () => void {
  const now = deps.now ?? Date.now;
  const stopper = new AbortController();
  let busy = false;
  let pausedUntil = 0;
  // A failure that repeats every round (the server offline) is logged once.
  let lastLine = "";
  const quiet: AlertTriageDeps = {
    ...deps,
    log: (line) => {
      if (line !== lastLine) deps.log(line);
      lastLine = line;
    },
  };
  const tick = async (): Promise<void> => {
    if (busy || stopper.signal.aborted || now() < pausedUntil) return;
    busy = true;
    try {
      const r = await triageRound(quiet, stopper.signal);
      if (r.refused) {
        pausedUntil = now() + TRIAGE_REFUSED_BACKOFF_MS;
        deps.log("alert triage: the chat server does not ask this machine to level alerts; asking again in 6 hours");
      }
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick(), pollMs);
  timer.unref?.();
  return () => {
    stopper.abort();
    clearInterval(timer);
  };
}
