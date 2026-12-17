// What the Live Map's activity card shows (activity-card.tsx), worked out from
// the state and a moment (pure, so it is tested without a DOM):
//
// - its subject: a permission request first; else a call asking the person
//   (station USER) still running, read as waiting for an answer; else the
//   newest running call;
//   else the call that just ended, held DONE_HOLD_MS after its end; else the
//   model thinking; else idle with the last call;
// - the call's runtime this time and, apart from it, the p95 of the
//   session's earlier calls of the same kind (the same station, or the same
//   release step) that ended before this one: the current call never counts
//   in its own history;
// - the journey of the current turn: the districts it went through in order,
//   consecutive visits folded (×n), each with its time, what it went through
//   (MCP servers, programs, domains, tools, release steps; reads and writes of
//   files), a failure and a running call marked, the last JOURNEY_MAX;
// - when it must be worked out again (`ticking`): while something runs or a
//   finished call is still held, nothing otherwise, so an idle card needs no
//   timer.
//
// The call's description and output are content: the card asks them by id
// (the same path as the event detail) and reads them with parseToolContent.
import { FLAG, historyBefore, modeOf, runningCalls, stepsOf, toolCalls, type History, type ReleaseStep, type ToolCall } from "./call-history.ts";
import type { LiveMapState } from "./live-map-state.ts";
import { isMainRequest, type LiveMapEvent } from "./live-map-types.ts";
import { STATION_PLACE, type PlaceId } from "./render/scene-table.ts";
import { stationOf, type StationCode } from "./station-catalog.ts";

/** A call that ended stays the card's subject this long after its end (unless another runs). */
export const DONE_HOLD_MS = 1_600;
/** Journey steps kept. */
export const JOURNEY_MAX = 12;

export type CardStatus = "run" | "ok" | "err" | "wait" | "think" | "idle";

export interface CardCall {
	readonly eventId: string;
	readonly station: StationCode;
	readonly place: PlaceId;
	/** The release step it is, if one (a GIT call). */
	readonly step: ReleaseStep | null;
	/** The subagent's type; null for the main agent, "" for a subagent whose type is not known. */
	readonly agent: string | null;
	readonly tool: string;
	/** The MCP server of an MCP tool (its name then names the server); "" otherwise. */
	readonly mcpServer: string;
	/** The filtered target (a file, a command's program, a domain); "" when none. */
	readonly target: string;
	readonly running: boolean;
	readonly ok: boolean | undefined;
	/** This run's time so far (running) or in all. */
	readonly runtimeMs: number;
	/** The session's earlier calls of its kind; null on the first. */
	readonly history: History | null;
	/** It took (or takes) longer than that history's p95. */
	readonly overP95: boolean;
}

export type CardSubject =
	| {
			readonly kind: "wait";
			/** A permission request, or a call that asks the person (station USER) still running. */
			readonly reason: "permission" | "question";
			readonly eventId: string;
			readonly what: string;
			readonly station: StationCode;
			readonly waitingMs: number;
	  }
	| { readonly kind: "run" | "done"; readonly call: CardCall }
	| { readonly kind: "think"; readonly apiTurns: number; readonly sinceMs: number }
	| { readonly kind: "idle"; readonly last: CardCall | null };

export interface JourneyStep {
	readonly place: PlaceId;
	/** Calls at a module; model requests (and the prompt) at the core. */
	readonly count: number;
	readonly failed: boolean;
	/** A call of it runs now; at the core, the model works now. */
	readonly running: boolean;
	/** Its calls' time added up (a running one so far); at the core, until the next step. */
	readonly durationMs: number;
	/** Calls that wrote (station flag `write`) and the others: what the file modules show. */
	readonly writes: number;
	readonly reads: number;
	/** What it went through, each once, oldest first. */
	readonly labels: readonly JourneyLabel[];
	/** Its newest call (or permission request): what a click opens; null at the core. */
	readonly eventId: string | null;
}

export interface ActivityCard {
	readonly subject: CardSubject;
	readonly status: CardStatus;
	readonly journey: readonly JourneyStep[];
	/** Calls of the subject's kind in the session (the "Lần gọi" figure); null without a call. */
	readonly calls: number | null;
	/** The card changes with time: work it out again in a moment. */
	readonly ticking: boolean;
}

/** The type of the subagent that made a call: null for the main agent, "" when its type is not known (the view names it). */
export const agentTypeOf = (state: LiveMapState, agentId: string): string | null => (agentId === "" ? null : (state.scene.subagents[agentId]?.agentType ?? ""));

