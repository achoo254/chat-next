// «Tin kiến trúc» (/kb/architecture, ADR 0042): every architecture news item
// Knowledge keeps, behind the «Kiến trúc» dashboard, read-only apart from
// marking items read. It lists the items newest first, filtered by kind and
// unread, a page at a time, through the one module holding the news calls
// (kb-arch-api.ts); each item says its kind, how many sources posted it and
// of which kinds (Telegram, Reddit…, when the source list loads), its
// community score when it has one, and when it was first seen. Its original
// article opens in a new tab and marks it read. ?item=<id> (from the
// dashboard) brings that item into view, loading older pages until it is in.
//
// Titles and summaries were written from strangers' posts: plain text only,
// never markup; the only link is the original article's http(s) address.
import { useEffect, useId, useState } from "react";
import { articleUrl, itemSourceKinds, itemsAfterRead, itemsAllRead } from "../architecture/architecture-model.ts";
import type { ArchitectureCopy } from "../architecture/copy-vi.ts";
import { useArchitectureCopy } from "../architecture/use-architecture-copy.ts";
import { useServices } from "../messaging/data/services.tsx";
import { Link, useSearch } from "../router.tsx";
import { KbError } from "./kb-api.ts";
import { ARCH_ITEM_KINDS, ARCH_PAGE_SIZE, kbArchClient, type KbArchApi, type KbArchFilter, type KbArchItem } from "./kb-arch-api.ts";
import { kbArchSourcesClient, type KbArchSourceKindName } from "./kb-arch-sources-api.ts";
import { nowSeconds, relativeTime } from "./kb-model.ts";
import { PageHead } from "./kb-page-head.tsx";
import { kbPaths } from "./kb-paths.ts";
import { ErrorState, LoadingState } from "./kb-states.tsx";
import { useKbCopy } from "./use-kb-copy.ts";
import "../metrics/metrics.css";
import "../architecture/architecture.css";

type Load =
	| { readonly kind: "loading" }
	| { readonly kind: "error"; readonly error: KbError }
	/** `more`: the last page was full, so older items may follow. */
	| { readonly kind: "ready"; readonly items: readonly KbArchItem[]; readonly more: boolean };

/** Pages read at most to find the item ?item= names. */
const MAX_PAGES = 20;

/** The first page, then older ones while `wantedId` (0: none) is not in yet, older ones follow and it can still come. */
async function pagesUpTo(api: KbArchApi, filter: KbArchFilter, wantedId: number): Promise<{ items: KbArchItem[]; more: boolean }> {
	let items = [...(await api.list(filter, 0))];
	let more = items.length >= ARCH_PAGE_SIZE;
	for (let page = 1; page < MAX_PAGES && wantedId > 0 && more && !items.some((i) => i.id === wantedId); page++) {
		const oldest = items.at(-1);
		if (oldest === undefined || oldest.id < wantedId) break;
		const older = await api.list(filter, oldest.id);
		items = [...items, ...older];
		more = older.length >= ARCH_PAGE_SIZE;
	}
	return { items, more };
}

/** The element id of an item's row, which ?item= scrolls to. */
export const archRowId = (id: number | string): string => `kb-arch-${id}`;

