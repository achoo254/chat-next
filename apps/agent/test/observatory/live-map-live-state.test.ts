// The Live Map's view of a session as a whole, from its events only: the
// core's state through a turn (thinking, a permission asked and decided, a
// compaction, the turn's end or failure, the session's end), the tool calls
// running by station (a denied one never runs, a turn's end stops them all),
// tokens per second and the context's fill of the main thread; and the
// context window of a model: unknown models get none, `[1m]` and a context
// past the standard window get the long one, the rest the standard one,
// marked assumed.
import { describe, expect, it } from "vitest";
import { type LiveInput, liveStateOf } from "../../src/observatory/hub/live-state.ts";
import { LONG_WINDOW, STANDARD_WINDOW, contextWindowOf } from "../../src/observatory/live-map/model-window.ts";
import type { TimelineEntry } from "../../src/observatory/store/timeline-reads.ts";
import { timelineEntryOfWrite } from "../../src/observatory/store/timeline-reads.ts";
import type { WriteOp } from "../../src/observatory/store/write-ops.ts";
import type { SessionEventKind } from "../../src/observatory/store/observatory-rows.ts";

const T = 1_790_000_000_000;
const S = "s";

function entry(op: WriteOp): TimelineEntry {
  const e = timelineEntryOfWrite(op);
  if (!e) throw new Error(`no entry for ${op.kind}`);
  return e;
}

const prompt = (at: number): TimelineEntry => entry({ kind: "prompt", row: { promptId: `p${at}`, sessionId: S, at } });
const tool = (id: string, at: number, station: string, success?: boolean): TimelineEntry =>
  entry({ kind: "toolCall", row: { toolUseId: id, sessionId: S, at, toolName: "Bash", station, stationFlags: 0, ...(success === undefined ? {} : { success }) } });
const event = (kind: SessionEventKind, at: number, extra: { label?: string; toolUseId?: string } = {}): TimelineEntry =>
  entry({ kind: "sessionEvent", row: { dedupeKey: `${kind}:${at}`, sessionId: S, at, kind, ...extra } });
const api = (at: number, row: Partial<{ model: string; agentId: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; durationMs: number; ttftMs: number; querySource: string }>): TimelineEntry =>
  entry({ kind: "apiRequest", row: { dedupeKey: `r${at}`, sessionId: S, at, ...row } });

function live(entries: TimelineEntry[], extra: Partial<LiveInput> = {}) {
  return liveStateOf({ entries, endedAt: null, mainModel: null, openBottlenecks: 0, largestContext: 0, ...extra });
}

