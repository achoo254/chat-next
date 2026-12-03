// Pure helpers of the metric boards screens: periods, formatting, the chart
// and the tile order. No React, no requests (tested in
// test/metrics/metrics-model.test.ts).
import type { Aggregate, Change, MetricPeriod, SeriesPoint, ViewPeriod } from "./metrics-api.ts";

/** A calendar day (month 1–12). */
export interface Day {
	readonly year: number;
	readonly month: number;
	readonly day: number;
}

export function parseDay(value: string): Day | null {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
	if (m === null) return null;
	const [, y, mo, d] = m;
	return { year: Number(y), month: Number(mo), day: Number(d) };
}

export function formatDay(d: Day): string {
	return `${String(d.year).padStart(4, "0")}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`;
}

const utc = (d: Day): Date => new Date(Date.UTC(d.year, d.month - 1, d.day));
const fromUtc = (t: Date): Day => ({ year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate() });

/** Today in Asia/Saigon (the time zone periods are counted in). */
export function todayInSaigon(now: Date): Day {
	return fromUtc(new Date(now.getTime() + 7 * 3600_000));
}

/** The first day of the view period holding d (weeks start on Monday). */
export function periodStart(d: Day, view: ViewPeriod): Day {
	switch (view) {
		case "day":
			return d;
		case "week": {
			const t = utc(d);
			return fromUtc(new Date(t.getTime() - ((t.getUTCDay() + 6) % 7) * 86_400_000));
		}
		case "month":
			return { year: d.year, month: d.month, day: 1 };
		case "quarter":
			return { year: d.year, month: Math.floor((d.month - 1) / 3) * 3 + 1, day: 1 };
	}
}

/** The period wording of the screens' copy (copy.period). */
export interface PeriodWords {
	readonly day: (d: number, m: number, y: number) => string;
	readonly week: (d: number, m: number, y: number) => string;
	readonly month: (m: number, y: number) => string;
	readonly quarter: (q: number, y: number) => string;
}

/** The view period holding d in words: «2/12/2026», «Tuần từ 30/11/2026», «Tháng 12/2026», «Quý 4/2026». */
export function periodLabel(words: PeriodWords, view: ViewPeriod, d: Day): string {
	const s = periodStart(d, view);
	switch (view) {
		case "day":
			return words.day(s.day, s.month, s.year);
		case "week":
			return words.week(s.day, s.month, s.year);
		case "month":
			return words.month(s.month, s.year);
		case "quarter":
			return words.quarter(Math.floor((s.month - 1) / 3) + 1, s.year);
	}
}

/**
 * The period of a stored value of a week, month or quarter metric in words
 * («Tháng 12/2026», not its first day, which reads as a value of that day);
 * null for a day or point metric, whose values are shown by their date.
 */
export function valuePeriodLabel(words: PeriodWords, period: MetricPeriod, start: Day): string | null {
	return period === "day" || period === "point" ? null : periodLabel(words, period, start);
}

/** The start of the view period `steps` periods after (or before, negative) the one holding d. */
export function shiftPeriod(d: Day, view: ViewPeriod, steps: number): Day {
	const start = periodStart(d, view);
	switch (view) {
		case "day":
			return fromUtc(new Date(utc(start).getTime() + steps * 86_400_000));
		case "week":
			return fromUtc(new Date(utc(start).getTime() + steps * 7 * 86_400_000));
		case "month":
			return fromUtc(new Date(Date.UTC(start.year, start.month - 1 + steps, 1)));
		case "quarter":
			return fromUtc(new Date(Date.UTC(start.year, start.month - 1 + 3 * steps, 1)));
	}
}

/** Days from a to b. */
export function daysBetween(a: Day, b: Day): number {
	return Math.round((utc(b).getTime() - utc(a).getTime()) / 86_400_000);
}

/**
 * Whether the period of kind `period` starting at `start` (YYYY-MM-DD) is
 * still running on `today`. The server then compares it like for like: the
 * period before and a year before only up to the same day (ADR 0036).
 */
export function periodRunning(start: string, period: MetricPeriod, today: Day): boolean {
	const d = parseDay(start);
	if (d === null) return false;
	const next = shiftPeriod(d, period === "point" ? "day" : period, 1);
	return daysBetween(d, today) >= 0 && daysBetween(today, next) > 0;
}

