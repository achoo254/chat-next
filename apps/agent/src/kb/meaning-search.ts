// Search by meaning of the Knowledge Base (ADR 0035): the chat server holds
// no AI key, so while this machine keeps an Advisor key it holds a long poll
// (WaitForKbWork) that says only that a search of the owner waits. It then
// takes the search with the owner's Chat sign-in (kb:read): the query and
// the owner's documents AI may read (title and their first lines). Jev, with
// the owner's own TypeSafe key, picks up to 3 documents, the server sends
// their passages, Jev scores each, and the passages that answer go back.
// Documents hidden from AI never reach this machine: the server reads each
// step through its hidden from AI rule, right before it answers.
//
// Everything slow (the token, the key) happens before the claim, and
// nothing waits between a read and Jev: a document hidden meanwhile must
// not go out. A claim older than its valid_for_ms is read again first. A
// text that looks like it holds a secret is not sent to Jev.
import { secretShapeIn } from "@achoo254/chat-remote-protocol";
import { JEV_MODEL, JEV_URL } from "../advisor/jev-client.ts";
import { CHAT_SERVER, MachineApiError } from "../machine-api.ts";

const BASE = "/machine-api/app.v1.MachineAgentService/";
/** The server holds the poll 25 s; this leaves room for the network. */
export const POLL_TIMEOUT_MS = 35_000;
/** After a failed poll (offline, a server restart). */
export const RETRY_MS = 5_000;
/** While there is no key, the server has no knowledge base, or the switch is off. */
export const IDLE_MS = 60_000;
/** After the server says it has no knowledge base. */
export const NO_KB_BACKOFF_MS = 6 * 60 * 60_000;
/** One question to Jev never takes longer. */
export const JEV_STEP_MS = 2_500;
/** Kept for the last call back to the server. */
const LAST_CALL_MS = 300;
/** A passage scored at least this fraction of the top level answers the query. */
const MIN_RELEVANCE = 0.5;

const LEVELS = [
  "no: the passage is about something else",
  "related: same topic, but it does not answer the query",
  "partly: it answers part of the query",
  "fully: it answers the query",
];

type Candidate = { ref?: string; title?: string; summary?: string };
type Passage = { ref?: string; title?: string; heading?: string; text?: string };
type Claim = { workId?: string; query?: string; documents?: Candidate[]; msLeft?: number; validForMs?: number };
type Answers = Record<string, { choice?: string; probabilities?: Record<string, number>; score?: number }>;

export type KbMeaningDeps = {
  /** Whether an Advisor key is set (no key: nothing is asked of the server). */
  keySet: () => boolean;
  key: () => Promise<string | undefined>;
  /** The owner switched search by meaning off on this machine. */
  enabled: () => boolean;
  /** The machine secret. */
  secret: () => string;
  /** An access token of Chat (tunelo-agent, kb:read). */
  token: () => Promise<string>;
  log: (line: string) => void;
  fetch?: typeof fetch;
  jevUrl?: string;
  now?: () => number;
};

async function post<T>(deps: KbMeaningDeps, method: string, body: unknown, headers: Record<string, string>, timeoutMs: number): Promise<T> {
  const res = await (deps.fetch ?? fetch)(new URL(BASE + method, CHAT_SERVER), {
    method: "POST",
    headers: { "content-type": "application/json", "connect-protocol-version": "1", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs))),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    const parsed: unknown = text ? JSON.parse(text) : {};
    if (typeof parsed === "object" && parsed !== null) json = parsed as Record<string, unknown>;
  } catch {
    // A proxy's HTML error page: keep the HTTP status.
  }
  if (!res.ok) throw new MachineApiError(String(json.code ?? res.status), String(json.message ?? res.statusText));
  return json as T;
}

async function askJev(deps: KbMeaningDeps, key: string, state: unknown, questions: unknown, timeoutMs: number): Promise<Answers> {
  const res = await (deps.fetch ?? fetch)(deps.jevUrl ?? JEV_URL, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: JEV_MODEL, state, questions }),
    signal: AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs))),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    // Never the key, never what the service said.
    throw new Error(`Jev answered ${res.status}`);
  }
  const body = (await res.json()) as { answers?: Answers };
  return body.answers ?? {};
}

const clean = (...texts: (string | undefined)[]): boolean => texts.every((t) => secretShapeIn(t ?? "") === undefined);