describe("the core's state", () => {
  it("is idle with no event, thinking in a turn, waiting for permission until decided, waiting for the user after the turn", () => {
    expect(live([]).core).toBe("idle");
    expect(live([prompt(T)]).core).toBe("thinking");
    expect(live([prompt(T), event("permission_request", T + 1)]).core).toBe("waiting_permission");
    expect(live([prompt(T), event("permission_request", T + 1), event("permission_decision", T + 2)]).core).toBe("thinking");
    expect(live([prompt(T), tool("t1", T + 1, "FILES", true), event("stop", T + 2)]).core).toBe("waiting_user");
    expect(live([prompt(T), event("stop_failure", T + 2)]).core).toBe("failed");
    // A notification is a signal too.
    expect(live([prompt(T), event("notification", T + 1, { label: "permission_prompt" })]).core).toBe("waiting_permission");
    expect(live([prompt(T), event("notification", T + 1, { label: "idle_prompt" })]).core).toBe("waiting_user");
  });

  it("keeps thinking after the main turn stops while a subagent has started and not stopped, and waits for the user once it stopped", () => {
    const sub = (id: string, at: number, endedAt?: number): TimelineEntry =>
      entry({ kind: "subagent", row: { agentId: id, sessionId: S, startedAt: at, ...(endedAt === undefined ? {} : { endedAt }) } });
    expect(live([prompt(T), sub("a1", T + 1), event("stop", T + 2)]).core).toBe("thinking");
    expect(live([prompt(T), sub("a1", T + 1, T + 5), event("stop", T + 2)]).core).toBe("waiting_user");
    // The session's end still wins.
    expect(live([prompt(T), sub("a1", T + 1), event("stop", T + 2)], { endedAt: T + 9 }).core).toBe("idle");
  });

  it("waits for the user through Claude Code's side features after a turn: the prompt it suggests, a helper that only stops", () => {
    const helper = entry({ kind: "subagent", row: { agentId: "helper", sessionId: S, startedAt: T + 4, endedAt: T + 4 } });
    const suggestion = api(T + 3, { model: "claude-opus-5-5", inputTokens: 500, outputTokens: 10, durationMs: 800, querySource: "prompt_suggestion" });
    const state = live([prompt(T), api(T + 1, { model: "claude-opus-5-5", inputTokens: 90_000, outputTokens: 400, durationMs: 4_000 }), event("stop", T + 2), suggestion, helper]);
    expect(state.core).toBe("waiting_user");
    // The main thread's numbers stay its own.
    expect(state.contextTokens).toBe(90_000);
    expect(live([prompt(T), event("stop", T + 2), api(T + 3, { querySource: "repl_main_thread" })]).core).toBe("thinking");
  });

  it("keeps thinking after the turn stops while a shell started in the background may still run, until a new turn or KillShell", () => {
    const shell = (id: string, at: number, flags = 64, name = "Bash"): TimelineEntry =>
      entry({ kind: "toolCall", row: { toolUseId: id, sessionId: S, at, toolName: name, station: "SANDBOX", stationFlags: flags, success: true } });
    expect(live([prompt(T), shell("b1", T + 1), event("stop", T + 2)]).core).toBe("thinking");
    // A shell not started in the background does not hold the core.
    expect(live([prompt(T), shell("b1", T + 1, 0), event("stop", T + 2)]).core).toBe("waiting_user");
    // The completion notice opens a new turn, which ends too.
    expect(live([prompt(T), shell("b1", T + 1), event("stop", T + 2), prompt(T + 3), event("stop", T + 4)]).core).toBe("waiting_user");
    expect(live([prompt(T), shell("b1", T + 1), shell("k1", T + 2, 0, "KillShell"), event("stop", T + 3)]).core).toBe("waiting_user");
    expect(live([prompt(T), shell("b1", T + 1), shell("k1", T + 2, 0, "TaskStop"), event("stop", T + 3)]).core).toBe("waiting_user");
    // The shell's end, a stop the agent paired, lets it go; another shell still holds the core.
    expect(live([prompt(T), shell("b1", T + 1), event("stop", T + 2), event("shell_finished", T + 3, { toolUseId: "b1", label: "stopped" })]).core).toBe("waiting_user");
    expect(live([prompt(T), shell("b1", T + 1), shell("b2", T + 1), event("stop", T + 2), event("shell_finished", T + 3, { toolUseId: "b1" })]).core).toBe("thinking");
    expect(live([prompt(T), shell("b1", T + 1), event("stop", T + 2)], { endedAt: T + 9 }).core).toBe("idle");
  });

  it("compacts and comes back to where it was; the session's end makes it idle", () => {
    expect(live([prompt(T), event("compact_start", T + 1)]).core).toBe("compacting");
    expect(live([prompt(T), event("compact_start", T + 1), event("compact_end", T + 2)]).core).toBe("thinking");
    expect(live([prompt(T), event("stop", T + 1), event("compact_start", T + 2), event("compact_end", T + 3)]).core).toBe("waiting_user");
    // An auto compaction while the person is away: its summary request is no work on a turn.
    const summary = api(T + 3, { model: "claude-opus-5-5", inputTokens: 400_000, outputTokens: 6_000, durationMs: 50_000, querySource: "compact" });
    expect(live([prompt(T), event("stop", T + 1), event("compact_start", T + 2), summary, event("compact_end", T + 4)]).core).toBe("waiting_user");
    expect(live([prompt(T), tool("t1", T + 1, "FILES")], { endedAt: T + 5 })).toMatchObject({ core: "idle", running: [] });
  });

  it("waits for the user once a tool call ends interrupted (Esc or Ctrl+C sends no Stop), not after a call that failed on its own", () => {
    const ended = (id: string, at: number, error: string): TimelineEntry =>
      entry({ kind: "toolCall", row: { toolUseId: id, sessionId: S, at, toolName: "Bash", station: "TESTING", stationFlags: 0, success: false, durationMs: 50, error } });
    expect(live([prompt(T), tool("t1", T + 1, "FILES"), ended("t2", T + 2, "interrupted")])).toMatchObject({ core: "waiting_user", running: [] });
    expect(live([prompt(T), tool("t1", T + 1, "FILES"), ended("t2", T + 2, "failed")])).toMatchObject({ core: "thinking", running: [{ station: "FILES", count: 1 }] });
    // The next prompt starts a turn again.
    expect(live([prompt(T), ended("t2", T + 2, "interrupted"), prompt(T + 9)]).core).toBe("thinking");
  });
});

