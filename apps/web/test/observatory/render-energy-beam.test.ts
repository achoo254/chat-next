// The energy beam that links the model, its subagents and the module a call
// runs at: it stays on its route, crackles only with motion on, and its pulses
// run the way the work flows. The canvas is a recorder of strokes and fills.
import { describe, expect, it } from "vitest";
import { paintEnergyBeam, paintEnergyBolt, type BeamStyle } from "../../src/machines/observatory/render/energy-beam.ts";
import type { Point } from "../../src/machines/observatory/render/scene-table.ts";

interface Mark {
	readonly kind: "stroke" | "fill";
	readonly points: readonly Point[];
}

function recorder(marks: Mark[]): CanvasRenderingContext2D {
	let path: Point[] = [];
	const target: Record<string | symbol, unknown> = {
		beginPath: () => {
			path = [];
		},
		moveTo: (x: number, y: number) => path.push([x, y]),
		lineTo: (x: number, y: number) => path.push([x, y]),
		arc: (x: number, y: number) => path.push([x, y]),
		stroke: () => marks.push({ kind: "stroke", points: path }),
		fill: () => marks.push({ kind: "fill", points: path }),
		createRadialGradient: () => ({ addColorStop: () => {} }),
	};
	return new Proxy(target, {
		get: (t, key) => (key in t ? t[key] : () => {}),
		set: (t, key, value) => {
			t[key] = value;
			return true;
		},
	}) as unknown as CanvasRenderingContext2D;
}

const ROUTE: readonly Point[] = [
	[0, 0],
	[200, 0],
];
const style = (over: Partial<BeamStyle>): BeamStyle => ({ colour: "#e796f3", t: 0, motion: true, width: 2, flow: "out", seed: 1, ...over });
const paint = (s: BeamStyle): Mark[] => {
	const marks: Mark[] = [];
	paintEnergyBeam(recorder(marks), ROUTE, s);
	return marks;
};
/** The pulse heads: the first dot of each pulse is its tail end, so take the x of every radial-glow fill's centre instead. */
const pulseXs = (marks: readonly Mark[]): number[] => marks.filter((m) => m.kind === "fill" && m.points.length === 1).map((m) => m.points[0]?.[0] ?? 0);

describe("energy beam", () => {
	it("with reduced motion is a still line on the route: no kinks, no pulses", () => {
		const marks = paint(style({ motion: false }));
		expect(marks.filter((m) => m.kind === "fill")).toEqual([]);
		for (const m of marks) for (const [, y] of m.points) expect(y).toBe(0);
	});

	it("crackles off the route but meets it at both ends", () => {
		const marks = paint(style({ t: 500 }));
		const strokes = marks.filter((m) => m.kind === "stroke");
		expect(strokes.some((m) => m.points.some(([, y]) => Math.abs(y) > 0.1))).toBe(true);
		for (const m of strokes) {
			expect(Math.abs(m.points[0]?.[1] ?? 1)).toBeLessThan(1e-6);
			expect(Math.abs(m.points[m.points.length - 1]?.[1] ?? 1)).toBeLessThan(1e-6);
		}
	});

	it("sends its pulses from the start of the route towards the end, and back when it receives", () => {
		const at = (t: number, flow: BeamStyle["flow"]): number[] => pulseXs(paint(style({ t, flow, seed: 0 })));
		const later = (flow: BeamStyle["flow"]): number[] => at(110, flow).map((x, k) => x - (at(100, flow)[k] ?? 0));
		for (const d of later("out")) expect(d).toBeGreaterThanOrEqual(0);
		for (const d of later("in")) expect(d).toBeLessThanOrEqual(0);
		expect(at(0, "both").length).toBe(2 * at(0, "out").length);
		expect(at(0, "none")).toEqual([]);
	});
});

describe("energy bolt (a result coming back)", () => {
	const bolt = (progress: number, motion = true): Mark[] => {
		const marks: Mark[] = [];
		paintEnergyBolt(recorder(marks), ROUTE, { colour: "#70b8ff", t: 300, motion, width: 2, seed: 3, progress });
		return marks;
	};
	/** The bright head: the last single-point fill before any landing ring. */
	const headX = (marks: readonly Mark[]): number => marks.filter((m) => m.kind === "fill" && m.points.length === 1).at(-1)?.points[0]?.[0] ?? Number.NaN;

	it("its head travels along the route as it progresses", () => {
		expect(headX(bolt(0.2))).toBeCloseTo(40);
		expect(headX(bolt(0.7))).toBeCloseTo(140);
	});

	it("its crackling body stays behind the head, never past it", () => {
		for (const m of bolt(0.5).filter((m) => m.kind === "stroke")) for (const [x] of m.points) expect(x).toBeLessThanOrEqual(100 + 1e-6);
	});

	it("opens a ring where it lands, and with reduced motion draws only its head", () => {
		const landing = bolt(0.95).filter((m) => m.kind === "stroke" && m.points.length === 1);
		expect(landing.map((m) => m.points[0])).toContainEqual([200, 0]);
		expect(bolt(0.95, false).filter((m) => m.kind === "stroke")).toEqual([]);
	});
});
