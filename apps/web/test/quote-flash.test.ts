// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { quoteRange } from "../src/messaging/ui/quote-flash.ts";

function row(html: string): HTMLElement {
	const element = document.createElement("div");
	element.className = "msg";
	element.innerHTML = `<div class="bubble">${html}</div>`;
	return element;
}

describe("quoteRange", () => {
	it("finds the part across formatting", () => {
		const range = quoteRange(row("<p>Anh ơi, <b>server</b> staging lỗi</p>"), "Anh ơi, server staging lỗi", { text: "erver staging", offset: 9 });
		expect(range?.toString()).toBe("erver staging");
	});

	it("tells repeated text apart by the offset", () => {
		const range = quoteRange(row("<p>thử một thử hai</p>"), "thử một thử hai", { text: "thử", offset: 8 });
		expect(range?.startOffset).toBe(8);
	});

	it("looks in the message's own text, not in what it answers or its time", () => {
		const element = row('<button class="reply"><b>An</b><span>thử</span></button><p>gửi thử<span class="stamp">thử</span></p>');
		const range = quoteRange(element, "gửi thử", { text: "thử", offset: 4 });
		expect(range?.startContainer).toBe(element.querySelector("p")?.firstChild);
	});

	it("matches over line breaks the row leaves out around a code block", () => {
		const range = quoteRange(row("<p>chạy</p><div><pre><code>ls</code></pre></div><p>xong</p>"), "chạy\nls\nxong", { text: "chạy\nls\nxong", offset: 0 });
		expect(range?.toString()).toBe("chạylsxong");
	});

	it("is null when the row does not show the part", () => {
		expect(quoteRange(row("<p>đã sửa</p>"), "đã sửa", { text: "cũ", offset: 0 })).toBeNull();
	});
});
