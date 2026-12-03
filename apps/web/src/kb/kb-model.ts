// What the Knowledge screens work out from the lists the server gives:
// collections as a tree, which collections hold the Library, why a document
// is hidden from AI, and the words for kinds and times. Pure functions only.
import type { KbChatSource, KbCollection, KbDocument } from "./kb-api.ts";
import type { KbCopy } from "./copy-vi.ts";

/** A name folded for matching: lower case, without Vietnamese accents, single spaces. */
export function foldName(name: string): string {
	return name
		.normalize("NFD")
		.replace(/[̀-ͯ]/g, "")
		.replace(/[đĐ]/g, "d")
		.toLowerCase()
		.replace(/\s+/g, " ")
		.trim();
}

export class CollectionTree {
	private readonly byId: ReadonlyMap<string, KbCollection>;

	constructor(readonly collections: readonly KbCollection[]) {
		this.byId = new Map(collections.map((c) => [c.id, c]));
	}

	get(id: string): KbCollection | undefined {
		return this.byId.get(id);
	}

	/** The collection and those above it, the nearest first. A broken parent chain stops where it breaks. */
	chain(id: string): KbCollection[] {
		const out: KbCollection[] = [];
		const seen = new Set<string>();
		let next = this.byId.get(id);
		while (next !== undefined && !seen.has(next.id)) {
			out.push(next);
			seen.add(next.id);
			next = next.parentId === "" ? undefined : this.byId.get(next.parentId);
		}
		return out;
	}

	/** From the top level down to the collection (breadcrumbs). */
	path(id: string): KbCollection[] {
		return this.chain(id).reverse();
	}

	/** The collections under `parentId`; the memory's own collection is «Trí nhớ», never a shelf. */
	children(parentId: string): KbCollection[] {
		return this.collections.filter((c) => c.parentId === parentId && c.purpose !== "memory").sort(bySortThenName);
	}

	/** The top-level collection a collection sits under (itself at the top level). */
	root(id: string): KbCollection | undefined {
		const chain = this.chain(id);
		return chain[chain.length - 1];
	}

	/** The nearest collection, from `id` up, hidden from AI. */
	hiddenAbove(id: string): KbCollection | undefined {
		return this.chain(id).find((c) => c.hiddenFromAi);
	}

	/** Every collection under `id`, at any depth, and itself. */
	subtree(id: string): Set<string> {
		const out = new Set<string>([id]);
		let grew = true;
		while (grew) {
			grew = false;
			for (const c of this.collections) {
				if (c.parentId !== "" && out.has(c.parentId) && !out.has(c.id)) {
					out.add(c.id);
					grew = true;
				}
			}
		}
		return out;
	}
}

function bySortThenName(a: KbCollection, b: KbCollection): number {
	return a.sortOrder - b.sortOrder || a.name.localeCompare(b.name);
}

/** The latest first: what "Gần đây" lists. */
export function byRecent(documents: readonly KbDocument[]): KbDocument[] {
	return [...documents].sort((a, b) => b.updatedAt - a.updatedAt || a.title.localeCompare(b.title));
}

export function bySortOrder(documents: readonly KbDocument[]): KbDocument[] {
	return [...documents].sort((a, b) => a.sortOrder - b.sortOrder || a.title.localeCompare(b.title));
}

/**
 * The top-level collections of the Library: those holding a Library document
 * at any depth. A collection is not on a shelf itself (only documents are),
 * so the migrated Spaces show in the Library by what they hold, and every
 * other top-level collection under "Bộ sưu tập".
 */
export function libraryRoots(tree: CollectionTree, documents: readonly KbDocument[]): Set<string> {
	const roots = new Set<string>();
	for (const d of documents) {
		if (d.scope !== "library" || d.collectionId === "") continue;
		const root = tree.root(d.collectionId);
		if (root !== undefined) roots.add(root.id);
	}
	return roots;
}

export type AiHiddenReason =
	| { readonly kind: "self" }
	| { readonly kind: "collection"; readonly collection: KbCollection }
	| { readonly kind: "chat" };

/**
 * Why AI cannot read a document, as the server's rule (kb.ai_hidden): the
 * document itself, a collection above it, or a chat it was saved from that
 * its owner hid from AI. null: AI reads it.
 */
export function aiHiddenReason(
	document: KbDocument,
	tree: CollectionTree,
	sources: readonly KbChatSource[],
	chatHidden: (chatId: number) => boolean,
): AiHiddenReason | null {
	if (document.hiddenFromAi) return { kind: "self" };
	const collection = document.collectionId === "" ? undefined : tree.hiddenAbove(document.collectionId);
	if (collection !== undefined) return { kind: "collection", collection };
	if (sources.some((s) => chatHidden(s.chatId))) return { kind: "chat" };
	return null;
}

/** Hidden by itself or by a collection: what a list can tell without the document's sources. */
export function listedHidden(document: KbDocument, tree: CollectionTree): boolean {
	return document.hiddenFromAi || (document.collectionId !== "" && tree.hiddenAbove(document.collectionId) !== undefined);
}

const FILE_KINDS: readonly (readonly [RegExp, keyof KbCopy["kind"]])[] = [
	[/\.pdf$/i, "pdf"],
	[/\.docx$/i, "word"],
	[/\.xlsx$/i, "excel"],
	[/\.pptx$/i, "powerpoint"],
	[/\.md$/i, "markdown"],
];

/** "Ghi chú", or for a file its type and size ("Excel, 84 KB"). */
/** A document's title, or «Không tiêu đề» when it has none (a note saved with a blank title). */
export function titleOf(document: { readonly title: string }, copy: KbCopy): string {
	return document.title.trim() === "" ? copy.editor.untitled : document.title;
}

export function kindLabel(document: KbDocument, copy: KbCopy): string {
	if (document.file === null) return copy.kind[document.kind];
	const name = document.file.name;
	const type = FILE_KINDS.find(([pattern]) => pattern.test(name))?.[1] ?? "file";
	return `${copy.kind[type]}, ${copy.size(document.file.size)}`;
}

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "5 phút trước", "hôm qua", "tuần trước" or the date, for a time in Unix seconds. */
export function relativeTime(at: number, nowSeconds: number, copy: KbCopy): string {
	const ago = Math.max(0, nowSeconds - at);
	if (ago < MINUTE) return copy.time.now;
	if (ago < HOUR) return copy.time.minutes(Math.floor(ago / MINUTE));
	if (ago < DAY) return copy.time.hours(Math.floor(ago / HOUR));
	if (ago < 2 * DAY) return copy.time.yesterday;
	if (ago < 7 * DAY) return copy.time.days(Math.floor(ago / DAY));
	if (ago < 14 * DAY) return copy.time.lastWeek;
	if (ago < 60 * DAY && ago >= 30 * DAY) return copy.time.lastMonth;
	if (ago < 30 * DAY) return copy.time.days(Math.floor(ago / DAY));
	return copy.time.date(new Date(at * 1000).toLocaleDateString(copy.locale, { day: "numeric", month: "numeric", year: "numeric" }));
}

export function nowSeconds(): number {
	return Math.floor(Date.now() / 1000);
}

/** Days left before a trashed document goes for good (never below 0). */
export function daysLeft(purgeAt: number, now: number): number {
	return Math.max(0, Math.ceil((purgeAt - now) / DAY));
}
