// Addresses of the Knowledge pages. The router only knows that a path starts
// with /kb (paths.kb, route "kb"); building and reading the rest lives here,
// with Knowledge's own code, so the chat's startup bundle carries none of it.
import { paths } from "../router.tsx";

export const kbPaths = {
	search: (query = "") => paths.kb(query === "" ? "/search" : `/search?q=${encodeURIComponent(query)}`),
	pinned: () => paths.kb("/pinned"),
	collections: () => paths.kb("/collections"),
	collection: (id: string) => paths.kb(`/c/${id}`),
	library: () => paths.kb("/library"),
	uploads: () => paths.kb("/uploads"),
	trash: () => paths.kb("/trash"),
	/** A document; `anchor` jumps to one of its passages. */
	doc: (id: string, anchor = "") => paths.kb(anchor === "" ? `/d/${id}` : `/d/${id}#${encodeURIComponent(anchor)}`),
	source: (chatId: number, seq: number) => paths.kb(`/m/${chatId}/${seq}`),
	edit: (id: string) => paths.kb(`/d/${id}/edit`),
	history: (id: string) => paths.kb(`/d/${id}/history`),
	/** The document as slides; `slide` (from 1) opens on that one. */
	present: (id: string, slide = 0) => paths.kb(slide > 0 ? `/d/${id}/present#${slide}` : `/d/${id}/present`),
	/** A new note, in a collection; `draft` reopens an unsent one. */
	newNote: (collectionId = "", draft = "") => {
		const query = new URLSearchParams();
		if (collectionId !== "") query.set("c", collectionId);
		if (draft !== "") query.set("draft", draft);
		const q = query.toString();
		return paths.kb(q === "" ? "/new" : `/new?${q}`);
	},
	/** «Trí nhớ»; `undo` is the token of a memory undo link. */
	memory: (undo = "") => paths.kb(undo === "" ? "/memory" : `/memory?undo=${encodeURIComponent(undo)}`),
	drafts: () => paths.kb("/drafts"),
	/** «Nguồn dữ liệu»: the sources of the business figures and the security news, and the machines syncing the memory. */
	sources: () => paths.kb("/sources"),
	/** «Tin tình báo»; the hot security news push opens it (server push.IntelHotPath). `item` scrolls to that piece of news. */
	intel: (item?: number) => paths.kb(item === undefined ? "/intel" : `/intel?item=${item}`),
	/** «Tin kiến trúc», the full list behind the «Kiến trúc» dashboard. `item` scrolls to that piece of news. */
	architecture: (item?: number) => paths.kb(item === undefined ? "/architecture" : `/architecture?item=${item}`),
};

/**
 * A Knowledge page. A document's address /kb/d/<uuid> keeps the UUID it had
 * in the previous knowledge base; /kb/m/<chat>/<seq> is the message a
 * document was saved from.
 */
export type KbView =
	/** "Gần đây"; phones show it as Knowledge's first page. */
	| { readonly page: "recent" }
	/** The query is read from ?q=. */
	| { readonly page: "search" }
	| { readonly page: "pinned" }
	| { readonly page: "collections" }
	| { readonly page: "collection"; readonly id: string }
	| { readonly page: "library" }
	| { readonly page: "uploads" }
	| { readonly page: "trash" }
	| { readonly page: "doc"; readonly id: string }
	| { readonly page: "edit"; readonly id: string }
	| { readonly page: "history"; readonly id: string }
	| { readonly page: "present"; readonly id: string }
	/** The collection (?c=) and an unsent draft (?draft=) are read from the query. */
	| { readonly page: "new" }
	/** The undo token is read from ?undo=. */
	| { readonly page: "memory" }
	| { readonly page: "drafts" }
	| { readonly page: "sources" }
	| { readonly page: "intel" }
	/** The item to bring into view is read from ?item=. */
	| { readonly page: "architecture" }
	| { readonly page: "source"; readonly chatId: number; readonly seq: number };

/** Documents and collections keep the UUIDs of the previous knowledge base. */
const KB_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KB_PAGES = {
	search: "search",
	pinned: "pinned",
	collections: "collections",
	library: "library",
	uploads: "uploads",
	trash: "trash",
	new: "new",
	memory: "memory",
	drafts: "drafts",
	sources: "sources",
	intel: "intel",
	architecture: "architecture",
} as const;
const POSITIVE_ID = /^[1-9][0-9]{0,15}$/;

function positiveId(value: string | undefined): number | null {
	if (value === undefined || !POSITIVE_ID.test(value)) return null;
	const id = Number(value);
	return Number.isSafeInteger(id) ? id : null;
}

/** The page a path after /kb names; null when it is not an address of Knowledge. */
export function parseKbView(rest: readonly string[]): KbView | null {
	if (rest.length === 0) return { page: "recent" };
	const head = rest[0] ?? "";
	if (rest.length === 1 && Object.hasOwn(KB_PAGES, head)) return { page: KB_PAGES[head as keyof typeof KB_PAGES] };
	const id = rest[1] ?? "";
	if (rest.length === 2 && head === "d" && KB_UUID.test(id)) return { page: "doc", id: id.toLowerCase() };
	if (rest.length === 2 && head === "c" && KB_UUID.test(id)) return { page: "collection", id: id.toLowerCase() };
	if (rest.length === 3 && head === "d" && KB_UUID.test(id) && (rest[2] === "edit" || rest[2] === "history" || rest[2] === "present")) return { page: rest[2], id: id.toLowerCase() };
	if (rest.length === 3 && head === "m") {
		const chatId = positiveId(rest[1]);
		const seq = positiveId(rest[2]);
		if (chatId !== null && seq !== null) return { page: "source", chatId, seq };
	}
	return null;
}
