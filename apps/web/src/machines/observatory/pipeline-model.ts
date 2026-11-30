// The Git · CI/CD pipeline of the Live Map: commit → push → CI → deploy →
// prod, worked out from the session's events (pure). A step comes from a
// tool call's `station_flags` (commit 1, push 2, deploy 4, ci 128: a shell
// call that follows CI, `gh run watch`, `gh pr checks`) and, for CI, also
// from the lifecycle events the agent sends while it follows GitHub Actions
// after a push (`ci_started` / `ci_finished`: label = the workflow's name,
// flag = success, number = duration ms). A `ci_finished` without a flag is an
// outcome the machine does not know (it stopped following the run), and a run
// with no `ci_finished` STALE_MS after it started is taken as unknown too
// (the agent restarted meanwhile): neither ✓ nor ✗. An unknown outcome never
// replaces a known one of the same workflow. Several workflows fold into one
// CI step: running while one still runs, failed when one failed, unknown when
// one is, with their count. A new commit resets the steps after it.
//
// A run GitHub cancelled (`ci_cancelled`: usually a newer push replaced it) is
// neither a pass nor a failure: it reads "cancelled" when it is all there is,
// and never takes the place of a run of the same workflow that started later.
//
// A release call Claude Code moved to the background (started with
// `run_in_background`, or past its timeout: station flag `background`) has
// not ended when its call returns: it reads "in the background" until the
// machine's `shell_finished` for that call (Claude Code's notice that the
// shell ended: flag = exit code 0, number = the exit code), then passed or
// failed. One with no `shell_finished` STALE_MS after it started reads
// unknown.
//
// Which events: the turn of the latest release call (from the prompt before
// it), and the CI and background-shell lifecycle events after that prompt
// even when they land in a later turn (CI and background shells end after
// Claude's turn often). A session with no release
// call shows the CI it was told about, if any.
import { FLAG, RELEASE_STEPS, stepsOf, type ReleaseStep } from "./call-history.ts";
import type { LiveMapEvent } from "./live-map-types.ts";

export const CI_STARTED = "ci_started";
export const CI_FINISHED = "ci_finished";
export const CI_CANCELLED = "ci_cancelled";
/** A shell Claude Code moved to the background ended (the machine reads Claude Code's notice). */
export const SHELL_FINISHED = "shell_finished";

/** `background`: the call returned but its shell still runs (moved to the background). */
export type StepStatus = "idle" | "run" | "background" | "ok" | "err" | "unknown" | "cancelled";

/** A CI run or a background shell with no outcome this long after it started reads as unknown. */
export const STALE_MS = 45 * 60_000;

export interface PipelineStep {
	readonly status: StepStatus;
	/** When it started (machine ms); null when idle. */
	readonly startedAt: number | null;
	/** How long it took once ended. */
	readonly durationMs: number | null;
	/** The event behind it (the newest), null when idle or from the CI lifecycle only. */
	readonly eventId: string | null;
}

export interface CiWorkflows {
	readonly total: number;
	readonly running: number;
	readonly failed: number;
}

export interface Pipeline {
	readonly steps: Readonly<Record<ReleaseStep, PipelineStep>>;
	/** Workflows followed after a push (none: the CI step is a `gh` call of Claude's, or nothing). */
	readonly ci: CiWorkflows;
	/** A deploy succeeded. */
	readonly prod: boolean;
	/** When the oldest CI run or background shell still running turns unknown (machine ms); null when none runs. */
	readonly staleAt: number | null;
}

const IDLE: PipelineStep = { status: "idle", startedAt: null, durationMs: null, eventId: null };

interface Entry {
	status: Exclude<StepStatus, "idle">;
	startedAt: number;
	durationMs: number | null;
	eventId: string | null;
}

type Lifecycle = Extract<LiveMapEvent, { kind: "lifecycle" }>;

function isCi(e: LiveMapEvent): e is Lifecycle {
	return e.kind === "lifecycle" && (e.name === CI_STARTED || e.name === CI_FINISHED || e.name === CI_CANCELLED);
}

/** An event that may land after the release call's turn: CI, or a background shell's end. */
function isLate(e: LiveMapEvent): boolean {
	return e.kind === "lifecycle" && (e.name === SHELL_FINISHED || isCi(e));
}

function releaseSteps(e: LiveMapEvent): ReleaseStep[] {
	return e.kind === "tool" ? stepsOf(e.stationFlags) : [];
}

/** The events the pipeline is read from (see the file's header). */
function scope(log: readonly LiveMapEvent[]): readonly LiveMapEvent[] {
	let anchor = -1;
	for (let i = log.length - 1; i >= 0; i--) {
		const e = log[i];
		if (e !== undefined && releaseSteps(e).length > 0) {
			anchor = i;
			break;
		}
	}
	if (anchor < 0) return log.filter(isCi);
	let start = 0;
	for (let i = anchor; i >= 0; i--) {
		if (log[i]?.kind === "prompt") {
			start = i;
			break;
		}
	}
	return log.slice(start).filter((e, i) => isLate(e) || start + i <= anchor);
}

/**
 * The pipeline of a session's ordered log; with `now` (machine ms), the CI
 * runs and background shells older than STALE_MS that still run are unknown.
 */
