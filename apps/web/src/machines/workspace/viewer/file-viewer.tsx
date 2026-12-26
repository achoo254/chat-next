// A file in the drawer: its preview, and on a machine that takes changes
// (tunelo 3.109.0+) downloading and editing it. Editing starts from the file
// as it is on the machine now. A save onto a file that changed meanwhile,
// say by the AI, saves nothing and asks which version stays. Closing the
// drawer keeps what was typed (drafts.ts).
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { WsFileKind } from "@achoo254/chat-proto/remote/remote";
import { DialogHead, Modal, useDomId } from "../../../messaging/ui/parts.tsx";
import { MachineIcon } from "../../machine-icons.tsx";
import { draftOf, draftsOf, fileText, isDirty } from "../drafts.ts";
import { baseName } from "../explorer/tree-model.ts";
import { isFileChanged, saveText } from "../file-ops.ts";
import { MAC } from "../mac.ts";
import { PanelIcon } from "../panel-icons.tsx";
import { TransferList } from "../transfer-list.tsx";
import { transfersOf } from "../transfers.ts";
import { usePanelCopy } from "../use-panel-copy.ts";
import type { WsLink } from "../ws-client.ts";
import { FilePreview } from "./file-preview.tsx";
import { TextEditor } from "./text-editor.tsx";
import { useFile } from "./use-file.ts";
import { ViewerFrame, type FileViewing } from "./viewer-frame.tsx";

interface FileViewerProps {
	link: WsLink;
	workspaceId: string;
	viewing: FileViewing;
	/** The machine takes changes to files. */
	writable: boolean;
	onClose: () => void;
	onTerminal: (() => void) | undefined;
	errorText: (err: unknown) => string;
}

