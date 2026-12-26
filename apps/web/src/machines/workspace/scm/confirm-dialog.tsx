// The confirmations of Source Control: discarding (how many files, that
// untracked ones go to the Trash and tracked changes cannot be undone),
// taking secret files into git (each named), committing on a detached HEAD;
// and the dialog that names a new branch.
import { DialogHead, Modal, useDomId } from "../../../messaging/ui/parts.tsx";
import { NameDialog } from "../name-dialog.tsx";
import { usePanelCopy } from "../use-panel-copy.ts";
import type { Confirm } from "./use-scm.ts";

export function ConfirmDialog({ confirm, onAccept, onCancel }: { confirm: Confirm; onAccept: () => void; onCancel: () => void }) {
	const p = usePanelCopy();
	const c = p.confirm;
	const id = useDomId("ws-confirm");
	const title = confirm.kind === "discard" ? c.discardTitle : confirm.kind === "sensitive" ? c.sensitiveTitle : c.detachedTitle;
	const action = confirm.kind === "discard" ? c.discard : confirm.kind === "sensitive" ? (confirm.op === "stage" ? c.sensitiveStage : c.sensitiveCommit) : c.detachedCommit;
	return (
		<Modal labelledBy={id} onClose={onCancel}>
			<DialogHead id={id} title={title} onClose={onCancel} />
			<div className="dlg-body stack" data-id="workspace-confirm">
				{confirm.kind === "discard" && (
					<>
						<p>{c.discardBody(confirm.count)}</p>
						{confirm.untracked > 0 && <p className="note">{c.discardUntracked}</p>}
						{confirm.tracked > 0 && <p className="mx-warn">{c.discardTracked}</p>}
					</>
				)}
				{confirm.kind === "sensitive" && (
					<>
						<p>{c.sensitiveBody}</p>
						<ul className="ws-secret-list">
							{confirm.paths.map((path) => (
								<li key={path} className="mono">
									{path}
								</li>
							))}
						</ul>
					</>
				)}
				{confirm.kind === "detached" && <p>{c.detachedBody}</p>}
			</div>
			<div className="dlg-foot">
				<button type="button" className="btn" onClick={onCancel}>
					{c.cancel}
				</button>
				<button type="button" className="btn btn-danger" onClick={onAccept} data-id="workspace-confirm-go">
					{action}
				</button>
			</div>
		</Modal>
	);
}

/** "New branch": a name, created from what is checked out and switched to. */
export function NewBranchDialog({ from, onCreate, onClose, error }: { from: string; onCreate: (name: string) => Promise<boolean>; onClose: () => void; error: string }) {
	const s = usePanelCopy().scm;
	return <NameDialog title={s.newBranchTitle} label={s.newBranchName} action={s.create} note={s.newBranchFrom(from)} error={error} onSubmit={onCreate} onClose={onClose} />;
}
