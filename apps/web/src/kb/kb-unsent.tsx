// «Bản chưa gửi»: the edits of this account kept on this device and not on
// the server yet (kb-drafts.ts). Each one reopens in the editor to be sent,
// downloads as Markdown, or is dropped after a question. Knowledge's column
// shows how many there are.
import { useEffect, useState } from "react";
import { useServices } from "../messaging/data/services.tsx";
import { Link } from "../router.tsx";
import { useKb } from "./kb-data.ts";
import { ConfirmDialog } from "./kb-dialogs.tsx";
import { draftsFile, draftStore, onDraftsChange, type KbDraft } from "./kb-drafts.ts";
import { nowSeconds, relativeTime } from "./kb-model.ts";
import { PageHead } from "./kb-page-head.tsx";
import { kbPaths } from "./kb-paths.ts";
import { LoadingState } from "./kb-states.tsx";
import { useKbCopy } from "./use-kb-copy.ts";

/** The account's drafts on this device, newest first; null while they load. */
export function useDrafts(userId: number): readonly KbDraft[] | null {
	const [drafts, setDrafts] = useState<readonly KbDraft[] | null>(null);
	useEffect(() => {
		let live = true;
		const load = () => {
			draftStore()
				.list(userId)
				.then(
					(list) => live && setDrafts(list),
					() => live && setDrafts([]),
				);
		};
		load();
		const stop = onDraftsChange(load);
		return () => {
			live = false;
			stop();
		};
	}, [userId]);
	return drafts;
}

/** Saves a Blob as a file with the browser's download. */
export function downloadBlob(blob: Blob, name: string): void {
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.download = name;
	document.body.append(link);
	link.click();
	link.remove();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function fileName(title: string, fallback: string): string {
	return `${title.replace(/[\\/:*?"<>|]+/g, " ").trim() || fallback}.md`;
}

export function UnsentPage() {
	const copy = useKbCopy();
	const { selfId } = useKb();
	const { toasts } = useServices();
	const drafts = useDrafts(selfId);
	const [dropping, setDropping] = useState<KbDraft | null>(null);
	const titleOf = (d: KbDraft) => (d.title.trim() === "" ? copy.editor.untitled : d.title);
	return (
		<div className="kb-page kb-unsent">
			<PageHead title={copy.drafts.title} lede={copy.drafts.lede} />
			{drafts === null && <LoadingState />}
			{drafts?.length === 0 && <p className="muted">{copy.drafts.empty}</p>}
			{drafts !== null && drafts.length > 0 && (
				<ul className="kb-memory-list">
					{drafts.map((d) => (
						<li key={d.key} className="kb-memory-row">
							<div className="grow">
								<strong>{titleOf(d)}</strong>
								<span className="muted kb-memory-meta">
									{d.documentId === "" ? `${copy.drafts.newNote} · ` : ""}
									{copy.drafts.edited(relativeTime(Math.floor(d.updatedAt / 1000), nowSeconds(), copy))}
								</span>
							</div>
							<Link to={d.documentId === "" ? kbPaths.newNote(d.collectionId, d.key) : kbPaths.edit(d.documentId)} className="btn btn-sm btn-primary">
								{copy.drafts.open}
							</Link>
							<button type="button" className="btn btn-sm" onClick={() => downloadBlob(draftsFile([d], copy.editor.untitled), fileName(d.title, copy.editor.untitled))}>
								{copy.drafts.download}
							</button>
							<button type="button" className="btn btn-sm" onClick={() => setDropping(d)}>
								{copy.drafts.discard}
							</button>
						</li>
					))}
				</ul>
			)}
			{dropping !== null && (
				<ConfirmDialog
					title={copy.drafts.discardTitle(titleOf(dropping))}
					body={copy.drafts.discardBody}
					confirm={copy.drafts.discard}
					cancel={copy.common.cancel}
					onConfirm={async () => {
						await draftStore().remove(selfId, dropping.key);
						toasts.show(copy.drafts.discarded);
					}}
					onClose={() => setDropping(null)}
				/>
			)}
		</div>
	);
}
