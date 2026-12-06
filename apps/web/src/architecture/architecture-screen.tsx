// «Kiến trúc» (/architecture, ADR 0040, 0042): a read-only dashboard of the
// architecture news Knowledge keeps, as «Tình báo» is for the security news.
// It reads every item kept (the chart alone keeps to 30 days), a page at a time
// through the one module holding the news calls (kb/kb-arch-api.ts), and the
// source list (kb/kb-arch-sources-api.ts), and sums them on the client
// (architecture-dashboard-model.ts): the key figures, the news per day by
// kind, the most cited article sites and the sources that brought the most,
// the items several sources posted and the latest ones. Beside them, the
// weekly digest and the pattern notes the reader machine's AI writes into
// Knowledge › Kiến trúc: their titles open those notes. Reading and marking
// stay in Knowledge › Tin kiến trúc, which every item opens; sources are
// managed in Knowledge › Nguồn dữ liệu. Knowledge off for this user
// (kb_disabled): Chat looks as before.
//
// Titles were written from strangers' posts: plain text only, never a link or
// markup. Loaded on demand with its styles.
import { useEffect, useState } from "react";
import { KbError } from "../kb/kb-api.ts";
import { ARCH_ITEM_KINDS, ARCH_PAGE_SIZE, kbArchClient, type KbArchApi, type KbArchItem, type KbArchNotes } from "../kb/kb-arch-api.ts";
import { kbArchSourcesClient, type KbArchSource } from "../kb/kb-arch-sources-api.ts";
import { noteKbStatus } from "../kb/kb-gate.ts";
import { kbPaths } from "../kb/kb-paths.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { useServices } from "../messaging/data/services.tsx";
import { StackedDayChart } from "../metrics/stacked-day-chart.tsx";
import { Link, navigate, paths } from "../router.tsx";
import { archDashboard, shownArchNotes, type ArchRank } from "./architecture-dashboard-model.ts";
import type { ArchitectureCopy } from "./copy-vi.ts";
import { useArchitectureCopy } from "./use-architecture-copy.ts";
import "../metrics/metrics.css";
import "../intel/intel.css";
import "./architecture.css";

/** Pages read at most for one look (the server keeps its own bound on items). */
const MAX_PAGES = 10;

type Load =
	| { readonly kind: "loading" }
	| { readonly kind: "error" }
	/** `now`: Unix seconds the list arrived at; the chart ends on its day. `notes` null: they could not be loaded. */
	| { readonly kind: "ready"; readonly items: readonly KbArchItem[]; readonly sources: readonly KbArchSource[]; readonly notes: KbArchNotes | null; readonly now: number };

/** Every item kept, newest first, until a page is not full or MAX_PAGES were read. */
async function keptItems(api: KbArchApi): Promise<KbArchItem[]> {
	const out: KbArchItem[] = [];
	let before = 0;
	for (let page = 0; page < MAX_PAGES; page++) {
		const items = await api.list({ kind: null, unreadOnly: false }, before);
		out.push(...items);
		const last = items.at(-1);
		if (items.length < ARCH_PAGE_SIZE || last === undefined) break;
		before = last.id;
	}
	return out;
}

