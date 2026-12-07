// «Mục lục»: the topic tree the AI keeps in the documents' tags. A tag with
// "/" is a path ("Hạ tầng/Ceph/RGW"); a tag without one is a root branch of
// its own. Branches are matched case aside, the first spelling met stays.
// Pure functions only.
import type { KbDocument } from "./kb-api.ts";
import { byRecent } from "./kb-model.ts";

export interface TocNode {
	/** The branch's own name, its last segment. */
	readonly name: string;
	/** The whole path as spelled in the tree ("Hạ tầng/Ceph"). */
	readonly path: string;
	/** Distinct documents in this branch and every branch under it. */
	readonly count: number;
	readonly children: readonly TocNode[];
}

/** The segments of a tag: trimmed, inner spaces made one, empty ones dropped. */
export function tagSegments(tag: string): string[] {
	return tag
		.split("/")
		.map((part) => part.split(/\s+/).filter((w) => w !== "").join(" "))
		.filter((part) => part !== "");
}

/** The key a path is matched by: its segments in lower case. */
function keyOf(segments: readonly string[]): string {
	return segments.map((s) => s.toLowerCase()).join("/");
}

interface Building {
	readonly name: string;
	readonly path: string;
	readonly documents: Set<string>;
	readonly children: Map<string, Building>;
}

function freeze(nodes: Map<string, Building>): TocNode[] {
	return [...nodes.values()]
		.map((n) => ({ name: n.name, path: n.path, count: n.documents.size, children: freeze(n.children) }))
		.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/** The topic tree of the documents' tags, the fullest branches first. */
export function buildToc(documents: readonly KbDocument[]): TocNode[] {
	const roots = new Map<string, Building>();
	for (const doc of documents) {
		for (const tag of doc.tags) {
			let level = roots;
			let parent = "";
			for (const segment of tagSegments(tag)) {
				const key = segment.toLowerCase();
				let node = level.get(key);
				if (node === undefined) {
					node = { name: segment, path: parent === "" ? segment : `${parent}/${segment}`, documents: new Set(), children: new Map() };
					level.set(key, node);
				}
				node.documents.add(doc.id);
				parent = node.path;
				level = node.children;
			}
		}
	}
	return freeze(roots);
}

/** The branch a path names, case aside, with the branches above it (the root first); null when none. */
export function findBranch(roots: readonly TocNode[], path: string): { readonly node: TocNode; readonly trail: readonly TocNode[] } | null {
	const segments = tagSegments(path);
	if (segments.length === 0) return null;
	const trail: TocNode[] = [];
	let level = roots;
	let node: TocNode | undefined;
	for (const segment of segments) {
		const key = segment.toLowerCase();
		node = level.find((n) => n.name.toLowerCase() === key);
		if (node === undefined) return null;
		trail.push(node);
		level = node.children;
	}
	return node === undefined ? null : { node, trail: trail.slice(0, -1) };
}

/** The documents of a branch and the branches under it, the latest changed first. */
export function documentsInBranch(documents: readonly KbDocument[], path: string): KbDocument[] {
	const key = keyOf(tagSegments(path));
	if (key === "") return [];
	return byRecent(
		documents.filter((d) =>
			d.tags.some((tag) => {
				const k = keyOf(tagSegments(tag));
				return k === key || k.startsWith(`${key}/`);
			}),
		),
	);
}

/** The root branch a document sits in, in lower case: its first path tag, else its first tag; "" without tags. */
export function rootBranchOf(document: Pick<KbDocument, "tags">): string {
	const tags = document.tags.map(tagSegments).filter((s) => s.length > 0);
	const chosen = tags.find((s) => s.length > 1) ?? tags[0];
	return chosen?.[0]?.toLowerCase() ?? "";
}
