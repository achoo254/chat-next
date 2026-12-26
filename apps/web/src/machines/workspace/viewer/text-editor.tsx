// The text of a file being edited: a plain text box in the code's type, as
// long as the drawer is. Tab indents as the file does; Shift+Tab leaves the
// box, so the keyboard is never caught in it.
import { useEffect, useRef, type KeyboardEvent } from "react";
import { usePanelCopy } from "../use-panel-copy.ts";

/** What one indent is in `text`: a tab, or as many spaces as its first indented line has. */
export function indentOf(text: string): string {
	const first = /^(\t| {2,8})(?=\S)/m.exec(text)?.[1];
	return first ?? "\t";
}

/** Types `text` at the caret, so that the browser's undo knows it. */
function typeInto(box: HTMLTextAreaElement, text: string, onChange: (value: string) => void): void {
	// The one way that keeps undo; a browser without it gets the text all the same.
	if (typeof document.execCommand === "function" && document.execCommand("insertText", false, text)) return;
	box.setRangeText(text, box.selectionStart, box.selectionEnd, "end");
	onChange(box.value);
}

export function TextEditor({ name, text, mixed, onChange }: { name: string; text: string; mixed: boolean; onChange: (text: string) => void }) {
	const p = usePanelCopy();
	const box = useRef<HTMLTextAreaElement>(null);
	useEffect(() => {
		box.current?.focus({ preventScroll: true });
		box.current?.setSelectionRange(0, 0);
	}, []);
	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (event.key !== "Tab" || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey || event.nativeEvent.isComposing) return;
		event.preventDefault();
		typeInto(event.currentTarget, indentOf(text), onChange);
	};
	return (
		<div className="ws-editor">
			<textarea
				ref={box}
				value={text}
				aria-label={p.editor.label(name)}
				onChange={(event) => onChange(event.target.value)}
				onKeyDown={onKeyDown}
				wrap="off"
				spellCheck={false}
				autoComplete="off"
				autoCapitalize="off"
				autoCorrect="off"
				data-scroll-x=""
				data-id="workspace-editor"
			/>
			<div className="ws-code-foot">
				<span>{p.preview.lines(text === "" ? 0 : text.replace(/\n$/, "").split("\n").length)}</span>
				{mixed && <span>{p.editor.mixedLines}</span>}
			</div>
		</div>
	);
}