export default function ArchitectureScreen() {
	const copy = useArchitectureCopy();
	const { transport, self } = useServices();
	const [load, setLoad] = useState<Load>({ kind: "loading" });
	const [attempt, setAttempt] = useState(0);

	useEffect(() => {
		let live = true;
		const now = Math.floor(Date.now() / 1000);
		// The figures of the sources are only a part: the news shows without them.
		const sources = kbArchSourcesClient(transport)
			.list()
			.then(
				(list) => list.sources,
				() => [],
			);
		// The digest and notes too: the news shows without them.
		const notes = kbArchClient(transport)
			.notes()
			.then(
				(n): KbArchNotes | null => n,
				() => null,
			);
		Promise.all([keptItems(kbArchClient(transport)), sources, notes]).then(
			([items, list, written]) => live && setLoad({ kind: "ready", items, sources: list, notes: written, now }),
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
	}, [transport, self.id, attempt]);

	return (
		<main className="mb arch">
			<header className="mb-head">
				<h1>{copy.title}</h1>
				<span className="mb-grow" />
				<Link to={kbPaths.sources()} className="btn btn-sm">
					{copy.manageSources}
				</Link>
				<Link to={kbPaths.architecture()} className="btn btn-sm">
					{copy.viewAll}
				</Link>
			</header>
			<div className="mb-body">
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
					(load.items.length === 0 ? (
						<p className="mb-state">{copy.empty}</p>
					) : (
						<Dashboard items={load.items} sources={load.sources} notes={load.notes} now={load.now} copy={copy} />
					))}
			</div>
		</main>
	);
}

function Dashboard({
	items,
	sources,
	notes,
	now,
	copy,
}: {
	items: readonly KbArchItem[];
	sources: readonly KbArchSource[];
	notes: KbArchNotes | null;
	now: number;
	copy: ArchitectureCopy;
}) {
	const { locale } = useI18n();
	const d = archDashboard(items, sources, now);
	const number = (n: number) => n.toLocaleString(locale);
	const k = d.kpis;
	const c = copy.dash;
	return (
		<div className="mb-page">
			<p className="mb-muted arch-lede">{c.lede}</p>
			<section className="mb-tiles" aria-label={c.kpis.label}>
				<Tile label={c.kpis.total} value={number(k.total)} />
				<Tile label={c.kpis.unread} value={number(k.unread)} note={c.kpis.unreadNote(k.unread)} />
				<Tile label={c.kpis.multiSource} value={number(k.multiSource)} note={c.kpis.multiSourceNote(k.multiSource, k.total)} />
				<Tile label={c.kpis.withArticle} value={number(k.withArticle)} note={c.kpis.withArticleNote(k.withArticle, k.total)} />
				<Tile label={c.kpis.following} value={number(k.following)} note={c.kpis.followingNote(k.onTrial, k.candidates)} />
			</section>
			<WrittenNotes notes={notes} copy={copy} />
			<section className="mb-card" aria-labelledby="arch-chart-title">
				<h3 id="arch-chart-title">{c.chart.title}</h3>
				<StackedDayChart
					days={d.days.map((day) => ({ label: day.label, values: day.kinds }))}
					series={ARCH_ITEM_KINDS.map((kind) => copy.kind[kind])}
					label={c.chart.label}
					barLabel={c.chart.bar}
				/>
			</section>
			<div className="arch-ranks">
				<Ranking id="arch-hosts" title={c.ranks.hosts} ranks={d.topHosts} copy={copy} />
				<Ranking id="arch-sources" title={c.ranks.sources} ranks={d.topSources} copy={copy} />
			</div>
			<p className="arch-stranger" role="note">
				{copy.stranger}
			</p>
			<div className="mb-row2 arch-lists">
				<ItemList id="arch-multi" title={c.lists.multi} items={d.multi} copy={copy} />
				<ItemList id="arch-latest" title={c.lists.latest} items={d.latest} copy={copy} />
			</div>
		</div>
	);
}

