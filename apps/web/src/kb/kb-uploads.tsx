// "Tải lên" (approved mockup Uploads.dc.html): files dropped or chosen go
// straight to the server, one PUT each, with their progress and a way to
// stop them. «Ẩn với AI» is chosen before the upload, so the document is
// hidden from the moment it exists. A file the user already stores is not
// stored twice unless they say so. Under it, the stored files with how much
// of their text search can find.
import { kbPaths } from "./kb-paths.ts";
import { useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { Icon } from "../components/screen-icons.tsx";
import { useDomId } from "../messaging/ui/parts.tsx";
import { Link } from "../router.tsx";
import { kbErrorKind, newOpId, type KbDocument, type KbErrorKind, type KbFile } from "./kb-api.ts";
import { KEYS, useCollections, useDocuments, useKb } from "./kb-data.ts";
import { CollectionSelect } from "./kb-dialogs.tsx";
import { refusalReason } from "./kb-errors.ts";
import { CollectionTree, byRecent, kindLabel, titleOf } from "./kb-model.ts";
import { PageHead } from "./kb-page-head.tsx";
import { ErrorState, LoadingState, StatePanel } from "./kb-states.tsx";
import type { KbCopy } from "./copy-vi.ts";
import { useKbCopy } from "./use-kb-copy.ts";

export const ACCEPT = ".pdf,.docx,.xlsx,.pptx,.md";

type UploadState =
	| { readonly kind: "uploading"; readonly percent: number; readonly controller: AbortController }
	| { readonly kind: "saved"; readonly document: KbDocument }
	| { readonly kind: "duplicate"; readonly existing: readonly KbFile[] }
	| { readonly kind: "refused"; readonly reason: KbErrorKind }
	| { readonly kind: "cancelled" };

interface Upload {
	readonly key: number;
	readonly file: File;
	readonly state: UploadState;
}

/** What search can find of a stored file's text. */
export function fileTextLabel(file: KbFile, copy: KbCopy): string {
	const text = file.text;
	if (text === null || text.state === "queued") return copy.uploads.textQueued;
	if (text.state === "running") return copy.uploads.textRunning;
	if (text.state === "failed" || text.status === "no-text" || text.status === "encrypted" || text.status === "corrupt") return copy.uploads.textFailed;
	if (text.status === "partial" && text.missing.length > 0) return copy.uploads.textPartial(text.missing.join(", "));
	return copy.uploads.textDone;
}

export function UploadsPage() {
	const copy = useKbCopy();
	const { api, data, status } = useKb();
	const documents = useDocuments();
	const collections = useCollections();
	const [uploads, setUploads] = useState<readonly Upload[]>([]);
	const [collectionId, setCollectionId] = useState("");
	const [hidden, setHidden] = useState(false);
	const [over, setOver] = useState(false);
	const nextKey = useRef(0);
	const input = useRef<HTMLInputElement>(null);
	const selectId = useDomId("kb-upload-collection");
	const hideId = useDomId("kb-upload-hide");
	const maxMb = Math.max(1, Math.round(status.maxFileBytes / (1024 * 1024)));
	const canUpload = status.writable && status.filesEnabled;

	const update = (key: number, state: UploadState) => setUploads((now) => now.map((u) => (u.key === key ? { ...u, state } : u)));

	const send = (key: number, file: File, keepDuplicate: boolean) => {
		if (status.maxFileBytes > 0 && file.size > status.maxFileBytes) {
			update(key, { kind: "refused", reason: "too_large" });
			return;
		}
		const controller = new AbortController();
		update(key, { kind: "uploading", percent: 0, controller });
		api
			.upload({
				file,
				collectionId,
				hiddenFromAi: hidden,
				keepDuplicate,
				opId: newOpId(),
				signal: controller.signal,
				onProgress: (percent) => update(key, { kind: "uploading", percent, controller }),
			})
			.then(
				(saved) => {
					if (saved.document !== null) {
						update(key, { kind: "saved", document: saved.document });
						data.reload(KEYS.documents);
					} else update(key, { kind: "duplicate", existing: saved.duplicates });
				},
				(err: unknown) => {
					const reason = kbErrorKind(err);
					update(key, reason === "canceled" ? { kind: "cancelled" } : { kind: "refused", reason });
				},
			);
	};

	const add = (files: FileList | null) => {
		if (files === null || !canUpload) return;
		const added = [...files].map((file) => ({ key: nextKey.current++, file, state: { kind: "cancelled" } as UploadState }));
		setUploads((now) => [...added, ...now]);
		for (const u of added) send(u.key, u.file, false);
	};

	const onDrop = (event: DragEvent<HTMLElement>) => {
		event.preventDefault();
		setOver(false);
		add(event.dataTransfer.files);
	};

	const tree = new CollectionTree(collections.status === "ready" ? collections.value : []);
	let stored;
	if (documents.status === "loading") stored = <LoadingState />;
	else if (documents.status === "error") stored = <ErrorState error={documents.error} onRetry={() => data.reload(KEYS.documents)} />;
	else {
		const files = byRecent(documents.value.filter((d) => d.file !== null));
		stored =
			files.length === 0 ? (
				<StatePanel art="empty" title={copy.uploads.emptyTitle} body={copy.uploads.emptyBody} />
			) : (
				<ul className="kb-uploads">
					{files.map((d) => (
						<li key={d.id} className="kb-upload-row">
							<div>
								<Link to={kbPaths.doc(d.id)}>
									<strong>{titleOf(d, copy)}</strong>
								</Link>
								<span className="muted">
									{[d.collectionId === "" ? "" : (tree.get(d.collectionId)?.name ?? ""), kindLabel(d, copy), d.file === null ? "" : fileTextLabel(d.file, copy)]
										.filter((part) => part !== "")
										.join(" · ")}
								</span>
							</div>
						</li>
					))}
				</ul>
			);
	}

	return (
		<div className="kb-page">
			<PageHead title={copy.uploads.title} />
			{!status.filesEnabled ? (
				<p className="note warn">{copy.uploads.filesOff}</p>
			) : (
				<section
					className={over ? "kb-drop over" : "kb-drop"}
					data-disabled={canUpload ? undefined : ""}
					onDragOver={(event) => {
						if (!canUpload) return;
						event.preventDefault();
						setOver(true);
					}}
					onDragLeave={() => setOver(false)}
					onDrop={onDrop}
				>
					<div className="kb-drop-main">
						<Icon name="upload" />
						<strong>{copy.uploads.drop}</strong>
						<span className="muted">{copy.uploads.dropHint(maxMb)}</span>
						<button type="button" className="btn btn-primary" disabled={!canUpload} onClick={() => input.current?.click()}>
							{copy.uploads.pick}
						</button>
						<input
							ref={input}
							type="file"
							multiple
							accept={ACCEPT}
							hidden
							onChange={(event: ChangeEvent<HTMLInputElement>) => {
								add(event.target.files);
								event.target.value = "";
							}}
						/>
					</div>
					<div className="kb-drop-options">
						<CollectionSelect id={selectId} label={copy.uploads.collection} value={collectionId} onChange={setCollectionId} />
						<label className="kb-check" htmlFor={hideId}>
							<span>
								<strong>{copy.uploads.hide}</strong>
								<span className="muted">{copy.uploads.hideHint}</span>
							</span>
							<input id={hideId} type="checkbox" checked={hidden} onChange={(event) => setHidden(event.target.checked)} />
						</label>
					</div>
				</section>
			)}
			{uploads.length > 0 && (
				<section className="kb-section" aria-live="polite">
					<h3>{copy.uploads.recentTitle}</h3>
					<ul className="kb-uploads">
						{uploads.map((u) => (
							<UploadRow
								key={u.key}
								upload={u}
								maxMb={maxMb}
								onKeepBoth={() => send(u.key, u.file, true)}
								onDismiss={() => setUploads((now) => now.filter((x) => x.key !== u.key))}
							/>
						))}
					</ul>
				</section>
			)}
			<section className="kb-section">
				<h3>{copy.uploads.listTitle}</h3>
				{stored}
			</section>
		</div>
	);
}

function UploadRow({ upload, maxMb, onKeepBoth, onDismiss }: { upload: Upload; maxMb: number; onKeepBoth: () => void; onDismiss: () => void }) {
	const copy = useKbCopy();
	const state = upload.state;
	let text: string;
	let tone = "";
	let actions = null;
	switch (state.kind) {
		case "uploading":
			text = copy.uploads.progress(state.percent);
			actions = (
				<button type="button" className="btn btn-sm" onClick={() => state.controller.abort()}>
					{copy.common.cancel}
				</button>
			);
			break;
		case "saved":
			text = state.document.file === null ? copy.uploads.saved : `${copy.uploads.saved} ${fileTextLabel(state.document.file, copy)}`;
			actions = (
				<Link to={kbPaths.doc(state.document.id)} className="btn btn-sm">
					{copy.common.open}
				</Link>
			);
			break;
		case "duplicate": {
			text = copy.uploads.duplicate;
			tone = "warn";
			const first = state.existing[0];
			actions = (
				<>
					{first !== undefined && (
						<Link to={kbPaths.doc(first.documentId)} className="btn btn-sm">
							{copy.uploads.openExisting}
						</Link>
					)}
					<button type="button" className="btn btn-sm" onClick={onKeepBoth}>
						{copy.uploads.keepBoth}
					</button>
				</>
			);
			break;
		}
		case "refused":
			text = state.reason === "files_off" ? copy.uploads.filesOff : copy.uploads.refused(refusalReason(state.reason, copy, maxMb));
			tone = "error";
			actions = (
				<button type="button" className="btn btn-sm" onClick={onDismiss}>
					{copy.uploads.skip}
				</button>
			);
			break;
		case "cancelled":
			text = copy.uploads.cancelled;
			actions = (
				<button type="button" className="btn btn-sm" onClick={onDismiss}>
					{copy.uploads.skip}
				</button>
			);
			break;
	}
	return (
		<li className="kb-upload-row">
			<div>
				<strong>{upload.file.name}</strong>
				<span className={tone === "" ? "muted" : `kb-tone-${tone}`}>{text}</span>
				{state.kind === "uploading" && <progress max={100} value={state.percent} aria-label={text} />}
			</div>
			<div className="kb-upload-actions">{actions}</div>
		</li>
	);
}
