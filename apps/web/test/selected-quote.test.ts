import { describe, expect, it } from "vitest";
import { quoteFrom } from "../src/messaging/ui/selected-quote.ts";

describe("the quote of a selected part", () => {
	it("tells a repeated text apart by what stands before it", () => {
		const message = "lỗi 403 rồi lại lỗi 403";
		expect(quoteFrom(message, { text: "lỗi 403", before: "Lan Anh" })).toEqual({ text: "lỗi 403", offset: 0 });
		expect(quoteFrom(message, { text: "lỗi 403", before: "Lan Anhlỗi 403 rồi lại " })).toEqual({ text: "lỗi 403", offset: 16 });
	});

	it("quotes nothing the message does not say", () => {
		expect(quoteFrom("xin chào", { text: "Lan Anh", before: "" })).toBeNull();
		expect(quoteFrom("xin chào", { text: "", before: "" })).toBeNull();
	});

	it("cuts a long selection without splitting an emoji", () => {
		const message = `${"a".repeat(1023)}😀 hết`;
		expect(quoteFrom(message, { text: message, before: "" })?.text).toBe("a".repeat(1023));
	});
});
