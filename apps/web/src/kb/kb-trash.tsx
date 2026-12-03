// "Thùng rác" (approved mockup Trash.dc.html): documents wait here for the
// days the server keeps them, then go for good. Restoring keeps their share
// links off; deleting for good asks first and says backups still hold it
// for a while.
import { useState } from "react";
import { useServices } from "../messaging/data/services.tsx";
import { kbErrorKind, newOpId, type KbDocument } from "./kb-api.ts";
import { KEYS, useKb, useTrash } from "./kb-data.ts";
import { ConfirmDialog } from "./kb-dialogs.tsx";
import { errorText } from "./kb-errors.ts";
import { daysLeft, nowSeconds, relativeTime, titleOf } from "./kb-model.ts";
import { PageHead } from "./kb-page-head.tsx";
import { ErrorState, LoadingState, StatePanel } from "./kb-states.tsx";
import { useKbCopy } from "./use-kb-copy.ts";

export function TrashPage() {
	const copy = useKbCopy();
	const { api, data, status } = useKb();
	const { toasts } = useServices();
	const trash = useTrash();
	const [purging, setPurging] = useState<KbDocument | null>(null);
	const failed = (err: unknown) => toasts.show(errorText(kbErrorKind(err), copy));
	const restore = (d: KbDocument) =>
		api.restoreDocument(d.id, newOpId()).then(() => {
			data.reload(KEYS.trash, KEYS.documents, KEYS.pins);
			toasts.show(copy.trash.restored);
		}, failed);
	let body;
	if (trash.status === "loading") body = <LoadingState />;
	else if (trash.status === "error") body = <ErrorState error={trash.error} onRetry={() => data.reload(KEYS.trash)} />;
	else if (trash.value.length === 0) body = <StatePanel art="empty" title={copy.trash.emptyTitle} body={copy.trash.emptyBody} />;
	else {
		const now = nowSeconds();
		body = (
			<ul className="kb-trash">
				{trash.value.map((d) => (
					<li key={d.id} className="kb-trash-row">
						<div>
							<strong>{titleOf(d, copy)}</strong>
							<span className="muted">{copy.trash.meta(relativeTime(d.deletedAt, now, copy), daysLeft(d.purgeAt, now))}</span>
						</div>
						{status.writable && (
							<div className="kb-trash-actions">
								<button type="button" className="btn btn-sm" onClick={() => void restore(d)}>
									{copy.trash.restore}
								</button>
								<button type="button" className="btn btn-sm danger-outline" onClick={() => setPurging(d)}>
									{copy.trash.purge}
								</button>
							</div>
						)}
					</li>
				))}
			</ul>
		);
	}
	return (
		<div className="kb-page">
			<PageHead title={copy.trash.title} lede={copy.trash.lede(status.trashDays)} />
			{body}
			{purging !== null && (
				<ConfirmDialog
					title={copy.trash.purgeTitle(purging.title)}
					body={copy.trash.purgeBody}
					confirm={copy.trash.purge}
					cancel={copy.trash.keep}
					onClose={() => setPurging(null)}
					onConfirm={() =>
						api.purgeDocument(purging.id, newOpId()).then(
							() => {
								data.reload(KEYS.trash);
								data.forget(KEYS.document(purging.id));
								toasts.show(copy.trash.purged);
							},
							(err: unknown) => {
								failed(err);
								throw err;
							},
						)
					}
				/>
			)}
		</div>
	);
}
