// What the Explorer does to a workspace's files: the dialogs that make,
// rename and delete an entry, the file picker, and files dropped on the
// tree. The folder a change touched is read again here, since a machine that
// only polls would tell of it seconds later.
import { useEffect, useRef, useState, type ReactElement } from "react";
import { DialogHead, Modal, useDomId } from "../../../messaging/ui/parts.tsx";
import { draftsOf } from "../drafts.ts";
import { createEntry, deleteEntry, renameEntry } from "../file-ops.ts";
import { NameDialog } from "../name-dialog.tsx";
import { transfersOf } from "../transfers.ts";
import { usePanelCopy } from "../use-panel-copy.ts";
import type { WsLink } from "../ws-client.ts";
import { fileFamily } from "./file-icon.tsx";
import type { MenuItem } from "./entry-menu.tsx";
import { baseName, childPath, parentOf, type Row } from "./tree-model.ts";
import type { Tree } from "./use-tree.ts";

export type EntryRow = Extract<Row, { kind: "entry" }>;

type Asking =
	| { readonly kind: "create"; readonly dir: string; readonly folder: boolean }
	| { readonly kind: "rename"; readonly path: string }
	| { readonly kind: "delete"; readonly path: string; readonly folder: boolean };

interface EntryActionsOptions {
	link: WsLink;
	workspaceId: string;
	/** The workspace's name: what its own folder is called here. */
	name: string;
	tree: Tree;
	onOpen: (path: string, how: { edit: boolean }) => void;
	/** An entry has another path, or none any more. */
	onMoved: (from: string, to: string | null) => void;
	/** A name that starts with "." was made: it only shows with hidden files on. */
	onHiddenMade: () => void;
	errorText: (err: unknown) => string;
}

export interface EntryActions {
	/** Asks for the name of a new file or folder in `dir`. */
	readonly create: (dir: string, folder: boolean) => void;
	readonly pickFiles: (dir: string) => void;
	readonly upload: (dir: string, files: readonly File[]) => void;
	readonly rename: (row: EntryRow) => void;
	readonly remove: (row: EntryRow) => void;
	readonly menuOf: (row: EntryRow) => MenuItem[];
	/** The open dialog and the hidden file picker. */
	readonly element: ReactElement;
}

