// Metric boards (ADR 0036): the user's boards of figures read from their
// chats with fixed templates. The head picks the board and the period; the
// tabs (a bottom bar on phones) are Tổng quan, Số liệu, Phân tích, Chỉ số and
// Cài đặt. Sources are managed in Knowledge › Nguồn dữ liệu (ADR 0040): the
// tab bar links there, and the old address of the sources tab goes there.
// Loaded on demand with its styles; nothing of it ships with the chats.
import { useEffect, useId, useState, type ReactNode } from "react";
import { useI18n } from "../i18n/i18n.tsx";
import { useServices } from "../messaging/data/services.tsx";
import { Modal, DialogHead } from "../messaging/ui/parts.tsx";
import { kbPaths } from "../kb/kb-paths.ts";
import { Link, navigate, paths } from "../router.tsx";
import type { Board, ViewPeriod } from "./metrics-api.ts";
import { metricsClient } from "./metrics-client.ts";
import { BoardContext, errorText, useLoad, type BoardContextValue, type Period } from "./metrics-data.ts";
import { noteMetricsStatus, refreshSourceChats } from "./metrics-gate.ts";
import { onMetricsChanged, requestAddSource } from "./metrics-host.tsx";
import { formatDay, opId, parseDay, periodLabel, shiftPeriod, todayInSaigon } from "./metrics-model.ts";
import { metricsPaths, parseMetricsView, type MetricsTab, type MetricsView } from "./metrics-paths.ts";
import { AnalysesTab } from "./metrics-analyses.tsx";
import { CatalogTab } from "./metrics-catalog.tsx";
import { OverviewTab } from "./metrics-overview.tsx";
import { PointsTab } from "./metrics-points.tsx";
import { SettingsTab } from "./metrics-settings.tsx";
import { useMetricsCopy } from "./use-metrics-copy.ts";
import "./metrics.css";

const LAST_BOARD = "metrics:board:";

function lastBoard(userId: number): number {
	try {
		return Number(window.localStorage.getItem(LAST_BOARD + String(userId)) ?? 0) || 0;
	} catch {
		return 0;
	}
}

function rememberBoard(userId: number, boardId: number): void {
	try {
		window.localStorage.setItem(LAST_BOARD + String(userId), String(boardId));
	} catch {
		// Private mode: /metrics opens the first board instead.
	}
}

/** The pages of /metrics; a path that names none goes back to /metrics. */
export default function MetricsScreen({ rest }: { rest: readonly string[] }) {
	const view = parseMetricsView(rest);
	useEffect(() => {
		if (view === null) navigate(paths.metrics(), { replace: true });
	}, [view]);
	useEffect(() => {
		// Sources moved to Knowledge: an old link to the tab opens them there.
		if (view?.tab === "sources") navigate(kbPaths.sources(), { replace: true });
	}, [view]);
	return view === null || view.tab === "sources" ? null : <MetricsPages view={view} />;
}

function MetricsPages({ view }: { view: MetricsView }) {
	const copy = useMetricsCopy();
	const { transport, self } = useServices();
	const api = metricsClient(transport);
	const [status] = useLoad("status", async () => {
		const enabled = await api.status();
		noteMetricsStatus(transport, self.id, enabled);
		return enabled;
	});
	const [boards, reloadBoards] = useLoad("boards", () => api.boards());
	useEffect(() => {
		if (status.kind === "ready" && !status.data) navigate(paths.home, { replace: true });
	}, [status]);
	useEffect(() => {
		if (boards.kind !== "ready" || boards.data.length === 0) return;
		const known = (id: number) => boards.data.some((b) => b.id === id);
		if (view.boardId !== 0 && known(view.boardId)) {
			rememberBoard(self.id, view.boardId);
			return;
		}
		const remembered = lastBoard(self.id);
		const first = boards.data[0];
		const pick = known(remembered) ? remembered : (first?.id ?? 0);
		if (pick !== 0) navigate(metricsPaths.board(pick, view.tab), { replace: true });
	}, [boards, view.boardId, view.tab, self.id]);

	if (status.kind === "error" || boards.kind === "error") {
		const retry = () => {
			reloadBoards();
		};
		return (
			<main className="mb">
				<div className="mb-state" role="alert">
					<p>{copy.loadFailed}</p>
					<button type="button" className="btn" onClick={retry}>
						{copy.retry}
					</button>
				</div>
			</main>
		);
	}
	if (status.kind === "loading" || boards.kind === "loading") {
		return (
			<main className="mb">
				<p className="mb-state" role="status">
					{copy.loading}
				</p>
			</main>
		);
	}
	const board = boards.data.find((b) => b.id === view.boardId);
	if (board === undefined) {
		return boards.data.length === 0 ? (
			<main className="mb">
				<EmptyBoards
					onCreated={(created) => {
						reloadBoards();
						navigate(metricsPaths.board(created.id));
					}}
				/>
			</main>
		) : null;
	}
	return <BoardPages board={board} boards={boards.data} tab={view.tab} reloadBoards={reloadBoards} />;
}

