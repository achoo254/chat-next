import { describe, expect, it } from "vitest";
import {
	alignMetricPeriod,
	convertMetricUnit,
	isMetricHeading,
	learnMetricTemplate,
	MetricMarkError,
	metricLabel,
	readMetricDraft,
	readMetricTemplate,
	metricNumbers,
	parseMetricPeriod,
	type MetricAlignPeriod,
	type MetricDate,
	type MetricTemplate,
} from "../src/index.ts";
import { isRecord, readRepoJson } from "./load-json.ts";

// The vectors are shared with the Go reader (spec/metric-numbers); every
// number in them is fake.

function field(record: Record<string, unknown>, key: string): string {
	const value = record[key];
	if (typeof value !== "string") throw new TypeError(`vector field ${key} must be a string`);
	return value;
}

function list(data: Record<string, unknown>, key: string): Record<string, unknown>[] {
	const value = data[key];
	if (!Array.isArray(value) || value.length === 0) throw new TypeError(`vector group ${key} must be a non-empty array`);
	return value.map((item, index) => {
		if (!isRecord(item)) throw new TypeError(`malformed ${key} vector #${index}`);
		return item;
	});
}

function date(value: string): MetricDate {
	const [year, month, day] = value.split("-").map((part) => Number.parseInt(part, 10));
	if (year === undefined || month === undefined || day === undefined) throw new TypeError(`bad date ${value}`);
	return { year, month, day };
}

function formatDate(d: MetricDate): string {
	return `${String(d.year).padStart(4, "0")}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`;
}

const ALIGN_PERIODS: ReadonlySet<string> = new Set(["day", "week", "month", "quarter", "point"]);

function isAlignPeriod(value: string): value is MetricAlignPeriod {
	return ALIGN_PERIODS.has(value);
}

const data = readRepoJson("spec/metric-numbers/test-vectors.json");
if (!isRecord(data)) throw new TypeError("metric-number vectors must be an object");

describe("metric numbers shared vectors", () => {
	it.each(list(data, "numbers").map((v, i) => [i, v] as const))("numbers #%i", (_index, v) => {
		const line = field(v, "line");
		const tokens = v.tokens;
		if (!Array.isArray(tokens)) throw new TypeError("tokens must be an array");
		const got = metricNumbers(line).map((n) => ({ text: line.slice(n.start, n.end), value: n.value, unit: n.unit }));
		expect(got).toEqual(tokens);
	});

	it.each(list(data, "labels").map((v, i) => [i, v] as const))("labels #%i", (_index, v) => {
		expect(metricLabel(field(v, "input"))).toBe(field(v, "label"));
	});

	it.each(list(data, "headings").map((v, i) => [i, v] as const))("headings #%i", (_index, v) => {
		expect(isMetricHeading(field(v, "line"))).toBe(v.heading === true);
	});

	it.each(list(data, "periods").map((v, i) => [i, v] as const))("periods #%i", (_index, v) => {
		const got = parseMetricPeriod(field(v, "text"), date(field(v, "ref")));
		if (v.none === true) {
			expect(got).toBeUndefined();
			return;
		}
		expect(got?.kind).toBe(field(v, "kind"));
		expect(got && formatDate(got)).toBe(field(v, "start"));
	});

	it.each(list(data, "conversions").map((v, i) => [i, v] as const))("conversions #%i", (_index, v) => {
		const got = convertMetricUnit(field(v, "value"), field(v, "from"), field(v, "to"));
		if (v.error === true) {
			expect(got).toBeUndefined();
			return;
		}
		expect(got).toBe(field(v, "result"));
	});

	it.each(list(data, "align").map((v, i) => [i, v] as const))("align #%i", (_index, v) => {
		const period = field(v, "period");
		if (!isAlignPeriod(period)) throw new TypeError(`bad period ${period}`);
		expect(formatDate(alignMetricPeriod(date(field(v, "date")), period))).toBe(field(v, "start"));
	});
});

describe("metric templates shared vectors", () => {
	it.each(list(data, "templates").map((v) => [field(v, "name"), v] as const))("%s", (_name, v) => {
		const sample = field(v, "sample");
		const rawMarks = v.marks;
		if (!Array.isArray(rawMarks)) throw new TypeError("marks must be an array");
		const marks = rawMarks.map((m: unknown) => {
			if (!isRecord(m)) throw new TypeError("malformed mark");
			const needle = field(m, "needle");
			const start = sample.indexOf(needle);
			if (start < 0) throw new TypeError(`${needle} not in the sample`);
			return { key: field(m, "key"), start, end: start + needle.length };
		});
		if (v.error === true) {
			expect(() => learnMetricTemplate(sample, marks)).toThrow(MetricMarkError);
			return;
		}
		const learned = learnMetricTemplate(sample, marks);
		const title = field(v, "title");
		expect(learned.title).toBe(title);
		expect(learned.fields.map((f) => ({ key: f.key, anchor: f.anchor, block: f.block, index: f.index, unit: f.unit, label: f.label }))).toEqual(v.fields);
		expect(learned.fields.every((f) => f.required === (title === ""))).toBe(true);
		// A legacy vector reads the template as one stored before titles: no title, every field required.
		const template: MetricTemplate =
			v.legacy === true ? { title: "", fields: learned.fields.map((f) => ({ ...f, required: true, label: "" })) } : learned;
		for (const r of list(v, "reads")) {
			// A read's ref, when set, is the day its message was sent; draft reads it as a text never sent.
			const ref = date(typeof r.ref === "string" ? r.ref : field(v, "ref"));
			const got = (r.draft === true ? readMetricDraft : readMetricTemplate)(template, field(r, "text"), ref);
			expect({
				status: got.status,
				missing: got.missing,
				values: got.values.map((x) => ({ key: x.key, value: x.value, unit: x.unit, period: x.period === undefined ? "" : formatDate(x.period) })),
			}).toEqual({ status: r.status, missing: r.missing, values: r.values });
		}
	});
});
