// Numbers in report messages for metric boards (ADR 0036): number tokens,
// labels, headings, periods and unit conversion. The normative rules and the
// shared test vectors live in spec/metric-numbers; the Go twin is
// server/internal/metrics/reader. The web uses this to preview a template
// while the user marks numbers; the server alone reads messages.

/** A number token of one line: start and end are UTF-16 offsets in the line (end past the unit). */
export interface MetricNumber {
	readonly start: number;
	readonly end: number;
	/** Canonical decimal, e.g. "-1234.5". */
	readonly value: string;
	/** "", "%", "k", "tr" or "tỷ". */
	readonly unit: string;
}

export type MetricPeriodKind = "day" | "month" | "quarter";

export interface MetricPeriod {
	readonly kind: MetricPeriodKind;
	readonly year: number;
	readonly month: number;
	readonly day: number;
}

export type MetricAlignPeriod = "day" | "week" | "month" | "quarter" | "point";

const UNIT_SPELLINGS: ReadonlyArray<readonly [string, string]> = [
	["triệu", "tr"],
	["tr", "tr"],
	["tỷ", "tỷ"],
	["tỉ", "tỷ"],
	["k", "k"],
	["%", "%"],
];
const MAX_UNIT_CODE_POINTS = 8;

const LETTER = /\p{L}/u;
const NONSPACING_MARK = /\p{Mn}/u;
const DECIMAL_DIGIT = /\p{Nd}/u;
const UPPER = /\p{Lu}/u;
const WHITE_SPACE = /\p{White_Space}/u;
const WHITE_SPACE_RUN = /\p{White_Space}+/u;

function isAsciiDigit(c: string | undefined): boolean {
	return c !== undefined && c >= "0" && c <= "9";
}

function isWord(c: string | undefined): boolean {
	return c !== undefined && (LETTER.test(c) || DECIMAL_DIGIT.test(c) || NONSPACING_MARK.test(c));
}

function isSign(c: string | undefined): boolean {
	return c === "+" || c === "-" || c === "−";
}

function isSpace(c: string | undefined): boolean {
	return c !== undefined && WHITE_SPACE.test(c);
}

/** Number tokens of one line, in order (spec/metric-numbers/SPEC.md, «Số»). */
export function metricNumbers(line: string): MetricNumber[] {
	const chars = Array.from(line);
	const n = chars.length;
	// utf16At[i] is the UTF-16 offset of code point i.
	const utf16At: number[] = [];
	let offset = 0;
	for (const c of chars) {
		utf16At.push(offset);
		offset += c.length;
	}
	utf16At.push(offset);
	let firstNonSpace = n;
	for (let i = 0; i < n; i++) {
		if (!isSpace(chars[i])) {
			firstNonSpace = i;
			break;
		}
	}
	const out: MetricNumber[] = [];
	let i = 0;
	while (i < n) {
		const start = i;
		const prev = i > 0 ? chars[i - 1] : undefined;
		let negative = false;
		let j: number;
		if (isSign(chars[i]) && isAsciiDigit(chars[i + 1]) && (prev === undefined || !isWord(prev))) {
			negative = chars[i] !== "+";
			j = i + 1;
		} else if (isAsciiDigit(chars[i]) && (prev === undefined || (!isWord(prev) && prev !== "." && prev !== ",")) && !isPeriodTail(chars, i)) {
			j = i;
		} else {
			i++;
			continue;
		}
		let k = j;
		while (k < n && (isAsciiDigit(chars[k]) || ((chars[k] === "." || chars[k] === ",") && isAsciiDigit(chars[k + 1])))) {
			k++;
		}
		if ((chars[k] === "/" || chars[k] === ":") && isAsciiDigit(chars[k + 1])) {
			while (k < n && (isAsciiDigit(chars[k]) || chars[k] === "/" || chars[k] === ":" || chars[k] === "." || chars[k] === ",")) {
				k++;
			}
			i = k;
			continue;
		}
		if (
			!negative &&
			start === firstNonSpace &&
			(chars[k] === ")" || (chars[k] === "." && (k + 1 === n || isSpace(chars[k + 1]))))
		) {
			i = k + 1;
			continue;
		}
		const value = canonical(chars.slice(j, k).join(""), negative);
		if (value === undefined) {
			i = k;
			continue;
		}
		const [unit, end] = unitAt(chars, k);
		if (end === k && isWord(chars[k])) {
			while (k < n && isWord(chars[k])) k++;
			i = k;
			continue;
		}
		out.push({ start: utf16At[start] ?? 0, end: utf16At[end] ?? 0, value, unit });
		i = end;
	}
	return out;
}