describe("the running tool calls", () => {
  it("count the calls not ended since the turn began, by station, without the denied ones", () => {
    const entries = [prompt(T), tool("t1", T + 1, "FILES"), tool("t2", T + 2, "FILES"), tool("t3", T + 3, "TESTING"), tool("t4", T + 4, "GIT", true), tool("t5", T + 5, "MCP"), event("permission_denied", T + 6, { toolUseId: "t5" })];
    expect(live(entries).running).toEqual([
      { station: "FILES", count: 2 },
      { station: "TESTING", count: 1 },
    ]);
    expect(live([...entries, event("stop", T + 9)]).running).toEqual([]);
  });
});

describe("tokens and context", () => {
  it("take the main thread's newest API request: tokens per second after the first token, context against the model's window", () => {
    const entries = [
      prompt(T),
      api(T + 1, { model: "claude-sonnet-5-5", inputTokens: 10, cacheReadTokens: 49_990, outputTokens: 100, durationMs: 3_000, ttftMs: 1_000 }),
      // A subagent's request changes neither.
      api(T + 2, { model: "claude-haiku-4-5", agentId: "a1", inputTokens: 999_999, outputTokens: 5, durationMs: 10 }),
    ];
    const s = live(entries);
    expect(s.tokensPerSecond).toBe(50);
    expect(s.contextTokens).toBe(50_000);
    expect(s.contextWindow).toBe(STANDARD_WINDOW);
    expect(s.contextWindowAssumed).toBe(true);
    expect(s.contextPercent).toBe(25);
    expect(s.mainModel).toBe("claude-sonnet-5-5");
  });

  it("reads no speed from a request that streamed for a few milliseconds, and falls back on its whole duration when only the stretch after the first token is that short", () => {
    const speed = (row: Parameters<typeof api>[1]) => live([prompt(T), api(T + 1, { model: "claude-sonnet-5-5", outputTokens: 100, ...row })]).tokensPerSecond;
    expect(speed({ durationMs: 3, ttftMs: 0 })).toBeNull();
    // 100 tokens, 5 000 ms in all, the first token at 4 998 ms: the 2 ms after it are not a speed.
    expect(speed({ durationMs: 5_000, ttftMs: 4_998 })).toBe(20);
    expect(speed({ durationMs: 3_000, ttftMs: 1_000 })).toBe(50);
  });

  it("has no percent for a model it does not know, and the long window once the context passed the standard one", () => {
    expect(live([api(T, { model: "gpt-9", inputTokens: 100 })]).contextPercent).toBeNull();
    const long = live([api(T, { model: "claude-sonnet-5-5", inputTokens: 250_000 })]);
    expect([long.contextWindow, long.contextWindowAssumed, long.contextPercent]).toEqual([LONG_WINDOW, false, 25]);
    // The session's largest context, older than these events, counts as well.
    expect(live([api(T, { model: "claude-sonnet-5-5", inputTokens: 100_000 })], { largestContext: 300_000 }).contextPercent).toBe(10);
  });
});

describe("contextWindowOf", () => {
  it("knows Claude model ids by their family, and [1m]", () => {
    expect(contextWindowOf("claude-sonnet-5-5")).toEqual({ tokens: STANDARD_WINDOW, assumed: true });
    expect(contextWindowOf("claude-haiku-4-5-20251001")).toEqual({ tokens: STANDARD_WINDOW, assumed: true });
    expect(contextWindowOf("claude-opus-5-5[1m]")).toEqual({ tokens: LONG_WINDOW, assumed: false });
    expect(contextWindowOf("claude-sonnet-5-5", STANDARD_WINDOW + 1)).toEqual({ tokens: LONG_WINDOW, assumed: false });
    for (const unknown of ["", null, "sonnet", "gpt-5", "claude-opus-4-6-thinking", "claude-sonnet-x"]) expect(contextWindowOf(unknown)).toBeUndefined();
  });
});
