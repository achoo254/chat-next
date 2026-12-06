// Knowledge inside Chat (ADR 0035): the user's documents, collections, the
// Library, uploads and the trash, read and searched on the server, so all of
// it works with every AI machine off. Wide screens show Knowledge's own
// column beside the page ("Gần đây" also keeps its list beside the document
// being read); phones show one page at a time, with "Gần đây" as the first.
// Knowledge is also where collected data is managed (ADR 0040): «Nguồn dữ
// liệu» and «Tin tình báo», whose hot items show a banner on every page.
// Loaded on demand with its styles; nothing of it ships with the chats.
import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import { useServices } from "../messaging/data/services.tsx";
import { navigate, paths } from "../router.tsx";
import { parseKbView, type KbView } from "./kb-paths.ts";
import { KbError, type KbStatus } from "./kb-api.ts";
import { kbClient } from "./kb-client.ts";
import { CollectionPage, CollectionsPage, LibraryPage } from "./kb-collections.tsx";
import { KbContext, KEYS, kbDataFor } from "./kb-data.ts";
import { noteKbStatus } from "./kb-gate.ts";
import { HistoryPage } from "./kb-history.tsx";
import { ArchitectureNewsPage } from "./kb-architecture.tsx";
import { IntelBanner, IntelPage } from "./kb-intel.tsx";
import { MemoryPage } from "./kb-memory.tsx";
import { KbNav } from "./kb-nav.tsx";
import { Reader } from "./kb-reader.tsx";
import { PickDocument, PinnedPage, RecentColumn } from "./kb-recent.tsx";
import { SearchPage } from "./kb-search.tsx";
import { SourcePage } from "./kb-source.tsx";
import { SourcesPage } from "./kb-sources.tsx";
import { ErrorState, LoadingState, ReadOnlyBanner } from "./kb-states.tsx";
import { TrashPage } from "./kb-trash.tsx";
import { UnsentPage } from "./kb-unsent.tsx";
import { UploadsPage } from "./kb-uploads.tsx";
import "./kb.css";

// TipTap and the Markdown it reads and writes load only when a document is edited.
const KbEditor = lazy(() => import("./kb-editor.tsx"));
// The slides load only when a document is presented.
const KbPresent = lazy(() => import("./kb-present.tsx"));

type StatusLoad = { readonly kind: "loading" } | { readonly kind: "error"; readonly error: KbError } | { readonly kind: "ready"; readonly status: KbStatus };

/** The Knowledge pages; a path after /kb that names none of them goes back to /kb. */
export default function KbScreen({ rest }: { rest: readonly string[] }) {
	const view = parseKbView(rest);
	useEffect(() => {
		if (view === null) navigate(paths.kb(), { replace: true });
	}, [view]);
	return view === null ? null : <KbPages view={view} />;
}

function KbPages({ view }: { view: KbView }) {
	const { transport, self } = useServices();
	const api = kbClient(transport);
	const data = kbDataFor(api);
	const [load, setLoad] = useState<StatusLoad>({ kind: "loading" });
	const [attempt, setAttempt] = useState(0);

	// The switch decides everything shown: asked at every visit, and told to the sidebar.
	useEffect(() => {
		let active = true;
		api.status().then(
			(status) => {
				noteKbStatus(transport, self.id, status);
				if (!active) return;
				if (!status.readable) {
					// Chat does not serve the knowledge base to this user now: Chat stays as it was.
					navigate(paths.home, { replace: true });
					return;
				}
				setLoad({ kind: "ready", status });
			},
			(err: unknown) => {
				const error = err instanceof KbError ? err : new KbError("other");
				if (error.kind === "disabled") {
					noteKbStatus(transport, self.id, null);
					if (active) navigate(paths.home, { replace: true });
					return;
				}
				if (active) setLoad({ kind: "error", error });
			},
		);
		return () => {
			active = false;
		};
	}, [api, transport, self.id, attempt]);

	if (load.kind === "loading") {
		return (
			<main className="kb">
				<LoadingState />
			</main>
		);
	}
	if (load.kind === "error") {
		return (
			<main className="kb">
				<ErrorState
					error={load.error}
					onRetry={() => {
						setLoad({ kind: "loading" });
						setAttempt((n) => n + 1);
						data.reload(KEYS.status);
					}}
				/>
			</main>
		);
	}
	const status = load.status;
	if (view.page === "present") {
		// The slides take the whole screen, without Knowledge's column.
		return (
			<KbContext value={{ api, data, selfId: self.id, status }}>
				<main className="kb" data-page="present">
					<Suspense fallback={<LoadingState />}>
						<KbPresent id={view.id} />
					</Suspense>
				</main>
			</KbContext>
		);
	}
	let page: ReactNode;
	let split = false;
	switch (view.page) {
		case "recent":
			split = true;
			page = <PickDocument />;
			break;
		case "doc":
			split = true;
			page = <Reader id={view.id} />;
			break;
		case "search":
			page = <SearchPage />;
			break;
		case "pinned":
			page = <PinnedPage />;
			break;
		case "collections":
			page = <CollectionsPage />;
			break;
		case "collection":
			page = <CollectionPage id={view.id} />;
			break;
		case "library":
			page = <LibraryPage />;
			break;
		case "uploads":
			page = <UploadsPage />;
			break;
		case "trash":
			page = <TrashPage />;
			break;
		case "source":
			page = <SourcePage chatId={view.chatId} seq={view.seq} />;
			break;
		case "edit":
		case "new":
			// One element for both: a new note getting its id keeps its editor.
			page = (
				<Suspense fallback={<LoadingState />}>
					<KbEditor key="editor" id={view.page === "edit" ? view.id : null} />
				</Suspense>
			);
			break;
		case "history":
			page = <HistoryPage id={view.id} />;
			break;
		case "memory":
			page = <MemoryPage />;
			break;
		case "drafts":
			page = <UnsentPage />;
			break;
		case "sources":
			page = <SourcesPage />;
			break;
		case "intel":
			page = <IntelPage />;
			break;
		case "architecture":
			page = <ArchitectureNewsPage />;
			break;
	}
	return (
		<KbContext value={{ api, data, selfId: self.id, status }}>
			<main className="kb" data-page={view.page}>
				<KbNav view={view} />
				<div className={split ? "kb-split" : "kb-single"}>
					{split && <RecentColumn selected={view.page === "doc" ? view.id : ""} />}
					<div className="kb-pane">
						<ReadOnlyBanner status={status} />
						<IntelBanner page={view.page} />
						{page}
					</div>
				</div>
			</main>
		</KbContext>
	);
}
