// The editor's document model on TipTap, one node per kind of content the
// knowledge base writes (kb-md-doc.ts reads Markdown into it and writes it
// back): StarterKit's blocks and marks, task lists, tables with their
// alignment, images by the address the text writes, and three nodes of the
// knowledge base's own:
//   - callout: a quote opening with [!TLDR], [!NOTE], [!TIP], [!IMPORTANT],
//     [!WARNING] or [!CAUTION], holding blocks;
//   - wikilink: [[Tiêu đề]] or [[Tiêu đề|chữ]], an atom showing its label;
//   - rawBlock: Markdown the editor has no node for (raw HTML, link
//     definitions…), edited as text and written back as it is.
// Ordered lists whose items all start with a bold term show as step cards,
// as the reader draws them. Loaded only with the editor.
import { Extension, Node, mergeAttributes, type Extensions } from "@tiptap/core";
import Image from "@tiptap/extension-image";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import { TableKit } from "@tiptap/extension-table";
import { Placeholder } from "@tiptap/extensions";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { Node as PmNode } from "@tiptap/pm/model";
import StarterKit from "@tiptap/starter-kit";
import { stepMark, type CalloutKind } from "./kb-markdown.tsx";

export const CALLOUT_KINDS: readonly CalloutKind[] = ["tldr", "note", "tip", "important", "warning", "caution"];

export interface SchemaOptions {
	/** The empty editor's hint. */
	readonly placeholder: string;
	/** The label of each callout kind, drawn above its text. */
	readonly calloutLabel: (kind: CalloutKind) => string;
	/** The short-lived URL of an image address the server signed; undefined for any other. */
	readonly imageUrl: (src: string) => string | undefined;
	/** The words of an image that is not shown (an address the server did not sign). */
	readonly imageLabel: (alt: string) => string;
	/** The label of a raw Markdown block. */
	readonly rawLabel: string;
}

/** Attributes the Markdown keeps that TipTap's own nodes do not: list spacing, setext headings, cell alignment. */
const MarkdownAttributes = Extension.create({
	name: "kbMarkdownAttributes",
	addGlobalAttributes() {
		return [
			{ types: ["bulletList", "orderedList", "taskList"], attributes: { loose: { default: false, renderHTML: () => ({}), parseHTML: () => false } } },
			{ types: ["heading"], attributes: { setext: { default: false, renderHTML: () => ({}), parseHTML: () => false } } },
			{
				types: ["tableHeader", "tableCell"],
				attributes: {
					align: {
						default: null,
						parseHTML: (el: HTMLElement) => el.style.textAlign || null,
						renderHTML: (attrs: Record<string, unknown>) => (typeof attrs.align === "string" ? { style: `text-align: ${attrs.align}` } : {}),
					},
				},
			},
		];
	},
});

function isCalloutKind(value: unknown): value is CalloutKind {
	return typeof value === "string" && (CALLOUT_KINDS as readonly string[]).includes(value);
}

function calloutNode(label: (kind: CalloutKind) => string) {
	return Node.create({
		name: "callout",
		group: "block",
		content: "block+",
		defining: true,
		addAttributes() {
			return {
				kind: {
					default: "note",
					parseHTML: (el: HTMLElement) => (isCalloutKind(el.dataset.callout) ? el.dataset.callout : "note"),
					renderHTML: () => ({}),
				},
			};
		},
		parseHTML() {
			return [{ tag: "div[data-callout]" }];
		},
		renderHTML({ node, HTMLAttributes }) {
			const kind = isCalloutKind(node.attrs.kind) ? node.attrs.kind : "note";
			return ["div", mergeAttributes(HTMLAttributes, { "data-callout": kind, "data-label": kind === "tldr" ? "TL;DR" : label(kind), class: `kb-callout kb-callout-${kind}` }), 0];
		},
	});
}

const Wikilink = Node.create({
	name: "wikilink",
	group: "inline",
	inline: true,
	atom: true,
	selectable: true,
	addAttributes() {
		return { title: { default: "" }, label: { default: null } };
	},
	parseHTML() {
		return [{ tag: "span[data-wikilink]", getAttrs: (el: HTMLElement) => ({ title: el.dataset.wikilink ?? "", label: el.dataset.label ?? null }) }];
	},
	renderHTML({ node, HTMLAttributes }) {
		const title = String(node.attrs.title ?? "");
		const label = typeof node.attrs.label === "string" ? node.attrs.label : null;
		return ["span", mergeAttributes(HTMLAttributes, { "data-wikilink": title, "data-label": label, class: "kb-wikilink", title }), label ?? title];
	},
	renderText({ node }) {
		return `[[${String(node.attrs.title ?? "")}]]`;
	},
});

