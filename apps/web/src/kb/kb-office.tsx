// A Word, Excel or PowerPoint file opened in the Office editor, embedded
// from its own origin (kb-office-bridge.ts), in a dialog as large as the
// screen (the whole screen on a phone): inside the page's column it was too
// small to read. Loaded only when the user opens the file, and the iframe
// exists only from that moment: nothing of the editor loads with the
// document. Closing with unsaved changes asks for a second close first.
//
// The file's bytes come from its short-lived URL (the server checks the
// right again) and go to the editor as a buffer; the editor gets no token
// or cookie. Its owner edits on a computer; phones and touch screens only
// view, as in the previous knowledge base. A save goes up as the next
// version of the document, made from the version opened (base_version and
// an op_id per save): when another version came since, nothing is written
// and the user keeps their copy as a new document or takes the newer one.
// Nothing is promised offline: the editor needs the network to open.
import { useEffect, useRef, useState } from "react";
import { useServices } from "../messaging/data/services.tsx";
import { Modal, useDomId } from "../messaging/ui/parts.tsx";
import { Icon } from "../components/screen-icons.tsx";
import { Link } from "../router.tsx";
import { KbError, kbErrorKind, newOpId, type KbDocument, type KbFile } from "./kb-api.ts";
import { KEYS, useKb } from "./kb-data.ts";
import { errorText } from "./kb-errors.ts";
import { connectEditor, editorFrameUrl, EditorTimeout, type EditorBridge } from "./kb-office-bridge.ts";
import { kbPaths } from "./kb-paths.ts";
import { useKbCopy } from "./use-kb-copy.ts";

/** How long the editor may take to say it is ready (its first load is 16–24 MB). */
const READY_TIMEOUT_MS = 90_000;

type Phase = { readonly kind: "loading" } | { readonly kind: "ready" } | { readonly kind: "failed"; readonly message: string };

type Save =
	| { readonly kind: "idle" }
	| { readonly kind: "saving" }
	| { readonly kind: "saved" }
	| { readonly kind: "conflict"; readonly mine: Blob }
	| { readonly kind: "kept"; readonly id: string }
	| { readonly kind: "failed"; readonly message: string };

async function fileBytes(url: string): Promise<ArrayBuffer> {
	const response = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer" });
	if (!response.ok) throw new KbError(response.status === 404 ? "not_found" : "network");
	return response.arrayBuffer();
}