export function FileViewer({ link, workspaceId, viewing, writable, onClose, onTerminal, errorText }: FileViewerProps) {
	const p = usePanelCopy();
	const e = p.editor;
	const { path } = viewing;
	const name = baseName(path);
	const { loaded, reload, saved } = useFile(link, workspaceId, path);
	const drafts = draftsOf(link, workspaceId);
	const transfers = transfersOf(link, workspaceId);
	const draft = useSyncExternalStore(drafts.all.subscribe, drafts.all.get).get(path);
	const dirty = isDirty(draft);
	const [opening, setOpening] = useState(false);
	const [saving, setSaving] = useState(false);
	const [justSaved, setJustSaved] = useState(false);
	const [problem, setProblem] = useState<unknown>(null);
	const [discarding, setDiscarding] = useState(false);

	/** Starts from the file as it is now, dropping any draft of it. */
	const begin = useCallback(async () => {
		const file = await reload();
		if (file === null) return;
		if (file.kind === WsFileKind.TEXT) drafts.set(path, draftOf(file.text, file.revision));
		else drafts.drop(path);
	}, [reload, drafts, path]);
	const edit = async () => {
		setOpening(true);
		setJustSaved(false);
		await begin();
		setOpening(false);
		setProblem(null);
	};
	useEffect(() => {
		if (viewing.edit && writable && !drafts.all.get().has(path)) void begin();
	}, [viewing, writable, drafts, path, begin]);
	useEffect(() => () => drafts.leave(path), [drafts, path]);
	useEffect(
		() =>
			transfers.onPlaced((placed) => {
				if (placed === path && !drafts.all.get().has(path)) void reload();
			}),
		[transfers, drafts, path, reload],
	);

	const save = async (overwrite: boolean) => {
		if (draft === undefined || saving || (!dirty && !overwrite)) return;
		setSaving(true);
		setProblem(null);
		const text = fileText(draft);
		try {
			const written = await saveText(link, workspaceId, { path, text, baseRevision: draft.revision, overwrite });
			saved(text, written);
			// What was typed while it saved stays unsaved.
			const now = drafts.all.get().get(path);
			if (now !== undefined) drafts.set(path, { ...now, saved: draft.text, revision: written.revision, mixed: false });
			setJustSaved(true);
		} catch (err) {
			setProblem(err);
		} finally {
			setSaving(false);
		}
	};
	useEffect(() => {
		if (draft === undefined) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key.toLowerCase() !== "s" || !(MAC ? event.metaKey : event.ctrlKey) || event.shiftKey || event.altKey) return;
			event.preventDefault();
			event.stopPropagation();
			if (document.querySelector("dialog[open]") === null) void save(false);
		};
		document.addEventListener("keydown", onKey, true);
		return () => document.removeEventListener("keydown", onKey, true);
	});

	const leave = () => {
		drafts.drop(path);
		setProblem(null);
		setDiscarding(false);
	};
	const file = loaded !== null && "file" in loaded ? loaded.file : null;
	const tag = draft !== undefined ? (dirty ? p.files.unsaved : justSaved ? e.saved : undefined) : writable ? undefined : p.preview.readOnly;
	return (
		<ViewerFrame
			path={path}
			tag={tag}
			tagTone={dirty ? "warn" : undefined}
			onClose={onClose}
			actions={
				draft !== undefined ? (
					<>
						<button type="button" className="btn btn-sm" title={dirty ? e.discard : undefined} aria-label={dirty ? e.discard : e.done} disabled={saving} onClick={() => (dirty ? setDiscarding(true) : leave())}>
							{dirty && <PanelIcon name="undo" small />}
							<span className={dirty ? "hide-narrow" : undefined}>{dirty ? e.discard : e.done}</span>
						</button>
						<button type="button" className="btn btn-sm btn-primary" title={MAC ? e.saveHintMac : e.saveHint} aria-busy={saving} disabled={saving || !dirty} onClick={() => void save(false)} data-id="workspace-save">
							{saving ? e.saving : e.save}
						</button>
					</>
				) : (
					<>
						{writable && file?.kind === WsFileKind.TEXT && (
							<button type="button" className="btn btn-sm" aria-label={p.files.edit} disabled={opening} onClick={() => void edit()} data-id="workspace-edit">
								<PanelIcon name="pencil" small />
								<span className="hide-narrow">{p.files.edit}</span>
							</button>
						)}
						{writable && file !== null && (
							<button type="button" className="btn btn-sm" aria-label={p.files.download} onClick={() => transfers.download(path)} data-id="workspace-download">
								<PanelIcon name="download" small />
								<span className="hide-narrow">{p.files.download}</span>
							</button>
						)}
						{onTerminal !== undefined && (
							<button type="button" className="btn btn-sm" aria-label={p.preview.openInTerminal} onClick={onTerminal} data-id="workspace-viewer-terminal">
								<MachineIcon name="terminal" small />
								<span className="hide-narrow">{p.preview.openInTerminal}</span>
							</button>
						)}
					</>
				)
			}
			below={
				<>
					<TransferList transfers={transfers} of={path} errorText={errorText} />
					{isFileChanged(problem) ? (
						<div className="ws-conflict" role="alert" data-id="workspace-conflict">
							<p>{e.conflict}</p>
							<div>
								<button type="button" className="btn btn-sm" disabled={opening} onClick={() => void edit()}>
									{e.loadNew}
								</button>
								<button type="button" className="btn btn-sm btn-danger" onClick={() => void save(true)}>
									{e.overwrite}
								</button>
							</div>
						</div>
					) : (
						problem !== null && (
							<p className="ws-msg mx-error" role="alert">
								{errorText(problem)}
							</p>
						)
					)}
				</>
			}
		>
			{draft !== undefined ? (
				<TextEditor name={name} text={draft.text} mixed={draft.mixed} onChange={(text) => drafts.set(path, { ...draft, text })} />
			) : (
				<FilePreview loaded={loaded} path={path} line={viewing.line} errorText={errorText} />
			)}
			{discarding && <DiscardDialog name={name} onDiscard={leave} onClose={() => setDiscarding(false)} />}
		</ViewerFrame>
	);
}

function DiscardDialog({ name, onDiscard, onClose }: { name: string; onDiscard: () => void; onClose: () => void }) {
	const p = usePanelCopy();
	const id = useDomId("ws-discard");
	return (
		<Modal labelledBy={id} onClose={onClose}>
			<DialogHead id={id} title={p.editor.discardTitle} onClose={onClose} />
			<div className="dlg-body stack">
				<p>{p.editor.discardBody(name)}</p>
			</div>
			<div className="dlg-foot">
				<button type="button" className="btn" onClick={onClose}>
					{p.editor.keepEditing}
				</button>
				<button type="button" className="btn btn-danger" onClick={onDiscard}>
					{p.editor.discard}
				</button>
			</div>
		</Modal>
	);
}