function rawBlockNode(label: string) {
	return Node.create({
		name: "rawBlock",
		group: "block",
		atom: true,
		selectable: true,
		addAttributes() {
			return { markdown: { default: "" } };
		},
		parseHTML() {
			return [{ tag: "div[data-raw-markdown]", getAttrs: (el: HTMLElement) => ({ markdown: el.textContent ?? "" }) }];
		},
		renderHTML({ node }) {
			return ["div", { "data-raw-markdown": "", class: "kb-ed-raw" }, ["pre", {}, String(node.attrs.markdown ?? "")]];
		},
		// Edited as plain text in place: the editor keeps what the user types, byte for byte.
		addNodeView() {
			return ({ node, getPos, editor }) => {
				const dom = document.createElement("div");
				dom.className = "kb-ed-raw";
				dom.contentEditable = "false";
				const caption = document.createElement("span");
				caption.className = "kb-ed-raw-label";
				caption.textContent = label;
				const area = document.createElement("textarea");
				area.className = "input mono";
				area.value = String(node.attrs.markdown ?? "");
				area.rows = Math.min(12, Math.max(2, area.value.split("\n").length));
				area.spellcheck = false;
				area.setAttribute("aria-label", label);
				area.addEventListener("input", () => {
					const pos = typeof getPos === "function" ? getPos() : undefined;
					if (pos === undefined || !editor.isEditable) return;
					editor.view.dispatch(editor.state.tr.setNodeAttribute(pos, "markdown", area.value));
				});
				// Keys typed here are the textarea's, not the editor's.
				area.addEventListener("keydown", (event) => event.stopPropagation());
				dom.append(caption, area);
				return {
					dom,
					update: (next: PmNode) => {
						if (next.type.name !== "rawBlock") return false;
						const value = String(next.attrs.markdown ?? "");
						if (area.value !== value) area.value = value;
						return true;
					},
					stopEvent: (event: Event) => event.target === area,
					ignoreMutation: () => true,
				};
			};
		},
	});
}

/** An ordered list of 2 to 6 items each opening with bold text: the reader's step cards. */
function isStepList(node: PmNode): boolean {
	if (node.type.name !== "orderedList" || node.childCount < 2 || node.childCount > 6) return false;
	let steps = true;
	node.forEach((item) => {
		const first = item.firstChild?.firstChild;
		if (first === null || first === undefined || !first.isText || !first.marks.some((m) => m.type.name === "bold")) steps = false;
	});
	return steps;
}

const StepCards = Extension.create({
	name: "kbStepCards",
	addProseMirrorPlugins() {
		return [
			new Plugin({
				key: new PluginKey("kb-step-cards"),
				props: {
					decorations(state) {
						const found: Decoration[] = [];
						state.doc.descendants((node, pos) => {
							if (!isStepList(node)) return;
							found.push(Decoration.node(pos, pos + node.nodeSize, { class: "kb-steps" }));
							// Each card carries the reader's mark: the step's number, or its term's first letter.
							node.forEach((item, offset) => {
								const at = pos + 1 + offset;
								found.push(Decoration.node(at, at + item.nodeSize, { "data-mark": stepMark(item.firstChild?.firstChild?.text ?? "") }));
							});
						});
						return DecorationSet.create(state.doc, found);
					},
				},
			}),
		];
	},
});

/** Every extension of the editor. */
export function editorExtensions(options: SchemaOptions): Extensions {
	const KbImage = Image.extend({
		renderHTML({ node, HTMLAttributes }) {
			const src = String(node.attrs.src ?? "");
			const alt = String(node.attrs.alt ?? "");
			const signed = options.imageUrl(src);
			if (signed === undefined) return ["span", { class: "kb-ed-image-missing", "data-src": src }, options.imageLabel(alt)];
			return ["img", mergeAttributes(HTMLAttributes, { src: signed, alt, class: "kb-img", referrerpolicy: "no-referrer" })];
		},
	}).configure({ inline: true, allowBase64: false });
	return [
		StarterKit.configure({
			heading: { levels: [1, 2, 3, 4, 5, 6] },
			link: { openOnClick: false, autolink: false, linkOnPaste: false },
			underline: false,
		}),
		TaskList,
		TaskItem.configure({ nested: true }),
		TableKit.configure({ table: { resizable: false } }),
		KbImage,
		Placeholder.configure({ placeholder: options.placeholder }),
		MarkdownAttributes,
		calloutNode(options.calloutLabel),
		Wikilink,
		rawBlockNode(options.rawLabel),
		StepCards,
	];
}