export function useEntryActions({ link, workspaceId, name, tree, onOpen, onMoved, onHiddenMade, errorText }: EntryActionsOptions): EntryActions {
	const p = usePanelCopy();
	const f = p.files;
	const transfers = transfersOf(link, workspaceId);
	const [asking, setAsking] = useState<Asking | null>(null);
	const [error, setError] = useState("");
	const picker = useRef<HTMLInputElement>(null);
	const pickedFor = useRef("");
	const { reload, forget, expand } = tree;
	useEffect(() => transfers.onPlaced((path) => reload(parentOf(path))), [transfers, reload]);

	const ask = (next: Asking) => {
		setError("");
		setAsking(next);
	};
	/** Runs a change; false when the machine refused it (the dialog says why). */
	const run = async (change: Promise<void>): Promise<boolean> => {
		setError("");
		try {
			await change;
			return true;
		} catch (err) {
			setError(errorText(err));
			return false;
		}
	};
	const upload = (dir: string, files: readonly File[]) => {
		if (files.length === 0) return;
		if (dir !== "") expand(dir);
		transfers.upload(dir, files);
	};
	const pickFiles = (dir: string) => {
		pickedFor.current = dir;
		picker.current?.click();
	};
	const create = (dir: string, folder: boolean) => ask({ kind: "create", dir, folder });
	const rename = (row: EntryRow) => ask({ kind: "rename", path: row.path });
	const remove = (row: EntryRow) => ask({ kind: "delete", path: row.path, folder: row.entry.dir && !row.entry.symlink });

	const menuOf = (row: EntryRow): MenuItem[] => {
		const { entry, path } = row;
		const own: MenuItem[] = [
			{ icon: "rename", label: f.rename, run: () => rename(row) },
			{ icon: "trash", label: f.remove, run: () => remove(row), danger: true },
		];
		// Nothing behind a link that leaves the workspace can be reached.
		if (entry.outside) return own;
		if (entry.dir) {
			return [
				{ icon: "file-plus", label: f.newFile, run: () => create(path, false) },
				{ icon: "folder-plus", label: f.newFolder, run: () => create(path, true) },
				{ icon: "upload", label: f.uploadHere, run: () => pickFiles(path) },
				...own,
			];
		}
		const picture = fileFamily(entry.name) === "image" && !/\.svg$/i.test(entry.name);
		return [
			...(picture ? [] : [{ icon: "pencil", label: f.edit, run: () => onOpen(path, { edit: true }) } as const]),
			{ icon: "download", label: f.download, run: () => transfers.download(path) },
			...own,
		];
	};

	const created = async (dir: string, folder: boolean, entryName: string): Promise<boolean> => {
		const path = childPath(dir, entryName);
		if (!(await run(createEntry(link, workspaceId, path, folder)))) return false;
		if (entryName.startsWith(".")) onHiddenMade();
		if (dir !== "") expand(dir);
		reload(dir);
		if (!folder) onOpen(path, { edit: true });
		return true;
	};
	const moved = async (from: string, to: string | null, change: Promise<void>): Promise<boolean> => {
		if (!(await run(change))) return false;
		draftsOf(link, workspaceId).moved(from, to);
		onMoved(from, to);
		forget(from);
		reload(parentOf(from));
		return true;
	};

	const close = () => setAsking(null);
	const element = (
		<>
			<input
				ref={picker}
				type="file"
				multiple
				hidden
				data-id="workspace-upload-input"
				onChange={(event) => {
					upload(pickedFor.current, [...(event.target.files ?? [])]);
					event.target.value = "";
				}}
			/>
			{asking?.kind === "create" && (
				<NameDialog
					title={asking.folder ? f.newFolder : f.newFile}
					label={asking.folder ? f.folderName : f.fileName}
					action={f.create}
					note={f.createIn(asking.dir === "" ? name : asking.dir)}
					error={error}
					onSubmit={(entryName) => created(asking.dir, asking.folder, entryName)}
					onClose={close}
				/>
			)}
			{asking?.kind === "rename" && (
				<NameDialog
					title={f.rename}
					label={f.newName}
					action={f.rename}
					initial={baseName(asking.path)}
					error={error}
					onSubmit={(next) => moved(asking.path, childPath(parentOf(asking.path), next), renameEntry(link, workspaceId, asking.path, next))}
					onClose={close}
				/>
			)}
			{asking?.kind === "delete" && (
				<DeleteDialog
					path={asking.path}
					folder={asking.folder}
					unsaved={draftsOf(link, workspaceId).unsavedUnder(asking.path)}
					error={error}
					onDelete={() => moved(asking.path, null, deleteEntry(link, workspaceId, asking.path))}
					onClose={close}
				/>
			)}
		</>
	);
	return { create, pickFiles, upload, rename, remove, menuOf, element };
}

function DeleteDialog({ path, folder, unsaved, error, onDelete, onClose }: { path: string; folder: boolean; unsaved: boolean; error: string; onDelete: () => Promise<boolean>; onClose: () => void }) {
	const p = usePanelCopy();
	const id = useDomId("ws-delete");
	const [busy, setBusy] = useState(false);
	return (
		<Modal labelledBy={id} onClose={onClose}>
			<DialogHead id={id} title={p.files.removeTitle(baseName(path))} onClose={onClose} />
			<div className="dlg-body stack" data-id="workspace-delete">
				<p className="mono ws-path">{path}</p>
				<p>{folder ? p.files.removeFolder : p.files.removeFile}</p>
				{unsaved && <p className="mx-warn">{p.files.removeDraft}</p>}
				{error !== "" && (
					<p className="mx-error" role="alert">
						{error}
					</p>
				)}
			</div>
			<div className="dlg-foot">
				<button type="button" className="btn" onClick={onClose}>
					{p.confirm.cancel}
				</button>
				<button
					type="button"
					className="btn btn-danger"
					disabled={busy}
					onClick={() => {
						setBusy(true);
						void onDelete().then((ok) => (ok ? onClose() : setBusy(false)));
					}}
				>
					{p.files.remove}
				</button>
			</div>
		</Modal>
	);
}
