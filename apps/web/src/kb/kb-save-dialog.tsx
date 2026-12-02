// «Lưu vào Knowledge» (approved mockup PhoneSave.dc.html): a message's text
// or file becomes a private document, copied on the server with a link back
// to the message, so it stays when the message is deleted. The user picks
// the collection; a file they already store is not stored twice unless they
// say so. What is saved from a chat the user hid from AI is hidden from AI
// too: the switch is on and locked, and the document gets its own hidden
// mark, so it stays hidden if the chat is shown to AI again later. The user
// asked for it by hand, so no AI approval card is involved.
import { kbPaths } from "./kb-paths.ts";
import { useEffect, useState, type FormEvent } from "react";
import { Choice, DialogHead, Modal, useDomId } from "../messaging/ui/parts.tsx";
import { useServices } from "../messaging/data/services.tsx";
import { navigate } from "../router.tsx";
import { kbErrorKind, newOpId, type KbDocument, type KbErrorKind, type KbFile, type KbStatus } from "./kb-api.ts";
import { kbClient } from "./kb-client.ts";
import { KbContext, KEYS, kbDataFor, useCollections, useDocuments, useKb } from "./kb-data.ts";
import { CollectionSelect } from "./kb-dialogs.tsx";
import { errorText } from "./kb-errors.ts";
import { noteKbStatus } from "./kb-gate.ts";
import { CollectionTree } from "./kb-model.ts";
import type { KbSaveTarget } from "./kb-save-host.tsx";
import { useKbCopy } from "./use-kb-copy.ts";
import "./kb.css";

type Phase =
	| { readonly kind: "form" }
	| { readonly kind: "saving" }
	| { readonly kind: "duplicate"; readonly existing: readonly KbFile[] }
	| { readonly kind: "saved"; readonly document: KbDocument }
	| { readonly kind: "failed"; readonly reason: KbErrorKind };

export default function KbSaveDialog({ target, onClose }: { target: KbSaveTarget; onClose: () => void }) {
	const { transport, self } = useServices();
	const api = kbClient(transport);
	const data = kbDataFor(api);
	const [status, setStatus] = useState<KbStatus | null>(null);
	useEffect(() => {
		let active = true;
		api.status().then(
			(next) => {
				noteKbStatus(transport, self.id, next);
				if (active) setStatus(next);
			},
			() => {
				// Unknown: the save itself tells whether it may write.
				if (active) setStatus({ state: "unknown", hold: false, readable: true, writable: true, filesEnabled: true, maxFileBytes: 0, trashDays: 30, officeOrigin: "", shareOrigin: "" });
			},
		);
		return () => {
			active = false;
		};
	}, [api, transport, self.id]);
	if (status === null) return null;
	return (
		<KbContext value={{ api, data, selfId: self.id, status }}>
			<SaveForm target={target} onClose={onClose} />
		</KbContext>
	);
}