function EmptyBoards({ onCreated }: { onCreated: (board: Board) => void }) {
	const copy = useMetricsCopy();
	const [open, setOpen] = useState(false);
	return (
		<div className="mb-state">
			<h1>{copy.board.emptyTitle}</h1>
			<p className="mb-muted">{copy.board.emptyBody}</p>
			<button type="button" className="btn btn-primary" onClick={() => setOpen(true)}>
				{copy.board.createAction}
			</button>
			{open && (
				<CreateBoardDialog
					onClose={() => setOpen(false)}
					onCreated={(b) => {
						setOpen(false);
						onCreated(b);
					}}
				/>
			)}
		</div>
	);
}

export function CreateBoardDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (board: Board) => void }) {
	const copy = useMetricsCopy();
	const { transport, toasts } = useServices();
	const id = useId();
	const [name, setName] = useState("");
	const [busy, setBusy] = useState(false);
	const [op] = useState(opId);
	const submit = () => {
		if (name.trim() === "" || busy) return;
		setBusy(true);
		metricsClient(transport)
			.createBoard(name.trim(), op)
			.then(onCreated, (err: unknown) => {
				setBusy(false);
				toasts.show(errorText(copy, err));
			});
	};
	return (
		<Modal labelledBy={id} onClose={onClose} className="narrow">
			<form
				onSubmit={(event) => {
					event.preventDefault();
					submit();
				}}
			>
				<DialogHead id={id} title={copy.board.createTitle} onClose={onClose} />
				<div className="dlg-body stack">
					<label className="mb-field">
						<span>{copy.board.name}</span>
						<input value={name} maxLength={80} placeholder={copy.board.namePlaceholder} onChange={(e) => setName(e.target.value)} />
					</label>
				</div>
				<div className="dlg-foot">
					<button type="button" className="btn" onClick={onClose}>
						{copy.cancel}
					</button>
					<button type="submit" className="btn btn-primary" disabled={name.trim() === ""} aria-busy={busy}>
						{copy.board.createAction}
					</button>
				</div>
			</form>
		</Modal>
	);
}

const VIEWS: readonly ViewPeriod[] = ["day", "week", "month", "quarter"];

const PERIOD_KEY = "metrics:period";

function initialPeriod(): Period {
	const today = formatDay(todayInSaigon(new Date()));
	try {
		const saved = window.sessionStorage.getItem(PERIOD_KEY);
		if (saved !== null) {
			const [view, date] = saved.split("|");
			const v = VIEWS.find((x) => x === view);
			if (v !== undefined && date !== undefined && parseDay(date) !== null) return { view: v, date };
		}
	} catch {
		// No session storage: start at this month.
	}
	return { view: "month", date: today };
}

const TAB_ORDER: readonly MetricsTab[] = ["overview", "points", "analyses", "metrics", "settings"];

