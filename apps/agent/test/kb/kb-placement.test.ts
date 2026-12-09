// Claude's skip/update/create decision, checked before anything is written:
// an update only of a document read whole, texts cleaned, a topic tag always,
// a crystal only for a new top-level branch, and tags kept to words.
import { describe, expect, test } from "vitest";
import { SEARCH_WORDS_MAX, parsePlacement, placementPrompt, searchQuery, similarDocs } from "../../src/kb/kb-placement.ts";
import { branchesOf, cleanTagPath, cleanTags } from "../../src/kb/kb-topics.ts";

const opts = { editable: new Set(["d1"]), branches: ["Hạ tầng"], topic: "Ceph đầy", names: { home: "/home/u", user: "u", host: "box" } };
const answer = (v: Record<string, unknown>) => JSON.stringify(v);

describe("parsePlacement", () => {
	test("skip, create and update", () => {
		expect(parsePlacement(answer({ action: "skip", reason: "đã có" }), opts)).toEqual({ action: "skip", reason: "đã có" });
		expect(parsePlacement(answer({ action: "create", title: "T", markdown: "M", tags: ["Hạ tầng/Ceph"], crystal: "linux" }), opts)).toEqual({
			action: "create",
			title: "T",
			markdown: "M",
			tags: ["Hạ tầng/Ceph"],
			crystal: undefined,
		});
		expect(parsePlacement(answer({ action: "update", id: "d1", title: "T", markdown: "M", tags: ["Mạng/DNS"], crystal: "networking" }), opts)).toMatchObject({
			action: "update",
			id: "d1",
			crystal: "networking",
		});
	});

	test("an update of a document not read whole, or a broken answer, is not usable", () => {
		expect(parsePlacement(answer({ action: "update", id: "d2", title: "T", markdown: "M" }), opts)).toBeUndefined();
		expect(parsePlacement(answer({ action: "delete", id: "d1" }), opts)).toBeUndefined();
		expect(parsePlacement("không biết", opts)).toBeUndefined();
		expect(parsePlacement(answer({ action: "create", title: "", markdown: "M" }), opts)).toBeUndefined();
	});

	test("texts are cleaned; a contact left in them drops the decision; no tag falls back to the topic", () => {
		const out = parsePlacement(answer({ action: "create", title: "Máy box", markdown: "Ở 10.0.0.5", crystal: "nope" }), opts);
		expect(out).toMatchObject({ title: "Máy [máy]", markdown: "Ở [IP]", tags: ["Ceph đầy"], crystal: undefined });
		expect(parsePlacement(answer({ action: "create", title: "T", markdown: "gọi 0912 345 678" }), opts)).toMatchObject({ markdown: "gọi [số điện thoại]" });
	});

	test("the prompt marks excerpt-only documents and lists the branches", () => {
		const prompt = placementPrompt({ title: "Ceph", markdown: "body", confidence: 0.5 }, [{ doc: { id: "d9", title: "Cũ", tags: [], excerpt: "x", classification: "", classificationBy: "", classificationVerdict: "", origin: "", updatedAt: "", shared: false } }], ["Hạ tầng"]);
		expect(prompt).toContain("id: d9 (chỉ có trích đoạn");
		expect(prompt).toContain("Hạ tầng");
	});
});

describe("topic tags", () => {
	test("kept to words, three levels, three tags, no repeats", () => {
		expect(cleanTagPath(" Hạ tầng / Ceph <b>/ OSD / x ")).toBe("Hạ tầng/Ceph b/OSD");
		expect(cleanTags(["A/B", "a/b", "", 3, "C", "D", "E"])).toEqual(["A/B", "C", "D"]);
		expect(branchesOf([["Hạ tầng/Ceph", "Hạ tầng/DNS"], ["Mạng/DNS"], ["Hạ tầng"]])).toEqual(["Hạ tầng", "Mạng"]);
	});

	test("a path longer than the 64 characters Chat keeps loses its deepest levels instead of refusing the save", () => {
		const long = `Hạ tầng/${"Quan sát hệ thống ".repeat(2).trim()}/${"Cảnh báo ".repeat(4).trim()}`;
		expect(cleanTagPath(long)).toBe(`Hạ tầng/${"Quan sát hệ thống ".repeat(2).trim()}`);
		expect([...cleanTagPath(`${"a".repeat(40)}/${"b".repeat(40)}`)].length).toBeLessThanOrEqual(64);
	});
});

describe("the search before writing", () => {
	test("asks kb_search at most eight words: Chat refuses a longer query instead of cutting it", () => {
		expect(searchQuery("Thay headless Chromium bằng HTTP + jsdom khi lấy meta từ domain Thay chromium")).toBe("Thay headless Chromium bằng HTTP jsdom khi lấy");
		expect(searchQuery("Pool Postgres đầy thì làm gì? Pool đầy").split(" ")).toHaveLength(6);
		expect(searchQuery("  …  ")).toBe("");
	});

	test("similarDocs sends the cut query and reads the results", async () => {
		const queries: unknown[] = [];
		const call = async (tool: string, args: Record<string, unknown>) => {
			if (tool === "search") queries.push(args.query);
			const body = tool === "search" ? { results: [{ id: "d1", title: "Cũ", tags: ["Hạ tầng/Ceph"], excerpt: "x" }] } : { markdown: "toàn văn" };
			return { content: [{ type: "text" as const, text: JSON.stringify(body) }] };
		};
		const found = await similarDocs(call, "một hai ba bốn năm sáu bảy tám chín mười");
		expect(String(queries[0]).split(" ")).toHaveLength(SEARCH_WORDS_MAX);
		expect(found?.map((c) => [c.doc.id, c.body])).toEqual([["d1", "toàn văn"]]);
	});
});