/** Digits glued by "/" to a word (the "2026" of "T3/2026" or "Q4/2026"): the tail of a period, not a number. */
function isPeriodTail(chars: readonly string[], i: number): boolean {
	return i >= 2 && chars[i - 1] === "/" && isWord(chars[i - 2]);
}

function unitAt(chars: string[], k: number): [string, number] {
	let at = k;
	if (chars[at] === " " || chars[at] === " ") at++;
	for (let m = Math.min(MAX_UNIT_CODE_POINTS, chars.length - at); m >= 1; m--) {
		const end = at + m;
		if (end < chars.length && isWord(chars[end])) continue;
		const got = chars.slice(at, end).join("").toLowerCase().normalize("NFC");
		for (const [spelling, unit] of UNIT_SPELLINGS) {
			if (got === spelling) return [unit, end];
		}
	}
	return ["", k];
}

function count(s: string, c: string): number {
	return s.split(c).length - 1;
}

function canonical(body: string, negative: boolean): string | undefined {
	const dots = count(body, ".");
	const commas = count(body, ",");
	let thousands = "";
	let decimal = "";
	if (dots > 0 && commas > 0) {
		if (body.lastIndexOf(".") > body.lastIndexOf(",")) {
			thousands = ",";
			decimal = ".";
		} else {
			thousands = ".";
			decimal = ",";
		}
		if (count(body, decimal) !== 1) return undefined;
	} else if (dots > 1) {
		thousands = ".";
	} else if (dots === 1) {
		if (body.length - body.indexOf(".") - 1 === 3) thousands = ".";
		else decimal = ".";
	} else if (commas > 1) {
		thousands = ",";
	} else if (commas === 1) {
		decimal = ",";
	}
	let intPart = body;
	let frac = "";
	if (decimal !== "") {
		const at = body.indexOf(decimal);
		intPart = body.slice(0, at);
		frac = body.slice(at + 1);
	}
	if (thousands !== "") {
		const groups = intPart.split(thousands);
		for (const [gi, g] of groups.entries()) {
			if (g === "" || (gi > 0 && g.length !== 3) || (gi === 0 && g.length > 3)) return undefined;
		}
		intPart = groups.join("");
	}
	return formatDecimal(negative, intPart, frac);
}

function formatDecimal(negative: boolean, intDigits: string, fracDigits: string): string {
	const intPart = intDigits.replace(/^0+/, "") || "0";
	const frac = fracDigits.replace(/0+$/, "");
	const out = frac === "" ? intPart : `${intPart}.${frac}`;
	return negative && out !== "0" ? `-${out}` : out;
}

const UNIT_EXPONENT: ReadonlyMap<string, number> = new Map([
	["", 0],
	["k", 3],
	["tr", 6],
	["tỷ", 9],
]);

/** Expresses value (canonical decimal, in unit from) in unit to; undefined when the units do not convert. */
export function convertMetricUnit(value: string, from: string, to: string): string | undefined {
	if (from === "%" || to === "%") {
		if (to !== "%" || (from !== "%" && from !== "")) return undefined;
		return value;
	}
	const fromExp = UNIT_EXPONENT.get(from);
	if (fromExp === undefined) return undefined;
	return shiftDecimal(value, fromExp - (UNIT_EXPONENT.get(to) ?? 0));
}

