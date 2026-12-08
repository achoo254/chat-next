// «Mục lục» built from the documents' tags, its address, and the art each
// branch and document gets: crystals by the machine's choice, planets fixed
// by the root branch and the document's id.
import { Code, ConnectError } from "@connectrpc/connect";
import { describe, expect, it } from "vitest";
import type { KbDocument } from "../../src/kb/kb-api.ts";
import { guessCrystal, plainWords } from "../../src/kb/kb-crystal-guess.ts";
import { CRYSTAL_KEYS, crystalChoices, crystalFor, crystalKeyFor, PLANET_COLOURS, planetFor, planetUrl, stableHash } from "../../src/kb/kb-art.ts";
import { kbError } from "../../src/kb/kb-client.ts";
import { kbPaths, parseKbView } from "../../src/kb/kb-paths.ts";
import { buildToc, documentsInBranch, findBranch, rootBranchOf, tagSegments, type TocNode } from "../../src/kb/kb-toc.ts";
import { errorText } from "../../src/kb/kb-errors.ts";
import { viKb } from "../../src/kb/copy-vi.ts";

function doc(id: string, tags: string[], updatedAt = 0): KbDocument {
	return {
		id,
		ownerId: 1,
		scope: "personal",
		collectionId: "",
		title: id,
		kind: "note",
		lang: "vi",
		translationGroupId: "",
		isPublic: false,
		indexable: false,
		hiddenFromAi: false,
		authorName: "",
		sortOrder: 0,
		version: 1,
		tags,
		createdAt: 0,
		updatedAt,
		deletedAt: 0,
		purgeAt: 0,
		origin: "human",
		aiModel: "",
		confidence: 0,
		classification: "normal",
		classificationBy: "",
		file: null,
	};
}

/** The tree as "name count [children]" lines, for comparing at a glance. */
function shape(nodes: readonly TocNode[]): unknown[] {
	return nodes.map((n) => (n.children.length === 0 ? `${n.name} ${n.count}` : [`${n.name} ${n.count}`, shape(n.children)]));
}

describe("the topic tree", () => {
	it("builds branches from tags with '/', tags without one are roots too", () => {
		const tree = buildToc([doc("a", ["Hạ tầng/Ceph/RGW"]), doc("b", ["Hạ tầng/Ceph"]), doc("c", ["Hạ tầng/Mạng", "Nhà cửa"]), doc("d", ["Nhà cửa"])]);
		expect(shape(tree)).toEqual([["Hạ tầng 3", [["Ceph 2", ["RGW 1"]], "Mạng 1"]], "Nhà cửa 2"]);
		expect(tree[0]?.children[0]?.children[0]?.path).toBe("Hạ tầng/Ceph/RGW");
	});

	it("merges branches case aside, keeping the first spelling met", () => {
		const tree = buildToc([doc("a", ["Hạ tầng/ceph"]), doc("b", ["hạ TẦNG/Ceph"]), doc("c", ["HẠ TẦNG"])]);
		expect(shape(tree)).toEqual([["Hạ tầng 3", ["ceph 2"]]]);
		expect(tree[0]?.children[0]?.path).toBe("Hạ tầng/ceph");
	});

	it("counts a document once per branch, however many of its tags fall there", () => {
		const tree = buildToc([doc("a", ["Hạ tầng/Ceph", "Hạ tầng/Mạng", "hạ tầng/ceph"])]);
		expect(shape(tree)).toEqual([["Hạ tầng 1", ["Ceph 1", "Mạng 1"]]]);
	});

	it("sorts by count, then by name, and ignores empty segments and spaces", () => {
		const tree = buildToc([doc("a", ["B"]), doc("b", ["A"]), doc("c", ["C"]), doc("d", ["C"]), doc("e", [" /  Hạ  tầng // Ceph/ ", "/"])]);
		expect(shape(tree)).toEqual(["C 2", "A 1", "B 1", ["Hạ tầng 1", ["Ceph 1"]]]);
		expect(tagSegments(" a // b ")).toEqual(["a", "b"]);
	});

	it("finds a branch case aside with the branches above it", () => {
		const tree = buildToc([doc("a", ["Hạ tầng/Ceph/RGW"])]);
		const found = findBranch(tree, "hạ tầng/CEPH");
		expect(found?.node.path).toBe("Hạ tầng/Ceph");
		expect(found?.trail.map((n) => n.name)).toEqual(["Hạ tầng"]);
		expect(findBranch(tree, "Hạ tầng/Mạng")).toBeNull();
		expect(findBranch(tree, "")).toBeNull();
	});

	it("lists the documents of a branch and those under it, the latest first", () => {
		const documents = [doc("a", ["Hạ tầng/Ceph/RGW"], 1), doc("b", ["hạ tầng/ceph"], 3), doc("c", ["Hạ tầng/Cephadm"], 2), doc("d", ["Hạ tầng"], 4)];
		expect(documentsInBranch(documents, "Hạ tầng/Ceph").map((d) => d.id)).toEqual(["b", "a"]);
		expect(documentsInBranch(documents, "Hạ tầng").map((d) => d.id)).toEqual(["d", "b", "c", "a"]);
		expect(documentsInBranch(documents, " ")).toEqual([]);
	});

	it("takes a document's first path tag as its root branch, else its first tag", () => {
		expect(rootBranchOf(doc("a", ["Nhà cửa", "Hạ tầng/Ceph"]))).toBe("hạ tầng");
		expect(rootBranchOf(doc("a", ["Nhà cửa", "Du lịch"]))).toBe("nhà cửa");
		expect(rootBranchOf(doc("a", []))).toBe("");
	});
});

