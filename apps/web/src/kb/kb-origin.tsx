// Where a document the owner's machine captured on its own came from (ADR
// 0043), on its page beside «Ai xem được» and «AI»: the kind of source, the
// model and its confidence, and whether the owner has looked at it, with the
// button that says so. A person's document shows nothing here.
import { useState } from "react";
import { useServices } from "../messaging/data/services.tsx";
import { kbErrorKind, newOpId, type KbDocument } from "./kb-api.ts";
import { KEYS, useKb } from "./kb-data.ts";
import { errorText } from "./kb-errors.ts";
import { nowSeconds, relativeTime } from "./kb-model.ts";
import { useKbCopy } from "./use-kb-copy.ts";

export function OriginSection({ document: doc, own }: { document: KbDocument; own: boolean }) {
	const copy = useKbCopy();
	const { api, data } = useKb();
	const { toasts } = useServices();
	const [busy, setBusy] = useState(false);
	if (doc.origin === "human") return null;
	const review = () => {
		setBusy(true);
		api.markReviewed(doc.id, newOpId()).then(
			() => {
				data.reload(KEYS.document(doc.id), KEYS.documents);
				toasts.show(copy.origin.markedReviewed);
				setBusy(false);
			},
			(err: unknown) => {
				toasts.show(errorText(kbErrorKind(err), copy));
				setBusy(false);
			},
		);
	};
	return (
		<section className="kb-side-sec" data-id="kb-origin">
			<h3>{copy.origin.title}</h3>
			<span>{copy.origin.source(doc.origin)}</span>
			{doc.aiModel !== "" && <span className="muted">{copy.origin.model(doc.aiModel)}</span>}
			{doc.confidence > 0 && <span className="muted">{copy.origin.confidence(Math.round(doc.confidence * 100))}</span>}
			{doc.reviewedAt > 0 ? (
				<span className="muted">{copy.origin.reviewed(relativeTime(doc.reviewedAt, nowSeconds(), copy))}</span>
			) : (
				<>
					<span className="muted">{copy.origin.notReviewed}</span>
					{own && (
						<button type="button" className="btn btn-sm" data-id="kb-origin-review" disabled={busy} onClick={review}>
							{copy.origin.markReviewed}
						</button>
					)}
				</>
			)}
		</section>
	);
}