function shiftDecimal(value: string, n: number): string {
	const negative = value.startsWith("-");
	const unsigned = negative ? value.slice(1) : value;
	const dot = unsigned.indexOf(".");
	const intPart = dot < 0 ? unsigned : unsigned.slice(0, dot);
	const frac = dot < 0 ? "" : unsigned.slice(dot + 1);
	const digits = intPart + frac;
	const point = intPart.length + n;
	if (point <= 0) return formatDecimal(negative, "0", "0".repeat(-point) + digits);
	if (point >= digits.length) return formatDecimal(negative, digits + "0".repeat(point - digits.length), "");
	return formatDecimal(negative, digits.slice(0, point), digits.slice(point));
}

/** The label of an anchor or a heading (spec/metric-numbers/SPEC.md, «Nhãn»). */
export function metricLabel(text: string): string {
	const lowered = text.toLowerCase().normalize("NFC");
	let cleaned = "";
	for (const c of lowered) {
		cleaned += LETTER.test(c) || NONSPACING_MARK.test(c) || DECIMAL_DIGIT.test(c) ? c : " ";
	}
	return cleaned
		.split(WHITE_SPACE_RUN)
		.filter((word) => word !== "" && !Array.from(word).some((c) => DECIMAL_DIGIT.test(c)))
		.join(" ");
}

function countLetters(text: string): { letters: number; upper: number } {
	let letters = 0;
	let upper = 0;
	for (const c of text) {
		if (LETTER.test(c)) {
			letters++;
			if (UPPER.test(c)) upper++;
		}
	}
	return { letters, upper };
}

/** Glyphs that start a list item; "-", "*" and "+" do when a space follows. */
const BULLET_GLYPHS: ReadonlySet<string> = new Set(Array.from("•◦▪▫‣·●○■□►▸▶➤➢→–—"));
const BULLETS_WITH_SPACE: ReadonlySet<string> = new Set(["-", "*", "+"]);

function startsWithBullet(trimmed: string): boolean {
	const [first, second] = Array.from(trimmed);
	if (first === undefined) return false;
	return BULLET_GLYPHS.has(first) || (BULLETS_WITH_SPACE.has(first) && isSpace(second));
}

function colonOutsideParens(text: string): boolean {
	let depth = 0;
	for (const c of text) {
		if (c === "(") depth++;
		else if (c === ")" && depth > 0) depth--;
		else if (c === ":" && depth === 0) return true;
	}
	return false;
}

/** Whether a line opens a block (spec/metric-numbers/SPEC.md, «Tiêu đề»). */
export function isMetricHeading(line: string): boolean {
	if (metricNumbers(line).length > 0) return false;
	const trimmed = line.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
	if (startsWithBullet(trimmed)) return false;
	const { letters, upper } = countLetters(trimmed);
	if (letters < 3) return false;
	if (trimmed.startsWith("#") || trimmed.endsWith(":") || upper * 10 >= letters * 6) return true;
	const paren = trimmed.indexOf("(");
	const head = countLetters(paren < 0 ? trimmed : trimmed.slice(0, paren));
	if (head.letters >= 3 && head.upper === head.letters && !colonOutsideParens(trimmed)) return true;
	return parseMetricPeriod(line, { year: 2000, month: 1, day: 1 }) !== undefined;
}

const BEFORE = String.raw`(?:^|[^\p{L}\p{N}])`;
const BEFORE_NO_SLASH = String.raw`(?:^|[^\p{L}\p{N}/])`;
const AFTER = String.raw`(?:$|[^\p{L}\p{N}/])`;