describe("the address of «Mục lục»", () => {
	it("opens the tree and a branch by ?b=", () => {
		expect(kbPaths.toc()).toBe("/kb/toc");
		expect(kbPaths.toc("Hạ tầng/Ceph")).toBe(`/kb/toc?b=${encodeURIComponent("Hạ tầng/Ceph")}`);
		expect(parseKbView(["toc"])).toEqual({ page: "toc" });
	});
});

describe("the art", () => {
	it("gives a document the same planet every time, coloured by its root branch", () => {
		const a = doc("00000000-0000-4000-8000-000000000001", ["Hạ tầng/Ceph"]);
		const b = doc("00000000-0000-4000-8000-000000000002", ["hạ tầng/Mạng"]);
		expect(planetFor(a)).toEqual(planetFor({ ...a }));
		expect(planetFor(a).colour).toBe(planetFor(b).colour);
		expect(planetFor(a).colour).toBe(PLANET_COLOURS[stableHash("hạ tầng") % PLANET_COLOURS.length]);
		expect(planetFor(a).kind).toBe(["plain", "banded", "rocky"][stableHash(a.id) % 3]);
		// No tags: the id picks the colour too.
		const loose = doc("00000000-0000-4000-8000-000000000003", []);
		expect(planetFor(loose).colour).toBe(PLANET_COLOURS[stableHash(loose.id) % PLANET_COLOURS.length]);
		expect(planetUrl(planetFor(a))).toMatch(/planet-[a-z]+(-banded|-rocky)?\.webp/);
	});

	it("spreads the kinds and colours over documents", () => {
		const kinds = new Set<string>();
		const colours = new Set<string>();
		for (let i = 0; i < 60; i++) {
			const p = planetFor(doc(`id-${i}`, [`Chủ đề ${i}`]));
			kinds.add(p.kind);
			colours.add(p.colour);
		}
		expect(kinds.size).toBe(3);
		expect(colours.size).toBeGreaterThan(6);
	});

	it("hashes the same on every run", () => {
		expect(stableHash("")).toBe(0x811c9dc5);
		expect(stableHash("a")).toBe(0xe40c292c);
	});

	it("uses the crystal chosen for a branch, case aside, else the one its name suggests", () => {
		const choices = crystalChoices([
			{ branch: "Hạ tầng", crystal: "devops" },
			{ branch: "Bí ẩn", crystal: "not-a-crystal" },
			{ branch: "Docker", crystal: "personal" },
			{ branch: "Ghi chú", crystal: "personal" },
		]);
		expect(crystalFor("HẠ TẦNG", choices).small).toMatch(/crystal-devops-336\.webp/);
		expect(crystalFor("HẠ TẦNG", choices).large).toMatch(/crystal-devops\.webp/);
		// «personal» chosen gives way to what the name says, and stays when the name says it too.
		expect(crystalKeyFor("Docker", choices)).toBe("docker");
		expect(crystalKeyFor("Ghi chú", choices)).toBe("personal");
		expect(crystalFor("repo:github.com", choices).small).toMatch(/crystal-git-336\.webp/);
		expect(crystalFor("API", choices).large).toMatch(/crystal-api\.webp/);
	});

	it("gives a branch no name matches a crystal fixed by its name", () => {
		const none = new Map();
		const a = crystalKeyFor("Bí ẩn", none);
		expect(CRYSTAL_KEYS).toContain(a);
		expect(crystalKeyFor("BÍ ẨN", none)).toBe(a);
		const keys = new Set(["Bí ẩn", "Khác", "Chuyện vặt", "Linh tinh", "Thứ gì đó", "Đâu đó"].map((b) => crystalKeyFor(b, none)));
		expect(keys.size).toBeGreaterThan(1);
	});
});

describe("guessing a crystal from a branch name", () => {
	it.each([
		["repo:gitlabs.inet.vn", "git"],
		["repo:nexus-account.inet.vn", "git"],
		["ubuntu", "linux"],
		["Docker từ đầu", "docker"],
		["Phần 3 · Compose", "docker"],
		["Networking", "networking"],
		["dns", "networking"],
		["Giao thức nền tảng", "networking"],
		["Bảo mật hạ tầng", "security"],
		["Pháp lý & tiêu chuẩn an ninh mạng", "legal"],
		["Marketing kỹ thuật & insight", "marketing"],
		["Lập trình web & API", "webdev"],
		["API", "api"],
		["CI", "devops"],
		["Observability", "observability"],
		["Cơ sở dữ liệu", "database"],
	])("%s wears %s", (branch, crystal) => {
		expect(guessCrystal(branch)).toBe(crystal);
	});

	it("guesses nothing for a name with no known word, and reads words whole", () => {
		expect(guessCrystal("Bí ẩn")).toBeUndefined();
		expect(guessCrystal("Mailchimp")).toBeUndefined();
		expect(plainWords("Đường  ĐI/Mạng")).toBe(" duong di mang ");
	});
});

describe("a confidential refusal", () => {
	it("reads kb_confidential as its own kind, told in plain words", () => {
		const kind = kbError(new ConnectError("kb_confidential: never shared", Code.FailedPrecondition)).kind;
		expect(kind).toBe("confidential");
		expect(errorText(kind, viKb)).toBe(viKb.errors.confidential);
	});
});
