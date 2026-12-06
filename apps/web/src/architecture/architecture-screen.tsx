// «Kiến trúc» (/architecture, ADR 0042): the architecture news Knowledge
// keeps, read-only apart from marking items read. Tab «Tin» lists the items,
// newest first, filtered by kind and unread, a page at a time, through the one
// module holding the news calls (kb/kb-arch-api.ts); each item says its kind,
// how many sources posted it and of which kinds (Telegram, Reddit…, when the
// source list loads), its community score when it has one, and when it was
// first seen. Its original
// article opens in a new tab and marks it read. Tab «Ghi chú mẫu» says the
// pattern notes come in a later delivery. Sources are managed in Knowledge ›
// Nguồn dữ liệu. Knowledge off for this user (kb_disabled): Chat looks as
// before.
//
// Titles and summaries were written from strangers' posts: plain text only,
// never markup; the only link is the original article's http(s) address.
// Loaded on demand with its styles.
import { useEffect, useId, useState } from "react";
import { KbError } from "../kb/kb-api.ts";
import { ARCH_ITEM_KINDS, ARCH_PAGE_SIZE, kbArchClient, type KbArchFilter, type KbArchItem } from "../kb/kb-arch-api.ts";
import { kbArchSourcesClient, type KbArchSourceKindName } from "../kb/kb-arch-sources-api.ts";
import { noteKbStatus } from "../kb/kb-gate.ts";
import { nowSeconds, relativeTime } from "../kb/kb-model.ts";
import { kbPaths } from "../kb/kb-paths.ts";
import { useKbCopy } from "../kb/use-kb-copy.ts";
import { useServices } from "../messaging/data/services.tsx";
import { Link, navigate, paths } from "../router.tsx";
import { articleUrl, itemSourceKinds, itemsAfterRead, itemsAllRead } from "./architecture-model.ts";
import type { ArchitectureCopy } from "./copy-vi.ts";
import { useArchitectureCopy } from "./use-architecture-copy.ts";
import "../metrics/metrics.css";
import "./architecture.css";

type Tab = "news" | "notes";

type Load =
	| { readonly kind: "loading" }
	| { readonly kind: "error" }
	/** `more`: the last page was full, so older items may follow. */
	| { readonly kind: "ready"; readonly items: readonly KbArchItem[]; readonly more: boolean };

export default function ArchitectureScreen() {
	const copy = useArchitectureCopy();
	const [tab, setTab] = useState<Tab>("news");
	const tabsId = useId();
	return (
		<main className="mb arch">
			<header className="mb-head">
				<h1>{copy.title}</h1>
				<span className="mb-grow" />
				<Link to={kbPaths.sources()} className="btn btn-sm">
					{copy.manageSources}
				</Link>
			</header>
			<div className="tabs arch-tabs" role="tablist" aria-label={copy.tabs.label}>
				{(["news", "notes"] as const).map((t) => (
					<button key={t} type="button" role="tab" id={`${tabsId}-${t}`} aria-controls={`${tabsId}-${t}-panel`} aria-selected={tab === t} onClick={() => setTab(t)}>
						{copy.tabs[t]}
					</button>
				))}
			</div>
			<div className="mb-body" role="tabpanel" id={`${tabsId}-${tab}-panel`} aria-labelledby={`${tabsId}-${tab}`}>
				{tab === "news" ? <News copy={copy} /> : <p className="mb-state">{copy.notesSoon}</p>}
			</div>
		</main>
	);
}

function News({ copy }: { copy: ArchitectureCopy }) {
	const { transport, self, toasts } = useServices();
	const api = kbArchClient(transport);
	const [filter, setFilter] = useState<KbArchFilter>({ kind: null, unreadOnly: false });
	const [load, setLoad] = useState<Load>({ kind: "loading" });
	const [attempt, setAttempt] = useState(0);
	const [busy, setBusy] = useState(false);
	const kindId = useId();
	const sourceKinds = useSourceKinds();

	useEffect(() => {
		let live = true;
		api.list(filter, 0).then(
			(items) => live && setLoad({ kind: "ready", items, more: items.length >= ARCH_PAGE_SIZE }),
			(err: unknown) => {
				if (err instanceof KbError && err.kind === "disabled") {
					// Knowledge is not served to this user: the entry goes, and so does the page.
					noteKbStatus(transport, self.id, null);
					if (live) navigate(paths.home, { replace: true });
					return;
				}
				if (live) setLoad({ kind: "error" });
			},
		);
		return () => {
			live = false;
		};
	}, [api, transport, self.id, filter, attempt]);

	const items = load.kind === "ready" ? load.items : [];
	const fail = () => toasts.show(copy.actionFailed);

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

	const filtered = filter.kind !== null || filter.unreadOnly;
	return (
		<div className="mb-page arch-page">
			<p className="mb-muted arch-lede">{copy.lede}</p>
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
				<span className="mb-grow" />
				<button type="button" className="btn btn-sm" onClick={markAll} aria-busy={busy} disabled={busy || items.every((i) => i.readAt !== 0)}>
					{copy.markAll}
				</button>
			</div>
			{load.kind === "loading" && (
				<p className="mb-state" role="status">
					{copy.loading}
				</p>
			)}
			{load.kind === "error" && (
				<div className="mb-state" role="alert">
					<p>{copy.loadFailed}</p>
					<button
						type="button"
						className="btn"
						onClick={() => {
							setLoad({ kind: "loading" });
							setAttempt((n) => n + 1);
						}}
					>
						{copy.retry}
					</button>
				</div>
			)}
			{load.kind === "ready" &&
				(items.length === 0 ? (
					<p className="mb-state">{filtered ? copy.emptyFiltered : copy.empty}</p>
				) : (
					<ul className="arch-items" aria-label={copy.tabs.news}>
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
		<li className="mb-card arch-item" data-unread={unread ? "true" : undefined}>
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