export function pipelineOf(log: readonly LiveMapEvent[], now?: number): Pipeline {
	const tools = new Map<ReleaseStep, Map<string, Entry>>(RELEASE_STEPS.map((s) => [s, new Map()]));
	const workflows = new Map<string, Entry>();
	const reset = (from: number): void => {
		for (const s of RELEASE_STEPS.slice(from)) tools.get(s)?.clear();
		if (from <= RELEASE_STEPS.indexOf("ci")) workflows.clear();
	};
	for (const e of scope(log)) {
		if (e.kind === "tool") {
			const steps = stepsOf(e.stationFlags);
			// A new commit starts a new release: the steps of the one before go.
			if (steps.includes("commit")) reset(0);
			for (const step of steps) {
				const background = e.success === true && (e.stationFlags & FLAG.background) !== 0;
				const entry: Entry = {
					status: e.success === undefined ? "run" : background ? "background" : e.success ? "ok" : "err",
					startedAt: e.at,
					durationMs: e.durationMs ?? null,
					eventId: e.id,
				};
				tools.get(step)?.set(e.toolUseId, entry);
			}
		} else if (e.kind === "lifecycle" && e.name === SHELL_FINISHED) {
			for (const calls of tools.values()) {
				const call = calls.get(e.toolUseId);
				if (call?.status !== "background") continue;
				const status = e.flag === undefined ? "unknown" : e.flag ? "ok" : "err";
				calls.set(e.toolUseId, { ...call, status, durationMs: Math.max(0, e.at - call.startedAt) });
			}
		} else if (isCi(e)) {
			const name = e.label === "" ? "CI" : e.label;
			const current = workflows.get(name);
			if (e.name === CI_STARTED) workflows.set(name, { status: "run", startedAt: e.at, durationMs: null, eventId: null });
			else if (e.name === CI_CANCELLED) {
				// The run's own start is its end less its duration (both are GitHub's times, as in `ci_started`); a workflow that started a newer run keeps that one.
				const startedAt = e.number === undefined ? e.at : e.at - e.number;
				if (current === undefined || current.startedAt <= startedAt) workflows.set(name, { status: "cancelled", startedAt, durationMs: e.number ?? null, eventId: null });
			} else if (e.flag === undefined) {
				// The machine stopped following the run: unknown, unless its outcome is known already.
				if (current?.status !== "ok" && current?.status !== "err") workflows.set(name, { status: "unknown", startedAt: current?.startedAt ?? e.at, durationMs: null, eventId: null });
			} else {
				const durationMs = e.number ?? null;
				const startedAt = current?.startedAt ?? (durationMs === null ? e.at : e.at - durationMs);
				workflows.set(name, { status: e.flag ? "ok" : "err", startedAt, durationMs, eventId: null });
			}
		}
	}
	let staleAt: number | null = null;
	const ageOut = (entries: Map<string, Entry>, still: Entry["status"]): void => {
		for (const [key, entry] of entries) {
			if (entry.status !== still) continue;
			if (now !== undefined && now >= entry.startedAt + STALE_MS) entries.set(key, { ...entry, status: "unknown" });
			else staleAt = Math.min(staleAt ?? Infinity, entry.startedAt + STALE_MS);
		}
	};
	ageOut(workflows, "run");
	for (const calls of tools.values()) ageOut(calls, "background");
	const steps = {} as Record<ReleaseStep, PipelineStep>;
	for (const step of RELEASE_STEPS) {
		const entries = [...(tools.get(step)?.values() ?? [])];
		if (step === "ci") entries.push(...workflows.values());
		steps[step] = fold(entries);
	}
	const flows = [...workflows.values()];
	return {
		steps,
		ci: { total: flows.length, running: flows.filter((w) => w.status === "run").length, failed: flows.filter((w) => w.status === "err").length },
		prod: steps.deploy.status === "ok",
		staleAt,
	};
}

/** `pipeline` (of `log`) as it reads at `now` (machine ms): itself until a CI run or background shell turns stale, then worked out again. */
export function pipelineAt(pipeline: Pipeline, log: readonly LiveMapEvent[], now: number): Pipeline {
	return pipeline.staleAt !== null && now >= pipeline.staleAt ? pipelineOf(log, now) : pipeline;
}

/** Several runs of one step as one: running while one runs, in the background while one is, failed when one failed, unknown when one is, else done. */
function fold(entries: readonly Entry[]): PipelineStep {
	if (entries.length === 0) return IDLE;
	const has = (status: Entry["status"]): boolean => entries.some((e) => e.status === status);
	const status: StepStatus = has("run") ? "run" : has("background") ? "background" : has("err") ? "err" : has("unknown") ? "unknown" : has("ok") ? "ok" : "cancelled";
	const startedAt = Math.min(...entries.map((e) => e.startedAt));
	const ends = entries.map((e) => (e.durationMs === null ? null : e.startedAt + e.durationMs));
	const durationMs = status === "run" || status === "background" || ends.some((x) => x === null) ? null : Math.max(...ends.map((x) => x ?? 0)) - startedAt;
	const newest = [...entries].reverse().find((e) => e.eventId !== null);
	return { status, startedAt, durationMs, eventId: newest?.eventId ?? null };
}