export function ArchitectureNewsPage() {
	const copy = useArchitectureCopy();
	const { transport, toasts } = useServices();
	const api = kbArchClient(transport);
	const [filter, setFilter] = useState<KbArchFilter>({ kind: null, unreadOnly: false });
	const [load, setLoad] = useState<Load>({ kind: "loading" });
	const [attempt, setAttempt] = useState(0);
	const [busy, setBusy] = useState(false);
	const kindId = useId();
	const sourceKinds = useSourceKinds();

	// ?item=<id> (from the «Kiến trúc» dashboard): the list loads older pages until that item is in.
	const wanted = Number(new URLSearchParams(useSearch()).get("item") ?? "");
	const wantedId = Number.isSafeInteger(wanted) && wanted > 0 ? wanted : 0;

	useEffect(() => {
		let live = true;
		pagesUpTo(api, filter, wantedId).then(
			(page) => live && setLoad({ kind: "ready", ...page }),
			(err: unknown) => live && setLoad({ kind: "error", error: err instanceof KbError ? err : new KbError("other") }),
		);
		return () => {
			live = false;
		};
	}, [api, filter, attempt, wantedId]);

	const items = load.kind === "ready" ? load.items : [];
	const fail = () => toasts.show(copy.actionFailed);

	const loadMore = () => {
		const last = items.at(-1);
		if (last === undefined) return;
		setBusy(true);
		api.list(filter, last.id).then(
			(older) => {
				setBusy(false);
				setLoad((now) => (now.kind === "ready" ? { kind: "ready", items: [...now.items, ...older], more: older.length >= ARCH_PAGE_SIZE } : now));
			},
			() => {
				setBusy(false);
				fail();
			},
		);
	};

	// Once the wanted item is in the list, bring it into view and mark it for a moment.
	useEffect(() => {
		if (wantedId === 0 || load.kind !== "ready") return;
		const row = document.getElementById(archRowId(wantedId));
		if (!row) return;
		row.scrollIntoView?.({ block: "center" });
		row.focus({ preventScroll: true });
		row.dataset.wanted = "true";
		const done = window.setTimeout(() => delete row.dataset.wanted, 2400);
		return () => window.clearTimeout(done);
	}, [wantedId, load]);

	const markRead = (item: KbArchItem) => {
		if (item.readAt !== 0) return;
		api.markRead([item.id]).then(() => {
			const at = nowSeconds();
			setLoad((now) => (now.kind === "ready" ? { ...now, items: itemsAfterRead(now.items, [item.id], at, filter.unreadOnly) } : now));
		}, fail);
	};

	const markAll = () => {
		setBusy(true);
		api.markAllRead().then(
			(marked) => {
				setBusy(false);
				toasts.show(copy.markedAll(marked));
				const at = nowSeconds();
				setLoad((now) => (now.kind === "ready" ? { ...now, items: itemsAllRead(now.items, at, filter.unreadOnly) } : now));
			},
			() => {
				setBusy(false);
				fail();
			},
		);
	};

	const filtered = filter.kind !== null || filter.unreadOnly;
	return (
		<div className="kb-page kb-arch">
			<PageHead
				title={copy.list.title}
				lede={copy.lede}
				actions={
					<>
						<Link to={kbPaths.sources()} className="btn">
							{copy.manageSources}
						</Link>
						<button type="button" className="btn" onClick={markAll} aria-busy={busy} disabled={busy || items.every((i) => i.readAt !== 0)}>
							{copy.markAll}
						</button>
					</>
				}
			/>
			<p className="arch-stranger" role="note">
				{copy.stranger}
			</p>
			<div className="arch-filters" role="group" aria-label={copy.filters.label}>
				<label htmlFor={kindId}>{copy.filters.kind}</label>
				<select id={kindId} className="input" value={filter.kind ?? ""} onChange={(event) => setFilter({ ...filter, kind: ARCH_ITEM_KINDS.find((k) => k === event.target.value) ?? null })}>
					<option value="">{copy.filters.all}</option>
					{ARCH_ITEM_KINDS.map((k) => (
						<option key={k} value={k}>
							{copy.kind[k]}
						</option>
					))}
				</select>
				<label className="arch-unread">
					<input type="checkbox" checked={filter.unreadOnly} onChange={(event) => setFilter({ ...filter, unreadOnly: event.target.checked })} />
					{copy.filters.unread}
				</label>
			</div>
			{load.kind === "loading" && <LoadingState />}
			{load.kind === "error" && <ErrorState error={load.error} onRetry={() => setAttempt((n) => n + 1)} />}
			{load.kind === "ready" &&
				(items.length === 0 ? (
					<p className="muted">{filtered ? copy.emptyFiltered : copy.empty}</p>
				) : (
					<ul className="arch-items" aria-label={copy.list.label}>
						{items.map((item) => (
							<ArchRow key={item.id} item={item} sourceKinds={sourceKinds} copy={copy} onRead={() => markRead(item)} />
						))}
					</ul>
				))}
			{load.kind === "ready" && load.more && (
				<button type="button" className="btn arch-more" onClick={loadMore} disabled={busy}>
					{copy.more}
				</button>
			)}
		</div>
	);
}

