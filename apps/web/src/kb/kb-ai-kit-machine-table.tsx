// «Bộ AI», what each machine runs: one row per plugin of the owner, one
// column per machine, the installed version in each cell (another version
// than the latest, off or missing stands out); under the table each
// machine's tunelo version, last failures and third-party plugins.
import { aiKitCopy as k } from "./kb-ai-kit-copy.ts";
import { MISSING, type MachineView } from "./kb-ai-kit-machines.ts";
import type { KbAiKitPlugin } from "./kb-api.ts";
import { nowSeconds, relativeTime } from "./kb-model.ts";
import { useKbCopy } from "./use-kb-copy.ts";

export function KitMachineTable({ machines, plugins }: { machines: readonly MachineView[]; plugins: readonly KbAiKitPlugin[] }) {
	const copy = useKbCopy();
	const now = nowSeconds();
	if (machines.length === 0) return <p className="muted">{k.machinesEmpty}</p>;
	const live = plugins.filter((p) => !p.deleted && p.latestVersion !== "");
	return (
		<>
			<div className="kb-kit-table-wrap">
				<table className="kb-kit-table" data-id="ai-kit-machines">
					<thead>
						<tr>
							<th scope="col">{k.plugin}</th>
							{machines.map((m) => (
								<th key={m.machine} scope="col">
									{m.machine}
									{m.publisher && <span className="kb-tag">{k.publisher}</span>}
								</th>
							))}
						</tr>
					</thead>
					<tbody>
						{live.map((p) => (
							<tr key={p.name}>
								<th scope="row">
									{p.name} <span className="muted">{p.latestVersion}</span>
								</th>
								{machines.map((m) => {
									const cell = m.plugins.get(p.name) ?? MISSING;
									return (
										<td key={m.machine} data-state={cell.state}>
											{cell.version !== "" && <span>{cell.version}</span>}
											{k.pluginState[cell.state] !== "" && <span className={`kb-tag kb-kit-cell-${cell.state}`}>{k.pluginState[cell.state]}</span>}
										</td>
									);
								})}
							</tr>
						))}
					</tbody>
				</table>
			</div>
			<ul className="kb-memory-list">
				{machines.map((m) => (
					<li key={m.machine} className="kb-memory-row" data-machine={m.machine}>
						<div className="grow">
							<span className="kb-memory-title">{m.machine}</span>
							<span className="muted kb-memory-meta">
								{[
									k.machineReported(relativeTime(m.reportedAt, now, copy)),
									m.tunelo !== "" ? k.tunelo(m.tunelo) : "",
									m.marketplace === "" ? k.noMarketplace : "",
									m.agentKitSkills > 0 ? k.agentKit(m.agentKitSkills) : "",
								]
									.filter((part) => part !== "")
									.join(" · ")}
							</span>
							{m.errors.length > 0 && (
								<p className="kb-sync-error kb-memory-meta">
									{k.machineErrors}:{" "}
									{m.errors.map((e) => `${k.errorStage[e.stage] ?? e.stage}${e.plugin !== "" ? ` ${e.plugin}` : ""}: ${e.code}`).join("; ")}
								</p>
							)}
							{m.truncated && <p className="muted kb-memory-meta">{k.truncated}</p>}
							{m.thirdParty.length > 0 && (
								<details className="kb-kit-history">
									<summary>{k.thirdParty(m.thirdParty.length)}</summary>
									<ul className="kb-kit-versions">
										{m.thirdParty.map((t) => (
											<li key={`${t.name}@${t.marketplace}`} className="kb-memory-meta">
												{t.name}@{t.marketplace} {t.version !== "" && <span className="muted">{t.version}</span>}
											</li>
										))}
									</ul>
								</details>
							)}
						</div>
					</li>
				))}
			</ul>
		</>
	);
}
