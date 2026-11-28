// An energy beam along a route on the Live Map: a soft halo, a crackling core
// that flickers like an electric arc, and bright pulses that run along it to
// show which way the work flows (from the caller into a module, or from the
// model to a subagent and the result back). With reduced motion it is a still,
// glowing line: no flicker and no pulses.
import { rgba } from "./ink.ts";
import { pathPoint, pathSlice } from "./road-geometry.ts";
import type { Point } from "./scene-table.ts";

export interface BeamStyle {
	/** The beam's colour (hex). */
	readonly colour: string;
	/** The animation clock (ms). */
	readonly t: number;
	readonly motion: boolean;
	/** The core's width in scene pixels; the halo and pulses scale with it. */
	readonly width: number;
	/** Pulses running from the route's start to its end (`out`), the other way (`in`), both, or none. */
	readonly flow: "out" | "in" | "both" | "none";
	/** Keeps two beams on the same route from flickering in step. */
	readonly seed: number;
	/** How long a pulse takes over the whole route (ms). */
	readonly pulseMs?: number;
}

/** Distance between the arc's kinks (scene pixels). */
const KINK_STEP = 11;
/** The arc takes a new shape this often (ms): fast enough to crackle, slow enough not to strobe. */
const FLICKER_MS = 70;
const PULSES = 3;

/** A stable pseudo-random value in [-1, 1) for an integer pair. */
function noise(a: number, b: number): number {
	const s = Math.sin(a * 12.9898 + b * 78.233) * 43758.5453;
	return (s - Math.floor(s)) * 2 - 1;
}

/** The route resampled every `step` pixels, each point with the leg's unit normal and its place along the route (0 to 1). */
function resample(path: readonly Point[], step: number): { x: number; y: number; nx: number; ny: number; u: number }[] {
	const legs: { a: Point; b: Point; len: number }[] = [];
	let total = 0;
	for (let i = 1; i < path.length; i++) {
		const a = path[i - 1];
		const b = path[i];
		if (a === undefined || b === undefined) continue;
		const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
		if (len === 0) continue;
		legs.push({ a, b, len });
		total += len;
	}
	const out: { x: number; y: number; nx: number; ny: number; u: number }[] = [];
	if (total === 0) return out;
	let walked = 0;
	for (const { a, b, len } of legs) {
		const dx = (b[0] - a[0]) / len;
		const dy = (b[1] - a[1]) / len;
		const n = Math.max(1, Math.round(len / step));
		for (let k = 0; k < n; k++) {
			const f = k / n;
			out.push({ x: a[0] + (b[0] - a[0]) * f, y: a[1] + (b[1] - a[1]) * f, nx: -dy, ny: dx, u: (walked + len * f) / total });
		}
		walked += len;
	}
	const last = legs[legs.length - 1];
	if (last !== undefined) {
		const dx = (last.b[0] - last.a[0]) / last.len;
		const dy = (last.b[1] - last.a[1]) / last.len;
		out.push({ x: last.b[0], y: last.b[1], nx: -dy, ny: dx, u: 1 });
	}
	return out;
}

function strokeRoute(c: CanvasRenderingContext2D, pts: readonly { x: number; y: number }[]): void {
	c.beginPath();
	pts.forEach((p, k) => (k === 0 ? c.moveTo(p.x, p.y) : c.lineTo(p.x, p.y)));
	c.stroke();
}

/** Where along the route (0 to 1) the point at `u` sits, as a point of the resampled route. */
function pointAt(pts: readonly { x: number; y: number; u: number }[], u: number): Point {
	const first = pts[0];
	if (first === undefined) return [0, 0];
	for (let i = 1; i < pts.length; i++) {
		const a = pts[i - 1] ?? first;
		const b = pts[i] ?? a;
		if (u <= b.u) {
			const f = b.u === a.u ? 1 : (u - a.u) / (b.u - a.u);
			return [a.x + (b.x - a.x) * f, a.y + (b.y - a.y) * f];
		}
	}
	const last = pts[pts.length - 1] ?? first;
	return [last.x, last.y];
}

/** One pulse: a bright head with a fading tail behind it, in the way it travels. */
function paintPulse(c: CanvasRenderingContext2D, pts: readonly { x: number; y: number; u: number }[], u: number, back: boolean, style: BeamStyle): void {
	const { colour, width } = style;
	// A pulse grows in as it leaves and fades as it arrives, so it never pops.
	const life = Math.sin(Math.PI * u);
	const tail = 0.07;
	for (let k = 5; k >= 0; k--) {
		const uu = back ? Math.min(1, u + (k * tail) / 5) : Math.max(0, u - (k * tail) / 5);
		const [x, y] = pointAt(pts, uu);
		c.beginPath();
		c.arc(x, y, Math.max(0.6, width * (k === 0 ? 1.5 : 1.25 - k * 0.18)), 0, Math.PI * 2);
		c.fillStyle = rgba(k === 0 ? "#ffffff" : colour, life * (k === 0 ? 0.95 : 0.6 - k * 0.1));
		c.fill();
	}
	const [hx, hy] = pointAt(pts, u);
	const glow = c.createRadialGradient(hx, hy, 0, hx, hy, width * 6);
	glow.addColorStop(0, rgba(colour, 0.55 * life));
	glow.addColorStop(1, rgba(colour, 0));
	c.fillStyle = glow;
	c.beginPath();
	c.arc(hx, hy, width * 6, 0, Math.PI * 2);
	c.fill();
}

