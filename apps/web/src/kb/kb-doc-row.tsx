// A document in a list (approved mockup Main.dc.html, "Gần đây"): its title,
// where it is and when it changed, then who sees it and whether AI may read it.
import { kbPaths } from "./kb-paths.ts";
import { Link } from "../router.tsx";
import type { KbDocument } from "./kb-api.ts";
import type { KbCopy } from "./copy-vi.ts";
import { kindLabel, listedHidden, nowSeconds, relativeTime, titleOf, type CollectionTree } from "./kb-model.ts";
import { useKbCopy } from "./use-kb-copy.ts";

/** "Riêng tư · Ẩn với AI", "Công khai": who sees it, and AI when hidden. */
export function stateLabel(document: KbDocument, tree: CollectionTree, copy: KbCopy): string {
	const parts = [document.isPublic ? copy.badge.public : copy.badge.private];
	if (document.origin !== "human") parts.push(document.reviewedAt > 0 ? copy.badge.ai : copy.badge.aiUnreviewed);
	if (listedHidden(document, tree)) parts.push(copy.badge.hidden);
	return parts.join(" · ");
}

export function DocRow({ document, tree, current = false }: { document: KbDocument; tree: CollectionTree; current?: boolean }) {
	const copy = useKbCopy();
	const where = document.collectionId === "" ? "" : (tree.get(document.collectionId)?.name ?? "");
	const meta = [where, document.file === null ? "" : kindLabel(document, copy), relativeTime(document.updatedAt, nowSeconds(), copy)].filter((part) => part !== "");
	return (
		<Link to={kbPaths.doc(document.id)} className="kb-row" current={current} data-id="kb-row">
			<strong>{titleOf(document, copy)}</strong>
			<span className="kb-row-meta">{meta.join(" · ")}</span>
			<span className={document.isPublic ? "kb-row-state public" : "kb-row-state"}>{stateLabel(document, tree, copy)}</span>
		</Link>
	);
}