function SaveForm({ target, onClose }: { target: KbSaveTarget; onClose: () => void }) {
	const copy = useKbCopy();
	const { api, data, status } = useKb();
	const collections = useCollections();
	// Where the user's copy of a file sits, when the server reports one.
	const documents = useDocuments();
	const id = useDomId("kb-save");
	const [what, setWhat] = useState<"file" | "text">(target.file !== null ? "file" : "text");
	const [title, setTitle] = useState("");
	const [collectionId, setCollectionId] = useState("");
	const [chosenHidden, setChosenHidden] = useState(false);
	const [phase, setPhase] = useState<Phase>({ kind: "form" });
	const [opId, setOpId] = useState(newOpId);
	const hidden = target.chatHiddenFromAi || chosenHidden;
	const busy = phase.kind === "saving";

	const save = (keepDuplicate: boolean) => {
		if (busy) return;
		setPhase({ kind: "saving" });
		const op = keepDuplicate ? `${opId}:keep` : opId;
		api
			.saveFromMessage({ chatId: target.chatId, seq: target.seq, file: what === "file", title: what === "text" ? title.trim() : "", collectionId, keepDuplicate, opId: op })
			.then(async (saved) => {
				if (saved.document === null) {
					setPhase({ kind: "duplicate", existing: saved.duplicates });
					return;
				}
				let document = saved.document;
				if (hidden && !document.hiddenFromAi) document = await api.setDocumentHidden(document.id, true, `${op}:hide`);
				data.reload(KEYS.documents);
				setPhase({ kind: "saved", document });
			})
			.catch((err: unknown) => {
				const reason = kbErrorKind(err);
				// A file never downloaded into the chat, or of a kind not kept: its text may still be saved.
				if ((reason === "no_file" || reason === "unsupported_type") && target.hasText) setWhat("text");
				// A new attempt is a new action: the old op_id stays with what it did.
				setOpId(newOpId());
				setPhase({ kind: "failed", reason });
			});
	};

	const submit = (event: FormEvent) => {
		event.preventDefault();
		save(false);
	};

	if (phase.kind === "saved") {
		return (
			<Modal labelledBy={id} onClose={onClose} className="narrow">
				<DialogHead id={id} title={copy.save.title} onClose={onClose} />
				<div className="dlg-body stack">
					<p className="note ok" role="status">
						{copy.save.saved}: {phase.document.title}
					</p>
				</div>
				<div className="dlg-foot">
					<button type="button" className="btn" onClick={onClose}>
						{copy.common.close}
					</button>
					<button
						type="button"
						className="btn btn-primary"
						onClick={() => {
							onClose();
							navigate(kbPaths.doc(phase.document.id));
						}}
					>
						{copy.save.open}
					</button>
				</div>
			</Modal>
		);
	}

	const tree = new CollectionTree(collections.status === "ready" ? collections.value : []);
	let failure = "";
	if (phase.kind === "failed") {
		if (phase.reason === "no_file") failure = copy.save.noFile;
		else if (phase.reason === "unsupported_type") failure = copy.save.unsupported;
		else if (phase.reason === "closed") failure = copy.save.notWritable;
		else failure = errorText(phase.reason, copy);
	}
	const firstDuplicate = phase.kind === "duplicate" ? phase.existing[0] : undefined;
	const duplicateDoc = firstDuplicate === undefined || documents.status !== "ready" ? undefined : documents.value.find((d) => d.id === firstDuplicate.documentId);
	const duplicateIn = duplicateDoc === undefined || duplicateDoc.collectionId === "" ? "" : (tree.get(duplicateDoc.collectionId)?.name ?? "");
	return (
		<Modal labelledBy={id} onClose={onClose}>
			<form onSubmit={submit}>
				<DialogHead id={id} title={copy.save.title} onClose={onClose} />
				<div className="dlg-body stack">
					<div className="kb-save-item">
						<strong>{target.file !== null && what === "file" ? target.file.name : copy.save.textLabel}</strong>
						<span className="muted">
							{target.file !== null && what === "file" ? `${copy.size(target.file.size)} · ` : ""}
							{copy.save.fromChat(target.chatTitle)}
						</span>
					</div>
					{!status.writable && (
						<p className="note warn" role="alert">
							{copy.save.notWritable}
						</p>
					)}
					{phase.kind === "duplicate" && (
						<section className="note warn kb-save-dup" role="status">
							<strong>{duplicateIn === "" ? copy.save.duplicateTitle : copy.save.duplicateIn(duplicateIn)}</strong>
							<div className="kb-save-dup-actions">
								{firstDuplicate !== undefined && (
									<button
										type="button"
										className="btn btn-sm"
										onClick={() => {
											onClose();
											navigate(kbPaths.doc(firstDuplicate.documentId));
										}}
									>
										{copy.save.openExisting}
									</button>
								)}
								<button type="button" className="btn btn-sm" onClick={() => save(true)}>
									{copy.save.keepBoth}
								</button>
							</div>
						</section>
					)}
					{target.file !== null && target.hasText && (
						<Choice
							label={copy.save.what}
							value={what}
							options={[
								{ value: "file", label: copy.save.saveFile },
								{ value: "text", label: copy.save.saveText },
							]}
							onChange={(next) => {
								setWhat(next);
								setPhase({ kind: "form" });
							}}
						/>
					)}
					{what === "text" && (
						<div className="field">
							<label htmlFor={`${id}-title`}>{copy.save.titleLabel}</label>
							<input id={`${id}-title`} className="input" value={title} maxLength={300} onChange={(event) => setTitle(event.target.value)} />
							<span className="hint">{copy.save.titleHint}</span>
						</div>
					)}
					<CollectionSelect id={`${id}-collection`} label={copy.save.collection} value={collectionId} onChange={setCollectionId} />
					<label className="kb-check" htmlFor={`${id}-hide`}>
						<span>
							<strong>{copy.save.hide}</strong>
							<span className="muted">{target.chatHiddenFromAi ? copy.save.hideForced : copy.save.hideHint}</span>
						</span>
						<input
							id={`${id}-hide`}
							type="checkbox"
							checked={hidden}
							disabled={target.chatHiddenFromAi}
							onChange={(event) => setChosenHidden(event.target.checked)}
						/>
					</label>
					{failure !== "" && (
						<p className="note warn" role="alert">
							{failure}
						</p>
					)}
					<p className="muted kb-save-keep">{copy.save.keepNote}</p>
				</div>
				<div className="dlg-foot">
					<button type="button" className="btn" onClick={onClose}>
						{copy.common.cancel}
					</button>
					<button type="submit" className="btn btn-primary" disabled={!status.writable || phase.kind === "duplicate"} aria-busy={busy}>
						{busy ? copy.common.saving : copy.save.submit}
					</button>
				</div>
			</form>
		</Modal>
	);
}

