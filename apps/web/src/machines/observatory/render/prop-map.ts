// What the session's events make the Live Map's city do (pure: nothing here
// reads a clock or draws). Two outputs:
//
// - movesOf: the short moves an arriving event plays (each names its source
//   event, so a click on it opens that event): a packet of energy along a
//   district's road (out when a call starts, back when it ends, red when it
//   failed), or a pulse at a place (the core thinking, a drone leaving, a
//   deploy, a bottleneck's alarm). The animation director times them.
// - lookOf: the scene's look from the state: what the AI is doing (think,
//   exec, wait, idle), each road's numbers (width by calls, red share by
//   failures, the running calls on it with the moment each passes the
//   session's p95 of its kind, a bottleneck), each district's presence
//   (main districts bright, background ones dim until used; districts not
//   involved dim while the AI works), the drones (running subagents) and the
//   district each flies to, the context's fill, the release pipeline.
//
// Geometry the renderer shares also lives here: a point along a trace, the
// part of a trace to a fraction of its length.
import { FLAG, historyBefore, isQuestionAsk, modeOf, percentile, runningCalls, toolCalls, waitPlaceOf, type ActivityMode, type ToolCall } from "../call-history.ts";
import type { Animation, LiveMapState } from "../live-map-state.ts";
import { isMainRequest, type LiveMapEvent } from "../live-map-types.ts";
import { pipelineOf, type Pipeline } from "../pipeline-model.ts";
import { stationOf, STATION_CODES, type StationCode } from "../station-catalog.ts";
import type { Activity } from "./camera-director.ts";
import { pathPoint } from "./road-geometry.ts";
import { PLACE_IDS, STATION_PLACE, type PlaceId, type Point, type SceneTable } from "./scene-table.ts";

export { pathPoint };

export { FLAG };

export type MotionKind = "packet-out" | "packet-back" | "pulse" | "alarm" | "batch";
export type Tone = "normal" | "success" | "warn" | "error" | "muted";

export interface Move {
	readonly eventId: string;
	readonly place: PlaceId;
	readonly kind: MotionKind;
	readonly tone: Tone;
	/** Where it goes, in scene pixels; one point for a move that stays in place. */
	readonly path: readonly Point[];
	readonly durationMs: number;
	/** The event's station was worked out from a filtered target and may be wrong. */
	readonly estimated: boolean;
	/** The subagent that made the call a packet carries (out) or whose result it brings back; unset for the main agent and for every other move. */
	readonly agentId?: string;
}

export const DURATION_MS: Readonly<Record<MotionKind, number>> = { "packet-out": 700, "packet-back": 700, pulse: 700, alarm: 1_000, batch: 1_200 };

/**
 * The model stops thinking on the scene when no event came this long, whatever
 * its state: a turn can end with no record at all (the person interrupted the
 * model while it thought).
 */
export const CORE_SPIN_IDLE_MS = 2 * 60_000;

/** A place's centre: the core's base for the core and the drones' area, the rect's middle otherwise. */
export function placeCentre(scene: SceneTable, place: PlaceId): Point {
	if (place === "core" || place === "orchestrator") return scene.core.centre;
	const r = scene.places[place].rect;
	return [r.x + r.w / 2, r.y + r.h / 2];
}

/** A place's road: its rounded track, or a single point at its centre when it has none. */
export function roadOf(scene: SceneTable, place: PlaceId): readonly Point[] {
	const road = scene.places[place].road;
	return road.length >= 2 ? road : [placeCentre(scene, place)];
}

function builder(eventId: string, estimated: boolean) {
	const moves: Move[] = [];
	const add = (kind: MotionKind, place: PlaceId, path: readonly Point[], tone: Tone = "normal", agentId = ""): void => {
		moves.push({ eventId, place, kind, tone, path, durationMs: DURATION_MS[kind], estimated, ...(agentId === "" ? {} : { agentId }) });
	};
	return { moves, add };
}

