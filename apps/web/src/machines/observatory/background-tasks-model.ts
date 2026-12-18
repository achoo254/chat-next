// The session's background tasks (pure): every shell call Claude Code moved
// to the background (started with `run_in_background`, or past its timeout)
// and every Monitor watch (station flag `background`), with how it ended.
// A Monitor's stream that ended tells no exit code: it reads as done. Its end is the machine's
// `shell_finished` for that call (Claude Code's notice that the shell ended,
// docs/observatory-wire.md section 3): `label` its status (`completed`,
// `failed`, `killed`, `stopped`…), `number` its exit code, `flag` true for exit code 0,
// false for a failure or a stop, unset when unknown. One with no end STALE_MS
// after it started reads unknown, as the Git · CI/CD pipeline does.
import { FLAG } from "./call-history.ts";
import type { LiveMapEvent } from "./live-map-types.ts";
import { SHELL_FINISHED, STALE_MS } from "./pipeline-model.ts";

/** `run`: still running; `stopped`: killed. */
export type BackgroundStatus = "run" | "ok" | "err" | "stopped" | "unknown";

export interface BackgroundTask {
	/** The call's event, for its detail. */
	readonly eventId: string;
	readonly toolName: string;
	readonly mcpServer: string;
	/** What the privacy filter kept of the command (its program); "" when none. */
	readonly target: string;
	/** "" for the main agent. */
	readonly agentId: string;
	/** Machine ms. */
	readonly startedAt: number;
	readonly status: BackgroundStatus;
	/** Machine ms when its end was told; null while it runs or when unknown. */
	readonly endedAt: number | null;
	/** null when not told. */
	readonly exitCode: number | null;
}

/** Calls that never ran: denied, or blocked by a hook. */
const NOT_RUN = new Set(["permission_denied", "hook_block"]);
/** The statuses Claude Code gives a shell that did not run to its end: killed, or stopped (TaskStop, a timeout, the session closing). */
const STOPPED = new Set(["killed", "stopped"]);

function endStatus(e: Extract<LiveMapEvent, { kind: "lifecycle" }>, toolName: string): BackgroundStatus {
	if (STOPPED.has(e.label)) return "stopped";
	if (e.flag === undefined && toolName === "Monitor" && e.label === "completed") return "ok";
	return e.flag === undefined ? "unknown" : e.flag ? "ok" : "err";
}

/**
 * The background tasks of a session's ordered log, running ones first, then
 * the newest; with `now` (machine ms), one still running STALE_MS after it
 * started is unknown.
 */
export function backgroundTasksOf(log: readonly LiveMapEvent[], now?: number): BackgroundTask[] {
	const notRun = new Set<string>();
	const ends = new Map<string, Extract<LiveMapEvent, { kind: "lifecycle" }>>();
	for (const e of log) {
		if (e.kind !== "lifecycle" || e.toolUseId === "") continue;
		if (NOT_RUN.has(e.name)) notRun.add(e.toolUseId);
		else if (e.name === SHELL_FINISHED) ends.set(e.toolUseId, e);
	}
	const tasks: BackgroundTask[] = [];
	for (const e of log) {
		if (e.kind !== "tool" || (e.stationFlags & FLAG.background) === 0) continue;
		// A call that failed or never ran left nothing in the background.
		if (e.success === false || notRun.has(e.toolUseId)) continue;
		const end = ends.get(e.toolUseId);
		const stale = end === undefined && now !== undefined && now - e.at >= STALE_MS;
		tasks.push({
			eventId: e.id,
			toolName: e.toolName,
			mcpServer: e.mcpServer,
			target: e.target,
			agentId: e.agentId,
			startedAt: e.at,
			status: end !== undefined ? endStatus(end, e.toolName) : stale ? "unknown" : "run",
			endedAt: end?.at ?? null,
			exitCode: end?.number ?? null,
		});
	}
	return tasks.sort((a, b) => Number(b.status === "run") - Number(a.status === "run") || b.startedAt - a.startedAt);
}
