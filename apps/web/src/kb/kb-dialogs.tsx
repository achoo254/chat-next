// The small dialogs and the action menu of the Knowledge screens, on the
// app's one modal primitive (messaging/ui/parts.tsx Modal; sizes per
// docs/modal-popup-design.md of the workspace: S "narrow" for a confirm or one
// field, M for a short form; phones get the bottom sheet from the primitive).
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Icon, type IconName } from "../components/screen-icons.tsx";
import { DialogHead, Modal, useDomId } from "../messaging/ui/parts.tsx";
import { useServices } from "../messaging/data/services.tsx";
import { kbErrorKind, newOpId, type KbCollection } from "./kb-api.ts";
import { CollectionTree } from "./kb-model.ts";
import { KEYS, useCollections, useKb } from "./kb-data.ts";
import { errorText } from "./kb-errors.ts";
import { useKbCopy } from "./use-kb-copy.ts";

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

/** The options of a collection picker: every collection, nested ones indented by their path. */
export function collectionOptions(collections: readonly KbCollection[]): { id: string; label: string }[] {
	const tree = new CollectionTree(collections);
	const out: { id: string; label: string }[] = [];
	const walk = (parentId: string, prefix: string) => {
		for (const c of tree.children(parentId)) {
			const label = prefix === "" ? c.name : `${prefix} / ${c.name}`;
			out.push({ id: c.id, label });
			walk(c.id, label);
		}
	};
	walk("", "");
	return out;
}

/** A select of the user's collections, "" for none. */
export function CollectionSelect({ value, onChange, label, id }: { value: string; onChange: (id: string) => void; label: string; id: string }) {
	const copy = useKbCopy();
	const collections = useCollections();
	const options = collections.status === "ready" ? collectionOptions(collections.value) : [];
	return (
		<div className="field">
			<label htmlFor={id}>{label}</label>
			<select id={id} className="input" value={value} onChange={(event) => onChange(event.target.value)}>
				<option value="">{copy.common.topLevel}</option>
				{options.map((o) => (
					<option key={o.id} value={o.id}>
						{o.label}
					</option>
				))}
			</select>
		</div>
	);
}

export function NewCollectionDialog({ parentId, onClose }: { parentId: string; onClose: () => void }) {
	const copy = useKbCopy();
	const { api, data } = useKb();
	const { toasts } = useServices();
	const id = useDomId("kb-new-collection");
	const [name, setName] = useState("");
	const [parent, setParent] = useState(parentId);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [opId] = useState(newOpId);
	const submit = (event: FormEvent) => {
		event.preventDefault();
		const trimmed = name.trim();
		if (trimmed === "" || busy) return;
		setBusy(true);
		setError("");
		api.createCollection(trimmed, parent, opId).then(
			() => {
				data.reload(KEYS.collections);
				toasts.show(copy.collections.created);
				onClose();
			},
			(err: unknown) => {
				setBusy(false);
				setError(errorText(kbErrorKind(err), copy));
			},
		);
	};
	return (
		<Modal labelledBy={id} onClose={onClose}>
			<form onSubmit={submit}>
				<DialogHead id={id} title={copy.collections.create} onClose={onClose} />
				<div className="dlg-body stack">
					<div className="field">
						<label htmlFor={`${id}-name`}>{copy.collections.nameLabel}</label>
						<input id={`${id}-name`} className="input" value={name} maxLength={200} onChange={(event) => setName(event.target.value)} />
					</div>
					<CollectionSelect id={`${id}-parent`} label={copy.collections.parentLabel} value={parent} onChange={setParent} />
					{error !== "" && (
						<p className="note warn" role="alert">
							{error}
						</p>
					)}
				</div>
				<div className="dlg-foot">
					<button type="button" className="btn" onClick={onClose}>
						{copy.common.cancel}
					</button>
					<button type="submit" className="btn btn-primary" disabled={name.trim() === ""} aria-busy={busy}>
						{busy ? copy.common.saving : copy.collections.create}
					</button>
				</div>
			</form>
		</Modal>
	);
}

/** Moves documents to a collection (or the top level). */
export function MoveDialog({ documentIds, current, onClose }: { documentIds: readonly string[]; current: string; onClose: () => void }) {
	const copy = useKbCopy();
	const { api, data } = useKb();
	const { toasts } = useServices();
	const id = useDomId("kb-move");
	const [target, setTarget] = useState(current);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [opId] = useState(newOpId);
	const submit = (event: FormEvent) => {
		event.preventDefault();
		if (busy) return;
		setBusy(true);
		setError("");
		Promise.all(documentIds.map((docId, i) => api.moveDocument(docId, target, `${opId}:${i}`))).then(
			() => {
				data.reload(KEYS.documents, KEYS.pins, KEYS.documentPrefix);
				toasts.show(copy.collections.moved);
				onClose();
			},
			(err: unknown) => {
				setBusy(false);
				data.reload(KEYS.documents);
				setError(errorText(kbErrorKind(err), copy));
			},
		);
	};
	return (
		<Modal labelledBy={id} onClose={onClose} className="narrow">
			<form onSubmit={submit}>
				<DialogHead id={id} title={copy.move.title} onClose={onClose} />
				<div className="dlg-body stack">
					<CollectionSelect id={`${id}-target`} label={copy.move.label} value={target} onChange={setTarget} />
					{error !== "" && (
						<p className="note warn" role="alert">
							{error}
						</p>
					)}
				</div>
				<div className="dlg-foot">
					<button type="button" className="btn" onClick={onClose}>
						{copy.common.cancel}
					</button>
					<button type="submit" className="btn btn-primary" aria-busy={busy}>
						{copy.move.submit}
					</button>
				</div>
			</form>
		</Modal>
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