const RANGE = new RegExp(
	BEFORE_NO_SLASH + String.raw`(\d{1,2})/(\d{1,2})(?:/(\d{4}))?[ \t]*(?:-|–|—|đến|tới)[ \t]*(\d{1,2})/(\d{1,2})(?:/(\d{4}))?` + AFTER,
	"u",
);
const DATE = new RegExp(BEFORE_NO_SLASH + String.raw`(\d{1,2})/(\d{1,2})/(\d{4})` + AFTER, "u");
const QUARTER_YEAR = new RegExp(
	BEFORE + String.raw`(?:quý|q)[ \t]*([1-4])(?:[ \t]*/[ \t]*|[ \t]+năm[ \t]+|[ \t]+)(\d{4})` + AFTER,
	"u",
);
const QUARTER = new RegExp(BEFORE + String.raw`(?:quý|q)[ \t]*([1-4])` + AFTER, "u");
const MONTH_YEAR = new RegExp(BEFORE_NO_SLASH + String.raw`(?:tháng[ \t]*|t)?(\d{1,2})/(\d{4})` + AFTER, "u");
const MONTH = new RegExp(BEFORE + String.raw`(?:tháng[ \t]*|t)(\d{1,2})` + AFTER, "u");
const DAY_MONTH = new RegExp(BEFORE_NO_SLASH + String.raw`(\d{1,2})/(\d{1,2})` + AFTER, "u");

/** A calendar date (month 1–12). */
export interface MetricDate {
	readonly year: number;
	readonly month: number;
	readonly day: number;
}

