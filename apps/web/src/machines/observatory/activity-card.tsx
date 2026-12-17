// The Live Map's activity card: the main read beside the scene, laid out as
// the approved design (prototype v6) in three columns. Left: what Claude does
// now (waiting for permission, a call running or just finished with its module,
// release step and subagent, thinking, idle) with its status pill, the call in
// large type, Claude's description of it, an indeterminate bar while it runs
// (Claude Code reports no percentage; amber once past the p95 history) and the
// last line of its output once it ended. Middle: the figures, each with its own
// label and never mixed: the runtime of this run, the p95 of the session's
// earlier calls of the same kind (and when this run is longer than it) and how
// many calls of that kind. Right: "Xem chi tiết" at the top corner (always the
// first thing there, hidden when there is no event) and the turn's journey
// through the modules on one line: each module a chip with what it went
// through and its time (a click opens the module), joined by a line carrying
// the model's time between them, the newest last and lit, a running one
// pulsing, the oldest dropping out behind "…" when they do not fit. Description and output are
// content: asked by id only when the project stores content and "Ẩn chi tiết"
// is off; otherwise a short reason. "Ẩn chi tiết" hides targets, content and
// MCP tool names (drill-format.ts toolName). Screen readers hear a short status
// only when the subject or its status changes, not every runtime tick.
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import type { ActivityCard as Card, CardCall, JourneyStep } from "./activity-card-model.ts";
import { callLabel, duration } from "./drill-format.ts";
import { Ico, type IconName } from "./observe-icons.tsx";
import { useObservatoryCopy, type ObservatoryCopy } from "./observatory-copy.ts";
import { PLACE_COLOR } from "./render/interior-painter.ts";
import type { PlaceId } from "./render/scene-table.ts";
import { useToolContent, type ContentSource, type ToolContentAnswer } from "./use-tool-content.ts";

export interface ActivityCardProps {
	readonly card: Card;
	readonly names: Readonly<Record<PlaceId, string>>;
	/** "Ẩn chi tiết": targets and content hidden. */
	readonly hide: boolean;
	/** Where content can be asked; null: nowhere (the card says so). */
	readonly source: ContentSource | null;
	readonly onDetail: (eventId: string) => void;
	/** A journey step clicked: its module. */
	readonly onPlace: (place: PlaceId) => void;
}

function callWhat(c: ObservatoryCopy, call: CardCall, hide: boolean): string {
	return callLabel(call.tool, call.mcpServer, call.target, hide, c.detail.kinds.tool);
}

/** Who made the call: "" for the main agent. */
function agentText(c: ObservatoryCopy, agent: string | null): string {
	if (agent === null) return "";
	return agent === "" ? c.card.subagentUnknown : c.card.subagent(agent);
}

function kindLine(c: ObservatoryCopy, card: Card, names: Readonly<Record<PlaceId, string>>): string {
	const s = card.subject;
	switch (s.kind) {
		case "wait":
			return s.reason === "question" ? c.card.askKind : c.card.waitKind;
		case "think":
			return c.card.thinkKind(Math.max(1, s.apiTurns));
		case "idle":
			return c.card.idleKind;
		case "run":
		case "done": {
			const head = s.kind === "run" ? c.card.running : s.call.ok === false ? c.card.failed : c.card.done;
			return [head, names[s.call.place], s.call.step === null ? "" : c.card.steps[s.call.step], agentText(c, s.call.agent)].filter((x) => x !== "").join(" · ");
		}
	}
}

function outputText(c: ObservatoryCopy, answer: ToolContentAnswer): string {
	switch (answer.kind) {
		case "ok":
			return answer.content.outputLine === "" ? c.card.outputEmpty : answer.content.outputLine;
		case "pending":
			return c.card.outputPending;
		case "hidden":
			return c.card.outputHidden;
		case "off":
			return c.card.outputOff;
		case "not_yet":
			return c.card.outputNotYet;
		case "loading":
			return c.card.outputLoading;
		case "failed":
			return c.card.outputFailed;
		case "unavailable":
			return c.card.outputUnavailable;
		case "none":
			return c.card.outputNone;
	}
}

