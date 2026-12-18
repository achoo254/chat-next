// A shell call Claude Code moved to the background (past its timeout, or started with `run_in_background`): its
// call returns while the shell still runs, so the record flags it `background`; Claude Code's notice that the shell
// ended comes as a prompt, which the machine turns into a `shell_finished` event of that call.
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ObservatoryIngest } from "../../src/observatory/ingest/observatory-ingest.ts";
import { StationFlag } from "../../src/observatory/live-map/station-map.ts";
import { type HookFilterContext, filterHookEvent } from "../../src/observatory/privacy/filter-hook-event.ts";
import type { FilteredRecord } from "../../src/observatory/privacy/filtered-record.ts";
import { ObservatoryStore } from "../../src/observatory/store/observatory-store.ts";
import type { WriteOp } from "../../src/observatory/store/write-ops.ts";
import { obsTempDir } from "./obs-temp-dirs.ts";
import { FAKE_CWD, FAKE_HOME, isFakeSensitive } from "./observatory-payloads.ts";

const ctx: HookFilterContext = { home: FAKE_HOME, isSensitive: isFakeSensitive, contentAllowed: false, stage: "hook" };
const DEPLOY = "tools/deploy-prod.sh chat-next 2>&1 | tail -3";

function filtered(event: string, payload: Record<string, unknown>, at = 1): FilteredRecord {
  const r = filterHookEvent(event, { session_id: "s1", cwd: FAKE_CWD, ...payload }, ctx, at);
  if (!r) throw new Error("dropped");
  return r;
}

const postDeploy = (response: Record<string, unknown>, at = 600_000): FilteredRecord =>
  filtered("PostToolUse", { prompt_id: "p1", tool_name: "Bash", tool_use_id: "toolu_1", tool_input: { command: DEPLOY, timeout: 600_000 }, tool_response: response, duration_ms: 600_000 }, at);

const notice = (summary: string, status = "completed"): string =>
  `<task-notification>\n<task-id>b4c0sgp9y</task-id>\n<tool-use-id>toolu_1</tool-use-id>\n<output-file>/tmp/x.output</output-file>\n<status>${status}</status>\n<summary>Background command "${DEPLOY.replace(">", "&gt;").replace("&", "&amp;")}" ${summary}</summary>\n</task-notification>`;

const promptOf = (prompt: string, at = 900_000): FilteredRecord => filtered("UserPromptSubmit", { prompt_id: "p2", prompt }, at);

