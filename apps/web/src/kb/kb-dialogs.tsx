// The small dialogs and the action menu of the Knowledge screens, on the
// app's one modal primitive (messaging/ui/parts.tsx Modal; sizes per
// docs/modal-popup-design.md of the workspace: S "narrow" for a confirm or one
// field, M for a short form; phones get the bottom sheet from the primitive).
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Icon, type IconName } from "../components/screen-icons.tsx";
import { DialogHead, Modal, useDomId } from "../messaging/ui/parts.tsx";

/**
 * A "…" button and the menu it opens, anchored under it; Esc or a click
 * outside closes it. Each item closes it as it runs.
 */
export function PopMenu({
	label,
	icon = "dots",
	className = "",
	children,
}: {
	label: string;
	icon?: IconName;
	className?: string;
	children: (close: () => void) => ReactNode;
}) {
	const [open, setOpen] = useState(false);
	const box = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (!open) return;
		const onDown = (event: PointerEvent) => {
			if (box.current !== null && event.target instanceof Node && !box.current.contains(event.target)) setOpen(false);
		};
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				event.preventDefault();
				setOpen(false);
			}
		};
		document.addEventListener("pointerdown", onDown);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("pointerdown", onDown);
			document.removeEventListener("keydown", onKey);
		};
	}, [open]);
	return (
		<div className="kb-pop-anchor" ref={box}>
			<button
				type="button"
				className={className === "" ? "icon-btn" : `icon-btn ${className}`}
				aria-label={label}
				title={label}
				aria-expanded={open}
				onClick={() => setOpen((now) => !now)}
			>
				<Icon name={icon} />
			</button>
			{open && <div className="kb-menu">{children(() => setOpen(false))}</div>}
		</div>
	);
}

/** A yes/no question before something that cannot be undone. */
export function ConfirmDialog({
	title,
	body,
	confirm,
	cancel,
	onConfirm,
	onClose,
}: {
	title: string;
	body: string;
	confirm: string;
	cancel: string;
	onConfirm: () => Promise<void>;
	onClose: () => void;
}) {
	const id = useDomId("kb-confirm");
	const [busy, setBusy] = useState(false);
	return (
		<Modal labelledBy={id} onClose={onClose} className="narrow">
			<DialogHead id={id} title={title} />
			<div className="dlg-body stack">
				<p className="dlg-lede">{body}</p>
			</div>
			<div className="dlg-foot">
				<button type="button" className="btn" onClick={onClose}>
					{cancel}
				</button>
				<button
					type="button"
					className="btn btn-danger"
					aria-busy={busy}
					onClick={() => {
						if (busy) return;
						setBusy(true);
						onConfirm().then(onClose, () => setBusy(false));
					}}
				>
					{confirm}
				</button>
			</div>
		</Modal>
	);
}

/** One line to fill in (a link's address, a document's title) before inserting it. */
export function FieldDialog({
	title,
	label,
	submit,
	cancel,
	initial = "",
	onSubmit,
	onClose,
}: {
	title: string;
	label: string;
	submit: string;
	cancel: string;
	initial?: string;
	onSubmit: (value: string) => void;
	onClose: () => void;
}) {
	const id = useDomId("kb-field");
	const [value, setValue] = useState(initial);
	const input = useRef<HTMLInputElement>(null);
	// The one field takes the focus when the dialog opens.
	useEffect(() => input.current?.focus(), []);
	const send = (event: FormEvent) => {
		event.preventDefault();
		const trimmed = value.trim();
		if (trimmed === "") return;
		onSubmit(trimmed);
		onClose();
	};
	return (
		<Modal labelledBy={id} onClose={onClose} className="narrow">
			<form onSubmit={send}>
				<DialogHead id={id} title={title} onClose={onClose} />
				<div className="dlg-body stack">
					<div className="field">
						<label htmlFor={`${id}-value`}>{label}</label>
						<input ref={input} id={`${id}-value`} className="input" value={value} maxLength={2000} onChange={(event) => setValue(event.target.value)} />
					</div>
				</div>
				<div className="dlg-foot">
					<button type="button" className="btn" onClick={onClose}>
						{cancel}
					</button>
					<button type="submit" className="btn btn-primary" disabled={value.trim() === ""}>
						{submit}
					</button>
				</div>
			</form>
		</Modal>
	);
}