/** One search: claim, two questions to Jev, the result. Never throws. */
export async function runOneSearch(deps: KbMeaningDeps): Promise<void> {
  const now = deps.now ?? (() => performance.now());
  let token: string;
  let key: string | undefined;
  try {
    token = await deps.token();
    key = await deps.key();
  } catch (err) {
    deps.log(`kb search: the sign-in or the Advisor key could not be read (${(err as Error).message})`);
    return;
  }
  const auth = { authorization: `Bearer ${deps.secret()}`, "x-account-token": token };
  let claimedAt = now();
  let claim: Claim;
  try {
    claim = await post<Claim>(deps, "ClaimKbSearch", {}, auth, 5_000);
  } catch (err) {
    deps.log(`kb search: the search could not be taken (${(err as Error).message})`);
    return;
  }
  const workId = claim.workId;
  if (!workId) return;
  const deadline = claimedAt + (claim.msLeft ?? 0);
  const left = () => deadline - now() - LAST_CALL_MS;
  try {
    if (!key) throw new Error("no Advisor key");
    const query = claim.query ?? "";
    if (!clean(query)) throw new Error("the query looks like it holds a secret");
    if (now() - claimedAt > (claim.validForMs ?? 0)) {
      claimedAt = now();
      claim = await post<Claim>(deps, "ClaimKbSearch", { workId }, auth, left());
    }
    const docs = (claim.documents ?? []).filter((d) => d.ref && clean(d.title, d.summary));
    let hits: { ref: string; relevance: number }[] = [];
    if (docs.length > 0) {
      const first = await askJev(
        deps,
        key,
        { documents: Object.fromEntries(docs.map((d) => [d.ref, { title: d.title ?? "", start: d.summary ?? "" }])) },
        {
          document: {
            type: "choice",
            instructions: `Which document of \`documents\` (each with its title and its first lines) most likely answers the search "${query}"?`,
            criteria: Object.fromEntries(docs.map((d) => [d.ref, null])),
          },
        },
        Math.min(JEV_STEP_MS, left()),
      );
      const refs = Object.entries(first.document?.probabilities ?? {})
        .filter(([ref, p]) => typeof p === "number" && docs.some((d) => d.ref === ref))
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([ref]) => ref);
      const got = await post<{ passages?: Passage[] }>(deps, "GetKbSearchPassages", { workId, refs }, auth, left());
      const kept = (got.passages ?? []).filter((p) => p.ref && clean(p.title, p.heading, p.text));
      if (kept.length > 0) {
        const second = await askJev(
          deps,
          key,
          { query, passages: Object.fromEntries(kept.map((p) => [p.ref, { document: p.title ?? "", heading: p.heading ?? "", text: p.text ?? "" }])) },
          Object.fromEntries(
            kept.map((p) => [p.ref, { type: "score", instructions: `How well does passages.${p.ref} answer the search \`query\`?`, criteria: LEVELS }]),
          ),
          Math.min(JEV_STEP_MS, left()),
        );
        hits = kept.flatMap((p) => {
          const score = second[p.ref ?? ""]?.score;
          const relevance = typeof score === "number" ? score / (LEVELS.length - 1) : 0;
          return relevance >= MIN_RELEVANCE ? [{ ref: p.ref ?? "", relevance: Math.min(1, relevance) }] : [];
        });
      }
    }
    await post(deps, "PutKbSearchResult", { workId, hits }, auth, Math.max(left() + LAST_CALL_MS, 1));
  } catch (err) {
    deps.log(`kb search: failed (${(err as Error).message})`);
    await post(deps, "PutKbSearchResult", { workId, failed: true }, auth, 1_000).catch(() => undefined);
  }
}

/** Polls for searches until the returned stop is called. */
export function startKbMeaningSearch(deps: KbMeaningDeps): () => void {
  const stopper = new AbortController();
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      t.unref?.();
      stopper.signal.addEventListener("abort", () => {
        clearTimeout(t);
        resolve();
      });
    });
  let lastLine = "";
  const log = (line: string) => {
    if (line !== lastLine) deps.log(line);
    lastLine = line;
  };
  // A machine still starting (no key store yet) is not ready: asked again later, never a crash.
  const ready = (): boolean => {
    try {
      return deps.keySet() && deps.enabled();
    } catch {
      return false;
    }
  };
  const loop = async (): Promise<void> => {
    while (!stopper.signal.aborted) {
      if (!ready()) {
        await sleep(IDLE_MS);
        continue;
      }
      try {
        const r = await post<{ kbSearch?: boolean }>(deps, "WaitForKbWork", {}, { authorization: `Bearer ${deps.secret()}` }, POLL_TIMEOUT_MS);
        lastLine = "";
        if (r.kbSearch === true && !stopper.signal.aborted) await runOneSearch({ ...deps, log });
      } catch (err) {
        const code = err instanceof MachineApiError ? err.code : "";
        if (code === "failed_precondition") {
          log("kb search: the chat server has no Knowledge Base; asking again in 6 hours");
          await sleep(NO_KB_BACKOFF_MS);
        } else if (code === "permission_denied") {
          // A removed machine: the heartbeat stops the machine.
          await sleep(IDLE_MS);
        } else {
          log(`kb search: waiting for searches failed (${(err as Error).message})`);
          await sleep(RETRY_MS);
        }
      }
    }
  };
  void loop().catch((err: unknown) => deps.log(`kb search: stopped (${(err as Error).message})`));
  return () => stopper.abort();
}
