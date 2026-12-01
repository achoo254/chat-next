// A knowledge base document's Markdown as React elements. Same approach as
// the AI answers' renderer (machines/rich/markdown.tsx): marked only
// tokenizes, the tokens become elements here, so no HTML from a document
// ever reaches the page; raw HTML shows as text. On top of GitHub Markdown
// it reads the knowledge base's own syntax, as the previous app's reader did
// (kb-next reader-markdown.tsx):
//   - a quote opening with [!TLDR] is the summary box; [!NOTE], [!TIP],
//     [!IMPORTANT], [!WARNING] and [!CAUTION] are callouts;
//   - an ordered list of 2 to 6 items each starting with a bold term is a
//     list of steps, drawn as cards marked with the step's number or the
//     term's first letter;
//   - [[Tiêu đề]] (or [[Tiêu đề|chữ]]) the server resolved to a document the
//     reader may open is a link to it; any other stays as written.
// Images show only through the short-lived URLs the server signed for this
// document; any other address shows as a link. Links open in a new tab for
// http(s) and mailto; the previous app's /d/<uuid> links open in place.
import { kbPaths } from "./kb-paths.ts";
import { Lexer, type Token, type Tokens } from "marked";
import type { ReactNode } from "react";
import { CodeText } from "../machines/rich/code-text.tsx";
import { languageOf } from "../machines/rich/highlight.ts";
import { CopyButton } from "../messaging/ui/parts.tsx";
import { Link } from "../router.tsx";
import type { KbCopy } from "./copy-vi.ts";
import { foldName } from "./kb-model.ts";
import { slugify } from "./kb-sections.ts";

/** What the renderer needs besides the text. */
export interface MarkdownContext {
	readonly copy: KbCopy;
	/** The document a [[ ]] title links to, as the server resolved it (see resolveWikilinks). */
	readonly wikilink: (title: string) => string | undefined;
	/** Image address as written → short-lived URL. */
	readonly imageUrls: Readonly<Record<string, string>>;
}

const WIKI_SCHEME = "kb-wiki:";
const WIKILINK = /\[\[([^\]\n|]+)(?:\|([^\]\n]*))?\]\]/g;
const FENCE_LINE = /^\s*(`{3,}|~{3,})/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The resolver of a document's [[ ]] titles from its outgoing links. The
 * server resolves a title among the documents the owner may read whose
 * folded title holds the folded link text, and answers the target's own
 * title, not the text as written: so a title resolves here to the outgoing
 * document whose folded title equals it, else the first whose folded title
 * contains it; a [[<uuid>]] to that document when it is among them.
 */
export function resolveWikilinks(outgoing: readonly { readonly documentId: string; readonly title: string }[]): (title: string) => string | undefined {
	const targets = outgoing.filter((l) => l.documentId !== "").map((l) => ({ id: l.documentId, folded: foldName(l.title) }));
	return (title) => {
		const raw = title.trim();
		if (UUID.test(raw)) return targets.find((t) => t.id === raw.toLowerCase())?.id;
		const folded = foldName(raw);
		if (folded === "") return undefined;
		return (targets.find((t) => t.folded === folded) ?? targets.find((t) => t.folded.includes(folded)))?.id;
	};
}

function escapeLabel(label: string): string {
	return label.replace(/[\\[\]]/g, (c) => `\\${c}`);
}

/**
 * The text with each resolved [[ ]] written as a Markdown link to the
 * document (kb-wiki:<id>), leaving code (fenced blocks and inline spans)
 * and unresolved links as they are.
 */
export function linkWikilinks(markdown: string, resolve: (title: string) => string | undefined): string {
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
				.map((part, i) =>
					i % 2 === 1
						? part
						: part.replace(WIKILINK, (whole, rawTitle: string, rawLabel: string | undefined) => {
								const id = resolve(rawTitle);
								if (id === undefined) return whole;
								const label = rawLabel?.trim() || rawTitle.trim();
								return `[${escapeLabel(label)}](${WIKI_SCHEME}${id})`;
							}),
				)
				.join("`");
		})
		.join("\n");
}

