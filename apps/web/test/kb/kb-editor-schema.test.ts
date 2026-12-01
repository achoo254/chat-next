// The editor itself (TipTap with the knowledge base's schema) keeps every
// kind of content: Markdown → editor → its document → Markdown is the text
// as it was.
import { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it } from "vitest";
import { editorExtensions } from "../../src/kb/kb-editor-schema.ts";
import { docToMarkdown, markdownToDoc } from "../../src/kb/kb-md-doc.ts";
import { SAMPLE } from "./kb-sample.ts";

let editor: Editor | null = null;

afterEach(() => {
	editor?.destroy();
	editor = null;
});

function throughEditor(markdown: string): string {
	editor = new Editor({
		element: document.createElement("div"),
		extensions: editorExtensions({
			placeholder: "",
			calloutLabel: (kind) => kind,
			imageUrl: (src) => (src.startsWith("/api/") ? `https://media.example${src}` : undefined),
			imageLabel: (alt) => `Ảnh: ${alt}`,
			rawLabel: "Markdown",
		}),
		content: markdownToDoc(markdown).doc,
	});
	return docToMarkdown(editor.getJSON());
}

describe("the editor's schema", () => {
	it("opens and saves the sample unchanged", () => {
		expect(throughEditor(SAMPLE)).toBe(SAMPLE);
	});

	it("shows only images the server signed", () => {
		throughEditor("![a](/api/files/a.png) ![b](https://other.example/b.png)");
		const root = editor?.view.dom;
		expect(root?.querySelector("img.kb-img")?.getAttribute("src")).toBe("https://media.example/api/files/a.png");
		expect(root?.querySelector(".kb-ed-image-missing")?.textContent).toBe("Ảnh: b");
	});

	it("draws step lists and callouts as the reader does", () => {
		throughEditor("> [!WARNING]\n> Tắt điện.\n\n1. **Một** a\n2. **Hai** b");
		const root = editor?.view.dom;
		expect(root?.querySelector(".kb-callout-warning")?.getAttribute("data-label")).toBe("warning");
		expect([...(root?.querySelectorAll("ol.kb-steps > li") ?? [])].map((li) => li.getAttribute("data-mark"))).toEqual(["M", "H"]);
	});
});
