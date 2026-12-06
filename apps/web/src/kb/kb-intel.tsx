// «Tin tình báo» (/kb/intel, where the hot news push opens) and the hot news
// banner at the top of Knowledge. The page lists the security news the
// user's machine kept, hot first, filtered by band, kind and unread; each
// item says how sure it is (trust), how many groups mentioned it, its CVEs and
// when it was seen. The text was written by strangers: it is drawn as plain
// text only (never a link, never markup), under a standing notice that it is
// data, not instructions. Items are marked read, all at once, or deleted
// after asking. The banner says how many hot items wait unread; closing it
// marks them read.
import { useEffect, useId, useState } from "react";
import { useServices } from "../messaging/data/services.tsx";
import { Link, useSearch } from "../router.tsx";
import { KbError, kbErrorKind } from "./kb-api.ts";
import { ConfirmDialog } from "./kb-dialogs.tsx";
import { errorText } from "./kb-errors.ts";
import { kbIntelClient, type KbIntelBandName, type KbIntelCategoryName, type KbIntelFilter, type KbIntelItem } from "./kb-intel-api.ts";
import { nowSeconds, relativeTime } from "./kb-model.ts";
import { PageHead } from "./kb-page-head.tsx";
import { kbPaths } from "./kb-paths.ts";
import { ErrorState, LoadingState } from "./kb-states.tsx";
import type { KbCopy } from "./copy-vi.ts";
import { useKbCopy } from "./use-kb-copy.ts";

type Load = { readonly kind: "loading" } | { readonly kind: "error"; readonly error: KbError } | { readonly kind: "ready"; readonly items: readonly KbIntelItem[] };

const BANDS: readonly KbIntelBandName[] = ["hot", "digest", "low"];
const CATEGORIES: readonly KbIntelCategoryName[] = ["own", "trend"];

export function IntelPage() {
	const copy = useKbCopy();
	const t = copy.intel;
	const { transport, toasts } = useServices();
	const api = kbIntelClient(transport);
	const [filter, setFilter] = useState<KbIntelFilter>({ band: null, category: null, unreadOnly: false });
	const [load, setLoad] = useState<Load>({ kind: "loading" });
	const [attempt, setAttempt] = useState(0);
	const [removing, setRemoving] = useState<KbIntelItem | null>(null);
	const [busy, setBusy] = useState(false);
	const bandId = useId();
	const categoryId = useId();

	useEffect(() => {
		let live = true;
		api.list(filter).then(
			(items) => live && setLoad({ kind: "ready", items }),
			(err: unknown) => live && setLoad({ kind: "error", error: err instanceof KbError ? err : new KbError("other") }),
		);
		return () => {
			live = false;
		};
	}, [api, filter, attempt]);
	// ?item=<id> (from the «Tình báo» dashboard): once the list is in, bring that piece of news into view and mark it.
	const wanted = new URLSearchParams(useSearch()).get("item") ?? "";
	useEffect(() => {
		if (wanted === "" || load.kind !== "ready") return;
		const row = document.getElementById(intelRowId(wanted));
		if (!row) return;
		row.scrollIntoView?.({ block: "center" });
		row.focus({ preventScroll: true });
		row.dataset.wanted = "true";
		const done = window.setTimeout(() => delete row.dataset.wanted, 2400);
		return () => window.clearTimeout(done);
	}, [wanted, load]);
	const reload = () => setAttempt((n) => n + 1);
	const fail = (err: unknown) => toasts.show(errorText(kbErrorKind(err), copy));

	const markRead = (item: KbIntelItem) => {
		api.markRead(item.id).then(() => {
			const at = nowSeconds();
			setLoad((now) =>
				now.kind === "ready" ? { kind: "ready", items: now.items.flatMap((i) => (i.id !== item.id ? [i] : filter.unreadOnly ? [] : [{ ...i, readAt: at }])) } : now,
			);
		}, fail);
	};

	const markAll = () => {
		setBusy(true);
		api.markAllRead(null).then(
			(marked) => {
				setBusy(false);
				toasts.show(t.markedAll(marked));
				reload();
			},
			(err: unknown) => {
				setBusy(false);
				fail(err);
			},
		);
	};

	const remove = async () => {
		const item = removing;
		if (item === null) return;
		try {
			await api.remove(item.id);
		} catch (err) {
			// Gone already: the list drops it all the same.
			if (kbErrorKind(err) !== "not_found") {
				fail(err);
				throw err;
			}
		}
		setLoad((now) => (now.kind === "ready" ? { kind: "ready", items: now.items.filter((i) => i.id !== item.id) } : now));
		toasts.show(t.removed);
	};

	const items = load.kind === "ready" ? load.items : [];
	const filtered = filter.band !== null || filter.category !== null || filter.unreadOnly;
	return (
		<div className="kb-page kb-intel">
			<PageHead
				title={t.title}
				lede={t.lede}
				actions={
					<button type="button" className="btn" onClick={markAll} aria-busy={busy} disabled={busy || items.every((i) => i.readAt !== 0)}>
						{t.markAll}
					</button>
				}
			/>
			<p className="kb-intel-stranger" role="note">
				{t.stranger}
			</p>
			<div className="kb-intel-filters" role="group" aria-label={t.filters.label}>
				<label htmlFor={bandId}>{t.filters.band}</label>
				<select id={bandId} className="input" value={filter.band ?? ""} onChange={(event) => setFilter({ ...filter, band: BANDS.find((b) => b === event.target.value) ?? null })}>
					<option value="">{t.filters.all}</option>
					{BANDS.map((b) => (
						<option key={b} value={b}>
							{t.band[b]}
						</option>
					))}
				</select>
				<label htmlFor={categoryId}>{t.filters.category}</label>
				<select
					id={categoryId}
					className="input"
					value={filter.category ?? ""}
					onChange={(event) => setFilter({ ...filter, category: CATEGORIES.find((c) => c === event.target.value) ?? null })}
				>
					<option value="">{t.filters.all}</option>
					{CATEGORIES.map((c) => (
						<option key={c} value={c}>
							{t.category[c]}
						</option>
					))}
				</select>
				<label className="kb-intel-unread">
					<input type="checkbox" checked={filter.unreadOnly} onChange={(event) => setFilter({ ...filter, unreadOnly: event.target.checked })} />
					{t.filters.unread}
				</label>
			</div>
			{load.kind === "loading" && <LoadingState onRetry={reload} />}
			{load.kind === "error" && <ErrorState error={load.error} onRetry={reload} />}
			{load.kind === "ready" &&
				(items.length === 0 ? (
					<p className="muted">{filtered ? t.emptyFiltered : t.empty}</p>
				) : (
					<ul className="kb-intel-list" aria-label={t.title}>
						{items.map((item) => (
							<IntelRow key={item.id} item={item} copy={copy} onRead={() => markRead(item)} onRemove={() => setRemoving(item)} />
						))}
					</ul>
				))}
			{removing !== null && (
				<ConfirmDialog title={t.removeTitle} body={t.removeBody} confirm={t.remove} cancel={copy.common.cancel} onConfirm={remove} onClose={() => setRemoving(null)} />
			)}
		</div>
	);
}

