// The dialog that asks for one name: a new branch, a new file or folder, an
// entry's new name. It stays open while the machine answers, and on a
// refusal it says why.
import { useEffect, useRef, useState } from "react";
import { DialogHead, Modal, useDomId } from "../../messaging/ui/parts.tsx";
import { usePanelCopy } from "./use-panel-copy.ts";

interface NameDialogProps {
	title: string;
	label: string;
	/** What the button does. */
	action: string;
	note?: string;
	/** The name to change; its part before the extension is selected. */
	initial?: string;
	error: string;
	/** Resolves true once done, which closes the dialog. */
	onSubmit: (name: string) => Promise<boolean>;
	onClose: () => void;
}

export function NameDialog({ title, label, action, note, initial = "", error, onSubmit, onClose }: NameDialogProps) {
	const p = usePanelCopy();
	const id = useDomId("ws-name");
	const [name, setName] = useState(initial);
	const [busy, setBusy] = useState(false);
	const input = useRef<HTMLInputElement>(null);
	// The dialog exists to type this one name: focus it once the dialog has opened (and focused its first control).
	useEffect(() => {
		const frame = requestAnimationFrame(() => {
			input.current?.focus();
			const dot = initial.lastIndexOf(".");
			input.current?.setSelectionRange(0, dot > 0 ? dot : initial.length);
		});
		return () => cancelAnimationFrame(frame);
	}, [initial]);
	const trimmed = name.trim();
	const idle = trimmed === "" || trimmed === initial;
	const submit = () => {
		if (idle || busy) return;
		setBusy(true);
		onSubmit(trimmed).then((ok) => {
			setBusy(false);
			if (ok) onClose();
		}, () => setBusy(false));
	};
	return (
		<Modal labelledBy={id} onClose={onClose}>
			<DialogHead id={id} title={title} onClose={onClose} />
			<form
				className="dlg-body stack"
				data-id="workspace-name"
				onSubmit={(event) => {
					event.preventDefault();
					submit();
				}}
			>
				<label className="field">
					<span>{label}</span>
					<input ref={input} value={name} onChange={(event) => setName(event.target.value)} autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={250} />
				</label>
				{note !== undefined && <p className="note">{note}</p>}
				{error !== "" && (
					<p className="mx-error" role="alert">
						{error}
					</p>
				)}
			</form>
			<div className="dlg-foot">
				<button type="button" className="btn" onClick={onClose}>
					{p.confirm.cancel}
				</button>
				<button type="button" className="btn btn-primary" disabled={busy || idle} onClick={submit}>
					{action}
				</button>
			</div>
		</Modal>
	);
}