/** Whether a unit counts millions ("tr", "triệu"), which read as billions ("tỷ") from 1 000 up. */
function inMillions(unit: string): boolean {
	const u = unit.trim().toLowerCase();
	return u === "tr" || u === "triệu";
}

const BILLION = "tỷ";

/**
 * A decimal shown in the locale's digits with at most 2 fraction digits,
 * then its unit; millions from 1 000 up show as billions ("6,06 tỷ", not
 * "6.063 tr"). Only the display changes: values stay in their own unit.
 */
export function formatValue(value: string, unit: string, locale: string): string {
	if (value === "") return "—";
	const n = Number(value);
	if (!Number.isFinite(n)) return value;
	const billions = inMillions(unit) && Math.abs(n) >= 1000;
	const text = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(billions ? n / 1000 : n);
	if (billions) return `${text} ${BILLION}`;
	if (unit === "") return text;
	return unit === "%" ? `${text}%` : `${text} ${unit}`;
}

/**
 * The labels of a chart's scale: in billions when the unit counts millions
 * and the scale reaches 1 000 ("0", "2 tỷ", "4 tỷ"), short numbers otherwise.
 */
export function tickLabels(values: readonly number[], unit: string, locale: string): string[] {
	const billions = inMillions(unit) && values.some((v) => Math.abs(v) >= 1000);
	if (billions) {
		const f = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
		return values.map((v) => (v === 0 ? f.format(0) : `${f.format(v / 1000)} ${BILLION}`));
	}
	const f = new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 });
	return values.map((v) => f.format(v));
}

/** A change as shown: "+12,5%", the word for "new", or "" when not available. */
export function formatChange(c: Change, locale: string, newWord: string): string {
	if (!c.available) return "";
	if (c.isNew) return newWord;
	const text = new Intl.NumberFormat(locale, { maximumFractionDigits: 1, signDisplay: "exceptZero" }).format(c.percent);
	return `${text}%`;
}

/** "up", "down" or "" (unchanged, new or not available). */
export function changeTone(c: Change): "up" | "down" | "" {
	if (!c.available || c.isNew || c.percent === 0) return "";
	return c.percent > 0 ? "up" : "down";
}