export default function KbOffice({ document: doc, file, origin, editable, onClose }: { document: KbDocument; file: KbFile; origin: string; editable: boolean; onClose: () => void }) {
	const copy = useKbCopy();
	const { api, data } = useKb();
	const { toasts } = useServices();
	const frame = useRef<HTMLIFrameElement>(null);
	const bridge = useRef<EditorBridge | null>(null);
	const base = useRef(doc.version);
	const [phase, setPhase] = useState<Phase>({ kind: "loading" });
	// The file as fetched: the editor is made once it is here, and kept while open.
	const [bytes, setBytes] = useState<ArrayBuffer | null>(null);
	const [dirty, setDirty] = useState(false);
	const [save, setSave] = useState<Save>({ kind: "idle" });
	// Set by a close while changes are unsaved: the next close goes through.
	const [leaving, setLeaving] = useState(false);
	const titleId = useDomId("kb-office");

	// The bytes first; the frame is made once they are here.
	useEffect(() => {
		let live = true;
		api.fileUrl(file.id)
			.then(fileBytes)
			.then(
				(fetched) => live && setBytes(fetched),
				(err: unknown) => live && setPhase({ kind: "failed", message: errorText(kbErrorKind(err), copy) }),
			);
		return () => {
			live = false;
		};
	}, [api, file.id, copy]);

	useEffect(() => {
		const element = frame.current;
		if (bytes === null || element === null) return;
		let opened = false;
		const timer = setTimeout(() => {
			if (!opened) setPhase({ kind: "failed", message: copy.office.timeout });
		}, READY_TIMEOUT_MS);
		const connected = connectEditor(element, origin, (message) => {
			if (message.type === "document:dirty-changed") setDirty(message.payload.dirty === true);
			if (message.type === "document:error") setSave({ kind: "failed", message: copy.office.editorFailed });
			if (message.type !== "document:ready" || opened) return;
			opened = true;
			// A copy, so what was fetched stays whole whatever the editor does with it.
			connected.request("document:open-buffer", { fileName: file.name, buffer: bytes.slice(0), readonly: !editable }).then(
				(reply) => {
					clearTimeout(timer);
					setPhase(reply.type === "document:error" ? { kind: "failed", message: copy.office.editorFailed } : { kind: "ready" });
				},
				() => setPhase({ kind: "failed", message: copy.office.timeout }),
			);
		});
		bridge.current = connected;
		return () => {
			clearTimeout(timer);
			connected.dispose();
			bridge.current = null;
		};
	}, [bytes, origin, file.name, editable, copy]);

	const upload = async (blob: Blob) => {
		setSave({ kind: "saving" });
		try {
			const saved = await api.uploadVersion({
				documentId: doc.id,
				baseVersion: base.current,
				file: new File([blob], file.name, { type: file.mime }),
				opId: newOpId(),
			});
			if (saved.document !== null) base.current = saved.document.version;
			data.reload(KEYS.document(doc.id), KEYS.documents);
			setSave({ kind: "saved" });
		} catch (err) {
			if (kbErrorKind(err) === "conflict") setSave({ kind: "conflict", mine: blob });
			else setSave({ kind: "failed", message: errorText(kbErrorKind(err), copy) });
		}
	};

	const saveNow = async () => {
		const connected = bridge.current;
		if (connected === null) return;
		setSave({ kind: "saving" });
		try {
			const reply = await connected.request("document:save");
			const blob = reply.type === "document:saved" ? reply.payload.file : undefined;
			if (blob === undefined) throw new Error(reply.payload.message ?? "no file");
			setDirty(reply.payload.dirty === true);
			await upload(blob);
		} catch (err) {
			setSave({ kind: "failed", message: err instanceof EditorTimeout ? copy.office.timeout : copy.office.editorFailed });
		}
	};

	// Another version came since: the user's copy becomes a document of its own.
	const keepBoth = async (mine: Blob) => {
		const dot = file.name.lastIndexOf(".");
		const name = dot > 0 ? `${copy.conflict.copyTitle(file.name.slice(0, dot))}${file.name.slice(dot)}` : copy.conflict.copyTitle(file.name);
		try {
			const saved = await api.upload({
				file: new File([mine], name, { type: file.mime }),
				collectionId: doc.collectionId,
				hiddenFromAi: doc.hiddenFromAi,
				keepDuplicate: true,
				opId: newOpId(),
				onProgress: () => undefined,
				signal: new AbortController().signal,
			});
			data.reload(KEYS.documents);
			if (saved.document !== null) setSave({ kind: "kept", id: saved.document.id });
		} catch (err) {
			toasts.show(errorText(kbErrorKind(err), copy));
		}
	};

	const close = () => {
		if (dirty && editable && !leaving) {
			setLeaving(true);
			return;
		}
		onClose();
	};

	const useTheirs = () => {
		data.reload(KEYS.document(doc.id), KEYS.documents);
		onClose();
	};

	let status = "";
	if (phase.kind === "loading") status = copy.office.loading;
	else if (phase.kind === "failed") status = phase.message;
	else if (save.kind === "saving") status = copy.office.saving;
	else if (save.kind === "saved") status = copy.office.saved;
	else if (save.kind === "failed") status = save.message;
	else if (dirty) status = copy.office.dirty;
	else if (!editable) status = copy.office.viewOnly;

	return (
		<Modal labelledBy={titleId} onClose={close} className="kb-office-modal">
			<section className="kb-office" data-phase={phase.kind} aria-label={copy.office.region(file.name)}>
				<div className="dlg-head kb-office-bar">
					<h2 id={titleId} className="kb-office-name">
						{file.name}
					</h2>
					<span className="kb-office-state" role="status">
						{status}
					</span>
					{editable && (
						<button type="button" className="btn btn-sm btn-primary" onClick={() => void saveNow()} disabled={phase.kind !== "ready" || save.kind === "saving"}>
							{copy.office.save}
						</button>
					)}
					<button type="button" className="icon-btn" aria-label={copy.office.close} title={copy.office.close} onClick={close}>
						<Icon name="x" />
					</button>
				</div>
				{leaving && dirty && (
					<p role="alert" className="note warn kb-office-note">
						{copy.office.closeUnsaved}
					</p>
				)}
				{save.kind === "conflict" && (
					<div role="alert" className="kb-conflict">
						<div className="kb-conflict-text">
							<strong>{copy.office.conflict}</strong>
							<span>{copy.conflict.body}</span>
						</div>
						<button type="button" className="btn btn-sm" onClick={() => void keepBoth(save.mine)}>
							{copy.conflict.keepBoth}
						</button>
						<button type="button" className="btn btn-sm" onClick={useTheirs}>
							{copy.conflict.useTheirs}
						</button>
					</div>
				)}
				{save.kind === "kept" && (
					<p className="note kb-office-note">
						{copy.conflict.keptBoth} <Link to={kbPaths.doc(save.id)}>{copy.conflict.openCopy}</Link>
					</p>
				)}
				{bytes !== null && phase.kind !== "failed" ? (
					<iframe ref={frame} className="kb-office-frame" src={editorFrameUrl(origin, window.location.origin)} title={copy.office.frame(file.name)} referrerPolicy="no-referrer" />
				) : (
					<div className="kb-office-wait" />
				)}
			</section>
		</Modal>
	);
}
