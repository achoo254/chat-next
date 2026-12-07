// Claude's skip/update/create decision, checked before anything is written:
// an update only of a document read whole, texts cleaned, a topic tag always,
// a crystal only for a new top-level branch, and tags kept to words.
import { describe, expect, test } from "vitest";
import { parsePlacement, placementPrompt } from "../../src/kb/kb-placement.ts";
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
});