/** The moves one queued animation plays. `event` is the version of its source event the state holds now (undefined once folded out). */
export function movesOf(anim: Animation, event: LiveMapEvent | undefined, scene: SceneTable): Move[] {
	const estimated = event?.kind === "tool" && (event.stationFlags & FLAG.estimated) !== 0;
	const { moves, add } = builder(anim.eventId, estimated);
	const core = scene.core.centre;
	const out = (place: PlaceId, tone: Tone = "normal", agentId = ""): void => {
		const road = roadOf(scene, place);
		if (road.length >= 2) add("packet-out", place, road, tone, agentId);
		else add("pulse", place, road, tone);
	};
	const back = (place: PlaceId, tone: Tone = "normal", agentId = ""): void => {
		const road = roadOf(scene, place);
		if (road.length >= 2) add("packet-back", place, [...road].reverse(), tone, agentId);
		else add("pulse", place, road, tone);
	};
	const pulse = (place: PlaceId, tone: Tone = "normal"): void => add("pulse", place, [placeCentre(scene, place)], tone);
	if (event === undefined) {
		add("pulse", "core", [core]);
		return moves;
	}
	switch (anim.cue) {
		case "prompt":
			back("user-desk");
			return moves;
		case "tool-start":
		case "tool-end": {
			if (event.kind !== "tool") break;
			const place = STATION_PLACE[stationOf(event.station)];
			if (anim.cue === "tool-start") out(place, "normal", event.agentId);
			else back(place, event.success === false ? "error" : "normal", event.agentId);
			return moves;
		}
		case "subagent-start":
		case "subagent-end":
			pulse("orchestrator");
			return moves;
		case "api":
			if (event !== undefined && event.kind === "api" && !isMainRequest(event)) return moves;
			pulse("core");
			return moves;
		case "instruction":
			back("memory");
			return moves;
		case "git":
			pulse("git");
			return moves;
		case "lifecycle": {
			if (event.kind !== "lifecycle") break;
			switch (event.name) {
				case "permission_request":
					out(isQuestionAsk(event) ? "user-desk" : "security", "warn");
					return moves;
				case "permission_decision":
					back(isQuestionAsk(event) ? "user-desk" : "security", "success");
					return moves;
				case "permission_denied":
				case "hook_block":
					back("security", "error");
					return moves;
				case "compact_start":
				case "compact_end":
					pulse("monitoring", "warn");
					return moves;
				case "stop":
					pulse("user-desk", "success");
					return moves;
				case "stop_failure":
					pulse("core", "error");
					return moves;
				case "api_error":
					pulse("external", event.number === 429 ? "warn" : "error");
					return moves;
				case "ci_started":
				case "ci_cancelled":
					pulse("git");
					return moves;
				case "ci_finished":
					// No flag: the outcome is not known, a plain pulse.
					if (event.flag === undefined) pulse("git");
					else pulse("git", event.flag ? "success" : "error");
					return moves;
				default:
					pulse("core");
					return moves;
			}
		}
		case "bottleneck": {
			if (event.kind !== "bottleneck") break;
			add("alarm", STATION_PLACE[stationOf(event.station)], [placeCentre(scene, STATION_PLACE[stationOf(event.station)])], !event.open ? "muted" : event.severity === "alert" ? "error" : "warn");
			return moves;
		}
	}
	add("pulse", "core", [core]);
	return moves;
}

/** What the camera's auto mode follows, from the state. */
export function activityOf(state: LiveMapState): Activity {
	const mode = modeOf(state);
	const running = runningCalls(state);
	let newest: ToolCall | null = null;
	for (const c of running) if (newest === null || c.event.at >= newest.event.at) newest = c;
	return { mode, newestPlace: newest === null ? null : STATION_PLACE[newest.station], testing: running.some((c) => c.station === "TESTING"), asking: mode === "wait" && waitPlaceOf(state) === "user-desk" };
}

/** A call running on a road: who runs it and when it passes its kind's p95 of the session (null: no history yet). */
export interface RoadJob {
	readonly eventId: string;
	/** "" for the main agent (energy from the core), else the subagent (energy from its drone). */
	readonly agentId: string;
	/** Machine ms. */
	readonly startedAt: number;
	readonly overAt: number | null;
}

export interface RoadLook {
	readonly place: PlaceId;
	readonly path: readonly Point[];
	/** Calls that ended there (prompts at the input port, permission requests at the lock). */
	readonly calls: number;
	readonly failures: number;
	/** The session's p95 of the calls that ended there; null before any. */
	readonly p95Ms: number | null;
	readonly running: readonly RoadJob[];
	/** Energy flows though no call runs (a permission the person has to answer). */
	readonly waiting: boolean;
	readonly bottleneck: "none" | "warn" | "alert";
}

export interface PlaceLook {
	/** 0 to 1. */
	readonly presence: number;
	/** A call runs there (or the person is asked, at the lock). */
	readonly active: boolean;
	/** In the AI's current zone (a test run brings the terminal, a permission the core). */
	readonly involved: boolean;
	/** Used in this session. */
	readonly used: boolean;
	readonly bottleneck: "none" | "warn" | "alert";
}

export interface DroneLook {
	readonly agentId: string;
	readonly agentType: string;
	/** Its order among the running subagents (where it idles on the orbit). */
	readonly slot: number;
}

export interface SceneLook {
	readonly mode: ActivityMode;
	/** Modules and traces outside the AI's current zone read dimmer; false in the free camera, where every module reads at its normal brightness. */
	readonly dimOthers: boolean;
	/** Commits seen in the session: the commit graph's length. */
	readonly commits: number;
	readonly roads: readonly RoadLook[];
	readonly places: Readonly<Record<PlaceId, PlaceLook>>;
	readonly drones: readonly DroneLook[];
	/** 0 to 100; null when unknown. */
	readonly contextPercent: number | null;
	readonly tokensPerSecond: number | null;
	readonly pipeline: Pipeline;
	/** The newest event while the model thinks (its spin stops CORE_SPIN_IDLE_MS after it); null otherwise. */
	readonly thinkingFor: string | null;
}

