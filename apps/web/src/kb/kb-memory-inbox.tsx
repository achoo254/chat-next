// Two sections of «Trí nhớ AI»: «AI ghi», the documents the user's AI saved
// on its own (the system collection of purpose ai_inbox, found by purpose,
// made by the server on the first capture) with the switch that lets AI write
// there or stops it (hiding the collection from AI, which also hides what it
// holds); and «Tài liệu ẩn với AI», every document AI cannot read because it
// or a system collection above it is hidden. kbPaths.aiInbox() opens the page
// scrolled to «AI ghi».
import { useEffect, useRef, useState } from "react";
import { useServices } from "../messaging/data/services.tsx";
import { kbErrorKind, newOpId } from "./kb-api.ts";
import { KEYS, useCollections, useDocuments, useKb } from "./kb-data.ts";
import { errorText } from "./kb-errors.ts";
import { byRecent, CollectionTree, listedHidden } from "./kb-model.ts";
import { AI_INBOX_ANCHOR } from "./kb-paths.ts";
import { ErrorState, LoadingState } from "./kb-states.tsx";
import { DocRows } from "./kb-tags.tsx";
import { useKbCopy } from "./use-kb-copy.ts";

/** The documents and system collections both sections read, or what shows while they are not in. */
function useLists() {
	const { data } = useKb();
	const documents = useDocuments();
	const collections = useCollections();
	if (documents.status === "error") return { ready: null, fallback: <ErrorState error={documents.error} onRetry={() => data.reload(KEYS.documents)} /> };
	if (collections.status === "error") return { ready: null, fallback: <ErrorState error={collections.error} onRetry={() => data.reload(KEYS.collections)} /> };
	if (documents.status !== "ready" || collections.status !== "ready") return { ready: null, fallback: <LoadingState /> };
	return { ready: { documents: documents.value, tree: new CollectionTree(collections.value) }, fallback: null };
}

export function AiInbox() {
	const copy = useKbCopy();
	const m = copy.memory;
	const { api, data, status } = useKb();
	const { toasts } = useServices();
	const { ready, fallback } = useLists();
	const [busy, setBusy] = useState(false);
	const section = useRef<HTMLElement>(null);
	const loaded = ready !== null;
	// Opened as kbPaths.aiInbox(): brought into view once the lists are in and the section has its height.
	useEffect(() => {
		if (loaded && window.location.hash === `#${AI_INBOX_ANCHOR}`) section.current?.scrollIntoView?.({ block: "start" });
	}, [loaded]);
	let body = fallback;
	if (ready !== null) {
		const inbox = ready.tree.byPurpose("ai_inbox");
		if (inbox === undefined) body = <p className="muted">{m.inboxNone}</p>;
		else {
			const on = !inbox.hiddenFromAi;
			const toggle = () => {
				if (busy) return;
				setBusy(true);
				api.setCollectionHidden(inbox.id, on, newOpId()).then(
					() => {
						setBusy(false);
						data.reload(KEYS.collections, KEYS.documents, KEYS.documentPrefix);
						toasts.show(on ? m.inboxStopped : m.inboxStarted);
					},
					(err: unknown) => {
						setBusy(false);
						toasts.show(errorText(kbErrorKind(err), copy));
					},
				);
			};
			const captured = byRecent(ready.documents.filter((d) => d.collectionId !== "" && ready.tree.isUnder(d.collectionId, inbox.id)));
			body = (
				<>
					<label className="kb-switch-row">
						<span className="grow">
							<strong>{m.inboxSwitch}</strong>
							<span className="muted">{on ? m.inboxOnHint : m.inboxOffHint}</span>
						</span>
						<input type="checkbox" role="switch" checked={on} disabled={!status.writable || busy} aria-busy={busy} onChange={toggle} />
					</label>
					{captured.length === 0 ? <p className="muted">{m.inboxEmpty}</p> : <DocRows documents={captured} tree={ready.tree} />}
				</>
			);
		}
	}
	return (
		<section ref={section} id={AI_INBOX_ANCHOR} className="kb-memory-group" aria-labelledby="kb-ai-inbox-title">
			<h2 id="kb-ai-inbox-title">{m.inbox}</h2>
			<p className="muted">{m.inboxHint}</p>
			{body}
		</section>
	);
}

export function HiddenFromAi() {
	const copy = useKbCopy();
	const m = copy.memory;
	const { ready, fallback } = useLists();
	let body = fallback;
	if (ready !== null) {
		const hidden = byRecent(ready.documents.filter((d) => listedHidden(d, ready.tree)));
		body = hidden.length === 0 ? <p className="muted">{m.hiddenNone}</p> : <DocRows documents={hidden} tree={ready.tree} />;
	}
	return (
		<section className="kb-memory-group" aria-labelledby="kb-hidden-title">
			<h2 id="kb-hidden-title">{m.hiddenTitle}</h2>
			<p className="muted">{m.hiddenHint}</p>
			{body}
		</section>
	);
}