/** The URL when it is safe to open from a document; null otherwise. */
export function safeHref(href: string): string | null {
	try {
		const url = new URL(href);
		return url.protocol === "https:" || url.protocol === "http:" || url.protocol === "mailto:" ? url.href : null;
	} catch {
		return null;
	}
}

/** An in-app address for a link the knowledge base wrote: a [[ ]] link, the previous app's /d/<uuid>, or #anchor. */
function inAppHref(href: string): string | null {
	if (href.startsWith(WIKI_SCHEME)) {
		const id = href.slice(WIKI_SCHEME.length);
		return UUID.test(id) ? kbPaths.doc(id.toLowerCase()) : null;
	}
	const old = /^\/d\/([0-9a-f-]{36})(?:#(.*))?$/i.exec(href);
	if (old?.[1] !== undefined && UUID.test(old[1])) return kbPaths.doc(old[1].toLowerCase(), old[2] === undefined ? "" : decodeURIComponent(old[2]));
	if (/^#[^\s#]+$/.test(href)) return href;
	return null;
}

/** A number standing alone as a word: "2", "2.", "2:", "2)". */
const STEP_NUMBER = /^(\d{1,3})[.:)]?$/;

/** The mark on a step card: the step's number when its term names one in its first two words, else the term's first letter. */
export function stepMark(term: string): string {
	const trimmed = term.trim();
	for (const word of trimmed.split(/\s+/).slice(0, 2)) {
		const number = STEP_NUMBER.exec(word)?.[1];
		if (number !== undefined) return number;
	}
	return Array.from(trimmed)[0]?.toLocaleUpperCase() ?? "·";
}

function plainText(tokens: readonly Token[] | undefined): string {
	return (tokens ?? [])
		.map((t) => {
			const g = t as Tokens.Generic;
			return Array.isArray(g.tokens) ? plainText(g.tokens as Token[]) : typeof g.text === "string" ? g.text : "";
		})
		.join("");
}

/** The bold term a list item starts with, or null. */
function stepTerm(item: Tokens.ListItem): string | null {
	const first = item.tokens.find((t) => t.type !== "space" && t.type !== "checkbox");
	if (first === undefined) return null;
	const inlineTokens = first.type === "text" || first.type === "paragraph" ? ((first as Tokens.Text).tokens ?? []) : [];
	const lead = inlineTokens.find((t) => !(t.type === "text" && (t as Tokens.Text).text.trim() === ""));
	if (lead?.type !== "strong") return null;
	const term = plainText((lead as Tokens.Strong).tokens).trim();
	return term === "" ? null : term;
}

function isStepList(list: Tokens.List): boolean {
	return list.ordered && list.items.length >= 2 && list.items.length <= 6 && list.items.every((item) => stepTerm(item) !== null);
}

type CalloutKind = "tldr" | "note" | "tip" | "important" | "warning" | "caution";
const CALLOUT = /^\[!(TLDR|NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*\n?/i;

/** The callout a quote opens with, and the quote's tokens without the mark. */
function callout(quote: Tokens.Blockquote): { kind: CalloutKind; tokens: Token[] } | null {
	const [first, ...rest] = quote.tokens;
	if (first?.type !== "paragraph") return null;
	const paragraph = first as Tokens.Paragraph;
	const lead = paragraph.tokens[0];
	if (lead?.type !== "text") return null;
	const leadText = lead as Tokens.Text;
	const match = CALLOUT.exec(leadText.text);
	if (match?.[1] === undefined) return null;
	const kind = match[1].toLowerCase() as CalloutKind;
	const remaining = leadText.text.slice(match[0].length);
	const leadTokens: Token[] = remaining === "" ? [] : [{ type: "text", raw: remaining, text: remaining } satisfies Tokens.Text];
	const inlineRest = [...leadTokens, ...paragraph.tokens.slice(1)];
	// A line break right after the mark leaves a leading <br>.
	while (inlineRest[0]?.type === "br") inlineRest.shift();
	const body: Token[] = inlineRest.length === 0 ? rest : [{ ...paragraph, tokens: inlineRest }, ...rest];
	return { kind, tokens: body };
}

export function KbMarkdown({ markdown, context }: { markdown: string; context: MarkdownContext }) {
	const tokens = Lexer.lex(linkWikilinks(markdown, context.wikilink), { gfm: true });
	return <>{blocks(tokens, context)}</>;
}

function blocks(tokens: readonly Token[], ctx: MarkdownContext): ReactNode[] {
	return tokens.map((token, i) => <Block key={i} token={token} ctx={ctx} />);
}

function Block({ token, ctx }: { token: Token; ctx: MarkdownContext }): ReactNode {
	const t = token as Tokens.Generic;
	switch (t.type) {
		case "space":
		case "def":
			return null;
		case "code": {
			const code = token as Tokens.Code;
			return <CodeBlock code={code.text} lang={(code.lang ?? "").split(/\s/)[0] ?? ""} ctx={ctx} />;
		}
		case "heading": {
			// Passage headings (## and ###) are drawn by the reader; deeper ones and a stray # here.
			const heading = token as Tokens.Heading;
			const level = Math.min(6, Math.max(4, heading.depth + 2));
			return (
				<p className="kb-h" role="heading" aria-level={level} id={slugify(plainText(heading.tokens)) || undefined}>
					{inline(heading.tokens, ctx)}
				</p>
			);
		}
		case "paragraph":
			return <p>{inline((token as Tokens.Paragraph).tokens, ctx)}</p>;
		case "blockquote": {
			const quote = token as Tokens.Blockquote;
			const box = callout(quote);
			if (box === null) return <blockquote>{blocks(quote.tokens, ctx)}</blockquote>;
			const label = ctx.copy.reader[box.kind];
			return (
				<div className={`kb-callout kb-callout-${box.kind}`} role="note" aria-label={label}>
					<p className="kb-callout-label" aria-hidden="true">
						{box.kind === "tldr" ? "TL;DR" : label}
					</p>
					{blocks(box.tokens, ctx)}
				</div>
			);
		}
		case "list":
			return <List list={token as Tokens.List} ctx={ctx} />;
		case "table":
			return <Table table={token as Tokens.Table} ctx={ctx} />;
		case "hr":
			return <hr />;
		case "text": {
			const text = token as Tokens.Text;
			return <p>{text.tokens === undefined ? text.text : inline(text.tokens, ctx)}</p>;
		}
		default:
			// Raw HTML and anything unknown: shown as typed.
			return <p>{t.raw}</p>;
	}
}

function List({ list, ctx }: { list: Tokens.List; ctx: MarkdownContext }) {
	const steps = isStepList(list);
	const items = list.items.map((item, i) => {
		const term = steps ? stepTerm(item) : null;
		return (
			<li key={i} className={item.task ? "task" : undefined} data-mark={term === null ? undefined : stepMark(term)}>
				{item.task && (
					<span className={item.checked ? "kb-box on" : "kb-box"} aria-hidden="true">
						{item.checked ? "✓" : ""}
					</span>
				)}
				{listItem(item, ctx)}
			</li>
		);
	});
	if (!list.ordered) return <ul>{items}</ul>;
	return (
		<ol className={steps ? "kb-steps" : undefined} start={typeof list.start === "number" ? list.start : undefined}>
			{items}
		</ol>
	);
}

/** A tight item holds text tokens (inline); a loose one holds paragraphs. */
function listItem(item: Tokens.ListItem, ctx: MarkdownContext): ReactNode {
	return item.tokens.map((token, i) => {
		if (token.type === "checkbox") return null;
		if (token.type === "text") {
			const text = token as Tokens.Text;
			return <span key={i}>{text.tokens === undefined ? text.text : inline(text.tokens, ctx)}</span>;
		}
		return <Block key={i} token={token} ctx={ctx} />;
	});
}

function inline(tokens: readonly Token[] | undefined, ctx: MarkdownContext): ReactNode[] {
	return (tokens ?? []).map((token, i) => <Inline key={i} token={token} ctx={ctx} />);
}

const ENTITIES: Readonly<Record<string, string>> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };

/** marked escapes a few characters in some tokens; React escapes again, so undo marked's. */
function decode(text: string): string {
	return text.replace(/&(?:amp|lt|gt|quot|#39);/g, (entity) => ENTITIES[entity] ?? entity);
}

function Inline({ token, ctx }: { token: Token; ctx: MarkdownContext }): ReactNode {
	switch (token.type) {
		case "text": {
			const text = token as Tokens.Text;
			return text.tokens === undefined ? decode(text.text) : inline(text.tokens, ctx);
		}
		case "escape":
			return decode((token as Tokens.Escape).text);
		case "strong":
			return <strong>{inline((token as Tokens.Strong).tokens, ctx)}</strong>;
		case "em":
			return <em>{inline((token as Tokens.Em).tokens, ctx)}</em>;
		case "del":
			return <del>{inline((token as Tokens.Del).tokens, ctx)}</del>;
		case "codespan":
			return <code>{decode((token as Tokens.Codespan).text)}</code>;
		case "br":
			return <br />;
		case "link": {
			const link = token as Tokens.Link;
			const local = inAppHref(link.href);
			if (local !== null) {
				const wiki = link.href.startsWith(WIKI_SCHEME);
				return local.startsWith("#") ? (
					<a href={local}>{inline(link.tokens, ctx)}</a>
				) : (
					<Link to={local} className={wiki ? "kb-wikilink" : "kb-link"}>
						{inline(link.tokens, ctx)}
					</Link>
				);
			}
			const href = safeHref(link.href);
			if (href === null) return inline(link.tokens, ctx);
			return (
				<a href={href} target="_blank" rel="noopener noreferrer">
					{inline(link.tokens, ctx)}
					<span className="sr-only"> {ctx.copy.reader.newTab}</span>
				</a>
			);
		}
		case "image": {
			const image = token as Tokens.Image;
			const signed = Object.hasOwn(ctx.imageUrls, image.href) ? ctx.imageUrls[image.href] : undefined;
			if (signed !== undefined && safeHref(signed) !== null) {
				return <img className="kb-img" src={signed} alt={image.text} loading="lazy" referrerPolicy="no-referrer" />;
			}
			// An image the server did not sign (another site): its link, never a request from this page.
			const href = safeHref(image.href);
			const label = ctx.copy.reader.image(image.text);
			return href === null ? (
				label
			) : (
				<a href={href} target="_blank" rel="noopener noreferrer">
					{label}
				</a>
			);
		}
		default:
			// Raw HTML (an "html" token) and anything unknown: shown as typed.
			return (token as Tokens.Generic).raw;
	}
}

function CodeBlock({ code, lang, ctx }: { code: string; lang: string; ctx: MarkdownContext }) {
	return (
		<div className="kb-code">
			<div className="kb-code-head">
				<span>{ctx.copy.reader.code(lang)}</span>
				<CopyButton text={code} label={ctx.copy.reader.copy} copiedLabel={ctx.copy.reader.copied} small />
			</div>
			<pre data-scroll-x="">
				<code>
					<CodeText code={code} family={languageOf(lang)} />
				</code>
			</pre>
		</div>
	);
}

function Table({ table, ctx }: { table: Tokens.Table; ctx: MarkdownContext }) {
	const align = (i: number) => {
		const a = table.align[i];
		return a === null || a === undefined ? undefined : { textAlign: a };
	};
	return (
		<div className="kb-table" data-scroll-x="">
			<table>
				<thead>
					<tr>
						{table.header.map((cell, i) => (
							<th key={i} scope="col" style={align(i)}>
								{inline(cell.tokens, ctx)}
							</th>
						))}
					</tr>
				</thead>
				<tbody>
					{table.rows.map((row, r) => (
						<tr key={r}>
							{row.map((cell, i) => (
								<td key={i} style={align(i)}>
									{inline(cell.tokens, ctx)}
								</td>
							))}
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}