/** A percentage of target as shown ("98,6%"). */
export function formatPercent(n: number, locale: string): string {
	return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(n)}%`;
}

/** The values of a series placed on the days of its period: running totals for a summed metric, the values themselves otherwise. */
export function cumulative(points: readonly SeriesPoint[], start: string, aggregate: Aggregate): { readonly x: number; readonly y: number }[] {
	const from = parseDay(start);
	if (from === null) return [];
	let total = 0;
	const out: { x: number; y: number }[] = [];
	for (const p of [...points].sort((a, b) => a.periodStart.localeCompare(b.periodStart))) {
		const d = parseDay(p.periodStart);
		const v = Number(p.value);
		if (d === null || !Number.isFinite(v)) continue;
		total = aggregate === "sum" ? total + v : v;
		out.push({ x: daysBetween(from, d), y: total });
	}
	return out;
}

/** Days in the view period starting at start (the chart's width). */
export function periodLength(start: string, view: ViewPeriod): number {
	const d = parseDay(start);
	if (d === null) return 1;
	return Math.max(1, daysBetween(d, shiftPeriod(d, view, 1)));
}

/** A value placed on the chart: its day in the period (x) and value (y), and where it is drawn. */
export interface ChartPoint {
	readonly day: number;
	readonly value: number;
	readonly cx: number;
	readonly cy: number;
}

export interface ChartGeometry {
	readonly current: string;
	readonly previous: string;
	/** The same values as the lines, one per point, for the hover readout. */
	readonly currentPoints: readonly ChartPoint[];
	readonly previousPoints: readonly ChartPoint[];
	/** The y of each tick, top to bottom, with its value. */
	readonly ticks: readonly { readonly y: number; readonly value: number }[];
	/** The y of the target line, null when there is none or it is off scale. */
	readonly target: number | null;
	readonly last: { readonly x: number; readonly y: number } | null;
}

/** Nice round tick step for a range. */
function niceStep(range: number, count: number): number {
	const raw = range / Math.max(1, count);
	const power = 10 ** Math.floor(Math.log10(raw));
	const n = raw / power;
	return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * power;
}

/** The polylines of two series on a width × height box with room for labels on the left (pad) and below. */
export function chartGeometry(
	current: readonly { x: number; y: number }[],
	previous: readonly { x: number; y: number }[],
	days: number,
	target: number | null,
	box: { readonly width: number; readonly height: number; readonly left: number; readonly bottom: number },
): ChartGeometry {
	const values = [...current, ...previous].map((p) => p.y);
	if (target !== null) values.push(target);
	const lo = Math.min(0, ...values);
	const hiRaw = Math.max(0, ...values);
	const step = niceStep(hiRaw - lo || 1, 3);
	const hi = Math.ceil(hiRaw / step) * step || step;
	const low = Math.floor(lo / step) * step;
	const plotH = box.height - box.bottom - 8;
	const plotW = box.width - box.left - 8;
	const xOf = (x: number) => box.left + (days <= 1 ? 0 : (x / (days - 1)) * plotW);
	const yOf = (y: number) => 8 + plotH - ((y - low) / (hi - low)) * plotH;
	const place = (pts: readonly { x: number; y: number }[]): ChartPoint[] => pts.map((p) => ({ day: p.x, value: p.y, cx: xOf(p.x), cy: yOf(p.y) }));
	const line = (pts: readonly ChartPoint[]) => pts.map((p) => `${p.cx.toFixed(1)},${p.cy.toFixed(1)}`).join(" ");
	const currentPoints = place(current);
	const previousPoints = place(previous);
	const ticks: { y: number; value: number }[] = [];
	for (let v = hi; v >= low - step / 2; v -= step) ticks.push({ y: yOf(v), value: v });
	const end = current[current.length - 1];
	return {
		current: line(currentPoints),
		previous: line(previousPoints),
		currentPoints,
		previousPoints,
		ticks,
		target: target === null ? null : yOf(target),
		last: end === undefined ? null : { x: xOf(end.x), y: yOf(end.y) },
	};
}

/** The point drawn nearest to x across, or null when there is none. */
export function nearestPoint(points: readonly ChartPoint[], x: number): ChartPoint | null {
	let best: ChartPoint | null = null;
	for (const p of points) if (best === null || Math.abs(p.cx - x) < Math.abs(best.cx - x)) best = p;
	return best;
}

/** The day `days` days after start (YYYY-MM-DD), or null when start is not a day. */
export function dayAfter(start: string, days: number): Day | null {
	const d = parseDay(start);
	return d === null ? null : fromUtc(new Date(utc(d).getTime() + days * 86_400_000));
}

/** Moves the item at from to to (both indexes of ids); the others keep their order. */
export function moveItem<T>(items: readonly T[], from: number, to: number): T[] {
	const out = [...items];
	if (from < 0 || from >= out.length || to < 0 || to >= out.length || from === to) return out;
	const [moved] = out.splice(from, 1);
	if (moved !== undefined) out.splice(to, 0, moved);
	return out;
}

/** Ranks metric periods for the view picker. */
export const PERIOD_RANK: Readonly<Record<MetricPeriod, number>> = { day: 0, point: 0, week: 1, month: 2, quarter: 3 };

/** A fresh operation id for a write the user started once. */
export function opId(): string {
	return typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now().toString(36)}.${Math.random().toString(36).slice(2)}`;
}

/** A field key not yet in keys ("f1", "f2", …). */
export function nextFieldKey(keys: readonly string[]): string {
	for (let i = 1; ; i++) {
		const key = `f${i}`;
		if (!keys.includes(key)) return key;
	}
}

/** A plain decimal the server accepts ("1234.5"), from what was typed ("1.234,5" or "1234.5"); null when it is none. */
export function typedDecimal(text: string): string | null {
	const t = text.trim().replace(/\s/g, "");
	if (/^-?\d+(\.\d+)?$/.test(t)) return t;
	if (/^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(t) || /^-?\d+,\d+$/.test(t)) return t.replace(/\./g, "").replace(",", ".");
	return null;
}

/** The A1 name of a 0-based column and row of a sheet (column 26 is AA). */
export function cellName(col: number, row: number): string {
	let name = "";
	for (let c = col + 1; c > 0; c = Math.floor((c - 1) / 26)) name = String.fromCharCode(65 + ((c - 1) % 26)) + name;
	return `${name}${row + 1}`;
}
