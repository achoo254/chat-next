// The question before signing out with edits of Knowledge not yet sent
// (approved mockup States.dc.html, «Đăng xuất»): download them first, sign
// out dropping them, or stay. Nothing is removed without the user choosing.
import { useState } from "react";
import { DialogHead, Modal, useDomId } from "../messaging/ui/parts.tsx";
import { draftsFile, draftStore } from "./kb-drafts.ts";
import type { PendingSignOut } from "./kb-save-host.tsx";
import { downloadBlob } from "./kb-unsent.tsx";
import { useKbCopy } from "./use-kb-copy.ts";

export default function SignOutDialog({ pending, onClose }: { pending: PendingSignOut; onClose: () => void }) {
	const copy = useKbCopy();
	const id = useDomId("kb-signout");
	const [busy, setBusy] = useState(false);
	const leave = async (download: boolean) => {
		if (busy) return;
		setBusy(true);
		const store = draftStore();
		try {
			const drafts = await store.list(pending.userId);
			if (download) downloadBlob(draftsFile(drafts, copy.editor.untitled), copy.signOut.fileName);
			for (const d of drafts) await store.remove(pending.userId, d.key);
		} finally {
			onClose();
			pending.leave();
		}
	};
	return (
		<Modal labelledBy={id} onClose={onClose} className="narrow">
			<DialogHead id={id} title={copy.signOut.title(pending.count)} />
			<div className="dlg-body stack">
				<p className="dlg-lede">{copy.signOut.body}</p>
			</div>
			<div className="dlg-foot">
				<button type="button" className="btn" onClick={onClose}>
					{copy.signOut.stay}
				</button>
				<button type="button" className="btn btn-danger" disabled={busy} onClick={() => void leave(false)}>
					{copy.signOut.discard}
				</button>
				<button type="button" className="btn btn-primary" disabled={busy} onClick={() => void leave(true)}>
					{copy.signOut.download}
				</button>
			</div>
		</Modal>
	);
}