function daysIn(year: number, month: number): number {
	return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Whether a text names a full date (dd/mm/yyyy, alone or in a range). */
export function hasFullMetricDate(text: string): boolean {
	return DATE.test(text);
}

/** The period a heading names, against the date the message was written (spec/metric-numbers/SPEC.md, «Kỳ»). */
export function parseMetricPeriod(heading: string, ref: MetricDate): MetricPeriod | undefined {
	return parseMetricSpan(heading, ref)?.period;
}

/** A period a heading names with the last day it covers. */
interface MetricSpan {
	readonly period: MetricPeriod;
	readonly last: MetricDate;
}

function dayNumber(d: MetricDate): number {
	return Date.UTC(d.year, d.month - 1, d.day);
}

function dateOf(ms: number): MetricDate {
	const d = new Date(ms);
	return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/**
 * The date a header line's values are as of, as a day period
 * (spec/metric-numbers/SPEC.md, «Mẫu»): the date it names; for a range, the
 * day before the message was sent (ref is its send day in Asia/Saigon) when
 * sent, else the range's end. A bot sends a range report the day after its
 * figures close, which may be days after the range ends (a weekly sent
 * Monday holds the month-to-date of Sunday): the later of the range end and
 * the day before sending, never after that day, is always the day before
 * sending.
 */
export function metricAsOf(header: string, ref: MetricDate, sent: boolean): MetricPeriod | undefined {
	const span = parseMetricSpan(header, ref);
	if (span === undefined) return undefined;
	if (span.period.kind !== "day") return span.period;
	if (sent && parseMetricStart(header, ref)?.rangeEnd !== undefined) {
		return { kind: "day", ...dateOf(Date.UTC(ref.year, ref.month - 1, ref.day - 1)) };
	}
	return { kind: "day", ...span.last };
}

/** Whether the period a heading names (its whole range, month or quarter) holds a day. */
export function metricPeriodHolds(heading: string, ref: MetricDate, day: MetricDate): boolean {
	const span = parseMetricSpan(heading, ref);
	if (span === undefined) return false;
	const d = dayNumber(day);
	return d >= dayNumber(span.period) && d <= dayNumber(span.last);
}

/**
 * parseMetricPeriod with the last day of the period: the day itself, the
 * end of a range (in the start's year, or the next when it falls earlier in
 * the calendar; the start's day when the end is not a date), the last day
 * of a month or a quarter.
 */
function parseMetricSpan(heading: string, ref: MetricDate): MetricSpan | undefined {
	const found = parseMetricStart(heading, ref);
	if (found === undefined) return undefined;
	const { period, rangeEnd } = found;
	if (period.kind === "month") return { period, last: dateOf(Date.UTC(period.year, period.month, 0)) };
	if (period.kind === "quarter") return { period, last: dateOf(Date.UTC(period.year, period.month + 2, 0)) };
	if (rangeEnd === undefined) return { period, last: period };
	const year = rangeEnd.month < period.month || (rangeEnd.month === period.month && rangeEnd.day < period.day) ? period.year + 1 : period.year;
	if (rangeEnd.month < 1 || rangeEnd.month > 12 || rangeEnd.day < 1 || rangeEnd.day > daysIn(year, rangeEnd.month)) return { period, last: period };
	return { period, last: { year, month: rangeEnd.month, day: rangeEnd.day } };
}

/** The period a heading names and, for a range, the month and day it ends on. */
function parseMetricStart(heading: string, ref: MetricDate): { period: MetricPeriod; rangeEnd?: { month: number; day: number } } | undefined {
	const s = heading.toLowerCase().normalize("NFC");
	const num = (v: string | undefined): number => (v === undefined || v === "" ? 0 : Number.parseInt(v, 10));
	const day = (yearIn: number, m: number, d: number, hasYear: boolean): MetricPeriod | undefined => {
		let y = yearIn;
		if (!hasYear) {
			y = ref.year;
			if (m > ref.month || (m === ref.month && d > ref.day)) y--;
		}
		if (m < 1 || m > 12 || d < 1 || d > daysIn(y, m)) return undefined;
		return { kind: "day", year: y, month: m, day: d };
	};
	const month = (yearIn: number, m: number, hasYear: boolean): MetricPeriod | undefined => {
		let y = yearIn;
		if (!hasYear) {
			y = ref.year;
			if (m > ref.month) y--;
		}
		if (m < 1 || m > 12) return undefined;
		return { kind: "month", year: y, month: m, day: 1 };
	};
	const quarter = (yearIn: number, q: number, hasYear: boolean): MetricPeriod => {
		let y = yearIn;
		if (!hasYear) {
			y = ref.year;
			if ((q - 1) * 3 + 1 > ref.month) y--;
		}
		return { kind: "quarter", year: y, month: (q - 1) * 3 + 1, day: 1 };
	};
	const only = (period: MetricPeriod | undefined) => (period === undefined ? undefined : { period });
	let m = RANGE.exec(s);
	if (m) {
		let start: MetricPeriod | undefined;
		if (m[3]) start = day(num(m[3]), num(m[2]), num(m[1]), true);
		else if (m[6]) {
			// Only the end has a year: a range across New Year starts in the year before.
			let y = num(m[6]);
			if (num(m[2]) > num(m[5]) || (num(m[2]) === num(m[5]) && num(m[1]) > num(m[4]))) y--;
			start = day(y, num(m[2]), num(m[1]), true);
		} else start = day(0, num(m[2]), num(m[1]), false);
		return start === undefined ? undefined : { period: start, rangeEnd: { month: num(m[5]), day: num(m[4]) } };
	}
	if ((m = DATE.exec(s))) return only(day(num(m[3]), num(m[2]), num(m[1]), true));
	if ((m = QUARTER_YEAR.exec(s))) return only(quarter(num(m[2]), num(m[1]), true));
	if ((m = QUARTER.exec(s))) return only(quarter(0, num(m[1]), false));
	if ((m = MONTH_YEAR.exec(s))) return only(month(num(m[2]), num(m[1]), true));
	if ((m = MONTH.exec(s))) return only(month(0, num(m[1]), false));
	if ((m = DAY_MONTH.exec(s))) return only(day(0, num(m[2]), num(m[1]), false));
	return undefined;
}

/** The first day of the metric period holding a date (spec/metric-numbers/SPEC.md, «Gióng kỳ»). */
export function alignMetricPeriod(date: MetricDate, period: MetricAlignPeriod): MetricDate {
	let d = new Date(Date.UTC(date.year, date.month - 1, date.day));
	if (period === "week") {
		d = new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * 86_400_000);
	} else if (period === "month") {
		d = new Date(Date.UTC(date.year, date.month - 1, 1));
	} else if (period === "quarter") {
		d = new Date(Date.UTC(date.year, Math.floor((date.month - 1) / 3) * 3, 1));
	}
	return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}
