// The [[Tiêu đề]] and [[Tiêu đề|chữ]] links of a document's Markdown, found
// as the server finds them (server/internal/kb/links.go): never inside a
// fenced block or an `inline code` span. Shared by the reader, which turns
// the resolved ones into links, and the editor, which keeps each as a node.

/** A [[ ]] link: its title (before any |) and its label (after it, or undefined). */
export const WIKILINK = /\[\[([^\]\n|]+)(?:\|([^\]\n]*))?\]\]/g;
const FENCE_LINE = /^\s*(`{3,}|~{3,})/;

/**
 * The text with every [[ ]] outside code replaced by what `replace` returns
 * for it (the whole match to leave it as written).
 */
export function replaceWikilinks(markdown: string, replace: (whole: string, title: string, label: string | undefined) => string): string {
	if (!markdown.includes("[[")) return markdown;
	let fence = "";
	return markdown
		.split("\n")
		.map((line) => {
			const marker = FENCE_LINE.exec(line)?.[1];
			if (marker !== undefined) {
				if (fence === "") fence = marker;
				else if (marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = "";
				return line;
			}
			if (fence !== "" || !line.includes("[[")) return line;
			// Odd parts are inside `inline code`.
			return line
				.split("`")
				.map((part, i) => (i % 2 === 1 ? part : part.replace(WIKILINK, (whole, title: string, label: string | undefined) => replace(whole, title, label))))
				.join("`");
		})
		.join("\n");
}
