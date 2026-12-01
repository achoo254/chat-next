// Opening a document in the editor and saving it again keeps everything the
// reader shows: Markdown → editor document → Markdown, on a sample of every
// kind of content the knowledge base writes.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { viKb } from "../../src/kb/copy-vi.ts";
import { I18nProvider } from "../../src/i18n/i18n.tsx";
import { ServicesContext, type Services } from "../../src/messaging/data/services.tsx";
import { KbMarkdown, resolveWikilinks } from "../../src/kb/kb-markdown.tsx";
import { docToMarkdown, markdownToDoc, roundTrips, sameDoc } from "../../src/kb/kb-md-doc.ts";
import { splitSections } from "../../src/kb/kb-sections.ts";
import { SAMPLE, TARGET } from "./kb-sample.ts";




/** What the reader draws, as the browser shows it: the passages with their headings, each drawn by KbMarkdown. */
function reading(markdown: string): string {
	const context = {
		copy: viKb,
		wikilink: resolveWikilinks([{ documentId: TARGET, title: "Số điện thoại thợ sửa", written: "Số điện thoại thợ sửa" }]),
		imageUrls: { "/api/files/abc.png": "https://media.example/abc.png?sig=1" },
	};
	// Code blocks carry a copy button, which reads the toasts.
	const services = { toasts: { show: () => undefined } } as unknown as Services;
	const html = renderToStaticMarkup(
		<I18nProvider>
		<ServicesContext value={services}>
			{splitSections(markdown, "vi").map((s) => (
				<section key={s.anchor} id={s.anchor}>
					{s.heading !== "" && <h2 data-depth={s.depth}>{s.heading}</h2>}
					<KbMarkdown markdown={s.body} context={context} />
				</section>
			))}
		</ServicesContext>
		</I18nProvider>,
	);
	// A line break inside a paragraph shows as a space; inside code it stays.
	return html
		.split(/(<pre[\s\S]*?<\/pre>)/)
		.map((part, i) => (i % 2 === 1 ? part : part.replace(/\s*\n\s*/g, " ")))
		.join("");
}

function roundTrip(markdown: string): string {
	const parsed = markdownToDoc(markdown);
	expect(parsed.lossy).toBe(false);
	return docToMarkdown(parsed.doc);
}

describe("Markdown → editor → Markdown", () => {
	it("writes the sample back byte for byte", () => {
		expect(roundTrip(SAMPLE)).toBe(SAMPLE);
	});

	it("reads every kind of content into its own node", () => {
		const types = new Set<string>();
		const walk = (node: { type?: string; content?: readonly unknown[]; marks?: readonly { type: string }[] }) => {
			if (node.type !== undefined) types.add(node.type);
			for (const m of node.marks ?? []) types.add(`mark:${m.type}`);
			for (const kid of node.content ?? []) walk(kid as typeof node);
		};
		walk(markdownToDoc(SAMPLE).doc);
		for (const type of [
			"heading", "callout", "orderedList", "bulletList", "taskList", "taskItem", "table", "tableHeader", "tableCell", "codeBlock",
			"wikilink", "image", "hardBreak", "horizontalRule", "blockquote", "rawBlock", "mark:bold", "mark:italic", "mark:strike", "mark:code", "mark:link",
		]) {
			expect(types, type).toContain(type);
		}
	});

	it.each([
		["other list markers", "* một\n* hai\n\n1) a\n2) b"],
		["a callout written on one line", "> [!WARNING] Tắt điện trước."],
		["lower-case callout marks", "> [!tldr]\n> tóm tắt"],
		["soft-wrapped lines", "một dòng\nnối tiếp\nnữa"],
		["indented code", "    code thụt lề\n    dòng hai"],
		["setext headings", "Tiêu đề\n-------\n\nĐoạn"],
		["a loose list", "- một\n\n- hai"],
		["text that looks like Markdown", "\\# không phải tiêu đề\n\n1\\. không phải danh sách\n\na \\*b\\* c \\_d\\_ \\[e\\]"],
		["inline HTML", "Nhấn <kbd>Ctrl</kbd> rồi <br> tiếp"],
		["underscore emphasis and intraword underscores", "__đậm__ _nghiêng_ snake_case_name"],
		["nested quotes", "> một\n>\n> > hai"],
		["a fence inside code", "````md\n```\nbên trong\n```\n````"],
		["a heading ending with #", "## C# và F #"],
		["entities and ampersands", "AT&T &amp; &copy; 1 < 2 > 0"],
		["a link with spaces", "[tệp](<có khoảng trắng.pdf>)"],
		["two lists in a row", "- a\n\n* b\n\n- c"],
		["a table without alignment", "| a | b |\n| --- | --- |\n| 1 | 2 |"],
		["an unreadable image address", "![x](https://other.example/a.png)"],
		["a mixed task list", "- [ ] việc\n- thường"],
	])("keeps what the reader shows: %s", (_name, markdown) => {
		const once = roundTrip(markdown);
		expect(reading(once)).toBe(reading(markdown));
		// Saving again changes nothing more.
		expect(roundTrip(once)).toBe(once);
	});

	it("keeps the reading of the whole sample", () => {
		expect(reading(roundTrip(SAMPLE))).toBe(reading(SAMPLE));
		expect(roundTrips(SAMPLE)).toBe(true);
	});

	it("escapes text an edit makes look like Markdown", () => {
		const doc = {
			type: "doc",
			content: [
				{ type: "paragraph", content: [{ type: "text", text: "# not a heading" }] },
				{ type: "paragraph", content: [{ type: "text", text: "- not a list *nor* [[a link]]" }] },
				{ type: "paragraph", content: [{ type: "text", text: "2. nor this" }, { type: "hardBreak" }, { type: "text", text: "> nor a quote" }] },
				{ type: "paragraph", content: [{ type: "text", text: "bold ", marks: [{ type: "bold" }] }, { type: "text", text: "after" }] },
			],
		};
		const markdown = docToMarkdown(doc);
		expect(sameDoc(markdownToDoc(markdown).doc, doc)).toBe(true);
		expect(markdown).toContain("**bold** after");
	});

	it("sends a document it cannot keep whole to the Markdown text", () => {
		// Bold code: the code mark excludes bold in the editor.
		expect(markdownToDoc("**`x`**").lossy).toBe(true);
		expect(roundTrips("**`x`**")).toBe(false);
	});
});