/** Paints an energy beam along `path` (scene pixels). */
export function paintEnergyBeam(c: CanvasRenderingContext2D, path: readonly Point[], style: BeamStyle): void {
	const pts = resample(path, KINK_STEP);
	if (pts.length < 2) return;
	const { colour, width, motion, t, seed } = style;
	c.save();
	c.lineCap = "round";
	c.lineJoin = "round";
	c.setLineDash([]);
	// The halo: a wide faint glow and a narrower brighter one.
	c.shadowColor = colour;
	c.shadowBlur = width * 6;
	c.strokeStyle = rgba(colour, 0.14);
	c.lineWidth = width * 5;
	strokeRoute(c, pts);
	c.shadowBlur = 0;
	c.strokeStyle = rgba(colour, 0.32);
	c.lineWidth = width * 2.2;
	strokeRoute(c, pts);
	if (!motion) {
		c.strokeStyle = rgba(colour, 0.95);
		c.lineWidth = width;
		strokeRoute(c, pts);
		c.restore();
		return;
	}
	// The arc: two strands kink across the route, tapering to nothing at both ends, and take a new shape each flicker.
	const frame = Math.floor(t / FLICKER_MS);
	const amp = width * 1.8;
	for (const strand of [0, 1]) {
		const arc = pts.map((p, k) => {
			const taper = Math.sin(Math.PI * p.u);
			const off = noise(k + seed * 31 + strand * 101, frame) * amp * taper;
			return { x: p.x + p.nx * off, y: p.y + p.ny * off };
		});
		c.strokeStyle = rgba(colour, strand === 0 ? 0.95 : 0.55);
		c.lineWidth = strand === 0 ? width : width * 0.6;
		strokeRoute(c, arc);
	}
	// The white-hot centre line keeps the beam readable through the flicker.
	c.strokeStyle = "rgba(255,255,255,.7)";
	c.lineWidth = Math.max(0.6, width * 0.35);
	strokeRoute(c, pts);
	// The pulses: which way the work flows.
	const period = style.pulseMs ?? 1_100;
	const ways: boolean[] = style.flow === "none" ? [] : style.flow === "both" ? [false, true] : [style.flow === "in"];
	for (const back of ways) {
		for (let k = 0; k < PULSES; k++) {
			const phase = (((t + seed * 137) / period + k / PULSES + (back ? 0.5 / PULSES : 0)) % 1 + 1) % 1;
			paintPulse(c, pts, back ? 1 - phase : phase, back, style);
		}
	}
	c.restore();
}

export interface BoltStyle {
	readonly colour: string;
	/** The animation clock (ms). */
	readonly t: number;
	readonly motion: boolean;
	readonly width: number;
	readonly seed: number;
	/** How far the bolt has travelled along its route (0 to 1, eased). */
	readonly progress: number;
}

/** The share of the route the bolt's crackling body covers behind its head. */
const BOLT_LENGTH = 0.3;

/**
 * A call going out or its result coming back: a short crackling bolt runs
 * along `path` (from the caller to the module, or back), its head bright, and
 * flashes where it lands. With reduced motion only the head is drawn where it is.
 */
export function paintEnergyBolt(c: CanvasRenderingContext2D, path: readonly Point[], style: BoltStyle): void {
	if (path.length < 2) return;
	const { colour, width, progress: p } = style;
	// The bolt fades in as it leaves the module and out as it lands, so it never pops.
	const life = Math.min(1, p / 0.12, (1 - p) / 0.12 + 0.35);
	if (style.motion) {
		const body = pathSlice(path, p - BOLT_LENGTH, p);
		c.save();
		c.globalAlpha *= Math.max(0, life);
		paintEnergyBeam(c, body, { colour, t: style.t, motion: true, width, flow: "none", seed: style.seed });
		c.restore();
	}
	const [hx, hy] = pathPoint(path, p);
	c.save();
	const glow = c.createRadialGradient(hx, hy, 0, hx, hy, width * 8);
	glow.addColorStop(0, rgba(colour, 0.8));
	glow.addColorStop(1, rgba(colour, 0));
	c.fillStyle = glow;
	c.beginPath();
	c.arc(hx, hy, width * 8, 0, Math.PI * 2);
	c.fill();
	c.beginPath();
	c.arc(hx, hy, width * 1.6, 0, Math.PI * 2);
	c.fillStyle = "#ffffff";
	c.fill();
	// Landing: a ring opens where the result is taken in.
	if (style.motion && p > 0.82) {
		const k = (p - 0.82) / 0.18;
		const [ex, ey] = path[path.length - 1] ?? [hx, hy];
		c.beginPath();
		c.arc(ex, ey, width * (3 + 9 * k), 0, Math.PI * 2);
		c.strokeStyle = rgba(colour, 0.9 * (1 - k));
		c.lineWidth = Math.max(1, width * 0.8);
		c.stroke();
	}
	c.restore();
}