const TIER_ALPHA = { 1: 1, 2: 0.9, 3: 0.7 } as const;
/** Places framed together with a zone (a test run with the terminal, a permission with the core). */
const INVOLVED: Partial<Record<PlaceId, readonly PlaceId[]>> = { testing: ["testing", "sandbox"], security: ["security", "core"] };

const stationAt = (place: PlaceId): StationCode | undefined => STATION_CODES.find((code) => STATION_PLACE[code] === place);

function roadsOf(state: LiveMapState, scene: SceneTable, calls: readonly ToolCall[], running: readonly ToolCall[], waitingAt: PlaceId | null): RoadLook[] {
	const prompts = state.log.filter((e) => e.kind === "prompt").length;
	const asks = state.log.filter((e) => e.kind === "lifecycle" && e.name === "permission_request" && !isQuestionAsk(e)).length;
	const out: RoadLook[] = [];
	for (const id of PLACE_IDS) {
		const place = scene.places[id];
		if (place.road.length < 2) continue;
		const station = stationAt(id);
		const ended = station === undefined ? [] : calls.filter((c) => c.station === station && c.endAt !== undefined);
		const durations = ended.map((c) => c.event.durationMs ?? (c.endAt ?? c.event.at) - c.event.at);
		const jobs: RoadJob[] = running
			.filter((c) => c.station === station)
			.map((c) => {
				const history = historyBefore(calls, c.key, { id: c.event.id, endAt: undefined });
				return { eventId: c.event.id, agentId: c.event.agentId, startedAt: c.event.at, overAt: history === null ? null : c.event.at + history.p95Ms };
			});
		out.push({
			place: id,
			path: place.road,
			calls: id === "user-desk" ? prompts + ended.length : id === "security" ? asks : ended.length,
			failures: ended.filter((c) => c.ok === false).length,
			p95Ms: percentile(durations, 0.95),
			running: jobs,
			waiting: id === waitingAt,
			bottleneck: station === undefined ? "none" : state.scene.stations[station].bottleneck,
		});
	}
	return out;
}

/** The look of `state`; with `now` (machine ms), a CI run with no news for too long reads as unknown (pipeline-model.ts). `dimOthers` false (the free camera) keeps modules outside the AI's zone at normal brightness. */
export function lookOf(state: LiveMapState, scene: SceneTable, now?: number, dimOthers = true): SceneLook {
	const mode = modeOf(state);
	const calls = toolCalls(state);
	const running = runningCalls(state);
	const waitingAt = mode === "wait" ? waitPlaceOf(state) : null;
	const roads = roadsOf(state, scene, calls, running, waitingAt);
	const activity = activityOf(state);
	const zone = waitingAt ?? (activity.mode === "think" ? "core" : activity.testing ? "testing" : activity.newestPlace);
	const involved = new Set<PlaceId>(zone === null ? [] : (INVOLVED[zone] ?? [zone]));
	for (const c of running) involved.add(STATION_PLACE[c.station]);
	const places = {} as Record<PlaceId, PlaceLook>;
	for (const id of PLACE_IDS) {
		const p = scene.places[id];
		const station = stationAt(id);
		const st = station === undefined ? undefined : state.scene.stations[station];
		const used = (st?.calls ?? 0) > 0 || (st?.running.length ?? 0) > 0 || roads.some((r) => r.place === id && r.calls > 0);
		const active = (st?.running.length ?? 0) > 0 || id === waitingAt;
		let presence: number = TIER_ALPHA[p.tier];
		if (p.tier === 3 && !used && !active) presence *= 0.75;
		if (dimOthers && mode !== "idle" && !involved.has(id) && !active) presence *= 0.45;
		places[id] = { presence, active, involved: involved.has(id), used, bottleneck: st?.bottleneck ?? "none" };
	}
	// The scene's running subagents, then those the machine's live state still runs whose start is older than the events held.
	const seen = state.scene.subagents;
	const subagents = [
		...Object.values(seen).filter((s) => s.running),
		...(state.live?.subagents ?? []).filter((s) => seen[s.agentId] === undefined),
	];
	const drones = subagents.map((s, slot): DroneLook => ({ agentId: s.agentId, agentType: s.agentType, slot }));
	const newest = state.log[state.log.length - 1];
	return {
		mode,
		dimOthers,
		commits: calls.filter((x) => x.key === "GIT:commit").length,
		roads,
		places,
		drones,
		contextPercent: state.live?.contextPercent ?? null,
		tokensPerSecond: state.live?.tokensPerSecond ?? state.scene.tokensPerSecond,
		pipeline: pipelineOf(state.log, now),
		thinkingFor: mode === "think" && newest !== undefined ? newest.id : null,
	};
}

/** Two looks draw the same picture. */
export function sameLook(a: SceneLook, b: SceneLook): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}