/** One glyph per module for the journey's chips. */
const STEP_GLYPH: Readonly<Record<PlaceId, string>> = {
	core: "◎",
	orchestrator: "◈",
	files: "▤",
	memory: "▣",
	skills: "ϟ",
	mcp: "⬡",
	external: "◍",
	sandbox: "›_",
	testing: "✓",
	git: "⑂",
	"user-desk": "›",
	security: "⚿",
	monitoring: "▦",
};
/** Steps laid out at most; older ones are never measured. */
const TRAIL_CAP = 40;
/** Labels named on a chip before "+N". */
const CHIP_LABELS = 2;

/** A step's second line: reads and writes of files, "waiting for you" at the input port, else what it went through (targets and MCP servers left out under "Ẩn chi tiết"). */
function stepDetail(c: ObservatoryCopy, step: JourneyStep, hide: boolean): string {
	if (step.place === "files" || step.place === "memory") return c.card.journeyFiles(step.reads, step.writes);
	if (step.place === "user-desk" && step.running) return c.card.journeyWaiting;
	const labels = step.labels.filter((l) => !hide || (l.kind !== "server" && l.kind !== "target"));
	const words = labels.slice(0, CHIP_LABELS).map((l) => (l.kind === "step" ? c.card.steps[l.text as keyof typeof c.card.steps] : l.text));
	const more = labels.length - CHIP_LABELS;
	return more > 0 ? `${words.join(", ")} +${more}` : words.join(", ");
}

/** A module the turn went through, with the model's turn just before it (null: none, or the first step). */
interface Leg {
	readonly pause: JourneyStep | null;
	/** null: the model's turn after the last module (it works now, or the turn ended there). */
	readonly step: JourneyStep | null;
}

/** The steps as legs: each module chip with the model's turn that led to it. */
function legsOf(steps: readonly JourneyStep[]): Leg[] {
	const legs: Leg[] = [];
	let pause: JourneyStep | null = null;
	for (const step of steps) {
		if (step.place === "core") pause = step;
		else {
			legs.push({ pause, step });
			pause = null;
		}
	}
	if (pause !== null) legs.push({ pause, step: null });
	return legs;
}

/** The line between two modules, with the model's time on it when it thought there. */
function Link({ pause, names, c, end }: { pause: JourneyStep | null; names: Readonly<Record<PlaceId, string>>; c: ObservatoryCopy; end: boolean }) {
	return (
		<span className={`lm-trail-link${end ? " is-end" : ""}`} aria-hidden="true">
			{pause !== null && (
				<span className={`lm-trail-pause${pause.running ? " is-run" : ""}`} data-place="core" title={`${names.core} · ${duration(c, pause.durationMs)}`} style={{ "--sc": PLACE_COLOR.core } as CSSProperties}>
					<span className="lm-trail-ic">{STEP_GLYPH.core}</span>
					{duration(c, pause.durationMs)}
				</span>
			)}
		</span>
	);
}

function Chip({ step, names, c, hide, current, onPlace }: { step: JourneyStep; names: Readonly<Record<PlaceId, string>>; c: ObservatoryCopy; hide: boolean; current: boolean; onPlace: (place: PlaceId) => void }) {
	const detail = stepDetail(c, step, hide);
	const name = `${names[step.place]}${step.count > 1 ? ` ×${step.count}` : ""}${step.failed ? " ✗" : ""}`;
	return (
		<button
			type="button"
			className={`lm-trail-step${step.failed ? " is-failed" : ""}${current ? " is-cur" : ""}${step.running ? " is-run" : ""}`}
			data-place={step.place}
			aria-label={`${c.card.journeyOpen(names[step.place])}: ${[name, detail, duration(c, step.durationMs)].filter((x) => x !== "").join(" · ")}`}
			title={detail === "" ? name : `${name} · ${detail}`}
			style={{ "--sc": PLACE_COLOR[step.place] } as CSSProperties}
			onClick={() => onPlace(step.place)}
		>
			<span className="lm-trail-head">
				<span className="lm-trail-ic" aria-hidden="true">
					{STEP_GLYPH[step.place]}
				</span>
				<span className="lm-trail-name">{name}</span>
			</span>
			<span className="lm-trail-detail">{detail}</span>
			<span className="lm-trail-time">{duration(c, step.durationMs)}</span>
		</button>
	);
}

