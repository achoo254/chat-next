/**
 * Topic tags of the Knowledge Base: a document's topic is a tag written as a
 * path ("Hạ tầng/Ceph"), so Chat's «Mục lục» builds a tree from the tags. The
 * AI proposes them; what it proposes is kept to words, at most three levels
 * and three tags. A new top-level branch gets one of the crystals of the old
 * knowledge base for its picture. Pure functions only.
 */

/** The crystals Chat draws a top-level branch with (kb_capture_topic_art). */
export const CRYSTALS = [
	"networking",
	"kubernetes",
	"linux",
	"observability",
	"docker",
	"weekly",
	"personal",
	"cloud",
	"ai",
	"database",
	"devops",
	"email",
	"legal",
	"marketing",
	"security",
	"webdev",
	"git",
	"api",
] as const;
export type Crystal = (typeof CRYSTALS)[number];

export function isCrystal(value: unknown): value is Crystal {
	return typeof value === "string" && (CRYSTALS as readonly string[]).includes(value);
}

const SEGMENT_MAX = 40;
const LEVELS_MAX = 3;
/** The most characters of a whole tag path Chat keeps (MaxTagChars); a longer one refuses the whole save. */
const PATH_MAX = 64;
export const TAGS_MAX = 3;

/**
 * One topic path cleaned to words: at most three levels of at most 40 characters, the deepest levels dropped while the
 * path is longer than Chat keeps; "" when nothing is left.
 */
export function cleanTagPath(value: string): string {
	const levels = value
		.split("/")
		.map((s) =>
			s
				.replace(/[^\p{L}\p{N} .&+_-]/gu, " ")
				.replace(/\s+/g, " ")
				.trim()
				.slice(0, SEGMENT_MAX)
				.trim(),
		)
		.filter((s) => s !== "")
		.slice(0, LEVELS_MAX);
	while (levels.length > 1 && [...levels.join("/")].length > PATH_MAX) levels.pop();
	return levels.join("/");
}

/** The AI's tags, cleaned, without repeats (case aside), at most three. */
export function cleanTags(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const out: string[] = [];
	for (const raw of value) {
		if (typeof raw !== "string") continue;
		const tag = cleanTagPath(raw);
		if (tag !== "" && !out.some((t) => t.toLowerCase() === tag.toLowerCase())) out.push(tag);
		if (out.length >= TAGS_MAX) break;
	}
	return out;
}

/** The top-level branch of a tag ("Hạ tầng" of "Hạ tầng/Ceph"). */
export function topBranch(tag: string): string {
	return tag.split("/")[0]?.trim() ?? "";
}

/** The top-level branches of some documents' tags, the most used first, at most `max`. */
export function branchesOf(tagLists: readonly (readonly string[])[], max = 40): string[] {
	const counts = new Map<string, number>();
	for (const tags of tagLists) for (const b of new Set(tags.map(topBranch).filter((b) => b !== ""))) counts.set(b, (counts.get(b) ?? 0) + 1);
	return [...counts.entries()]
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.slice(0, max)
		.map(([b]) => b);
}
