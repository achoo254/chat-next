// «Tình báo» (/intel, ADR 0040): a read-only dashboard of the security news
// Knowledge keeps. It lists every item once (at most 500, 30 days) through
// the one module holding the news calls (kb/kb-intel-api.ts) and sums them
// on the client (intel-dashboard-model.ts): the key figures, the news per
// day, the most mentioned CVEs, entities and source domains, and the hot and
// latest items. Reading, marking and deleting stay in Knowledge › Tin tình
// báo, which every item opens; sources are managed in Knowledge › Nguồn dữ
// liệu. Knowledge off for this user (kb_disabled): Chat looks as before.
//
// Strangers wrote the items: their text, entities and hosts are plain text
// only, never a link or markup. Loaded on demand with its styles.
import { useEffect, useState } from "react";
import { KbError } from "../kb/kb-api.ts";
import { noteKbStatus } from "../kb/kb-gate.ts";
import { kbIntelClient, type KbIntelItem } from "../kb/kb-intel-api.ts";
import { kbPaths } from "../kb/kb-paths.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { StackedDayChart } from "../metrics/stacked-day-chart.tsx";
import { useServices } from "../messaging/data/services.tsx";
import { Link, navigate, paths } from "../router.tsx";
import type { IntelCopy } from "./copy-vi.ts";
import { intelDashboard, type IntelRank } from "./intel-dashboard-model.ts";
import { useIntelCopy } from "./use-intel-copy.ts";
import "../metrics/metrics.css";
import "./intel.css";

type Load =
	| { readonly kind: "loading" }
	| { readonly kind: "error" }
	/** `now`: Unix seconds the list arrived at; the chart ends on its day. */
	| { readonly kind: "ready"; readonly items: readonly KbIntelItem[]; readonly now: number };

const EVERY_ITEM = { band: null, category: null, unreadOnly: false } as const;

export default function IntelScreen() {
	const copy = useIntelCopy();
	const { transport, self } = useServices();
	const [load, setLoad] = useState<Load>({ kind: "loading" });
	const [attempt, setAttempt] = useState(0);

	useEffect(() => {
		let live = true;
		kbIntelClient(transport)
			.list(EVERY_ITEM)
			.then(
				(items) => live && setLoad({ kind: "ready", items, now: Math.floor(Date.now() / 1000) }),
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
		<main className="mb intel">
			<header className="mb-head">
				<h1>{copy.title}</h1>
				<span className="mb-grow" />
				<Link to={kbPaths.sources()} className="btn btn-sm">
					{copy.manageSources}
				</Link>
				<Link to={kbPaths.intel()} className="btn btn-sm">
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
				{load.kind === "ready" && (load.items.length === 0 ? <p className="mb-state">{copy.empty}</p> : <Dashboard items={load.items} now={load.now} copy={copy} />)}
			</div>
		</main>
	);
}

function Dashboard({ items, now, copy }: { items: readonly KbIntelItem[]; now: number; copy: IntelCopy }) {
	const { locale } = useI18n();
	const d = intelDashboard(items, now);
	const number = (n: number) => n.toLocaleString(locale);
	const k = d.kpis;
	return (
		<div className="mb-page">
			<p className="mb-muted intel-lede">{copy.lede}</p>
			<section className="mb-tiles" aria-label={copy.kpis.label}>
				<Tile label={copy.kpis.unreadHot} value={number(k.unreadHot)} hot={k.unreadHot > 0} />
				<Tile label={copy.kpis.total} value={number(k.total)} />
				<Tile label={copy.kpis.own} value={number(k.own)} note={copy.kpis.ownVsTrend(k.own, k.trend)} />
				<Tile label={copy.kpis.sourced} value={number(k.sourced)} note={copy.kpis.sourcedVsUnverified(k.sourced, k.unverified)} />
				<Tile label={copy.kpis.groups} value={number(k.averageGroups)} note={copy.kpis.mostGroups(k.mostGroups)} />
			</section>
			<section className="mb-card" aria-labelledby="intel-chart-title">
				<h3 id="intel-chart-title">{copy.chart.title}</h3>
				<StackedDayChart
					days={d.days.map((day) => ({ label: day.label, values: [day.own, day.trend] }))}
					series={[copy.kpis.own, copy.kpis.trend]}
					label={copy.chart.label}
					barLabel={(day, [own = 0, trend = 0]) => copy.chart.bar(day, own, trend)}
				/>
			</section>
			<div className="intel-ranks">
				<Ranking id="intel-cves" title={copy.ranks.cves} ranks={d.topCves} copy={copy} />
				<Ranking id="intel-entities" title={copy.ranks.entities} ranks={d.topEntities} copy={copy} />
				<Ranking id="intel-hosts" title={copy.ranks.hosts} ranks={d.topHosts} copy={copy} />
			</div>
			<p className="intel-stranger" role="note">
				{copy.stranger}
			</p>
			<div className="mb-row2 intel-lists">
				<ItemList id="intel-hot" title={copy.lists.hot} items={d.hot} copy={copy} />
				<ItemList id="intel-latest" title={copy.lists.latest} items={d.latest} copy={copy} />
			</div>
		</div>
	);
}

function Tile({ label, value, note, hot = false }: { label: string; value: string; note?: string; hot?: boolean }) {
	return (
		<div className="mb-card mb-tile">
			<div className="mb-tile-label">{label}</div>
			<div className={hot ? "mb-tile-value bad" : "mb-tile-value"}>{value}</div>
			{note !== undefined && <div className="mb-muted">{note}</div>}
		</div>
	);
}

function Ranking({ id, title, ranks, copy }: { id: string; title: string; ranks: readonly IntelRank[]; copy: IntelCopy }) {
	return (
		<section className="mb-card" aria-labelledby={id}>
			<h3 id={id}>{title}</h3>
			{ranks.length === 0 ? (
				<p className="mb-muted">{copy.ranks.none}</p>
			) : (
				<ol className="intel-rank">
					{ranks.map((rank) => (
						<li key={rank.label}>
							{/* Strangers' text: plain, never a link. */}
							<span className="intel-rank-label">{rank.label}</span>
							<span className="mb-muted intel-rank-count">{copy.ranks.count(rank.count)}</span>
						</li>
					))}
				</ol>
			)}
		</section>
	);
}

function ItemList({ id, title, items, copy }: { id: string; title: string; items: readonly KbIntelItem[]; copy: IntelCopy }) {
	return (
		<section className="mb-card" aria-labelledby={id}>
			<h3 id={id}>{title}</h3>
			{items.length === 0 ? (
				<p className="mb-muted">{copy.lists.none}</p>
			) : (
				<ul className="intel-items">
					{items.map((item) => (
						<li key={item.id}>
							{/* A button, not a link: the text inside was written by strangers. */}
							<button type="button" className="intel-item" title={copy.lists.open} onClick={() => navigate(kbPaths.intel(item.id))}>
								<span className="intel-item-text">{item.text}</span>
								<span className="mb-muted mb-small">
									{item.readAt === 0 && <span className="mb-chip bad">{copy.lists.unread}</span>}
									{item.category !== null && <span className="mb-chip">{copy.category[item.category]}</span>}
									{item.trust !== null && <span className="mb-chip">{copy.trust[item.trust]}</span>}
									<span className="mb-chip">{copy.lists.groups(item.chatCount)}</span>
								</span>
							</button>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}
