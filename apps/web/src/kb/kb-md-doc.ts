// A knowledge base document's Markdown as the editor's document (TipTap
// JSON) and back. Opening a document and saving it again must keep
// everything the reader shows (kb-markdown.tsx), so this reads the text with
// the reader's own tokenizer (marked) and its own rules: a quote opening with
// [!TLDR], [!NOTE], [!TIP], [!IMPORTANT], [!WARNING] or [!CAUTION] is a
// callout, [[Tiêu đề]] and [[Tiêu đề|chữ]] are links by title, task lists
// keep their boxes, tables their alignment, images their address as written
// (the short-lived URL the server signs is for display only). A step list is
// an ordered list whose items start with a bold term; it stays one.
//
// Anything the editor has no node for (raw HTML, link definitions, a list
// mixing tasks and plain items) is kept as a raw Markdown block, written back
// byte for byte. What cannot be kept that way makes `lossy` true, and the
// editor then edits the Markdown text itself.
import type { JSONContent } from "@tiptap/core";
import { Lexer, type Token, type Tokens } from "marked";
import { callout, type CalloutKind } from "./kb-markdown.tsx";
import { replaceWikilinks } from "./kb-wikilinks.ts";

/** Link addresses the reading of [[ ]] uses on its way through marked. */
const WIKI_HREF = "kb-wikilink:";

export interface ParsedDoc {
	readonly doc: JSONContent;
	/** Something of the text has no form in the editor: edit the Markdown instead. */
	readonly lossy: boolean;
}

type Mark = NonNullable<JSONContent["marks"]>[number];

const ENTITIES: Readonly<Record<string, string>> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };

