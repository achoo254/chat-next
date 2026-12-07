// A document's classification (Công khai, Thường, Bảo mật): the Advisor
// picks it, the owner may change it from the document's menu. A badge on
// the rows and the document page; a Confidential document is read by its
// owner only, so the share dialog locks publishing and links for it.
import { useServices } from "../messaging/data/services.tsx";
import { kbErrorKind, newOpId, type KbClassification, type KbDocument } from "./kb-api.ts";
import { KEYS, useKb } from "./kb-data.ts";
import { errorText } from "./kb-errors.ts";
import { useKbCopy } from "./use-kb-copy.ts";

export function ClassBadge({ level }: { level: KbClassification }) {
	const copy = useKbCopy();
	const name = copy.classification.levels[level];
	return (
		<span className={`kb-class kb-class-${level}`} data-id="kb-class" title={copy.classification.label(name)}>
			<span className="sr-only">{copy.classification.label(name)}</span>
			<span aria-hidden="true">{name}</span>
		</span>
	);
}

/** The document page's «Mức bảo mật»: the level and who chooses it. Its owner's documents only. */
export function ClassificationSection({ document: doc }: { document: KbDocument }) {
	const copy = useKbCopy();
	return (
		<section className="kb-side-sec" data-id="kb-classification">
			<h3>{copy.classification.title}</h3>
			<span>
				<ClassBadge level={doc.classification} />
			</span>
			<span className="muted">{copy.classification.note}</span>
		</section>
	);
}

/** Sets the classification of the user's document by hand, then reloads what shows it. */
export function useSetClassification(): (doc: KbDocument, level: KbClassification) => Promise<void> {
	const copy = useKbCopy();
	const { api, data } = useKb();
	const { toasts } = useServices();
	return (doc, level) =>
		api.setClassification(doc.id, level, newOpId()).then(
			() => {
				data.reload(KEYS.document(doc.id), KEYS.documents);
				toasts.show(level === "confidential" ? copy.classification.confidentialSet : copy.classification.set(copy.classification.levels[level]));
			},
			(err: unknown) => toasts.show(errorText(kbErrorKind(err), copy)),
		);
}
