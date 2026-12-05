// «Nguồn dữ liệu» (/kb/sources, ADR 0040): every place Knowledge collects
// data, in three groups. «Nguồn Kinh doanh»: every source of every metric
// board, managed with the boards' own dialogs, hidden while metric boards are
// off for the user. «Nguồn tình báo»: the groups read for security news, one
// list kept on the server, and the one machine chosen to read them (ADR
// 0041). «Nguồn kiến trúc»: the sources of the architecture news with the
// Advisor's decisions on them, the seed keywords and the machine reading
// them (ADR 0042). «Máy đồng bộ trí nhớ»: each
// machine syncing the AI memory, what it last collected, rebuilt and tidied,
// which one holds the tidy-up turn, and its last failure in plain words. The
// first three groups load with their own code and styles when the page opens.
import { lazy, Suspense, useEffect, useState } from "react";
import { Link, paths } from "../router.tsx";
import { KbError, type KbMemorySyncMachine } from "./kb-api.ts";
import { useKb } from "./kb-data.ts";
import { nowSeconds, relativeTime } from "./kb-model.ts";
import { PageHead } from "./kb-page-head.tsx";
import { kbPaths } from "./kb-paths.ts";
import { ErrorState, LoadingState } from "./kb-states.tsx";
import type { KbCopy } from "./copy-vi.ts";
import { useKbCopy } from "./use-kb-copy.ts";

const BusinessSources = lazy(() => import("../metrics/metrics-hub-sources.tsx"));
const IntelSourcesPanel = lazy(() => import("../machines/intel-sources-panel.tsx"));
const ArchitectureSourcesPanel = lazy(() => import("../architecture/architecture-sources-panel.tsx"));

/** The names of the AI tools a machine syncs (product names, the same in every language). */
const TOOL_NAMES: Readonly<Record<string, string>> = { claude: "Claude Code", codex: "Codex", antigravity: "Antigravity" };

export function toolName(tool: string): string {
	return TOOL_NAMES[tool] ?? tool;
}

/** A machine's last failure in plain words; "" when its last stage went well. */
export function syncErrorText(code: string, copy: KbCopy): string {
	if (code === "") return "";
	return copy.sources.errors[code] ?? copy.sources.errorOther(code);
}

export function SourcesPage() {
	const copy = useKbCopy();
	const s = copy.sources;
	return (
		<div className="kb-page kb-sources">
			<PageHead title={s.title} lede={s.lede} />
			<Suspense fallback={null}>
				<BusinessSources title={s.business} lede={s.businessLede} />
			</Suspense>
			<section className="kb-sources-group" aria-labelledby="kb-sources-intel">
				<h2 id="kb-sources-intel">{s.intel}</h2>
				<p className="muted">
					{s.intelLede} <Link to={kbPaths.intel()}>{s.openIntel}</Link>
				</p>
				<Suspense fallback={<LoadingState />}>
					<IntelSourcesPanel />
				</Suspense>
			</section>
			<section className="kb-sources-group" aria-labelledby="kb-sources-arch">
				<h2 id="kb-sources-arch">{s.arch}</h2>
				<p className="muted">
					{s.archLede} <Link to={paths.architecture()}>{s.openArch}</Link>
				</p>
				<Suspense fallback={<LoadingState />}>
					<ArchitectureSourcesPanel />
				</Suspense>
			</section>
			<MemoryMachines />
		</div>
	);
}

type Load = { readonly kind: "loading" } | { readonly kind: "error"; readonly error: KbError } | { readonly kind: "ready"; readonly machines: readonly KbMemorySyncMachine[] };

function MemoryMachines() {
	const copy = useKbCopy();
	const s = copy.sources;
	const { api } = useKb();
	const [load, setLoad] = useState<Load>({ kind: "loading" });
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		let live = true;
		api.memorySyncMachines().then(
			(machines) => live && setLoad({ kind: "ready", machines }),
			(err: unknown) => live && setLoad({ kind: "error", error: err instanceof KbError ? err : new KbError("other") }),
		);
		return () => {
			live = false;
		};
	}, [api, attempt]);
	const retry = () => setAttempt((n) => n + 1);
	return (
		<section className="kb-sources-group" aria-labelledby="kb-sources-machines">
			<h2 id="kb-sources-machines">{s.machines}</h2>
			<p className="muted">{s.machinesLede}</p>
			{load.kind === "loading" && <LoadingState onRetry={retry} />}
			{load.kind === "error" && <ErrorState error={load.error} onRetry={retry} />}
			{load.kind === "ready" &&
				(load.machines.length === 0 ? (
					<p className="muted" data-id="memory-sync-empty">
						{s.machinesEmpty}
					</p>
				) : (
					<ul className="kb-memory-list" aria-label={s.machines}>
						{load.machines.map((m) => (
							<MachineRow key={m.machine} machine={m} copy={copy} />
						))}
					</ul>
				))}
		</section>
	);
}

function MachineRow({ machine: m, copy }: { machine: KbMemorySyncMachine; copy: KbCopy }) {
	const s = copy.sources;
	const now = nowSeconds();
	const stage = (name: string, at: number, count: string) => `${name}: ${at === 0 ? s.never : `${relativeTime(at, now, copy)} · ${count}`}`;
	const error = syncErrorText(m.error, copy);
	return (
		<li className="kb-memory-row kb-sync-machine" data-machine={m.machine}>
			<div className="grow">
				<span className="kb-memory-title">
					{m.machine} {m.lease && <span className="kb-tag kb-sync-lease">{s.lease}</span>}
				</span>
				<span className="muted kb-memory-meta">{m.tools.length === 0 ? s.noTools : m.tools.map(toolName).join(", ")}</span>
				<span className="kb-memory-meta">
					{stage(s.harvest, m.harvestedAt, s.harvested(m.harvested))}
					{" · "}
					{stage(s.render, m.renderedAt, s.rendered(m.rendered))}
					{" · "}
					{stage(s.consolidate, m.consolidatedAt, s.changes(m.changes))}
				</span>
				{m.seenAt !== 0 && <span className="muted kb-memory-meta">{s.seen(relativeTime(m.seenAt, now, copy))}</span>}
				{error !== "" && (
					<span className="kb-sync-error" role="status">
						{error}
					</span>
				)}
			</div>
		</li>
	);
}