function decode(text: string): string {
	return text.replace(/&(?:amp|lt|gt|quot|#39);/g, (entity) => ENTITIES[entity] ?? entity);
}

/** [[ ]] links outside code become links marked by their scheme, so marked keeps them whole and in place. */
function markWikilinks(markdown: string): string {
	return replaceWikilinks(markdown, (_whole, title, label) => {
		const shown = (label ?? title).replace(/[\\[\]]/g, (c) => `\\${c}`);
		const href = WIKI_HREF + encodeURIComponent(title) + (label === undefined ? "" : `|${encodeURIComponent(label)}`);
		return `[${shown}](<${href}>)`;
	});
}

class Reader {
	lossy = false;

	blocks(tokens: readonly Token[]): JSONContent[] {
		const out: JSONContent[] = [];
		for (const token of tokens) {
			const block = this.block(token);
			if (block !== null) out.push(block);
		}
		return out;
	}

	/** Blocks of a container that must hold at least one. */
	private filled(tokens: readonly Token[]): JSONContent[] {
		const out = this.blocks(tokens);
		return out.length === 0 ? [{ type: "paragraph" }] : out;
	}

	private raw(token: Token): JSONContent {
		return { type: "rawBlock", attrs: { markdown: token.raw.replace(/\n+$/, "") } };
	}

	private block(token: Token): JSONContent | null {
		switch (token.type) {
			case "space":
				return null;
			case "paragraph":
				return paragraph(this.inline((token as Tokens.Paragraph).tokens, []));
			case "text": {
				const text = token as Tokens.Text;
				return paragraph(text.tokens === undefined ? textNodes(decode(text.text), []) : this.inline(text.tokens, []));
			}
			case "heading": {
				const heading = token as Tokens.Heading;
				// The reader cuts passages at # headings only: an underlined one stays underlined.
				const setext = !heading.raw.trimStart().startsWith("#");
				return { type: "heading", attrs: { level: heading.depth, setext }, ...content(this.inline(heading.tokens, [])) };
			}
			case "code": {
				const code = token as Tokens.Code;
				// Indented code depends on where it stands (the reader trims a passage): kept as written.
				if (code.codeBlockStyle === "indented") return this.raw(token);
				const language = (code.lang ?? "").trim();
				return { type: "codeBlock", attrs: { language: language === "" ? null : language }, ...content(code.text === "" ? [] : [{ type: "text", text: code.text }]) };
			}
			case "hr":
				return { type: "horizontalRule" };
			case "blockquote": {
				const quote = token as Tokens.Blockquote;
				const box = callout(quote);
				if (box !== null) return { type: "callout", attrs: { kind: box.kind }, content: this.filled(box.tokens) };
				return { type: "blockquote", content: this.filled(quote.tokens) };
			}
			case "list":
				return this.list(token as Tokens.List);
			case "table":
				return this.table(token as Tokens.Table);
			default:
				// html, def and anything newer: kept as written.
				return this.raw(token);
		}
	}

	private list(list: Tokens.List): JSONContent {
		const tasks = list.items.filter((item) => item.task).length;
		if (tasks > 0 && (tasks < list.items.length || list.ordered)) return this.raw(list);
		const items = list.items.map((item) => this.item(item, tasks > 0));
		if (tasks > 0) return { type: "taskList", attrs: { loose: list.loose }, content: items };
		if (!list.ordered) return { type: "bulletList", attrs: { loose: list.loose }, content: items };
		const start = typeof list.start === "number" ? list.start : 1;
		return { type: "orderedList", attrs: { start, loose: list.loose }, content: items };
	}

	private item(item: Tokens.ListItem, task: boolean): JSONContent {
		const blocks: JSONContent[] = [];
		for (const token of item.tokens) {
			if (token.type === "checkbox") continue;
			const block = this.block(token);
			if (block !== null) blocks.push(block);
		}
		// A list item opens with a paragraph in the editor's schema.
		if (blocks[0]?.type !== "paragraph") blocks.unshift({ type: "paragraph" });
		return task ? { type: "taskItem", attrs: { checked: item.checked === true }, content: blocks } : { type: "listItem", content: blocks };
	}

	private table(table: Tokens.Table): JSONContent {
		const align = (i: number): string | null => table.align[i] ?? null;
		const cell = (type: string, c: Tokens.TableCell, i: number): JSONContent => ({
			type,
			attrs: { align: align(i) },
			content: [paragraph(this.inline(c.tokens, []))],
		});
		return {
			type: "table",
			content: [
				{ type: "tableRow", content: table.header.map((c, i) => cell("tableHeader", c, i)) },
				...table.rows.map((row) => ({ type: "tableRow", content: row.map((c, i) => cell("tableCell", c, i)) })),
			],
		};
	}

	inline(tokens: readonly Token[] | undefined, marks: readonly Mark[]): JSONContent[] {
		const out: JSONContent[] = [];
		for (const token of tokens ?? []) out.push(...this.inlineToken(token, marks));
		return out;
	}

	private inlineToken(token: Token, marks: readonly Mark[]): JSONContent[] {
		switch (token.type) {
			case "text": {
				const text = token as Tokens.Text;
				return text.tokens === undefined ? textNodes(decode(text.text), marks) : this.inline(text.tokens, marks);
			}
			case "escape":
				return textNodes(decode((token as Tokens.Escape).text), marks);
			case "strong":
				return this.inline((token as Tokens.Strong).tokens, [...marks, { type: "bold" }]);
			case "em":
				return this.inline((token as Tokens.Em).tokens, [...marks, { type: "italic" }]);
			case "del":
				return this.inline((token as Tokens.Del).tokens, [...marks, { type: "strike" }]);
			case "codespan": {
				// The code mark excludes the others: only a link may wrap it.
				if (marks.some((m) => m.type !== "link")) this.lossy = true;
				return textNodes(decode((token as Tokens.Codespan).text), [...marks.filter((m) => m.type === "link"), { type: "code" }]);
			}
			case "br":
				return [{ type: "hardBreak" }];
			case "link": {
				const link = token as Tokens.Link;
				if (link.href.startsWith(WIKI_HREF)) return [wikilink(link.href.slice(WIKI_HREF.length))];
				if (marks.some((m) => m.type === "link")) this.lossy = true;
				const attrs = { href: link.href, title: link.title ?? null };
				return this.inline(link.tokens, [...marks, { type: "link", attrs }]);
			}
			case "image": {
				const image = token as Tokens.Image;
				const node: JSONContent = { type: "image", attrs: { src: image.href, alt: decode(image.text), title: image.title ?? null } };
				if (marks.length > 0) node.marks = [...marks];
				return [node];
			}
			default:
				// Inline HTML: the reader shows it as typed, and so does the editor.
				return textNodes((token as Tokens.Generic).raw, marks);
		}
	}
}

function content(nodes: JSONContent[]): { content?: JSONContent[] } {
	return nodes.length === 0 ? {} : { content: nodes };
}

function paragraph(nodes: JSONContent[]): JSONContent {
	return { type: "paragraph", ...content(nodes) };
}

/** Text as editor nodes; a line break inside a paragraph reads as a space, as the reader shows it. */
function textNodes(text: string, marks: readonly Mark[]): JSONContent[] {
	const flat = text.replace(/[ \t]*\n[ \t]*/g, " ");
	if (flat === "") return [];
	const node: JSONContent = { type: "text", text: flat };
	if (marks.length > 0) node.marks = [...marks];
	return [node];
}

function wikilink(encoded: string): JSONContent {
	const bar = encoded.indexOf("|");
	const title = decodeURIComponent(bar < 0 ? encoded : encoded.slice(0, bar));
	const label = bar < 0 ? null : decodeURIComponent(encoded.slice(bar + 1));
	return { type: "wikilink", attrs: { title, label } };
}

/** The editor's document of a Markdown body. */
export function markdownToDoc(markdown: string): ParsedDoc {
	const reader = new Reader();
	const tokens = Lexer.lex(markWikilinks(markdown.replace(/\r\n?/g, "\n")), { gfm: true });
	const blocks = reader.blocks(tokens);
	return { doc: { type: "doc", content: blocks.length === 0 ? [{ type: "paragraph" }] : blocks }, lossy: reader.lossy };
}

// ------------------------------------------------------------------ writing

interface WriteOptions {
	/** Escape every character that could be Markdown, not only where needed. */
	readonly escapeAll: boolean;
}

const MARK_ORDER = ["link", "bold", "italic", "strike", "code"] as const;
const DELIMITERS: Readonly<Record<string, string>> = { bold: "**", italic: "*", strike: "~~" };
const SPECIAL = /[\\`*_[\]<>~|]/g;
const LINE_START = /^(\s*)(#{1,6}(?=\s|$)|[-+*](?=\s|$)|>|(?:-+|=+)(?=\s*$)|\d{1,9}(?=[.)](?:\s|$))|`{3,}(?=[^`]*$)|~{3,})/;

/** text read back as itself, without any escape: nothing in it is Markdown. */
function plain(text: string): boolean {
	const tokens = Lexer.lexInline(text, { gfm: true });
	return tokens.every((t) => t.type === "text" && (t as Tokens.Text).tokens === undefined) && tokens.map((t) => decode((t as Tokens.Text).text)).join("") === text;
}

function escapeText(text: string, options: WriteOptions): string {
	if (!options.escapeAll && plain(text)) return text;
	return text.replace(SPECIAL, (c) => `\\${c}`);
}

/** A line that would start a block (a heading, a list, a quote…) keeps its first mark as text. */
function escapeLineStarts(markdown: string): string {
	return markdown
		.split("\n")
		.map((line) =>
			line.replace(LINE_START, (_whole, space: string, mark: string) =>
				// A number starts a list only with the . or ) after it.
				/^\d/.test(mark) ? `${space}${mark}\\` : `${space}\\${mark}`,
			),
		)
		.join("\n");
}

function markRank(mark: Mark): number {
	const i = MARK_ORDER.indexOf(mark.type as (typeof MARK_ORDER)[number]);
	return i < 0 ? MARK_ORDER.length : i;
}

function sameMark(a: Mark, b: Mark): boolean {
	return a.type === b.type && JSON.stringify(a.attrs ?? {}) === JSON.stringify(b.attrs ?? {});
}

function codeSpan(text: string): string {
	const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
	const fence = "`".repeat(longest + 1);
	const pad = text.startsWith("`") || text.endsWith("`") || (text.startsWith(" ") && text.endsWith(" ") && text.trim() !== "") ? " " : "";
	return `${fence}${pad}${text}${pad}${fence}`;
}

function linkDestination(href: string): string {
	return /[\s()<>]/.test(href) ? `<${href.replace(/[<>]/g, (c) => encodeURIComponent(c))}>` : href;
}

function linkTitle(title: unknown): string {
	return typeof title === "string" && title !== "" ? ` "${title.replace(/["\\]/g, (c) => `\\${c}`)}"` : "";
}

/** Adjacent text with the same marks as one node: escaping looks at the whole run. */
function joinText(nodes: readonly JSONContent[]): JSONContent[] {
	const out: JSONContent[] = [];
	for (const node of nodes) {
		const last = out[out.length - 1];
		if (node.type === "text" && last?.type === "text" && JSON.stringify(last.marks ?? []) === JSON.stringify(node.marks ?? [])) {
			out[out.length - 1] = { ...last, text: (last.text ?? "") + (node.text ?? "") };
		} else {
			out.push(node);
		}
	}
	return out;
}

/** Leading and trailing spaces of emphasized text move outside the emphasis, where its delimiters stay valid. */
function hugMarks(nodes: readonly JSONContent[]): JSONContent[] {
	const out: JSONContent[] = [];
	for (const node of joinText(nodes)) {
		const marks = node.marks ?? [];
		const emphasis = marks.some((m) => m.type in DELIMITERS);
		if (node.type !== "text" || !emphasis || marks.some((m) => m.type === "code")) {
			out.push(node);
			continue;
		}
		const text = node.text ?? "";
		const match = /^(\s*)(.*?)(\s*)$/s.exec(text);
		const [lead, core, trail] = [match?.[1] ?? "", match?.[2] ?? text, match?.[3] ?? ""];
		const outside = marks.filter((m) => !(m.type in DELIMITERS));
		const piece = (t: string, m: readonly Mark[]): JSONContent => (m.length === 0 ? { type: "text", text: t } : { type: "text", text: t, marks: [...m] });
		if (lead !== "") out.push(piece(lead, outside));
		if (core !== "") out.push(piece(core, marks));
		if (trail !== "") out.push(piece(trail, outside));
	}
	return out;
}

class Writer {
	constructor(private readonly options: WriteOptions) {}

	doc(doc: JSONContent): string {
		return this.blocks(doc.content ?? [])
			.filter((b) => b !== "")
			.join("\n\n");
	}

	/**
	 * Two lists in a row written with the same marker would read as one: a
	 * list right after another of its kind takes the other marker (* for -,
	 * ) for .).
	 */
	blocks(nodes: readonly JSONContent[]): string[] {
		let previous = "";
		let alternate = false;
		return nodes.map((n) => {
			const family = n.type === "orderedList" ? "ordered" : isList(n) ? "bullet" : "";
			alternate = family !== "" && family === previous ? !alternate : false;
			previous = family;
			return this.block(n, alternate);
		});
	}

	private block(node: JSONContent, alternate = false): string {
		const kids = node.content ?? [];
		switch (node.type) {
			case "paragraph":
				return escapeLineStarts(this.inline(kids, "paragraph"));
			case "heading": {
				const level = Math.min(6, Math.max(1, Number(node.attrs?.level ?? 2)));
				if (node.attrs?.setext === true && level <= 2) {
					const text = escapeLineStarts(this.inline(kids, "line"));
					return `${text}\n${level === 1 ? "===" : "---"}`;
				}
				// A run of # at the end, after a space, would close the heading.
				return `${"#".repeat(level)} ${this.inline(kids, "line").replace(/(\s)(#+)(\s*)$/, "$1\\$2$3")}`.trimEnd();
			}
			case "codeBlock": {
				const code = kids.map((k) => k.text ?? "").join("");
				const longest = Math.max(0, ...(code.match(/^\s*`{3,}/gm) ?? []).map((run) => run.trim().length));
				const fence = "`".repeat(Math.max(3, longest + 1));
				const language = typeof node.attrs?.language === "string" ? node.attrs.language : "";
				return `${fence}${language}\n${code}\n${fence}`;
			}
			case "horizontalRule":
				return "---";
			case "blockquote":
				return quote(this.container(kids));
			case "callout": {
				const kind = String(node.attrs?.kind ?? "note").toUpperCase();
				const body = this.container(kids);
				return quote(body === "" ? `[!${kind}]` : `[!${kind}]\n${body}`);
			}
			case "bulletList":
				return this.list(node, () => (alternate ? "* " : "- "));
			case "orderedList": {
				const start = Number(node.attrs?.start ?? 1);
				return this.list(node, (i) => `${start + i}${alternate ? ")" : "."} `);
			}
			case "taskList": {
				const bullet = alternate ? "*" : "-";
				return this.list(node, (_i, item) => (item.attrs?.checked === true ? `${bullet} [x] ` : `${bullet} [ ] `));
			}
			case "table":
				return this.table(node);
			case "rawBlock":
				return String(node.attrs?.markdown ?? "");
			default:
				return this.inline(kids, "paragraph");
		}
	}

	private container(kids: readonly JSONContent[]): string {
		return this.blocks(kids)
			.filter((b) => b !== "")
			.join("\n\n");
	}

	private list(node: JSONContent, marker: (index: number, item: JSONContent) => string): string {
		const items = node.content ?? [];
		const loose = node.attrs?.loose === true || items.some((item) => (item.content ?? []).filter((b) => !isList(b)).length > 1);
		return items
			.map((item, i) => {
				const lead = marker(i, item);
				const indent = " ".repeat(lead.length);
				const parts = this.blocks(item.content ?? []);
				let body = "";
				(item.content ?? []).forEach((block, j) => {
					const text = parts[j] ?? "";
					if (j === 0) body = text;
					else body += (loose || !isList(block) ? "\n\n" : "\n") + text;
				});
				const lines = body.split("\n").map((line, k) => (k === 0 ? lead + line : line === "" ? "" : indent + line));
				return lines.join("\n").trimEnd();
			})
			.join(loose ? "\n\n" : "\n");
	}

	private table(node: JSONContent): string {
		const rows = node.content ?? [];
		const width = Math.max(1, ...rows.map((r) => (r.content ?? []).length));
		const cells = rows.map((r) => {
			const out = (r.content ?? []).map((c) => this.cell(c));
			while (out.length < width) out.push("");
			return out;
		});
		const align = (rows[0]?.content ?? []).map((c) => c.attrs?.align);
		const rule = Array.from({ length: width }, (_, i) => {
			const a = align[i];
			return a === "left" ? ":---" : a === "right" ? "---:" : a === "center" ? ":---:" : "---";
		});
		const line = (r: readonly string[]) => `| ${r.join(" | ")} |`;
		const [head = Array.from({ length: width }, () => ""), ...body] = cells;
		return [line(head), line(rule), ...body.map(line)].join("\n");
	}

	private cell(cell: JSONContent): string {
		return (cell.content ?? [])
			.map((p) => this.inline(p.content ?? [], "cell"))
			.filter((t) => t !== "")
			.join(" ")
			.replace(/\|/g, (c, at: number, all: string) => (all[at - 1] === "\\" ? c : `\\${c}`));
	}

	/** Inline nodes as Markdown; `where` says what a hard break may become. */
	inline(nodes: readonly JSONContent[], where: "paragraph" | "line" | "cell"): string {
		let out = "";
		let open: Mark[] = [];
		const close = (keep: number) => {
			for (let i = open.length - 1; i >= keep; i--) {
				const mark = open[i];
				if (mark === undefined) continue;
				if (mark.type === "link") out += `](${linkDestination(String(mark.attrs?.href ?? ""))}${linkTitle(mark.attrs?.title)})`;
				else out += DELIMITERS[mark.type] ?? "";
			}
			open = open.slice(0, keep);
		};
		for (const node of joinText(hugMarks(nodes))) {
			const marks = [...(node.marks ?? [])].filter((m) => m.type !== "code").sort((a, b) => markRank(a) - markRank(b));
			let keep = 0;
			while (keep < open.length && keep < marks.length && sameMark(open[keep] as Mark, marks[keep] as Mark)) keep++;
			close(keep);
			for (const mark of marks.slice(keep)) {
				out += mark.type === "link" ? "[" : (DELIMITERS[mark.type] ?? "");
				open.push(mark);
			}
			out += this.leaf(node, where);
		}
		close(0);
		return out;
	}

	private leaf(node: JSONContent, where: "paragraph" | "line" | "cell"): string {
		switch (node.type) {
			case "text": {
				const text = node.text ?? "";
				return (node.marks ?? []).some((m) => m.type === "code") ? codeSpan(text) : escapeText(text, this.options);
			}
			case "hardBreak":
				return where === "paragraph" ? "\\\n" : " ";
			case "wikilink": {
				const title = String(node.attrs?.title ?? "");
				const label = node.attrs?.label;
				return typeof label === "string" ? `[[${title}|${label}]]` : `[[${title}]]`;
			}
			case "image": {
				const alt = String(node.attrs?.alt ?? "").replace(/[\\[\]]/g, (c) => `\\${c}`);
				return `![${alt}](${linkDestination(String(node.attrs?.src ?? ""))}${linkTitle(node.attrs?.title)})`;
			}
			default:
				return "";
		}
	}
}

function isList(node: JSONContent): boolean {
	return node.type === "bulletList" || node.type === "orderedList" || node.type === "taskList";
}

function quote(body: string): string {
	return body
		.split("\n")
		.map((line) => (line === "" ? ">" : `> ${line}`))
		.join("\n");
}

/**
 * The document as stored Markdown. It is read back before it is returned:
 * when the shortest escaping would read differently, every character that
 * could be Markdown is escaped instead.
 */
export function docToMarkdown(doc: JSONContent): string {
	const light = new Writer({ escapeAll: false }).doc(doc);
	if (sameDoc(markdownToDoc(light).doc, doc)) return light;
	return new Writer({ escapeAll: true }).doc(doc);
}

// ------------------------------------------------------------------ comparing

/**
 * A document reduced to what the reader shows: adjacent text joined, spaces
 * at the edge of emphasis outside it, empty attributes and list spacing
 * dropped.
 */
export function normalizeDoc(node: JSONContent): JSONContent {
	const out: JSONContent = node.type === undefined ? {} : { type: node.type };
	const attrs = Object.entries(node.attrs ?? {}).filter(([key, value]) => value !== null && value !== undefined && key !== "loose");
	if (attrs.length > 0) out.attrs = Object.fromEntries(attrs.sort(([a], [b]) => a.localeCompare(b)));
	if (node.marks !== undefined && node.marks.length > 0) out.marks = [...node.marks].sort((a, b) => markRank(a) - markRank(b)).map((m) => normalizeDoc(m as JSONContent) as Mark);
	if (node.text !== undefined) out.text = node.text;
	const kids: JSONContent[] = [];
	// Spaces at the edge of emphasis read the same inside or outside it.
	for (const kid of hugMarks(node.content ?? [])) {
		const n = normalizeDoc(kid);
		const last = kids[kids.length - 1];
		if (n.type === "text" && last?.type === "text" && JSON.stringify(last.marks ?? []) === JSON.stringify(n.marks ?? [])) {
			kids[kids.length - 1] = { ...last, text: (last.text ?? "") + (n.text ?? "") };
		} else if (!(n.type === "text" && (n.text ?? "") === "")) {
			kids.push(n);
		}
	}
	// An empty paragraph the editor keeps to type on is no text.
	const trimmed = node.type === "doc" ? kids.filter((k, i) => !(k.type === "paragraph" && k.content === undefined && (i === kids.length - 1 || i === 0) && kids.length > 1)) : kids;
	if (trimmed.length > 0) out.content = trimmed;
	return out;
}

/** Whether two documents read the same. */
export function sameDoc(a: JSONContent, b: JSONContent): boolean {
	return JSON.stringify(normalizeDoc(a)) === JSON.stringify(normalizeDoc(b));
}

/** Whether a Markdown body opens in the editor and saves back without losing anything. */
export function roundTrips(markdown: string): boolean {
	const parsed = markdownToDoc(markdown);
	return !parsed.lossy && sameDoc(markdownToDoc(docToMarkdown(parsed.doc)).doc, parsed.doc);
}

export type { CalloutKind };
