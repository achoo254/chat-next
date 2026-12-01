// The formatting bar of the editor (approved mockup Editor.dc.html): bold,
// italic, headings, lists, a table and the «Chèn» menu (callouts, code,
// checklist, divider, web link, [[ ]] link), with undo and redo. Every
// button is 44 px and says what it does to a screen reader.
import type { Editor } from "@tiptap/core";
import { useEffect, useReducer, useState } from "react";
import { FieldDialog, PopMenu } from "./kb-dialogs.tsx";
import { CALLOUT_KINDS } from "./kb-editor-schema.ts";
import type { KbCopy } from "./copy-vi.ts";

type Field = { readonly kind: "link" } | { readonly kind: "wikilink" };

/** Re-renders on every change of the editor's state, so the buttons show what is active. */
function useEditorTick(editor: Editor): void {
	const [, tick] = useReducer((n: number) => n + 1, 0);
	useEffect(() => {
		editor.on("transaction", tick);
		return () => {
			editor.off("transaction", tick);
		};
	}, [editor]);
}

export function EditorToolbar({ editor, copy }: { editor: Editor; copy: KbCopy }) {
	useEditorTick(editor);
	const [field, setField] = useState<Field | null>(null);
	const e = copy.editor;
	const chain = () => editor.chain().focus();
	const toggle = (label: string, active: boolean, run: () => void, text: string, className = "") => (
		<button type="button" className={`kb-tool ${className}`} aria-label={label} title={label} aria-pressed={active} onClick={run}>
			<span aria-hidden="true">{text}</span>
		</button>
	);
	const item = (label: string, run: () => void, close: () => void) => (
		<button
			type="button"
			className="kb-menu-item"
			onClick={() => {
				close();
				run();
			}}
		>
			{label}
		</button>
	);
	return (
		<div className="kb-toolbar" role="toolbar" aria-label={e.toolbar}>
			{toggle(e.bold, editor.isActive("bold"), () => chain().toggleBold().run(), "B", "kb-tool-bold")}
			{toggle(e.italic, editor.isActive("italic"), () => chain().toggleItalic().run(), "I", "kb-tool-italic")}
			{toggle(e.strike, editor.isActive("strike"), () => chain().toggleStrike().run(), "S", "kb-tool-strike")}
			{toggle(e.code, editor.isActive("code"), () => chain().toggleCode().run(), "</>")}
			<PopMenu label={e.heading} icon="chevron-down" className="kb-tool-menu">
				{(close) => (
					<>
						{item(e.paragraph, () => chain().setParagraph().run(), close)}
						{item(e.heading2, () => chain().toggleHeading({ level: 2 }).run(), close)}
						{item(e.heading3, () => chain().toggleHeading({ level: 3 }).run(), close)}
					</>
				)}
			</PopMenu>
			{toggle(e.bulletList, editor.isActive("bulletList"), () => chain().toggleBulletList().run(), "•")}
			{toggle(e.orderedList, editor.isActive("orderedList"), () => chain().toggleOrderedList().run(), "1.")}
			{toggle(e.taskList, editor.isActive("taskList"), () => chain().toggleTaskList().run(), "☐")}
			{toggle(e.quote, editor.isActive("blockquote"), () => chain().toggleBlockquote().run(), "❝")}
			<button
				type="button"
				className="kb-tool kb-tool-text"
				onClick={() => chain().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()}
				disabled={editor.isActive("table")}
			>
				{e.table}
			</button>
			<PopMenu label={e.insert} icon="plus" className="kb-tool-menu">
				{(close) => (
					<>
						{CALLOUT_KINDS.map((kind) => (
							<span key={kind}>
								{item(
									e.callout(kind === "tldr" ? "TL;DR" : copy.reader[kind]),
									() =>
										chain()
											.insertContent({ type: "callout", attrs: { kind }, content: [{ type: "paragraph" }] })
											.run(),
									close,
								)}
							</span>
						))}
						{item(e.codeBlock, () => chain().toggleCodeBlock().run(), close)}
						{item(e.rule, () => chain().setHorizontalRule().run(), close)}
						{item(e.link, () => setField({ kind: "link" }), close)}
						{item(e.wikilink, () => setField({ kind: "wikilink" }), close)}
					</>
				)}
			</PopMenu>
			<span className="kb-toolbar-gap" />
			{toggle(e.undo, false, () => chain().undo().run(), "↶")}
			{toggle(e.redo, false, () => chain().redo().run(), "↷")}
			{field?.kind === "link" && (
				<FieldDialog
					title={e.linkTitle}
					label={e.linkUrl}
					submit={e.insertAction}
					cancel={copy.common.cancel}
					initial={typeof editor.getAttributes("link").href === "string" ? String(editor.getAttributes("link").href) : "https://"}
					onSubmit={(href) => {
						if (editor.state.selection.empty) {
							chain()
								.insertContent({ type: "text", text: href, marks: [{ type: "link", attrs: { href } }] })
								.run();
						} else chain().extendMarkRange("link").setLink({ href }).run();
					}}
					onClose={() => setField(null)}
				/>
			)}
			{field?.kind === "wikilink" && (
				<FieldDialog
					title={e.wikilinkTitle}
					label={e.wikilinkLabel}
					submit={e.insertAction}
					cancel={copy.common.cancel}
					initial={editor.state.doc.textBetween(editor.state.selection.from, editor.state.selection.to, " ")}
					onSubmit={(title) => {
						chain()
							.insertContent({ type: "wikilink", attrs: { title: title.replace(/[[\]|\n]/g, " ").trim(), label: null } })
							.run();
					}}
					onClose={() => setField(null)}
				/>
			)}
		</div>
	);
}