function cardCall(state: LiveMapState, calls: readonly ToolCall[], c: ToolCall, now: number): CardCall {
	const running = c.endAt === undefined;
	const runtimeMs = Math.max(0, running ? now - c.event.at : (c.event.durationMs ?? (c.endAt ?? c.event.at) - c.event.at));
	const history = historyBefore(calls, c.key, { id: c.event.id, endAt: c.endAt });
	return {
		eventId: c.event.id,
		station: c.station,
		place: STATION_PLACE[c.station],
		step: c.steps[c.steps.length - 1] ?? null,
		agent: agentTypeOf(state, c.event.agentId),
		tool: c.event.toolName,
		mcpServer: c.event.mcpServer,
		target: c.event.target,
		running,
		ok: c.ok,
		runtimeMs,
		history,
		overP95: history !== null && runtimeMs > history.p95Ms,
	};
}

/** The newest permission request still open, if the core waits for one. */
function openPermission(state: LiveMapState): Extract<LiveMapEvent, { kind: "lifecycle" }> | null {
	for (let i = state.log.length - 1; i >= 0; i--) {
		const e = state.log[i];
		if (e?.kind !== "lifecycle") continue;
		if (e.name === "permission_request") return e;
		if (e.name === "permission_decision" || e.name === "permission_denied" || e.name === "hook_block" || e.name === "stop") return null;
	}
	return null;
}

/** When the model last had something to do: the newest event, a finished call counted at its end. */
function lastActivityAt(state: LiveMapState): number {
	let at = 0;
	for (const e of state.log) {
		const end = e.kind === "tool" && e.success !== undefined ? e.at + (e.durationMs ?? 0) : e.at;
		if (end > at) at = end;
	}
	return at;
}

function subjectOf(state: LiveMapState, calls: readonly ToolCall[], now: number): CardSubject {
	const mode = modeOf(state);
	if (mode === "wait") {
		const request = openPermission(state);
		if (request !== null) return { kind: "wait", reason: "permission", eventId: request.id, what: request.label, station: stationOf(request.station), waitingMs: Math.max(0, now - request.at) };
	}
	const running = runningCalls(state);
	// Claude asked the person (AskUserQuestion): it waits for an answer, not for a tool.
	const asking = running.find((c) => c.station === "USER");
	if (asking !== undefined) return { kind: "wait", reason: "question", eventId: asking.event.id, what: asking.event.toolName, station: "USER", waitingMs: Math.max(0, now - asking.event.at) };
	const newest = running.reduce<ToolCall | null>((best, c) => (best === null || c.event.at >= best.event.at ? c : best), null);
	if (newest !== null) return { kind: "run", call: cardCall(state, calls, newest, now) };
	const ended = calls.filter((c) => c.endAt !== undefined);
	const last = ended.reduce<ToolCall | null>((best, c) => (best === null || (c.endAt ?? 0) >= (best.endAt ?? 0) ? c : best), null);
	if (last !== null && now - (last.endAt ?? 0) < DONE_HOLD_MS) return { kind: "done", call: cardCall(state, calls, last, now) };
	if (mode === "think") {
		const apiTurns = state.log.filter((e) => e.kind === "api" && isMainRequest(e)).length;
		return { kind: "think", apiTurns, sinceMs: Math.max(0, now - lastActivityAt(state)) };
	}
	return { kind: "idle", last: last === null ? null : cardCall(state, calls, last, now) };
}

function statusOf(s: CardSubject): CardStatus {
	switch (s.kind) {
		case "wait":
			return "wait";
		case "run":
			return "run";
		case "done":
			return s.call.ok === false ? "err" : "ok";
		case "think":
			return "think";
		case "idle":
			return "idle";
	}
}

/** What names a step: an MCP server, a filtered target (a program, a domain, a skill), a tool, or a release step. */
export type JourneyLabelKind = "server" | "target" | "tool" | "step";

export interface JourneyLabel {
	readonly kind: JourneyLabelKind;
	readonly text: string;
}

/** The labels of a call at its place, oldest first (several for a shell line that commits and pushes). */
function labelsOf(place: PlaceId, e: Extract<LiveMapEvent, { kind: "tool" }>): JourneyLabel[] {
	const target = (): JourneyLabel[] => [e.target === "" ? { kind: "tool", text: e.toolName } : { kind: "target", text: e.target }];
	switch (place) {
		case "mcp":
			return e.mcpServer === "" ? [{ kind: "tool", text: e.toolName }] : [{ kind: "server", text: e.mcpServer }];
		case "files":
		case "memory":
			// Counted as reads and writes instead.
			return [];
		case "git": {
			const steps = stepsOf(e.stationFlags);
			return steps.length > 0 ? steps.map((text) => ({ kind: "step", text })) : target();
		}
		case "sandbox":
		case "testing":
		case "external":
		case "skills":
			return target();
		default:
			return [{ kind: "tool", text: e.toolName }];
	}
}

