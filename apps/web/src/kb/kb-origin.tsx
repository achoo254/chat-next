// Where a document the owner's machine captured on its own came from (ADR
// 0043), on its page beside «Ai xem được» and «AI»: the kind of source, the
// model and its confidence. Knowledge is kept by AI, so the owner does not
// review captures. A person's document shows nothing here.
import type { KbDocument } from "./kb-api.ts";
import { useKbCopy } from "./use-kb-copy.ts";

export function OriginSection({ document: doc }: { document: KbDocument }) {
	const copy = useKbCopy();
	if (doc.origin === "human") return null;
	return (
		<section className="kb-side-sec" data-id="kb-origin">
			<h3>{copy.origin.title}</h3>
			<span>{copy.origin.source(doc.origin)}</span>
			{doc.aiModel !== "" && <span className="muted">{copy.origin.model(doc.aiModel)}</span>}
			{doc.confidence > 0 && <span className="muted">{copy.origin.confidence(Math.round(doc.confidence * 100))}</span>}
		</section>
	);
}
