// Text templates of metric boards (ADR 0036): learned from one sample
// message and the numbers the user marked in it, then read against other
// messages. The TypeScript twin of server/internal/metrics/reader
// (template.go); both pass the "templates" group of
// spec/metric-numbers/test-vectors.json, so the web's preview reads exactly
// what the server will.
import { hasFullMetricDate, isMetricHeading, metricAsOf, metricLabel, metricNumbers, metricPeriodHolds, parseMetricPeriod, type MetricDate, type MetricNumber, type MetricPeriod } from "./index.ts";

export const METRIC_TEMPLATE_MAX_FIELDS = 50;
const MAX_TEXT_CODE_POINTS = 20000;
const KEY = /^[a-z0-9_]{1,40}$/;

/** A number marked in the sample: UTF-16 offsets in its text (ADR 0004). */
export interface MetricMark {
	readonly key: string;
	readonly start: number;
	readonly end: number;
}

/**
 * One number of a template (labels hold no digit, so no value). label names
 * the number for people: the words between the previous number and it
 * ("ròng" in "Huỷ: 0 → ròng +0"), else the anchor; matching ignores it.
 */
export interface MetricTemplateField {
	readonly key: string;
	readonly anchor: string;
	readonly block: string;
	readonly index: number;
	readonly unit: string;
	readonly required: boolean;
	readonly label: string;
}

/**
 * A text template. title is the label of the sample's first line with
 * words: with one, only messages with the same title are read and every
 * field is optional; templates stored before titles have "" and every field
 * required.
 */
export interface MetricTemplate {
	readonly title: string;
	readonly fields: readonly MetricTemplateField[];
}

export interface MetricReadValue {
	readonly key: string;
	readonly value: string;
	readonly unit: string;
	readonly period: MetricPeriod | undefined;
}

export type MetricReadStatus = "read" | "unmatched" | "ignored";

export interface MetricReadResult {
	readonly status: MetricReadStatus;
	readonly values: readonly MetricReadValue[];
	readonly missing: readonly string[];
}

/** Why a mark cannot become a field. */
export type MetricMarkProblem = "count" | "too-long" | "key" | "not-a-number" | "no-words" | "twice";

export class MetricMarkError extends Error {
	constructor(
		readonly problem: MetricMarkProblem,
		readonly key: string,
	) {
		super(`metric template: ${problem} (${key})`);
	}
}

interface Line {
	readonly text: string;
	readonly numbers: readonly MetricNumber[];
	/** Index of the heading line above, -1 when none. */
	readonly heading: number;
	/** UTF-16 offset of the line in the text. */
	readonly offset: number;
}

function splitLines(text: string): Line[] {
	const out: Line[] = [];
	let offset = 0;
	let heading = -1;
	for (const raw of text.split("\n")) {
		out.push({ text: raw, numbers: metricNumbers(raw), heading, offset });
		if (isMetricHeading(raw)) heading = out.length - 1;
		offset += raw.length + 1;
	}
	return out;
}

/** The label of the first line with words ("" when none). */
function titleOf(lines: readonly Line[]): string {
	for (const line of lines) {
		const title = metricLabel(line.text);
		if (title !== "") return title;
	}
	return "";
}

/**
 * The as-of date of the message's header: the lines before the first one
 * holding a number, the first naming a full date and labelled «Kỳ» if there
 * is one, else the first naming a full date. A range gives the day before
 * the message was sent, or its end when the text was not sent (metricAsOf).
 */
function headerPeriod(lines: readonly Line[], ref: MetricDate, sent: boolean): MetricPeriod | undefined {
	const end = lines.findIndex((line) => line.numbers.length > 0);
	const header = end < 0 ? lines : lines.slice(0, end);
	for (const labelled of [true, false]) {
		for (const line of header) {
			if ((labelled && firstWord(line.text) !== "kỳ") || !hasFullMetricDate(line.text)) continue;
			const period = metricAsOf(line.text, ref, sent);
			if (period !== undefined) return period;
		}
	}
	return undefined;
}

/** The first word with a letter of a line's label (a label keeps an emoji's variation selector, a mark, as a word of its own). */
function firstWord(text: string): string {
	return metricLabel(text)
		.split(" ")
		.find((word) => /\p{L}/u.test(word)) ?? "";
}

/** The label of the words between the line's previous number and its index-th, else the anchor. */
function numberLabelOf(line: Line, index: number): string {
	const prev = line.numbers[index - 1];
	const n = line.numbers[index];
	if (prev !== undefined && n !== undefined) {
		const label = metricLabel(line.text.slice(prev.end, n.start));
		if (label !== "") return label;
	}
	return anchorOf(line);
}

function anchorOf(line: Line): string {
	const first = line.numbers[0];
	return metricLabel(first === undefined ? line.text : line.text.slice(0, first.start));
}

function blockOf(lines: readonly Line[], line: Line): string {
	const heading = line.heading < 0 ? undefined : lines[line.heading];
	return heading === undefined ? "" : metricLabel(heading.text);
}

function codePoints(text: string): number {
	return Array.from(text).length;
}