/** The weekly digest and the pattern notes, each opening its Knowledge note; their text is plain. */
function WrittenNotes({ notes, copy }: { notes: KbArchNotes | null; copy: ArchitectureCopy }) {
	const { locale } = useI18n();
	const c = copy.dash.notes;
	const day = (unix: number) => new Date(unix * 1000).toLocaleDateString(locale);
	if (notes === null) {
		return (
			<p className="mb-muted" role="status">
				{c.loadFailed}
			</p>
		);
	}
	const digest = notes.digest;
	const { shown, more } = shownArchNotes(notes.notes);
	return (
		<div className="mb-row2 arch-notes">
			<section className="mb-card arch-digest" aria-labelledby="arch-digest-title">
				<h3 id="arch-digest-title">{c.digest}</h3>
				{digest === null ? (
					<p className="mb-muted">{c.digestNone}</p>
				) : (
					<>
						<p className="arch-digest-title">{digest.title}</p>
						<p className="mb-muted mb-small">{c.digestMeta(digest.week, day(digest.updatedAt))}</p>
						{digest.excerpt !== "" && <p className="arch-digest-excerpt">{digest.excerpt}</p>}
						<p className="mb-muted mb-small arch-unverified">{c.unverified}</p>
						<Link to={kbPaths.doc(digest.documentId)} className="btn btn-sm arch-digest-open">
							{c.openDigest}
						</Link>
					</>
				)}
			</section>
			<section className="mb-card" aria-labelledby="arch-patterns-title">
				<h3 id="arch-patterns-title">{c.patterns}</h3>
				{shown.length === 0 ? (
					<p className="mb-muted">{c.patternsNone}</p>
				) : (
					<>
						<ul className="arch-patterns">
							{shown.map((note) => (
								<li key={note.documentId}>
									<Link to={kbPaths.doc(note.documentId)} className="arch-pattern-link">
										{note.title}
									</Link>
									<span className="mb-muted mb-small">{c.updated(day(note.updatedAt))}</span>
								</li>
							))}
						</ul>
						{more > 0 && <p className="mb-muted mb-small">{c.patternsMore(more)}</p>}
						<p className="mb-muted mb-small arch-unverified">{c.unverified}</p>
					</>
				)}
			</section>
		</div>
	);
}

function Tile({ label, value, note }: { label: string; value: string; note?: string }) {
	return (
		<div className="mb-card mb-tile">
			<div className="mb-tile-label">{label}</div>
			<div className="mb-tile-value">{value}</div>
			{note !== undefined && <div className="mb-muted">{note}</div>}
		</div>
	);
}

function Ranking({ id, title, ranks, copy }: { id: string; title: string; ranks: readonly ArchRank[]; copy: ArchitectureCopy }) {
	return (
		<section className="mb-card" aria-labelledby={id}>
			<h3 id={id}>{title}</h3>
			{ranks.length === 0 ? (
				<p className="mb-muted">{copy.dash.ranks.none}</p>
			) : (
				<ol className="intel-rank">
					{ranks.map((rank) => (
						<li key={rank.label}>
							{/* Strangers' text: plain, never a link. */}
							<span className="intel-rank-label">{rank.label}</span>
							<span className="mb-muted intel-rank-count">{copy.dash.ranks.count(rank.count)}</span>
						</li>
					))}
				</ol>
			)}
		</section>
	);
}

function ItemList({ id, title, items, copy }: { id: string; title: string; items: readonly KbArchItem[]; copy: ArchitectureCopy }) {
	return (
		<section className="mb-card" aria-labelledby={id}>
			<h3 id={id}>{title}</h3>
			{items.length === 0 ? (
				<p className="mb-muted">{copy.dash.lists.none}</p>
			) : (
				<ul className="intel-items">
					{items.map((item) => (
						<li key={item.id}>
							{/* A button, not a link: the title was written from strangers' posts. */}
							<button type="button" className="intel-item" title={copy.dash.lists.open} onClick={() => navigate(kbPaths.architecture(item.id))}>
								<span className="intel-item-text">{item.title}</span>
								{item.originalTitle !== "" && <span className="mb-muted mb-small arch-item-original">{item.originalTitle}</span>}
								<span className="mb-muted mb-small">
									{item.readAt === 0 && <span className="mb-chip bad">{copy.unread}</span>}
									{item.kind !== null && <span className="mb-chip">{copy.kind[item.kind]}</span>}
									<span className="mb-chip">{copy.sources(item.sourceCount)}</span>
									{item.primaryHost !== "" && <span>{item.primaryHost}</span>}
								</span>
							</button>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}
