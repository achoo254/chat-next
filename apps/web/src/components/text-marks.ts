// The formatting a message box shows (text-formats.ts) as ProseMirror marks:
// a mark takes no place in the text, so an entity's offset is a position in
// the box's value. Each is drawn as, and read back from, its own element; the
// looks are in styles/message-formats.css.
import { Extension, Mark, type Editor } from "@tiptap/core";
import type { MessageEntity } from "@achoo254/chat-core";
import type { Node as PmNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { FORMAT_TYPES, type FormatType } from "./text-formats.ts";

const style = (name: FormatType, tag: string, ...others: readonly string[]) =>
	Mark.create({
		name,
		parseHTML: () => [tag, ...others].map((t) => ({ tag: t })),
		renderHTML: () => [tag, 0],
	});

/** A part typing at its end does not extend, holding no other formatting when it is code. */
const part = (name: FormatType, tag: string, attribute: string, isCode: boolean) =>
	Mark.create({
		name,
		inclusive: false,
		code: isCode,
		...(isCode ? { excludes: "_" } : {}),
		addAttributes: () => ({
			value: {
				default: "",
				parseHTML: (element: HTMLElement) => element.getAttribute(attribute) ?? "",
				renderHTML: (attributes: Record<string, unknown>) => ({ [attribute]: String(attributes.value) }),
			},
		}),
		parseHTML: () => [{ tag: `${tag}[${attribute}]` }],
		renderHTML: ({ HTMLAttributes }) => [tag, HTMLAttributes, 0],
	});

/** The marks of a box that takes formatting, by the names of their entities. */
export const FORMAT_MARKS = [
	part("pre", "code", "data-language", true),
	part("code", "code", "data-code", true),
	part("text_link", "span", "data-url", false),
	style("bold", "strong", "b"),
	style("italic", "em", "i"),
	style("underline", "u"),
	style("strike", "s", "strike", "del"),
	style("spoiler", "mark"),
];

/** Puts a format on the document, at `from` + its offset. */
export function addFormat(tr: Transaction, from: number, format: MessageEntity): void {
	const type = tr.doc.type.schema.marks[format.type];
	const start = from + format.offset;
	const end = Math.min(start + format.length, tr.doc.content.size - 1);
	if (type === undefined || start < 1 || end <= start) return;
	const value = format.type === "text_link" ? format.url : format.type === "pre" ? format.language : undefined;
	tr.addMark(start, end, type.create(value === undefined ? null : { value }));
}

/** The formatting of a document (one paragraph), as entities of its value, in order. */
export function docFormats(doc: PmNode): readonly MessageEntity[] {
	const formats: MessageEntity[] = [];
	/** The formats that reach the position being read, by their mark. */
	let open: { key: string; format: MessageEntity }[] = [];
	doc.firstChild?.forEach((node, offset) => {
		const here: typeof open = [];
		for (const mark of node.marks) {
			const type = FORMAT_TYPES.find((name) => name === mark.type.name);
			if (type === undefined) continue;
			const value = typeof mark.attrs.value === "string" ? mark.attrs.value : "";
			const key = `${type} ${value}`;
			const before = open.find((o) => o.key === key)?.format;
			const format: MessageEntity = {
				type,
				...(type === "text_link" ? { url: value } : type === "pre" && value !== "" ? { language: value } : {}),
				offset: before?.offset ?? offset,
				length: (before?.length ?? 0) + node.nodeSize,
			};
			if (before !== undefined) formats.splice(formats.indexOf(before), 1);
			formats.push(format);
			here.push({ key, format });
		}
		open = here;
	});
	return formats.sort((a, b) => a.offset - b.offset || b.length - a.length);
}

/** Whether two lists of formats say the same (in any order). */
export function sameFormats(a: readonly MessageEntity[], b: readonly MessageEntity[]): boolean {
	const keys = (formats: readonly MessageEntity[]) => formats.map((f) => [f.offset, f.length, f.type, f.url ?? "", f.language ?? ""].join(" ")).sort().join("\n");
	return a === b || keys(a) === keys(b);
}

/** Toggles code on the selection: inline on one line, a block over several. */
function toggleCode(editor: Editor): boolean {
	const { from, to, empty } = editor.state.selection;
	if (empty) return true;
	if (editor.isActive("pre")) return editor.commands.unsetMark("pre");
	let lines = false;
	editor.state.doc.nodesBetween(from, to, (node) => {
		lines ||= node.type.name === "hardBreak";
	});
	return editor.commands.toggleMark(lines ? "pre" : "code");
}

/** Telegram's formatting keys. They are always taken: ⌘/Ctrl+U would open the page's source. */
export const FormatKeys = Extension.create({
	name: "formatKeys",
	addKeyboardShortcuts() {
		const toggle = (name: FormatType) => () => {
			this.editor.commands.toggleMark(name);
			return true;
		};
		return {
			"Mod-b": toggle("bold"),
			"Mod-i": toggle("italic"),
			"Mod-u": toggle("underline"),
			"Mod-Shift-x": toggle("strike"),
			"Mod-Shift-p": toggle("spoiler"),
			"Mod-Shift-m": () => {
				toggleCode(this.editor);
				return true;
			},
		};
	},
});
