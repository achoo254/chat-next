// "Bộ sưu tập", one collection, and "Thư viện" (approved mockups
// Collections.dc.html and Library.dc.html). A collection lists its
// sub-collections and documents; its owner hides the whole of it from AI
// with one switch, selects documents to move them or put them in the trash,
// adds sub-collections, and deletes it once it is empty. The Library shows the topic collections the
// public articles moved into, each with its crystal.
import { kbPaths } from "./kb-paths.ts";
import { useState } from "react";
import { Icon } from "../components/screen-icons.tsx";
import { Switch, useDomId } from "../messaging/ui/parts.tsx";
import { useServices } from "../messaging/data/services.tsx";
import { Link, navigate } from "../router.tsx";
import { kbErrorKind, newOpId, type KbCollection, type KbDocument } from "./kb-api.ts";
import { crystalFor } from "./kb-art.ts";
import { stateLabel } from "./kb-doc-row.tsx";
import { DocRows } from "./kb-tags.tsx";
import { KEYS, useCollections, useDocuments, useKb } from "./kb-data.ts";
import { ConfirmDialog, MoveDialog, NewCollectionDialog } from "./kb-dialogs.tsx";
import { errorText } from "./kb-errors.ts";
import { CollectionTree, bySortOrder, kindLabel, libraryRoots, nowSeconds, relativeTime, titleOf } from "./kb-model.ts";
import { PageHead } from "./kb-page-head.tsx";
import { ErrorState, LoadingState, StatePanel } from "./kb-states.tsx";
import { useKbCopy } from "./use-kb-copy.ts";

/** The documents and collections every page here reads, or the loader/error in their place. */
function useLists() {
	const { data } = useKb();
	const documents = useDocuments();
	const collections = useCollections();
	if (documents.status === "error") return { ready: null, fallback: <ErrorState error={documents.error} onRetry={() => data.reload(KEYS.documents)} /> };
	if (collections.status === "error") return { ready: null, fallback: <ErrorState error={collections.error} onRetry={() => data.reload(KEYS.collections)} /> };
	if (documents.status !== "ready" || collections.status !== "ready") return { ready: null, fallback: <LoadingState /> };
	return { ready: { documents: documents.value, tree: new CollectionTree(collections.value) }, fallback: null };
}

function documentsUnder(tree: CollectionTree, documents: readonly KbDocument[], id: string): number {
	const ids = tree.subtree(id);
	return documents.filter((d) => ids.has(d.collectionId)).length;
}

export function CollectionsPage() {
	const copy = useKbCopy();
	const { status } = useKb();
	const { ready, fallback } = useLists();
	const [creating, setCreating] = useState(false);
	const actions = status.writable ? (
		<button type="button" className="btn btn-sm" onClick={() => setCreating(true)}>
			<Icon name="plus" small />
			{copy.collections.create}
		</button>
	) : undefined;
	let body = fallback;
	if (ready !== null) {
		const library = libraryRoots(ready.tree, ready.documents);
		const roots = ready.tree.children("").filter((c) => !library.has(c.id));
		const rows: { collection: KbCollection; depth: number }[] = [];
		const walk = (parent: string, depth: number) => {
			for (const c of ready.tree.children(parent)) {
				rows.push({ collection: c, depth });
				walk(c.id, depth + 1);
			}
		};
		for (const root of roots) {
			rows.push({ collection: root, depth: 0 });
			walk(root.id, 1);
		}
		body =
			rows.length === 0 ? (
				<StatePanel art="empty" title={copy.collections.emptyTitle} body={copy.collections.emptyBody} />
			) : (
				<ul className="kb-tree">
					{rows.map(({ collection, depth }) => (
						<li key={collection.id} style={{ paddingInlineStart: `${depth * 24}px` }}>
							<Link to={kbPaths.collection(collection.id)} className="kb-tree-row">
								<strong>{collection.name}</strong>
								<span className="muted">
									{copy.common.count(documentsUnder(ready.tree, ready.documents, collection.id))}
									{ready.tree.hiddenAbove(collection.id) !== undefined && ` · ${copy.badge.hidden}`}
								</span>
							</Link>
						</li>
					))}
				</ul>
			);
	}
	return (
		<div className="kb-page">
			<PageHead title={copy.collections.title} lede={copy.collections.lede} actions={actions} />
			{body}
			{creating && <NewCollectionDialog parentId="" onClose={() => setCreating(false)} />}
		</div>
	);
}