describe("a shell call moved to the background", () => {
  it("is flagged background when its response names a background task, besides its release step", () => {
    const moved = postDeploy({ stdout: "waiting", stderr: "", interrupted: false, backgroundTaskId: "b4c0sgp9y", timedOutAfterMs: 600_000 });
    expect(moved.f).toMatchObject({ station: "GIT", station_flags: StationFlag.deploy | StationFlag.background });
    const done = postDeploy({ stdout: "deployed", stderr: "", interrupted: false });
    expect(done.f).toMatchObject({ station: "GIT", station_flags: StationFlag.deploy });
  });

  it("ends with the call, status and exit code Claude Code's notice names, and keeps no command text", () => {
    const ok = promptOf(notice("completed (exit code 0)"));
    expect(ok.f).toMatchObject({ task_tool_use_id: "toolu_1", task_status: "completed", task_exit_code: 0 });
    expect(JSON.stringify(ok.f)).not.toContain("deploy-prod");
    expect(promptOf(notice("completed (exit code 3: no such run)")).f).toMatchObject({ task_exit_code: 3 });
    expect(promptOf(notice("failed with exit code 2", "failed")).f).toMatchObject({ task_status: "failed", task_exit_code: 2 });
    const plain = promptOf("the deploy finished (exit code 0)").f;
    expect(plain.task_tool_use_id).toBeUndefined();
    expect(plain.task_exit_code).toBeUndefined();
  });

  it("becomes a shell_finished event of that call: passed on exit code 0, failed otherwise", async () => {
    const store = await ObservatoryStore.open({ path: join(obsTempDir("background-shell"), "observatory.db") });
    try {
      const ops: WriteOp[] = [];
      const ingest = new ObservatoryIngest({ push: (op) => ops.push(op), home: "/home/nobody", log: () => undefined });
      const records = [
        postDeploy({ stdout: "", backgroundTaskId: "b4c0sgp9y" }),
        promptOf(notice("completed (exit code 0)")),
        promptOf(notice("failed with exit code 2", "failed").replace("toolu_1", "toolu_2"), 950_000),
        promptOf(notice("was stopped", "killed").replace("toolu_1", "toolu_3"), 960_000),
      ];
      for (const r of records) await ingest.accept(r, "spool");
      store.write(ops.splice(0));
      const ended = store
        .sessionTimeline("s1")
        .sessionEvents.filter((e) => e.kind === "shell_finished")
        .map((e) => [e.toolUseId, e.label, e.number, e.flag]);
      expect(ended).toEqual([
        ["toolu_1", "completed", 0, true],
        ["toolu_2", "failed", 2, false],
        ["toolu_3", "killed", null, false],
      ]);
    } finally {
      store.close();
    }
  });
  it("counts a Monitor's watch as a background task, ended by its stream's notice or, stopped, by its expiry notice", async () => {
    const store = await ObservatoryStore.open({ path: join(obsTempDir("background-monitor"), "observatory.db") });
    try {
      const ops: WriteOp[] = [];
      const ingest = new ObservatoryIngest({ push: (op) => ops.push(op), home: "/home/nobody", log: () => undefined });
      const watch = (id: string, task: string, at: number): FilteredRecord =>
        filtered("PostToolUse", { prompt_id: "p1", tool_name: "Monitor", tool_use_id: id, tool_input: { command: "gh run watch 42", description: "CI" }, tool_response: { taskId: task, timeoutMs: 1_800_000, persistent: false }, duration_ms: 5 }, at);
      const started = watch("toolu_m1", "bm1", 100_000);
      expect(started.f).toMatchObject({ station_flags: StationFlag.background, background_task_id: "bm1", target: "gh" });
      const streamEnded = promptOf(`<task-notification>
<task-id>bm1</task-id>
<tool-use-id>toolu_m1</tool-use-id>
<status>completed</status>
<summary>Monitor "CI" stream ended</summary>
<event>success</event>
</task-notification>`, 200_000);
      const event = promptOf(`<task-notification>
<task-id>bm2</task-id>
<summary>Monitor event: "CI"</summary>
<event>job build success</event>
</task-notification>`, 250_000);
      const expired = promptOf(`<task-notification>
<task-id>bm2</task-id>
<summary>Monitor event: "CI"</summary>
<event>[Monitor expired after 30m with no events delivered. Re-arm it if you still need the watch.]</event>
</task-notification>`, 300_000);
      expect(event.f.expired_task_id).toBeUndefined();
      expect(expired.f).toMatchObject({ expired_task_id: "bm2" });
      for (const r of [started, watch("toolu_m2", "bm2", 110_000), streamEnded, event, expired]) await ingest.accept(r, "spool");
      store.write(ops.splice(0));
      const ended = store
        .sessionTimeline("s1")
        .sessionEvents.filter((e) => e.kind === "shell_finished")
        .map((e) => [e.toolUseId, e.label, e.flag]);
      expect(ended).toEqual([
        ["toolu_m1", "completed", null],
        ["toolu_m2", "stopped", false],
      ]);
    } finally {
      store.close();
    }
  });

  it("ends stopped when a TaskStop or KillShell call stops it, since Claude Code sends no notice then", async () => {
    const store = await ObservatoryStore.open({ path: join(obsTempDir("background-shell-stop"), "observatory.db") });
    try {
      const ops: WriteOp[] = [];
      const ingest = new ObservatoryIngest({ push: (op) => ops.push(op), home: "/home/nobody", log: () => undefined });
      const stop = (tool: string, input: Record<string, unknown>, id: string, at: number): FilteredRecord =>
        filtered("PostToolUse", { prompt_id: "p1", tool_name: tool, tool_use_id: id, tool_input: input, tool_response: { message: "stopped" }, duration_ms: 5 }, at);
      const started = postDeploy({ stdout: "", backgroundTaskId: "b4c0sgp9y" });
      expect(started.f).toMatchObject({ background_task_id: "b4c0sgp9y" });
      const stopped = stop("TaskStop", { task_id: "b4c0sgp9y" }, "toolu_9", 700_000);
      expect(stopped.f).toMatchObject({ stopped_task_id: "b4c0sgp9y" });
      expect(stop("KillShell", { shell_id: "b4c0sgp9y" }, "toolu_8", 1).f).toMatchObject({ stopped_task_id: "b4c0sgp9y" });
      // A stop of a task the agent never saw start writes nothing.
      for (const r of [started, stopped, stop("TaskStop", { task_id: "unknown1" }, "toolu_10", 710_000)]) await ingest.accept(r, "spool");
      store.write(ops.splice(0));
      const ended = store
        .sessionTimeline("s1")
        .sessionEvents.filter((e) => e.kind === "shell_finished")
        .map((e) => [e.toolUseId, e.label, e.number, e.flag]);
      expect(ended).toEqual([["toolu_1", "stopped", null, false]]);
    } finally {
      store.close();
    }
  });
});
