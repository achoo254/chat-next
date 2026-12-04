// No invented numbers (ADR 0036): every number the analysis writes must be
// one the metrics_* tools returned in its turn, or follow from two
// values of one metric's series (with its target) as a difference or a
// percentage (a change on the period before, a share of the target),
// rounded as the text writes it. Dates and periods
// (30/11, 11/2026, 2026-11-30, a year), list markers and small counts (up
// to SMALL_COUNT: "3 nguồn") are not figures. A number written either way
// (1.234,5 or 1,234.5; 1.234 as a thousand or as a decimal) counts when one
// reading matches. The check runs in code before anything is posted.

/** Whole numbers up to this are counts, not figures. */
export const SMALL_COUNT = 10;
/** Values of one series paired for differences and percentages (the newest ones). */
const MAX_PAIRED = 400;

/** A number as the text writes it, and the values it may stand for with their decimals. */
interface Written {
	raw: string;
	readings: { value: number; decimals: number }[];
}

const DATE_SHAPES = [
	/\b\d{4}-\d{1,2}(?:-\d{1,2})?\b/g, // 2026-11-30, 2026-11
	/\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/g, // 30/11, 30/11/2026, 11/2026 (first part)
	/\b\d{1,2}\/\d{4}\b/g, // 11/2026
	/\b(?:19|20)\d{2}\b/g, // a year
	/^\s*\d{1,3}[.)]\s/gm, // a list marker
];

/** `text` with its dates, years and list markers blanked. */
function withoutDates(text: string): string {
	let out = text;
	for (const shape of DATE_SHAPES) out = out.replace(shape, (m) => " ".repeat(m.length));
	return out;
}

function reading(digits: string, decimalSep: "." | "," | ""): { value: number; decimals: number } | undefined {
	let body = digits;
	if (decimalSep !== "") {
		const thousands = decimalSep === "," ? "." : ",";
		body = body.split(thousands).join("");
		const parts = body.split(decimalSep);
		if (parts.length > 2) return undefined;
		const value = Number(`${parts[0]}.${parts[1] ?? ""}`);
		return Number.isFinite(value) ? { value, decimals: (parts[1] ?? "").length } : undefined;
	}
	const value = Number(body.replace(/[.,]/g, ""));
	return Number.isFinite(value) ? { value, decimals: 0 } : undefined;
}

/** The numbers `text` writes (not dates, years or list markers; not part of a word like Q4). */
export function writtenNumbers(text: string): Written[] {
	const out: Written[] = [];
	for (const m of withoutDates(text).matchAll(/(?<![\p{L}\d.,])[-+−]?\d[\d.,]*/gu)) {
		const raw = m[0].replace(/[.,]+$/, "");
		const sign = /^[-−]/.test(raw) ? -1 : 1;
		const digits = raw.replace(/^[-+−]/, "");
		const readings: { value: number; decimals: number }[] = [];
		for (const sep of [",", ".", ""] as const) {
			if (sep !== "" && !digits.includes(sep)) continue;
			const r = reading(digits, sep);
			if (r && !readings.some((x) => x.value === r.value && x.decimals === r.decimals)) readings.push({ value: sign * r.value, decimals: r.decimals });
		}
		if (readings.length > 0) out.push({ raw, readings });
	}
	return out;
}

/** Every number the tools' results hold (their JSON writes decimals with a dot): what a text may write as it is. */
export function toolNumbers(texts: readonly string[]): number[] {
	const seen = new Set<number>();
	for (const t of texts) {
		for (const m of t.matchAll(/-?\d+(?:\.\d+)?/g)) {
			const n = Number(m[0]);
			if (Number.isFinite(n)) seen.add(n);
		}
	}
	return [...seen];
}

function decimal(v: unknown): number | undefined {
	if (typeof v !== "string" || !/^-?\d+(?:\.\d+)?$/.test(v)) return undefined;
	return Number(v);
}

/** The values of each metric series of metrics_series results (with its target): what differences and percentages are taken within. */
export function seriesValues(texts: readonly string[]): number[][] {
	const out: number[][] = [];
	const walk = (node: unknown): void => {
		if (Array.isArray(node)) {
			for (const item of node) walk(item);
			return;
		}
		if (typeof node !== "object" || node === null) return;
		const obj = node as Record<string, unknown>;
		if (Array.isArray(obj.points)) {
			const values: number[] = [];
			const target = decimal(obj.target);
			if (target !== undefined) values.push(target);
			for (const p of obj.points) {
				if (typeof p !== "object" || p === null) continue;
				const point = p as Record<string, unknown>;
				const v = decimal(point.value);
				if (v !== undefined) values.push(v);
				if (Array.isArray(point.sources)) {
					for (const src of point.sources) {
						const sv = typeof src === "object" && src !== null ? decimal((src as Record<string, unknown>).value) : undefined;
						if (sv !== undefined) values.push(sv);
					}
				}
			}
			out.push(values.slice(-MAX_PAIRED));
			return;
		}
		for (const v of Object.values(obj)) walk(v);
	};
	for (const t of texts) {
		try {
			walk(JSON.parse(t));
		} catch {
			// Not JSON (an error text): nothing to pair.
		}
	}
	return out;
}

/** The figures a text may write: the tool numbers, and the differences and percentages of two values of one series. */
function figures(texts: readonly string[]): number[] {
	const out = new Set<number>(toolNumbers(texts));
	for (const values of seriesValues(texts)) {
		for (const x of values) {
			for (const y of values) {
				if (x === y) continue;
				out.add(x - y);
				if (y !== 0) {
					out.add((x / y - 1) * 100);
					out.add((x / y) * 100);
				}
			}
		}
	}
	return [...out];
}

function matches(r: { value: number; decimals: number }, candidates: readonly number[]): boolean {
	const tolerance = 0.5 * 10 ** -r.decimals + 1e-9;
	const t = Math.abs(r.value);
	return candidates.some((c) => Math.abs(Math.abs(c) - t) <= tolerance);
}

/** The numbers of `text` that no tool result accounts for, as the text writes them. */
export function unknownNumbers(text: string, toolTexts: readonly string[]): string[] {
	const candidates = figures(toolTexts);
	const out: string[] = [];
	for (const w of writtenNumbers(text)) {
		const small = w.readings.some((r) => r.decimals === 0 && Math.abs(r.value) <= SMALL_COUNT);
		if (small || w.readings.some((r) => matches(r, candidates))) continue;
		if (!out.includes(w.raw)) out.push(w.raw);
	}
	return out;
}
