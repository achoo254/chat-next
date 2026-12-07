// A document in a list (approved mockup Main.dc.html, "Gần đây"): its planet,
// its title, where it is and when it changed, then who sees it, whether AI
// may read it and its classification.
import { kbPaths } from "./kb-paths.ts";
import { Link } from "../router.tsx";
import type { KbDocument } from "./kb-api.ts";
import { planetFor, planetUrl } from "./kb-art.ts";
import { ClassBadge } from "./kb-classification.tsx";
import type { KbCopy } from "./copy-vi.ts";
import { kindLabel, listedHidden, nowSeconds, relativeTime, titleOf, type CollectionTree } from "./kb-model.ts";
import { useKbCopy } from "./use-kb-copy.ts";

/** "Riêng tư · Ẩn với AI", "Công khai · AI viết": who sees it, who wrote it, and AI when hidden. */
export function stateLabel(document: KbDocument, tree: CollectionTree, copy: KbCopy): string {
	const parts = [document.isPublic ? copy.badge.public : copy.badge.private];
	if (document.origin !== "human") parts.push(copy.badge.ai);
	if (listedHidden(document, tree)) parts.push(copy.badge.hidden);
	return parts.join(" · ");
}

/** A document's planet, decorative: its colour from its root branch, its kind from its id. */
export function Planet({ document, size }: { document: Pick<KbDocument, "id" | "tags">; size: number }) {
	return <img className="kb-planet" src={planetUrl(planetFor(document))} alt="" aria-hidden="true" width={size} height={size} loading="lazy" decoding="async" />;
}

export function DocRow({ document, tree, current = false }: { document: KbDocument; tree: CollectionTree; current?: boolean }) {
	const copy = useKbCopy();
	const where = document.collectionId === "" ? "" : (tree.get(document.collectionId)?.name ?? "");
	const meta = [where, document.file === null ? "" : kindLabel(document, copy), relativeTime(document.updatedAt, nowSeconds(), copy)].filter((part) => part !== "");
	return (
		<Link to={kbPaths.doc(document.id)} className="kb-row kb-doc-row" current={current} data-id="kb-row">
			<Planet document={document} size={28} />
			<span className="kb-row-body">
				<strong>{titleOf(document, copy)}</strong>
				<span className="kb-row-meta">{meta.join(" · ")}</span>
				<span className="kb-row-states">
					<span className={document.isPublic ? "kb-row-state public" : "kb-row-state"}>{stateLabel(document, tree, copy)}</span>
					{document.scope === "personal" && <ClassBadge level={document.classification} />}
				</span>
			</span>
		</Link>
	);
}