export function CollectionPage({ id }: { id: string }) {
	const copy = useKbCopy();
	const { status, api, data } = useKb();
	const { toasts } = useServices();
	const { ready, fallback } = useLists();
	const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
	const [dialog, setDialog] = useState<"child" | "move" | "delete" | null>(null);
	const [busy, setBusy] = useState(false);
	const hintId = useDomId("kb-hide-hint");
	if (ready === null) return <div className="kb-page">{fallback}</div>;
	const collection = ready.tree.get(id);
	if (collection === undefined) {
		return (
			<div className="kb-page">
				<PageHead title={copy.collections.title} />
				<StatePanel art="gone" title={copy.states.notFoundTitle} body={copy.collections.notFound} alert />
			</div>
		);
	}
	const library = libraryRoots(ready.tree, ready.documents);
	const inLibrary = library.has(ready.tree.root(id)?.id ?? "");
	const path = ready.tree.path(id);
	const children = ready.tree.children(id);
	const documents = bySortOrder(ready.documents.filter((d) => d.collectionId === id));
	const hiddenAbove = collection.parentId === "" ? undefined : ready.tree.hiddenAbove(collection.parentId);
	const writable = status.writable;
	const toggleHidden = (hidden: boolean) => {
		if (busy) return;
		setBusy(true);
		api.setCollectionHidden(id, hidden, newOpId()).then(
			() => {
				setBusy(false);
				data.reload(KEYS.collections, KEYS.documentPrefix);
				toasts.show(hidden ? copy.collections.hiddenOn : copy.collections.hiddenOff);
			},
			(err: unknown) => {
				setBusy(false);
				toasts.show(errorText(kbErrorKind(err), copy));
			},
		);
	};
	const pick = (docId: string, on: boolean) =>
		setSelected((now) => {
			const next = new Set(now);
			if (on) next.add(docId);
			else next.delete(docId);
			return next;
		});
	const picked = documents.filter((d) => selected.has(d.id));
	const trashPicked = () => {
		const opId = newOpId();
		Promise.all(picked.map((d, i) => api.trashDocument(d.id, `${opId}:${i}`))).then(
			() => {
				data.reload(KEYS.documents, KEYS.pins, KEYS.trash);
				toasts.show(copy.collections.trashed(picked.length));
				setSelected(new Set());
			},
			(err: unknown) => {
				data.reload(KEYS.documents, KEYS.trash);
				toasts.show(errorText(kbErrorKind(err), copy));
			},
		);
	};
	const crumbs = (
		<nav className="kb-crumbs" aria-label={copy.collections.breadcrumb}>
			<Link to={inLibrary ? kbPaths.library() : kbPaths.collections()}>{inLibrary ? copy.library.title : copy.collections.title}</Link>
			{path.slice(0, -1).map((c) => (
				<span key={c.id}>
					{" / "}
					<Link to={kbPaths.collection(c.id)}>{c.name}</Link>
				</span>
			))}
		</nav>
	);
	// Only an empty collection can go (the server refuses one that still
	// holds something), and never the memory collection.
	const deletable = writable && collection.purpose === "" && children.length === 0 && documents.length === 0;
	const deleteCollection = () =>
		api.deleteCollection(id, newOpId()).then(
			() => {
				data.reload(KEYS.collections);
				toasts.show(copy.collections.deleted);
				navigate(collection.parentId === "" ? kbPaths.collections() : kbPaths.collection(collection.parentId), { replace: true });
			},
			(err: unknown) => {
				data.reload(KEYS.collections, KEYS.documents);
				toasts.show(errorText(kbErrorKind(err), copy));
				throw err;
			},
		);
	const actions = writable ? (
		<>
			{deletable && (
				<button type="button" className="btn btn-sm danger-outline" onClick={() => setDialog("delete")}>
					{copy.collections.delete}
				</button>
			)}
			<button type="button" className="btn btn-sm" onClick={() => setDialog("child")}>
				<Icon name="plus" small />
				{copy.collections.addChild}
			</button>
		</>
	) : undefined;
	return (
		<div className="kb-page">
			<PageHead title={collection.name} crumbs={crumbs} actions={actions} />
			<div className="kb-toggle">
				<div>
					<strong>{copy.collections.hideAll}</strong>
					<span id={hintId} className="muted">
						{hiddenAbove !== undefined ? copy.collections.hiddenByParent(hiddenAbove.name) : copy.collections.hideAllHint}
					</span>
				</div>
				<Switch
					checked={collection.hiddenFromAi || hiddenAbove !== undefined}
					label={copy.collections.hideAll}
					describedBy={hintId}
					disabled={!writable || busy || hiddenAbove !== undefined}
					onChange={toggleHidden}
				/>
			</div>
			{picked.length > 0 && (
				<div className="kb-selection" role="status">
					<strong>{copy.collections.selected(picked.length)}</strong>
					<button type="button" className="btn btn-sm" onClick={() => setDialog("move")}>
						{copy.collections.move}
					</button>
					<button type="button" className="btn btn-sm danger-outline" onClick={trashPicked}>
						{copy.collections.trash}
					</button>
					<button type="button" className="btn btn-sm" onClick={() => setSelected(new Set())}>
						{copy.collections.clear}
					</button>
				</div>
			)}
			{children.length === 0 && documents.length === 0 ? (
				<p className="muted kb-empty-line">{copy.collections.empty}</p>
			) : (
				<div className="kb-table-wrap" data-scroll-x="">
					<table className="kb-list-table">
						<thead>
							<tr>
								<th scope="col">
									<span className="sr-only">{copy.collections.columns.pick}</span>
								</th>
								<th scope="col">{copy.collections.columns.name}</th>
								<th scope="col">{copy.collections.columns.kind}</th>
								<th scope="col">{copy.collections.columns.state}</th>
								<th scope="col">{copy.collections.columns.updated}</th>
							</tr>
						</thead>
						<tbody>
							{children.map((c) => (
								<tr key={c.id}>
									<td />
									<td>
										<Link to={kbPaths.collection(c.id)}>{c.name}</Link>
									</td>
									<td>{copy.collections.childKind(documentsUnder(ready.tree, ready.documents, c.id))}</td>
									<td>{ready.tree.hiddenAbove(c.id) !== undefined ? copy.badge.hidden : ""}</td>
									<td>{relativeTime(c.updatedAt, nowSeconds(), copy)}</td>
								</tr>
							))}
							{documents.map((d) => (
								<tr key={d.id}>
									<td>
										{writable && (
											<input
												type="checkbox"
												checked={selected.has(d.id)}
												aria-label={copy.collections.pickRow(d.title)}
												onChange={(event) => pick(d.id, event.target.checked)}
											/>
										)}
									</td>
									<td>
										<Link to={kbPaths.doc(d.id)}>{titleOf(d, copy)}</Link>
									</td>
									<td>{kindLabel(d, copy)}</td>
									<td>{stateLabel(d, ready.tree, copy)}</td>
									<td>{relativeTime(d.updatedAt, nowSeconds(), copy)}</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
			{dialog === "child" && <NewCollectionDialog parentId={id} onClose={() => setDialog(null)} />}
			{dialog === "delete" && (
				<ConfirmDialog
					title={copy.collections.deleteTitle(collection.name)}
					body={copy.collections.deleteBody}
					confirm={copy.collections.delete}
					cancel={copy.collections.deleteKeep}
					onClose={() => setDialog(null)}
					onConfirm={deleteCollection}
				/>
			)}
			{dialog === "move" && (
				<MoveDialog
					documentIds={picked.map((d) => d.id)}
					current={id}
					onClose={() => {
						setDialog(null);
						setSelected(new Set());
					}}
				/>
			)}
		</div>
	);
}

export function LibraryPage() {
	const copy = useKbCopy();
	const { ready, fallback } = useLists();
	let body = fallback;
	let lede: string | undefined;
	if (ready !== null) {
		const roots = libraryRoots(ready.tree, ready.documents);
		const collections = ready.tree.children("").filter((c) => roots.has(c.id));
		const articles = ready.documents.filter((d) => d.scope === "library");
		const loose = bySortOrder(articles.filter((d) => d.collectionId === ""));
		lede = copy.library.lede(articles.length, collections.length);
		body =
			articles.length === 0 ? (
				<StatePanel art="empty" title={copy.library.emptyTitle} body={copy.library.emptyBody} />
			) : (
				<>
					<div className="kb-spaces">
						{collections.map((c) => {
							const art = crystalFor(c.name);
							return (
								<Link key={c.id} to={kbPaths.collection(c.id)} className="kb-space">
									{art === null ? <span className="kb-space-art" aria-hidden="true" /> : <img src={art} alt="" width={48} height={48} />}
									<strong>{c.name}</strong>
									<span className="muted">{documentsUnder(ready.tree, ready.documents, c.id)}</span>
								</Link>
							);
						})}
					</div>
					{loose.length > 0 && (
						<section className="kb-section">
							<h3>{copy.library.loose}</h3>
							<DocRows documents={loose} tree={ready.tree} />
						</section>
					)}
				</>
			);
	}
	return (
		<div className="kb-page">
			<PageHead title={copy.library.title} lede={lede} />
			{body}
		</div>
	);
}
