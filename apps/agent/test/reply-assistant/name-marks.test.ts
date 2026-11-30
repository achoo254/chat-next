// A run's name marks: the same answers as the server's (internal/namemarks),
// and the length each text is held to.
import { describe, expect, test } from "vitest";
import { analysisSchema, validate } from "../../src/reply-assistant/analysis-schema.ts";
import { NameMarks, isMarksKey } from "../../src/reply-assistant/name-marks.ts";
import { beginOf } from "../../src/reply-assistant/reply-machine-api.ts";

const KEY = "0123456789abcdef";
const OTHER = "fedcba9876543210";
const marks = new NameMarks(KEY, 1, new Set([5, 6, Number.MAX_SAFE_INTEGER]));
const m = (id: string, key = KEY) => `{{u:${id}:${key}}}`;

describe("name marks", () => {
	test.each([
		["không có mã", "không có mã"],
		[`${m("5")} và ${m("6")}`, `${m("5")} và ${m("6")}`],
		[m("9007199254740991"), m("9007199254740991")],
		[`${m("1")} nợ`, "bạn nợ"],
		[m("7"), "người chưa rõ"],
		[`${m("0")}${m("05")}${m("01")}`, "người chưa rõ".repeat(3)],
		[m("9007199254740992"), "người chưa rõ"],
		[m("5", OTHER), `{ {u:5:${OTHER}}}`],
		["{{u:5}} {{u:", "{ {u:5}} { {u:"],
		[`{{u:${m("5")}}}`, `{ {u:${m("5")}}}`],
		[`{${m("5")}}`, `{${m("5")}}`],
		[m("5", KEY.toUpperCase()), `{ {u:5:${KEY.toUpperCase()}}}`],
	])("keeps of %j only those it was given", (text, kept) => {
		expect(marks.kept(text)).toBe(kept);
		expect(marks.kept(kept)).toBe(kept);
	});

	test("are taken out of other texts, which else stay as they are", () => {
		expect(marks.plain(`${m("5")} {{u:5}} ${m("5", OTHER)}`)).toBe(`người chưa rõ {{u:5}} ${m("5", OTHER)}`);
		expect(marks.in(m("7"))).toBe(true);
		expect(marks.in(`${m("5", OTHER)}{{u:5}}`)).toBe(false);
	});

	test("count as the longest name each", () => {
		expect(marks.length(`Đỏ ${m("5")}${m("9007199254740991")}`)).toBe(3 + 2 * 64);
		expect(marks.length(m("5", OTHER))).toBe(m("5", OTHER).length);
		const answer = (count: number) =>
			JSON.stringify({ asker: { name: "", role: "" }, intent: { need: m("5").repeat(count), subtext: "" }, context: { summary: "" }, facts: [], missing_sources: [], drafts: [{ text: "a", tone: "" }, { text: "b", tone: "" }], open_items: [], profile_updates: [] });
		expect(validate(analysisSchema({ marks }), answer(31)).ok).toBe(true);
		expect(validate(analysisSchema({ marks }), answer(32)).ok).toBe(false);
		// Without marks they are only characters.
		expect(validate(analysisSchema(), answer(32)).ok).toBe(true);
	});

	test.each<[string, string, string]>([
		["one long word", "a".repeat(250_000), "a".repeat(250_000)],
		["many braces", "{".repeat(250_000), "{".repeat(250_000)],
		["a long word before the key", `${"a".repeat(250_000)}${KEY}`, `${"a".repeat(250_000 - 64)}người chưa rõ`],
		["many braces before the key", `${"{".repeat(250_000)}u:5 :${KEY}}}`, `${"{".repeat(250_000 - 8)}người chưa rõ`],
	])("are mended without holding up the machine: %s", (_what, text, mended) => {
		const started = performance.now();
		expect(marks.mended(text) === mended).toBe(true);
		expect(marks.hasBroken(marks.mended(text))).toBe(false);
		expect(performance.now() - started).toBeLessThan(2_000);
	}, 120_000);

	test("are used only with the server's word and a key of its form", () => {
		const key = (json: object) => beginOf({ nameMarksKey: KEY, ...json }).marksKey;
		expect(key({ nameMarks: true })).toBe(KEY);
		expect(key({})).toBe("");
		expect(key({ nameMarks: "true" })).toBe("");
		expect(key({ nameMarks: true, nameMarksKey: `${KEY}0` })).toBe("");
		expect(isMarksKey(`${KEY}\n`)).toBe(false);
	});
});

test("the server's answer is read with its people and items, and an older one without", () => {
	const item = { id: "9007199254740991", profileUserId: "5", chatId: "7", text: "việc", direction: "OPEN_ITEM_DIRECTION_THEY_OWE", dueAt: "10", createdAt: "20" };
	const read = { id: 9007199254740991, userId: 5, chatId: 7, text: "việc", direction: "they_owe", dueAt: 10, createdAt: 20 };
	expect(beginOf({ openItems: [item], closedItems: [item], people: [{ userId: "5", name: "Lan", inChat: true }, { userId: "6", name: "Minh" }, { userId: "9007199254740992", name: "x" }, { userId: "8" }] })).toMatchObject({
		openItems: [read],
		closedItems: [read],
		people: [{ userId: 5, name: "Lan", inChat: true }, { userId: 6, name: "Minh", inChat: false }],
	});
	expect(beginOf({})).toMatchObject({ openItems: [], closedItems: [], people: [], marksKey: "" });
});