/**
 * The journey on one line, read left to right: each module a chip with what
 * it went through and its time, joined by a line that carries the model's
 * time between them. It lays out the newest legs and drops the oldest one at
 * a time until they fit the width, behind "…"; a new step or a new width
 * starts again from all of them.
 */
function Trail({ steps, names, c, hide, onPlace }: { steps: readonly JourneyStep[]; names: Readonly<Record<PlaceId, string>>; c: ObservatoryCopy; hide: boolean; onPlace: (place: PlaceId) => void }) {
	const box = useRef<HTMLDivElement>(null);
	const all = legsOf(steps.slice(-TRAIL_CAP));
	const last = steps[steps.length - 1];
	// The time is left out: a running step's time ticks without changing what fits much.
	const signature = `${steps.length}|${last?.count ?? 0}|${last?.failed === true}|${last?.labels.length ?? 0}|${last?.running === true}`;
	const [skip, setSkip] = useState(0);
	const [seen, setSeen] = useState(signature);
	if (seen !== signature) {
		setSeen(signature);
		setSkip(0);
	}
	// Runs again after each leg dropped, and when the steps or the words (their widths) change.
	useLayoutEffect(() => {
		const el = box.current;
		if (el !== null && el.scrollWidth > el.clientWidth + 1 && skip < all.length - 1) setSkip(skip + 1);
	}, [skip, all.length, signature, names, hide]);
	useEffect(() => {
		const el = box.current;
		if (el === null || typeof ResizeObserver === "undefined") return;
		let width = el.clientWidth;
		const watch = new ResizeObserver(() => {
			if (el.clientWidth === width) return;
			width = el.clientWidth;
			setSkip(0);
		});
		watch.observe(el);
		return () => watch.disconnect();
	}, []);
	const shown = all.slice(skip);
	const cut = skip > 0 || steps.length > TRAIL_CAP;
	const lastChip = shown.findLastIndex((leg) => leg.step !== null);
	return (
		<div className="lm-trail" ref={box} data-id="observe-card-journey">
			{steps.length === 0 && <span className="lm-trail-empty">{c.card.journeyEmpty}</span>}
			{cut && <span className="lm-trail-more">…</span>}
			{shown.map((leg, i) => (
				// Legs are positional (the same module can come back later): the index is part of their identity.
				<Fragment key={`${skip + i}-${leg.step?.place ?? "end"}`}>
					{/* Behind "…" the first leg starts with its chip: the model's time before it would only take a chip's room. */}
					{(i > 0 || (!cut && leg.pause !== null)) && <Link pause={leg.pause} names={names} c={c} end={leg.step === null} />}
					{leg.step !== null && <Chip step={leg.step} names={names} c={c} hide={hide} current={i === lastChip} onPlace={onPlace} />}
				</Fragment>
			))}
		</div>
	);
}

function Stat({ icon, label, value, id, over = false }: { icon: IconName; label: string; value: string; id: string; over?: boolean }) {
	return (
		<div className="lm-stat">
			<span className="lm-stat-ic">
				<Ico name={icon} />
			</span>
			<span className="lm-stat-lab">{label}</span>
			<span className={`lm-stat-val${over ? " is-over" : ""}`} data-id={id}>
				{value}
			</span>
		</div>
	);
}

/** The card's edge and kind colour: the module's for a call, amber while waiting, violet while thinking. */
function colourOf(card: Card, call: CardCall | null): string {
	switch (card.status) {
		case "wait":
			return "var(--lm-warn)";
		case "think":
			return "var(--lm-think)";
		case "idle":
			return "var(--lm-muted)";
		default:
			return call === null ? "var(--lm-muted)" : PLACE_COLOR[call.place];
	}
}

