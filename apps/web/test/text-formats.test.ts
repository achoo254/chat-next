// The markdown of a message being written, read as Telegram's apps read it, and the entities sent for it.
import { validateEntities, type MessageEntity } from "@achoo254/chat-core";
import { describe, expect, it } from "vitest";
import { closedMarkdown, nestEntities, outgoingText, readMarkdown } from "../src/components/text-formats.ts";
import { mentionEntities } from "../src/messaging/ui/mention-entities.ts";

/** The text with each entity as [type, the text it covers, its url or language]. */
function shown(text: string, entities?: readonly MessageEntity[]) {
	const read = readMarkdown(text, entities);
	expect(validateEntities(read.text, nestEntities(read.entities))).toEqual([]);
	return [read.text, ...read.entities.map((e) => [e.type, read.text.slice(e.offset, e.offset + e.length), ...[e.url ?? e.language].filter((v) => v !== undefined)])];
}

describe("reading markdown", () => {
	it("takes every marker Telegram takes", () => {
		expect(shown("**đậm** __nghiêng__ ~~gạch~~ ||ẩn|| `mã`")).toEqual([
			"đậm nghiêng gạch ẩn mã",
			["code", "mã"],
			["bold", "đậm"],
			["italic", "nghiêng"],
			["strike", "gạch"],
			["spoiler", "ẩn"],
		]);
		expect(shown("xem [tài liệu](https://example.com/a) nhé")).toEqual(["xem tài liệu nhé", ["text_link", "tài liệu", "https://example.com/a"]]);
		expect(shown("chạy:\n```sql\nselect 1;\n```\nxong")).toEqual(["chạy:\nselect 1;\nxong", ["pre", "select 1;", "sql"]]);
		expect(shown("```a\nb```")).toEqual(["b", ["pre", "b", "a"]]);
		expect(shown("```một hai```")).toEqual(["một hai", ["pre", "một hai"]]);
	});

	it("nests, and counts in UTF-16 units", () => {
		expect(shown("🚨**Lỗi __nặng__ ở `db`**")).toEqual(["🚨Lỗi nặng ở db", ["code", "db"], ["bold", "Lỗi nặng ở db"], ["italic", "nặng"]]);
	});

	it("leaves text that only looks like markdown", () => {
		for (const text of [
			"src/**/test/**/x.ts",
			"obj.__class__ và a__b__c và __init__.py",
			"select 'a'||'b'||'c'",
			"a ** b ** c",
			"x || y || z",
			"f(**a, **b)",
			"* một\n* hai",
			"****",
			"``",
			"` `",
			"arr[0](foo.bar)",
			"[x](javascript:alert(1))",
			"🙂** x",
		]) {
			expect(readMarkdown(text)).toEqual({ text, entities: [] });
		}
	});

	it("reads nothing inside code", () => {
		expect(shown("`**a**` và ```\n__b__\n```")).toEqual(["**a** và __b__", ["pre", "__b__"], ["code", "**a**"]]);
		expect(shown("**a** b", [{ type: "code", offset: 0, length: 5 }])).toEqual(["**a** b", ["code", "**a**"]]);
		// A skipped marker after an emoji does not stop the reading.
		expect(shown("🙂**a** **b**", [{ type: "code", offset: 2, length: 5 }])).toEqual(["🙂**a** b", ["code", "**a**"], ["bold", "b"]]);
	});

	it("finds only what the last character closed", () => {
		expect(closedMarkdown("chào **bạn**")).toEqual({ open: 5, start: 7, end: 10, close: 12, format: { type: "bold" } });
		expect(closedMarkdown("chào **bạn*")).toBeNull();
		expect(closedMarkdown("**a** b")).toBeNull();
		expect(closedMarkdown("```js\nx`")).toBeNull();
		expect(closedMarkdown("```js\nx\n```")?.format).toEqual({ type: "pre", language: "js" });
	});

	it("stays fast on text made to be slow", () => {
		const started = performance.now();
		for (const part of ["**a", " __a", "`a", "```a", "[a](http://", " ||a"]) readMarkdown(part.repeat(2000));
		expect(performance.now() - started).toBeLessThan(3000);
	});
});

describe("what is sent", () => {
	const send = (text: string, formats: readonly MessageEntity[] = [], picked: Parameters<typeof mentionEntities>[1] = []) => {
		const out = outgoingText(text, formats, (sent) => mentionEntities(sent, picked));
		expect(validateEntities(out.text, out.entities)).toEqual([]);
		return out;
	};

	it("drops the white space around and moves the formatting with the text", () => {
		expect(send("  chào bạn \n", [{ type: "bold", offset: 0, length: 11 }])).toEqual({ text: "chào bạn", entities: [{ type: "bold", offset: 0, length: 8 }] });
	});

	it("splits a partial overlap, which the server refuses", () => {
		const { entities } = send("abcdef", [
			{ type: "bold", offset: 0, length: 4 },
			{ type: "italic", offset: 2, length: 4 },
		]);
		expect(entities).toEqual([
			{ type: "bold", offset: 0, length: 4 },
			{ type: "italic", offset: 2, length: 2 },
			{ type: "italic", offset: 4, length: 2 },
		]);
	});

	it("keeps a mention whole inside formatting, and none inside code", () => {
		const picked = [{ name: "Lan Anh", userId: 2 }];
		expect(send("**nhờ @Lan Anh xem**", [], picked).entities.map((e) => e.type)).toEqual(["bold", "mention_name"]);
		expect(send("nhờ @Lan Anh xem", [{ type: "bold", offset: 0, length: 8 }], picked).entities).toEqual([
			{ type: "bold", offset: 0, length: 4 },
			{ type: "mention_name", offset: 4, length: 8, userId: 2 },
			{ type: "bold", offset: 4, length: 4 },
		]);
		expect(send("`@Lan Anh`", [], picked).entities.map((e) => e.type)).toEqual(["code"]);
	});

	it("never sends more entities than a message may carry", () => {
		expect(send("`a` ".repeat(150)).entities).toHaveLength(100);
	});
});