/** The kind of each source by id, to say where an item came from; empty until the list loads or when it cannot. */
function useSourceKinds(): ReadonlyMap<number, KbArchSourceKindName> {
	const { transport } = useServices();
	const [kinds, setKinds] = useState<ReadonlyMap<number, KbArchSourceKindName>>(() => new Map());
	useEffect(() => {
		let live = true;
		kbArchSourcesClient(transport)
			.list()
			.then(
				(list) => {
					if (!live) return;
					const next = new Map<number, KbArchSourceKindName>();
					for (const source of list.sources) if (source.kind !== null) next.set(source.id, source.kind);
					setKinds(next);
				},
				// Only a nicety: the news reads the same without the kinds of its sources.
				() => undefined,
			);
		return () => {
			live = false;
		};
	}, [transport]);
	return kinds;
}

function ArchRow({ item, sourceKinds, copy, onRead }: { item: KbArchItem; sourceKinds: ReadonlyMap<number, KbArchSourceKindName>; copy: ArchitectureCopy; onRead: () => void }) {
	const kbCopy = useKbCopy();
	const unread = item.readAt === 0;
	const url = articleUrl(item);
	return (
		<li id={archRowId(item.id)} tabIndex={-1} className="mb-card arch-item" data-unread={unread ? "true" : undefined}>
			{item.unreadable ? (
				<p className="mb-muted arch-item-title">{copy.unreadable}</p>
			) : url !== null ? (
				// The original article only, in a new tab that cannot reach back into the app.
				<a className="arch-item-title" href={url} target="_blank" rel="noopener noreferrer" title={copy.openArticle} onClick={onRead} onAuxClick={onRead}>
					{item.title}
				</a>
			) : (
				<p className="arch-item-title" title={copy.noLink}>
					{item.title}
				</p>
			)}
			{!item.unreadable && item.originalTitle !== "" && (
				<p className="mb-muted mb-small arch-item-original" title={copy.originalTitle}>
					{item.originalTitle}
				</p>
			)}
			{/* Strangers' words: one plain text node, never markup. */}
			{!item.unreadable && item.summary !== "" && <p className="arch-item-summary">{item.summary}</p>}
			<p className="mb-muted mb-small arch-item-meta">
				{unread && <span className="mb-chip bad">{copy.unread}</span>}
				{item.kind !== null && <span className="mb-chip acc">{copy.kind[item.kind]}</span>}
				<span className="mb-chip">{copy.sources(item.sourceCount)}</span>
				{itemSourceKinds(item, sourceKinds).map((kind) => (
					<span key={kind} className="mb-chip arch-item-source-kind" data-kind={kind}>
						{copy.panel.kind[kind]}
					</span>
				))}
				{item.socialScore > 0 && (
					<span className="mb-chip arch-item-social" title={copy.socialScoreTitle}>
						{copy.socialScore(item.socialScore)}
					</span>
				)}
				{item.primaryHost !== "" && <span className="arch-item-host">{item.primaryHost}</span>}
				<span>{copy.seen(relativeTime(item.firstSeenAt, nowSeconds(), kbCopy))}</span>
			</p>
			{unread && (
				<div className="arch-item-acts">
					<button type="button" className="btn btn-sm btn-ghost" onClick={onRead}>
						{copy.markRead}
					</button>
				</div>
			)}
		</li>
	);
}