export function ActivityCard({ card, names, hide, source, onDetail, onPlace }: ActivityCardProps) {
	const c = useObservatoryCopy();
	const s = card.subject;
	const call = s.kind === "run" || s.kind === "done" ? s.call : null;
	const answer = useToolContent(source, call?.eventId ?? null, call !== null && !call.running, hide);
	const detailId = s.kind === "wait" ? s.eventId : (call?.eventId ?? (s.kind === "idle" ? (s.last?.eventId ?? null) : null));
	let what: string;
	let desc = "";
	let runtimeLabel: string = c.card.runtime;
	let runtime = "–";
	switch (s.kind) {
		case "wait":
			what = s.reason === "question" ? c.card.askWhat : hide || s.what === "" ? c.card.waitWhat("") : s.what;
			desc = s.reason === "question" ? c.card.askDesc : c.card.waitDesc;
			runtimeLabel = c.card.waited;
			runtime = duration(c, s.waitingMs);
			break;
		case "think":
			what = c.card.thinking;
			runtime = duration(c, s.sinceMs);
			break;
		case "idle":
			what = c.card.idleWhat;
			if (s.last !== null) desc = c.card.lastJob(callWhat(c, s.last, hide), s.last.ok !== false, duration(c, s.last.runtimeMs));
			break;
		default:
			what = callWhat(c, s.call, hide);
			desc = answer.kind === "ok" ? answer.content.description : "";
			runtime = duration(c, s.call.runtimeMs);
	}
	const showBar = s.kind === "run" || s.kind === "think";
	const kind = kindLine(c, card, names);
	// What screen readers hear: the subject and its status, never the ticking runtime.
	const spoken = [kind, what].join(" · ");
	// The p95 of the earlier calls of this kind; "calls" counts them with this one.
	const history = call === null ? "–" : call.history === null ? c.side.none : `${duration(c, call.history.p95Ms)} ${c.card.historyCount(call.history.count)}`;
	const calls = call === null ? "–" : String((call.history?.count ?? 0) + 1);
	return (
		<section className="lm-card" aria-label={c.card.label} data-id="observe-card" data-status={card.status} data-station={call?.station} style={{ "--fc": colourOf(card, call) } as CSSProperties}>
			<span className="sr-only" role="status" data-id="observe-card-live">
				{spoken}
			</span>
			<div className="lm-card-main">
				<div className="lm-card-k">
					<i className="lm-card-dot" aria-hidden="true" />
					<span className="lm-card-kind" data-id="observe-card-kind">
						{kind}
					</span>
					<span className="lm-pill" data-s={card.status} data-id="observe-card-status">
						{c.card.status[card.status]}
					</span>
				</div>
				<div className="lm-card-what" data-id="observe-card-what" title={what}>
					{what}
				</div>
				{/* Every row is always there (empty when it has nothing to say), so the card keeps its height as the work changes. */}
				<div className="lm-card-desc" data-id={desc === "" ? undefined : "observe-card-desc"} title={desc === "" ? undefined : desc}>
					{desc}
				</div>
				{showBar ? (
					<div className={`lm-bar${call?.overP95 === true ? " is-over" : ""}`} role="progressbar" aria-label={c.card.status[card.status]} data-id="observe-card-bar">
						<i />
					</div>
				) : (
					<div className="lm-bar is-off" aria-hidden="true" />
				)}
				<div className="lm-card-out" data-id={call === null ? undefined : "observe-card-output"} title={call === null ? undefined : `${c.card.output}: ${outputText(c, answer)}`}>
					{call !== null && (
						<>
							{c.card.output}: <b>{outputText(c, answer)}</b>
						</>
					)}
				</div>
			</div>
			<div className="lm-card-stats">
				<Stat icon="clock" label={runtimeLabel} value={runtime} id="observe-card-runtime" />
				<Stat icon="bars" label={c.card.p95} value={history} id="observe-card-history" over={call?.overP95 === true} />
				<Stat icon="repeat" label={c.card.calls} value={calls} id="observe-card-calls" />
				<div className="lm-warnx" data-id={call?.overP95 === true ? "observe-card-over" : undefined}>
					{call?.overP95 === true ? c.card.overP95 : ""}
				</div>
			</div>
			<div className="lm-card-trail">
				<div className="lm-card-head">
					<span className="lm-card-journey-label">{c.card.journey}</span>
					<button type="button" className="lm-btn" data-id="observe-card-more" disabled={detailId === null} onClick={() => detailId !== null && onDetail(detailId)}>
						{c.card.more}
					</button>
				</div>
				<Trail steps={card.journey} names={names} c={c} hide={hide} onPlace={onPlace} />
			</div>
		</section>
	);
}