/** Learns a template from a sample message and its marks; throws MetricMarkError. */
export function learnMetricTemplate(text: string, marks: readonly MetricMark[]): MetricTemplate {
	if (codePoints(text) > MAX_TEXT_CODE_POINTS) throw new MetricMarkError("too-long", "");
	if (marks.length === 0 || marks.length > METRIC_TEMPLATE_MAX_FIELDS) throw new MetricMarkError("count", "");
	const lines = splitLines(text);
	const title = titleOf(lines);
	const keys = new Set<string>();
	const seen = new Set<string>();
	const fields: MetricTemplateField[] = [];
	for (const mark of marks) {
		if (!KEY.test(mark.key) || keys.has(mark.key)) throw new MetricMarkError("key", mark.key);
		keys.add(mark.key);
		const field = fieldAt(lines, mark, title === "");
		if (field === undefined) throw new MetricMarkError("not-a-number", mark.key);
		if (field.anchor === "") throw new MetricMarkError("no-words", mark.key);
		const id = `${field.anchor}\u0000${field.block}\u0000${String(field.index)}`;
		if (seen.has(id)) throw new MetricMarkError("twice", mark.key);
		seen.add(id);
		fields.push(field);
	}
	return { title, fields };
}

function fieldAt(lines: readonly Line[], mark: MetricMark, required: boolean): MetricTemplateField | undefined {
	if (mark.start < 0 || mark.end <= mark.start) return undefined;
	for (const line of lines) {
		for (const [index, n] of line.numbers.entries()) {
			const start = line.offset + n.start;
			const end = line.offset + n.end;
			if (mark.start >= start && mark.start < end && mark.end <= end) {
				return { key: mark.key, anchor: anchorOf(line), block: blockOf(lines, line), index, unit: n.unit, required, label: numberLabelOf(line, index) };
			}
		}
	}
	return undefined;
}

/** The number tokens of a message with their UTF-16 offsets in the whole text (for marking). */
export function metricTextNumbers(text: string): { readonly start: number; readonly end: number; readonly number: MetricNumber }[] {
	return splitLines(text).flatMap((line) => line.numbers.map((n) => ({ start: line.offset + n.start, end: line.offset + n.end, number: n })));
}

/**
 * Reads a template against a message sent on sentOn, its day in Asia/Saigon
 * (the date a heading without a year is taken against). A value's period is
 * the header's as-of date (a full date before the first number; for a range,
 * the day before sentOn) when its heading names no period or one holding
 * that date; else the heading's (a block about another period); else
 * undefined.
 */
export function readMetricTemplate(template: MetricTemplate, text: string, sentOn: MetricDate): MetricReadResult {
	return read(template, text, sentOn, true);
}

/** Reads a template against a text that was never sent (a sample typed in) on today: a header range's values are as of the range's end. */
export function readMetricDraft(template: MetricTemplate, text: string, today: MetricDate): MetricReadResult {
	return read(template, text, today, false);
}

function read(template: MetricTemplate, text: string, ref: MetricDate, sent: boolean): MetricReadResult {
	const chars = Array.from(text);
	const lines = splitLines(chars.length > MAX_TEXT_CODE_POINTS ? chars.slice(0, MAX_TEXT_CODE_POINTS).join("") : text);
	if (template.title !== "" && titleOf(lines) !== template.title) return { status: "ignored", values: [], missing: [] };
	const header = headerPeriod(lines, ref, sent);
	const values: MetricReadValue[] = [];
	const missing: string[] = [];
	let found = 0;
	let required = 0;
	let requiredFound = 0;
	for (const field of template.fields) {
		if (field.required) required++;
		const value = readField(lines, field, ref, header);
		if (value === undefined) {
			if (field.required && !missing.includes(field.anchor)) missing.push(field.anchor);
			continue;
		}
		found++;
		if (field.required) requiredFound++;
		values.push(value);
	}
	if (found === 0 && template.title !== "") {
		for (const field of template.fields) if (!missing.includes(field.anchor)) missing.push(field.anchor);
		return { status: "unmatched", values, missing };
	}
	const status: MetricReadStatus = found === 0 ? "ignored" : requiredFound === required ? "read" : "unmatched";
	return { status, values, missing };
}

function readField(lines: readonly Line[], field: MetricTemplateField, ref: MetricDate, header: MetricPeriod | undefined): MetricReadValue | undefined {
	for (const line of lines) {
		const n = line.numbers[field.index];
		if (n === undefined || anchorOf(line) !== field.anchor || blockOf(lines, line) !== field.block) continue;
		return { key: field.key, value: n.value, unit: n.unit === "" ? field.unit : n.unit, period: valuePeriod(lines, line, ref, header) };
	}
	return undefined;
}

/** The period of a value on a line: the header's as-of date unless the line's heading names a period that does not hold it. */
function valuePeriod(lines: readonly Line[], line: Line, ref: MetricDate, header: MetricPeriod | undefined): MetricPeriod | undefined {
	const heading = line.heading < 0 ? undefined : lines[line.heading];
	const own = heading === undefined ? undefined : parseMetricPeriod(heading.text, ref);
	if (heading !== undefined && own !== undefined && (header === undefined || !metricPeriodHolds(heading.text, ref, header))) return own;
	return header;
}
