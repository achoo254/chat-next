// Knowledge's own column (approved mockup KbNav.dc.html): Tìm kiếm, Gần đây,
// Đã ghim, Bộ sưu tập with the top-level collections under it, Thư viện,
// Tải lên, Trí nhớ, Nguồn dữ liệu, Tin tình báo, Thùng rác, with their
// counts, and «Bản chưa gửi» while
// edits wait on this device; the + opens a new note, uploading or a new
// collection. Wide screens only; phones reach the same pages from
// Knowledge's first page.
import { kbPaths } from "./kb-paths.ts";
import { useState } from "react";
import { Icon } from "../components/screen-icons.tsx";
import { Link, navigate, paths } from "../router.tsx";
import type { KbView } from "./kb-paths.ts";
import { CollectionTree, libraryRoots } from "./kb-model.ts";
import { useCollections, useDocuments, useKb, usePins, useTrash } from "./kb-data.ts";
import { useDrafts } from "./kb-unsent.tsx";
import { NewCollectionDialog, PopMenu } from "./kb-dialogs.tsx";
import { useKbCopy } from "./use-kb-copy.ts";
import { useArchitectureCopy } from "../architecture/use-architecture-copy.ts";

function countOf<T>(query: { status: string; value?: readonly T[] }): string {
	return query.status === "ready" && query.value !== undefined ? String(query.value.length) : "";
}

export function KbNav({ view }: { view: KbView }) {
	const copy = useKbCopy();
	const archCopy = useArchitectureCopy();
	const { status, selfId } = useKb();
	const drafts = useDrafts(selfId);
	const documents = useDocuments();
	const collections = useCollections();
	const pins = usePins();
	const trash = useTrash();
	const [creating, setCreating] = useState(false);
	const tree = collections.status === "ready" ? new CollectionTree(collections.value) : new CollectionTree([]);
	const docs = documents.status === "ready" ? documents.value : [];
	const library = libraryRoots(tree, docs);
	const shelf = tree.children("").filter((c) => !library.has(c.id));
	const libraryCount = docs.filter((d) => d.scope === "library").length;
	const page = view.page;
	const openCollection = view.page === "collection" ? view.id : "";
	return (
		<nav className="kb-nav" aria-label={copy.nav.label}>
			<div className="kb-nav-head">
				<h1>{copy.title}</h1>
				{status.writable && (
					<CreateMenu
						onNote={() => navigate(kbPaths.newNote())}
						onUpload={() => navigate(kbPaths.uploads())}
						onCollection={() => setCreating(true)}
					/>
				)}
			</div>
			<div className="kb-nav-scroll">
				<Link to={kbPaths.search()} className="kb-nav-item" current={(page === "search")}>
					<span>{copy.nav.search}</span>
				</Link>
				<Link to={paths.kb()} className="kb-nav-item" current={(page === "recent")}>
					<span>{copy.nav.recent}</span>
				</Link>
				<Link to={kbPaths.pinned()} className="kb-nav-item" current={(page === "pinned")}>
					<span>{copy.nav.pinned}</span>
					<span className="kb-count">{countOf(pins)}</span>
				</Link>
				<Link to={kbPaths.collections()} className="kb-nav-item kb-nav-group" current={(page === "collections")}>
					<span>{copy.nav.collections}</span>
					<span className="kb-count">{collections.status === "ready" ? String(shelf.length) : ""}</span>
				</Link>
				{shelf.map((c) => (
					<Link key={c.id} to={kbPaths.collection(c.id)} className="kb-nav-item kb-nav-sub" current={(openCollection === c.id)}>
						<span>{c.name}</span>
						<span className="kb-count">{docs.filter((d) => tree.root(d.collectionId)?.id === c.id).length || ""}</span>
					</Link>
				))}
				<Link to={kbPaths.library()} className="kb-nav-item kb-nav-group" current={(page === "library" || library.has(openCollection))}>
					<span>{copy.nav.library}</span>
					<span className="kb-count">{documents.status === "ready" ? String(libraryCount) : ""}</span>
				</Link>
				<Link to={kbPaths.uploads()} className="kb-nav-item kb-nav-group" current={(page === "uploads")}>
					<span>{copy.nav.uploads}</span>
				</Link>
				<Link to={kbPaths.memory()} className="kb-nav-item" current={page === "memory"}>
					<span>{copy.nav.memory}</span>
				</Link>
				<Link to={kbPaths.sources()} className="kb-nav-item" current={page === "sources"}>
					<span>{copy.nav.sources}</span>
				</Link>
				<Link to={kbPaths.intel()} className="kb-nav-item kb-nav-sub" current={page === "intel"}>
					<span>{copy.nav.intel}</span>
				</Link>
				<Link to={kbPaths.architecture()} className="kb-nav-item kb-nav-sub" current={page === "architecture"}>
					<span>{archCopy.list.title}</span>
				</Link>
				{drafts !== null && drafts.length > 0 && (
					<Link to={kbPaths.drafts()} className="kb-nav-item kb-nav-unsent" current={page === "drafts"}>
						<span>{copy.nav.drafts}</span>
						<span className="kb-count">{drafts.length}</span>
					</Link>
				)}
				<Link to={kbPaths.trash()} className="kb-nav-item" current={(page === "trash")}>
					<span>{copy.nav.trash}</span>
					<span className="kb-count">{countOf(trash) === "0" ? "" : countOf(trash)}</span>
				</Link>
				<p className="kb-nav-note">{copy.nav.offlineNote}</p>
			</div>
			{creating && <NewCollectionDialog parentId="" onClose={() => setCreating(false)} />}
		</nav>
	);
}

/** The + of the column: upload files or create a collection. */
function CreateMenu({ onNote, onUpload, onCollection }: { onNote: () => void; onUpload: () => void; onCollection: () => void }) {
	const copy = useKbCopy();
	return (
		<PopMenu label={copy.nav.create} icon="plus" className="kb-create">
			{(close) => (
				<>
					<button
						type="button"
						className="kb-menu-item"
						onClick={() => {
							close();
							onNote();
						}}
					>
						<Icon name="file" small />
						{copy.nav.createNote}
					</button>
					<button
						type="button"
						className="kb-menu-item"
						onClick={() => {
							close();
							onUpload();
						}}
					>
						<Icon name="upload" small />
						{copy.nav.createUpload}
					</button>
					<button
						type="button"
						className="kb-menu-item"
						onClick={() => {
							close();
							onCollection();
						}}
					>
						<Icon name="plus" small />
						{copy.nav.createCollection}
					</button>
				</>
			)}
		</PopMenu>
	);
}
