// Finding documents by tag, which replaced people's collections and the
// Library page (their names became tags): «Tìm kiếm» with nothing typed lists
// every tag the user's documents hold, and a tag (/kb/search?tag=…, also a
// click on a tag of a document) lists every document holding it, Library
// articles included. Read from the documents list the screens already hold;
// nothing is asked of the server beyond it.
import { kbPaths } from "./kb-paths.ts";
import { Link } from "../router.tsx";
import type { KbDocument } from "./kb-api.ts";
import { KEYS, useCollections, useDocuments, useKb } from "./kb-data.ts";
import { byRecent, CollectionTree } from "./kb-model.ts";
import { PageHead } from "./kb-page-head.tsx";
import { ErrorState, LoadingState, StatePanel } from "./kb-states.tsx";
import { DocRows } from "./kb-tags.tsx";
import { useKbCopy } from "./use-kb-copy.ts";

export interface TagCount {
	readonly tag: string;
	readonly count: number;
}

/** The tags the documents hold, case aside (the first spelling met stays), the most used first. */
export function tagIndex(documents: readonly KbDocument[]): TagCount[] {
	const counts = new Map<string, { tag: string; count: number }>();
	for (const d of documents) {
		for (const tag of new Set(d.tags.map((t) => t.toLowerCase()))) {
			const spelled = d.tags.find((t) => t.toLowerCase() === tag) ?? tag;
			const entry = counts.get(tag);
			if (entry === undefined) counts.set(tag, { tag: spelled, count: 1 });
			else entry.count++;
		}
	}
	return [...counts.values()].sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

/** The documents holding `tag`, case aside, the latest changed first. */
export function documentsWithTag(documents: readonly KbDocument[], tag: string): KbDocument[] {
	const key = tag.trim().toLowerCase();
	return byRecent(documents.filter((d) => d.tags.some((t) => t.toLowerCase() === key)));
}

/** «Duyệt theo thẻ»: every tag, each opening its documents. */
export function TagIndex() {
	const copy = useKbCopy();
	const { data } = useKb();
	const documents = useDocuments();
	if (documents.status === "loading") return <LoadingState />;
	if (documents.status === "error") return <ErrorState error={documents.error} onRetry={() => data.reload(KEYS.documents)} />;
	const tags = tagIndex(documents.value);
	return (
		<section className="kb-section kb-tag-index" aria-labelledby="kb-tag-index">
			<h3 id="kb-tag-index">{copy.search.tagsTitle}</h3>
			{tags.length === 0 ? (
				<p className="muted">{copy.search.tagsNone}</p>
			) : (
				<>
					<p className="muted">{copy.search.tagsNote}</p>
					<ul className="kb-tags">
						{tags.map(({ tag, count }) => (
							<li key={tag}>
								<Link to={kbPaths.tag(tag)} className="kb-tag kb-tag-link">
									{tag} <span className="kb-count">{count}</span>
								</Link>
							</li>
						))}
					</ul>
				</>
			)}
		</section>
	);
}

/** The documents holding one tag. */
export function TagPage({ tag }: { tag: string }) {
	const copy = useKbCopy();
	const { data } = useKb();
	const documents = useDocuments();
	const collections = useCollections();
	const tree = new CollectionTree(collections.status === "ready" ? collections.value : []);
	let body;
	if (documents.status === "loading") body = <LoadingState />;
	else if (documents.status === "error") body = <ErrorState error={documents.error} onRetry={() => data.reload(KEYS.documents)} />;
	else {
		const tagged = documentsWithTag(documents.value, tag);
		body =
			tagged.length === 0 ? (
				<StatePanel art="empty" title={copy.search.tagNoneTitle} body={copy.search.tagNone} />
			) : (
				<>
					<p className="muted" aria-live="polite">
						{copy.search.tagCount(tagged.length)}
					</p>
					<DocRows documents={tagged} tree={tree} />
				</>
			);
	}
	return (
		<div className="kb-page kb-search">
			<PageHead
				title={copy.search.tagTitle(tag)}
				actions={
					<Link to={kbPaths.search()} className="btn btn-sm">
						{copy.search.tagClear}
					</Link>
				}
			/>
			{body}
		</div>
	);
}