function BoardPages({ board, boards, tab, reloadBoards }: { board: Board; boards: readonly Board[]; tab: MetricsTab; reloadBoards: () => void }) {
	const copy = useMetricsCopy();
	const { locale } = useI18n();
	const { transport, self, toasts } = useServices();
	const api = metricsClient(transport);
	const [sources, reloadSources] = useLoad(`sources:${board.id}`, () => api.sources(board.id));
	const [metrics, reloadMetrics] = useLoad(`metrics:${board.id}`, () => api.metrics(board.id));
	const [period, setPeriod] = useState<Period>(initialPeriod);
	const [creating, setCreating] = useState(false);
	const [more, setMore] = useState(false);
	useEffect(() => {
		try {
			window.sessionStorage.setItem(PERIOD_KEY, `${period.view}|${period.date}`);
		} catch {
			// Kept for this page only.
		}
	}, [period]);
	useEffect(
		() =>
			onMetricsChanged(() => {
				reloadSources();
				reloadMetrics();
				refreshSourceChats(transport, self.id);
			}),
		[reloadSources, reloadMetrics, transport, self.id],
	);
	const day = parseDay(period.date) ?? todayInSaigon(new Date());
	const shift = (steps: number) => setPeriod({ view: period.view, date: formatDay(shiftPeriod(day, period.view, steps)) });

	const value: BoardContextValue | null =
		sources.kind === "ready" && metrics.kind === "ready"
			? {
					api,
					copy,
					locale,
					board,
					boards,
					sources: sources.data,
					metrics: metrics.data,
					period,
					reloadSources,
					reloadMetrics,
					reloadBoards,
					openAddSource: (start) => requestAddSource({ ...start, boardId: start.boardId === 0 ? board.id : start.boardId }),
					toast: (text) => toasts.show(text),
					errorText: (err) => errorText(copy, err),
				}
			: null;

	const running = sources.kind === "ready" ? sources.data.filter((s) => !s.paused && s.status === "ok").length : 0;
	const total = sources.kind === "ready" ? sources.data.length : 0;
	const unmatched = sources.kind === "ready" ? sources.data.reduce((n, s) => n + s.unmatchedCount, 0) : 0;
	const tabLabel: Record<MetricsTab, ReactNode> = {
		overview: copy.tabs.overview,
		points: (
			<>
				{copy.tabs.points}
				{unmatched > 0 && <span className="mb-badge bad">{unmatched}</span>}
			</>
		),
		analyses: copy.tabs.analyses,
		sources: copy.tabs.sources,
		metrics: copy.tabs.metrics,
		settings: copy.tabs.settings,
	};
	let page: ReactNode = null;
	if (value === null) {
		page =
			sources.kind === "error" || metrics.kind === "error" ? (
				<div className="mb-state" role="alert">
					<p>{copy.loadFailed}</p>
					<button
						type="button"
						className="btn"
						onClick={() => {
							reloadSources();
							reloadMetrics();
						}}
					>
						{copy.retry}
					</button>
				</div>
			) : (
				<p className="mb-state" role="status">
					{copy.loading}
				</p>
			);
	} else {
		switch (tab) {
			case "overview":
				page = <OverviewTab />;
				break;
			case "points":
				page = <PointsTab />;
				break;
			case "analyses":
				page = <AnalysesTab />;
				break;
			case "sources":
				// Redirected to Knowledge before this renders.
				break;
			case "metrics":
				page = <CatalogTab />;
				break;
			case "settings":
				page = <SettingsTab />;
				break;
		}
	}
	const go = (next: MetricsTab) => {
		setMore(false);
		navigate(metricsPaths.board(board.id, next));
	};
	return (
		<BoardContext value={value}>
			<main className="mb" data-tab={tab}>
				<header className="mb-head">
					<h1>{copy.title}</h1>
					<select
						className="mb-select"
						aria-label={copy.board.pick}
						title={copy.board.pickHint}
						value={board.id}
						onChange={(event) => {
							const id = Number(event.target.value);
							if (id === -1) setCreating(true);
							else navigate(metricsPaths.board(id, tab));
						}}
					>
						{boards.map((b) => (
							<option key={b.id} value={b.id}>
								{b.name}
							</option>
						))}
						<option value={-1}>{copy.board.create}</option>
					</select>
					{total > 0 && (
						<span className={`mb-chip ${board.paused ? "" : running === total ? "ok" : "warn"}`}>
							{board.paused ? copy.board.paused : copy.board.running(running, total)}
						</span>
					)}
					<span className="mb-grow" />
					<div className="mb-period" role="group" aria-label={copy.period.label}>
						<select
							className="mb-select"
							aria-label={copy.period.label}
							value={period.view}
							onChange={(event) => {
								const v = VIEWS.find((x) => x === event.target.value);
								if (v !== undefined) setPeriod({ view: v, date: period.date });
							}}
						>
							{VIEWS.map((v) => (
								<option key={v} value={v}>
									{copy.period.views[v]}
								</option>
							))}
						</select>
						<button type="button" className="icon-btn" aria-label={copy.period.prev} title={copy.period.prev} onClick={() => shift(-1)}>
							‹
						</button>
						<span className="mb-period-label">{periodLabel(copy.period, period.view, day)}</span>
						<button type="button" className="icon-btn" aria-label={copy.period.next} title={copy.period.next} onClick={() => shift(1)}>
							›
						</button>
					</div>
				</header>
				<div className="tabs mb-tabs" role="tablist" aria-label={copy.tabs.nav}>
					{TAB_ORDER.map((t) => (
						<button key={t} type="button" role="tab" aria-selected={t === tab} onClick={() => go(t)}>
							{tabLabel[t]}
						</button>
					))}
					<Link to={kbPaths.sources()} className="mb-manage-sources" data-id="metrics-manage-sources">
						{copy.sources.manage}
					</Link>
				</div>
				<div className="mb-body">{page}</div>
				<nav className="mb-bottom" aria-label={copy.tabs.nav}>
					{(["overview", "points", "analyses"] as const).map((t) => (
						<button key={t} type="button" aria-current={t === tab ? "page" : undefined} onClick={() => go(t)}>
							{copy.tabs[t]}
						</button>
					))}
					<Link to={kbPaths.sources()} className="mb-bottom-link">
						{copy.tabs.sourcesShort}
					</Link>
					<div className="mb-more">
						<button type="button" aria-expanded={more} aria-current={tab === "metrics" || tab === "settings" ? "page" : undefined} onClick={() => setMore(!more)}>
							{copy.tabs.more}
						</button>
						{more && (
							<div className="mb-more-menu" role="menu">
								<button type="button" role="menuitem" onClick={() => go("metrics")}>
									{copy.tabs.metrics}
								</button>
								<button type="button" role="menuitem" onClick={() => go("settings")}>
									{copy.tabs.settings}
								</button>
							</div>
						)}
					</div>
				</nav>
				{creating && (
					<CreateBoardDialog
						onClose={() => setCreating(false)}
						onCreated={(created) => {
							setCreating(false);
							reloadBoards();
							navigate(metricsPaths.board(created.id));
						}}
					/>
				)}
			</main>
		</BoardContext>
	);
}