/** The element id of one piece of news in the list, for ?item=<id>. */
export const intelRowId = (id: number | string): string => `kb-intel-${id}`;

function IntelRow({ item, copy, onRead, onRemove }: { item: KbIntelItem; copy: KbCopy; onRead: () => void; onRemove: () => void }) {
	const t = copy.intel;
	const now = nowSeconds();
	const unread = item.readAt === 0;
	return (
		<li id={intelRowId(item.id)} tabIndex={-1} className="kb-intel-item" data-band={item.band ?? "digest"} data-unread={unread ? "true" : undefined}>
			<div className="kb-intel-tags">
				{item.band !== null && <span className="kb-tag kb-intel-band">{t.band[item.band]}</span>}
				{item.category !== null && <span className="kb-tag">{t.category[item.category]}</span>}
				{item.trust !== null && (
					<span className="kb-tag kb-intel-trust" data-trust={item.trust}>
						{t.trust[item.trust]}
					</span>
				)}
				{unread && <span className="kb-tag kb-intel-new">{t.unread}</span>}
			</div>
			{/* Strangers' text: one plain text node, never a link or markup. */}
			{item.unreadable ? <p className="muted kb-intel-text">{t.unreadable}</p> : <p className="kb-intel-text">{item.text}</p>}
			{item.cves.length > 0 && (
				<ul className="kb-intel-cves" aria-label="CVE">
					{item.cves.map((cve) => (
						<li key={cve} className="kb-tag">
							{cve}
						</li>
					))}
				</ul>
			)}
			<p className="muted kb-intel-meta">
				{t.groups(item.chatCount)}
				{" · "}
				{t.seen(relativeTime(item.firstSeenAt, now, copy), relativeTime(item.lastSeenAt, now, copy))}
				{item.linkHosts.length > 0 && ` · ${t.hosts(item.linkHosts.join(", "))}`}
			</p>
			<div className="kb-intel-acts">
				{unread && (
					<button type="button" className="btn btn-sm" onClick={onRead}>
						{t.markRead}
					</button>
				)}
				<button type="button" className="btn btn-sm" onClick={onRemove}>
					{t.remove}
				</button>
			</div>
		</li>
	);
}

/**
 * The hot news banner at the top of Knowledge's pages (not on the news page itself): asked again whenever the page
 * changes. Closing it marks every hot item read; a failure keeps it.
 */
export function IntelBanner({ page }: { page: string }) {
	const copy = useKbCopy();
	const t = copy.intel;
	const { transport, toasts } = useServices();
	const api = kbIntelClient(transport);
	const [count, setCount] = useState(0);
	const [busy, setBusy] = useState(false);
	useEffect(() => {
		let live = true;
		// The banner is a hint: a failure (offline, an older server) shows nothing.
		api.unreadHot().then(
			(n) => live && setCount(n),
			() => live && setCount(0),
		);
		return () => {
			live = false;
		};
	}, [api, page]);
	if (count === 0 || page === "intel") return null;
	const close = () => {
		setBusy(true);
		api.markAllRead("hot").then(
			() => {
				setBusy(false);
				setCount(0);
			},
			(err: unknown) => {
				setBusy(false);
				toasts.show(errorText(kbErrorKind(err), copy));
			},
		);
	};
	return (
		<section className="kb-intel-banner" aria-label={t.title}>
			<b role="status">{t.banner(count)}</b>
			<Link to={kbPaths.intel()} className="btn btn-sm">
				{t.bannerOpen}
			</Link>
			<button type="button" className="icon-btn" aria-label={t.bannerClose} title={t.bannerClose} onClick={close} disabled={busy}>
				×
			</button>
		</section>
	);
}
