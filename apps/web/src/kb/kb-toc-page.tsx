// «Mục lục» (/kb/toc): the topic tree the AI keeps in the documents' tags
// (kb-toc.ts). Its first page is a grid of the root branches, each with the
// crystal the owner's machine chose for it (else «personal»); a branch
// (/kb/toc?b=Hạ tầng/Ceph) lists the branches under it and the documents of
// the branch and every branch under it.
import { kbPaths } from "./kb-paths.ts";
import { Link, useSearch } from "../router.tsx";
import type { KbDocument } from "./kb-api.ts";
import { crystalChoices, crystalFor, type CrystalKey } from "./kb-art.ts";
import { KEYS, useCollections, useDocuments, useKb, useTopicArt } from "./kb-data.ts";
import { CollectionTree } from "./kb-model.ts";
import { PageHead } from "./kb-page-head.tsx";
import { ErrorState, LoadingState, StatePanel } from "./kb-states.tsx";
import { DocRows } from "./kb-tags.tsx";
import { buildToc, documentsInBranch, findBranch, type TocNode } from "./kb-toc.ts";
import { useKbCopy } from "./use-kb-copy.ts";

/** How wide the grid shows a crystal; the 336 px copy covers screens up to 3x. */
const CRYSTAL_PX = 112;

export function TocPage() {
	const copy = useKbCopy();
	const { data } = useKb();
	const documents = useDocuments();
	const branch = (new URLSearchParams(useSearch()).get("b") ?? "").trim();
	let body;
	if (documents.status === "loading") body = <LoadingState />;
	else if (documents.status === "error") body = <ErrorState error={documents.error} onRetry={() => data.reload(KEYS.documents)} />;
	else {
		const roots = buildToc(documents.value);
		if (branch !== "") return <BranchPage roots={roots} path={branch} documents={documents.value} />;
		body = roots.length === 0 ? <StatePanel art="empty" title={copy.toc.emptyTitle} body={copy.toc.emptyBody} /> : <RootGrid roots={roots} />;
	}
	return (
		<div className="kb-page kb-toc-page">
			<PageHead title={copy.toc.title} lede={copy.toc.lede} />
			{body}
		</div>
	);
}

function RootGrid({ roots }: { roots: readonly TocNode[] }) {
	const copy = useKbCopy();
	const art = useTopicArt();
	// Without the machine's choice (not made yet, or the call failed) every branch has «personal».
	const choices: ReadonlyMap<string, CrystalKey> = art.status === "ready" ? crystalChoices(art.value) : new Map();
	return (
		<ul className="kb-toc-grid" aria-label={copy.toc.title}>
			{roots.map((node) => {
				const crystal = crystalFor(node.name, choices);
				return (
					<li key={node.path}>
						<Link to={kbPaths.toc(node.path)} className="kb-toc-root">
							<img
								src={crystal.small}
								srcSet={`${crystal.small} 336w, ${crystal.large} 480w`}
								sizes={`${CRYSTAL_PX}px`}
								alt=""
								aria-hidden="true"
								width={CRYSTAL_PX}
								height={CRYSTAL_PX}
								loading="lazy"
								decoding="async"
							/>
							<strong>{node.name}</strong>
							<span className="muted">{copy.common.count(node.count)}</span>
						</Link>
					</li>
				);
			})}
		</ul>
	);
}

function BranchPage({ roots, path, documents }: { roots: readonly TocNode[]; path: string; documents: readonly KbDocument[] }) {
	const copy = useKbCopy();
	const collections = useCollections();
	const found = findBranch(roots, path);
	if (found === null) {
		return (
			<div className="kb-page kb-toc-page">
				<PageHead title={copy.toc.title} />
				<StatePanel
					art="gone"
					title={copy.toc.notFoundTitle}
					body={copy.toc.notFoundBody}
					action={
						<Link to={kbPaths.toc()} className="btn">
							{copy.toc.title}
						</Link>
					}
				/>
			</div>
		);
	}
	const { node, trail } = found;
	const tree = new CollectionTree(collections.status === "ready" ? collections.value : []);
	const listed = documentsInBranch(documents, node.path);
	return (
		<div className="kb-page kb-toc-page">
			<PageHead
				title={node.name}
				crumbs={
					<nav className="kb-crumbs" aria-label={copy.toc.where}>
						<Link to={kbPaths.toc()}>{copy.toc.title}</Link>
						{trail.map((t) => (
							<span key={t.path}>
								{" / "}
								<Link to={kbPaths.toc(t.path)}>{t.name}</Link>
							</span>
						))}
					</nav>
				}
			/>
			{node.children.length > 0 && (
				<section className="kb-section" aria-labelledby="kb-toc-branches">
					<h3 id="kb-toc-branches">{copy.toc.branches}</h3>
					<ul className="kb-tags">
						{node.children.map((child) => (
							<li key={child.path}>
								<Link to={kbPaths.toc(child.path)} className="kb-tag kb-tag-link">
									{child.name} <span className="kb-count">{child.count}</span>
								</Link>
							</li>
						))}
					</ul>
				</section>
			)}
			<section className="kb-section" aria-labelledby="kb-toc-documents">
				<h3 id="kb-toc-documents">{copy.toc.documents}</h3>
				<p className="muted" aria-live="polite">
					{copy.common.count(listed.length)}
				</p>
				<DocRows documents={listed} tree={tree} />
			</section>
		</div>
	);
}