/** The districts the current turn (since its prompt) went through. */
export function journeyOf(state: LiveMapState, now: number): JourneyStep[] {
	const log = state.log;
	let start = 0;
	for (let i = log.length - 1; i >= 0; i--) {
		if (log[i]?.kind === "prompt") {
			start = i;
			break;
		}
	}
	const runningIds = new Set(runningCalls(state).map((c) => c.event.id));
	type Draft = { place: PlaceId; count: number; failed: boolean; running: boolean; at: number; durationMs: number; reads: number; writes: number; labels: JourneyLabel[]; eventId: string | null };
	const steps: Draft[] = [];
	const visit = (place: PlaceId, at: number): Draft => {
		const last = steps[steps.length - 1];
		if (last !== undefined && last.place === place) {
			last.count += 1;
			return last;
		}
		const step: Draft = { place, count: 1, failed: false, running: false, at, durationMs: 0, reads: 0, writes: 0, labels: [], eventId: null };
		steps.push(step);
		return step;
	};
	for (const e of log.slice(start)) {
		switch (e.kind) {
			case "prompt":
				visit("core", e.at);
				break;
			case "api":
				if (isMainRequest(e)) visit("core", e.at);
				break;
			case "tool": {
				const place = STATION_PLACE[stationOf(e.station)];
				// A call is stored once (its end replaces its start): one visit, failed when it failed.
				const step = visit(place, e.at);
				const running = runningIds.has(e.id);
				step.failed ||= e.success === false;
				step.running ||= running;
				step.durationMs += e.durationMs ?? (running ? Math.max(0, now - e.at) : 0);
				if ((e.stationFlags & FLAG.write) !== 0) step.writes += 1;
				else step.reads += 1;
				for (const label of labelsOf(place, e)) if (!step.labels.some((l) => l.kind === label.kind && l.text === label.text)) step.labels.push(label);
				step.eventId = e.id;
				break;
			}
			case "lifecycle":
				if (e.name === "permission_request") {
					visit("security", e.at).eventId = e.id;
				}
				break;
			default:
				break;
		}
	}
	// The model's (and a permission's) time is the gap until the next step; the last one runs until now in a turn, else until the last activity.
	const end = state.scene.inTurn ? now : lastActivityAt(state);
	steps.forEach((step, i) => {
		if (step.place !== "core" && step.place !== "security") return;
		const next = steps[i + 1];
		step.durationMs = Math.max(0, (next?.at ?? end) - step.at);
		step.running = next === undefined && state.scene.inTurn;
	});
	return steps.slice(-JOURNEY_MAX).map(({ at: _at, ...step }) => step);
}

/** The card at `now` (machine ms; the replayed moment while replaying). */
export function activityCardOf(state: LiveMapState, now: number): ActivityCard {
	const calls = toolCalls(state);
	const subject = subjectOf(state, calls, now);
	const call = subject.kind === "run" || subject.kind === "done" ? subject.call : subject.kind === "idle" ? subject.last : null;
	const key = call === null ? null : (calls.find((c) => c.event.id === call.eventId)?.key ?? null);
	return {
		subject,
		status: statusOf(subject),
		journey: journeyOf(state, now),
		calls: key === null ? null : calls.filter((c) => c.key === key).length,
		ticking: subject.kind === "run" || subject.kind === "done" || subject.kind === "wait" || subject.kind === "think",
	};
}

/** A tool call's stored content (`{"input","output","error","reason"}`, docs/observatory-wire.md 6.5) as the card reads it. */
export interface ToolContent {
	/** The tool input's `description` (what Claude said the call is for); "" when none. */
	readonly description: string;
	/** The output's (or the error's) last non-empty line; "" when none. */
	readonly outputLine: string;
	/** The whole output (or error); "" when none. */
	readonly output: string;
}

const lastLine = (text: string): string =>
	text
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l !== "")
		.at(-1) ?? "";

/** Reads stored tool content; anything unreadable gives empty parts, never an error. */
export function parseToolContent(text: string): ToolContent {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { description: "", outputLine: lastLine(text), output: text };
	}
	if (typeof parsed !== "object" || parsed === null) return { description: "", outputLine: "", output: "" };
	const part = (name: string): string => {
		const v: unknown = Reflect.get(parsed, name);
		return typeof v === "string" ? v : "";
	};
	let description = "";
	const input = part("input");
	if (input !== "") {
		try {
			const fields: unknown = JSON.parse(input);
			const d: unknown = typeof fields === "object" && fields !== null ? Reflect.get(fields, "description") : undefined;
			if (typeof d === "string") description = d.trim();
		} catch {
			// The input was cut short by the privacy filter: read the description out of the text.
			description = (/"description"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(input)?.[1] ?? "").replaceAll('\\"', '"');
		}
	}
	const output = part("output") || part("error") || part("reason");
	return { description, outputLine: lastLine(output), output: output.trim() };
}
