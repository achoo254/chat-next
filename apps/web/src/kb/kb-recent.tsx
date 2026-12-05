// "Gần đây" (approved mockups Main.dc.html and PhoneHome.dc.html): the
// user's own shelf («Của tôi»), the latest changed first (the Library has its
// own page, and its hundreds of articles would bury the user's notes), with a search box that looks in
// «Của tôi». On phones it is Knowledge's first page, with the other pages as
// a row of links above the list; "Đã ghim" lists the pinned documents.
import { kbPaths } from "./kb-paths.ts";
import { useState, type FormEvent } from "react";
import { Icon } from "../components/screen-icons.tsx";
import { Link, navigate } from "../router.tsx";
import { DocRows } from "./kb-tags.tsx";
import { CollectionTree, byRecent } from "./kb-model.ts";
import { useCollections, useDocuments, useKb, usePins } from "./kb-data.ts";
import { PageHead } from "./kb-page-head.tsx";
import { ErrorState, LoadingState, StatePanel } from "./kb-states.tsx";
import { useDrafts } from "./kb-unsent.tsx";
import { useKbCopy } from "./use-kb-copy.ts";

export function RecentColumn({ selected }: { selected: string }) {
	const copy = useKbCopy();
	const { status, data, selfId } = useKb();
	const writable = status.writable;
	const drafts = useDrafts(selfId);
	const documents = useDocuments();
	const collections = useCollections();
	const [query, setQuery] = useState("");
	const submit = (event: FormEvent) => {
		event.preventDefault();
		navigate(kbPaths.search(query.trim()));
	};
	const tree = new CollectionTree(collections.status === "ready" ? collections.value : []);
	let list;
	if (documents.status === "loading") list = <LoadingState />;
	else if (documents.status === "error") list = <ErrorState error={documents.error} onRetry={() => data.reload("documents")} />;
	else if (!documents.value.some((d) => d.scope === "personal")) {
		list = (
			<StatePanel
				art="empty"
				title={copy.states.emptyTitle}
				body={copy.states.emptyBody}
				id="kb-empty"
				action={
					status.writable && status.filesEnabled ? (
						<Link to={kbPaths.uploads()} className="btn btn-primary">
							{copy.states.emptyAction}
						</Link>
					) : undefined
				}
			/>
		);
	} else {
		list = (
			<DocRows documents={byRecent(documents.value.filter((d) => d.scope === "personal"))} tree={tree} current={selected} />
		);
	}
	return (
		<section className="kb-column" aria-label={copy.recent.title}>
			<div className="kb-phone-head">
				<h1>{copy.title}</h1>
				{status.writable && status.filesEnabled && (
					<Link to={kbPaths.uploads()} className="icon-btn kb-create" aria-label={copy.nav.createUpload} title={copy.nav.createUpload}>
						<Icon name="plus" />
					</Link>
				)}
			</div>
			<form className="kb-column-search" role="search" onSubmit={submit}>
				<label className="search-field">
					<Icon name="search" small />
					<span className="sr-only">{copy.recent.searchPlaceholder}</span>
					<input type="search" value={query} placeholder={copy.recent.searchPlaceholder} enterKeyHint="search" onChange={(event) => setQuery(event.target.value)} />
				</label>
			</form>
			<nav className="kb-chips" aria-label={copy.nav.label}>
				<Link to={kbPaths.pinned()} className="kb-chip">
					{copy.nav.pinned}
				</Link>
				<Link to={kbPaths.collections()} className="kb-chip">
					{copy.nav.collections}
				</Link>
				<Link to={kbPaths.library()} className="kb-chip">
					{copy.nav.library}
				</Link>
				<Link to={kbPaths.uploads()} className="kb-chip">
					{copy.nav.uploads}
				</Link>
				<Link to={kbPaths.memory()} className="kb-chip">
					{copy.nav.memory}
				</Link>
				<Link to={kbPaths.sources()} className="kb-chip">
					{copy.nav.sources}
				</Link>
				<Link to={kbPaths.intel()} className="kb-chip">
					{copy.nav.intel}
				</Link>
				<Link to={kbPaths.trash()} className="kb-chip">
					{copy.nav.trash}
				</Link>
				{writable && (
					<Link to={kbPaths.newNote()} className="kb-chip">
						{copy.nav.createNote}
					</Link>
				)}
				{drafts !== null && drafts.length > 0 && (
					<Link to={kbPaths.drafts()} className="kb-chip kb-chip-warn">
						{copy.drafts.count(drafts.length)}
					</Link>
				)}
			</nav>
			<h2 className="kb-phone-sub">{copy.recent.title}</h2>
			{list}
		</section>
	);
}

/** The reader's place on wide screens when no document is open yet. */
export function PickDocument() {
	const copy = useKbCopy();
	return (
		<div className="kb-pick">
			<StatePanel title={copy.recent.pick} body={copy.recent.pickBody} />
		</div>
	);
}

export function PinnedPage() {
	const copy = useKbCopy();
	const { data } = useKb();
	const pins = usePins();
	const collections = useCollections();
	const tree = new CollectionTree(collections.status === "ready" ? collections.value : []);
	let body;
	if (pins.status === "loading") body = <LoadingState />;
	else if (pins.status === "error") body = <ErrorState error={pins.error} onRetry={() => data.reload("pins")} />;
	else if (pins.value.length === 0) body = <StatePanel art="empty" title={copy.pinned.emptyTitle} body={copy.pinned.emptyBody} />;
	else
		body = (
			<DocRows documents={pins.value} tree={tree} />
		);
	return (
		<div className="kb-page">
			<PageHead title={copy.pinned.title} />
			{body}
		</div>
	);
}
