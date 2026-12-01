// The history and the merge compare two texts block by block.
import { describe, expect, it } from "vitest";
import { diffBlocks, markdownBlocks } from "../../src/kb/kb-diff.ts";

describe("diffBlocks", () => {
	it("cuts at blank lines but keeps a fenced block whole", () => {
		expect(markdownBlocks("a\nb\n\n```\nx\n\ny\n```\n\nc")).toEqual(["a\nb", "```\nx\n\ny\n```", "c"]);
	});

	it("tells added, removed and unchanged blocks, in reading order", () => {
		const before = "Xả cặn 6 tháng một lần.\n\nTắt điện trước.\n\nGọi thợ.";
		const after = "Xả cặn 4 tháng một lần.\n\nTắt điện trước.\n\nGọi thợ.\n\nChụp ảnh thanh magie.";
		expect(diffBlocks(before, after)).toEqual([
			{ op: "added", text: "Xả cặn 4 tháng một lần." },
			{ op: "removed", text: "Xả cặn 6 tháng một lần." },
			{ op: "same", text: "Tắt điện trước." },
			{ op: "same", text: "Gọi thợ." },
			{ op: "added", text: "Chụp ảnh thanh magie." },
		]);
	});

	it("finds nothing between equal texts", () => {
		expect(diffBlocks("a\n\nb", "a\n\nb").every((d) => d.op === "same")).toBe(true);
		expect(diffBlocks("", "")).toEqual([]);
	});
});
