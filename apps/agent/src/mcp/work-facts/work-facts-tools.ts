// The `workfacts` group of tunelo's MCP: read-only lookups in the owner's
// work sources (GitLab, OneDash, the KPI portal, local clones), built for one
// reply analysis from the work credentials read at its start. Only the
// read-only ticket of such a run has them (read-only-scope.ts); a normal AI
// session never does. A source the manifest does not declare (or whose secret
// is missing) has no tool at all.
import { ToolTable } from "../groups.ts";
import { GITLAB_TOOLS, GitlabReader, registerGitlabTools, type FetchLike } from "./gitlab-read-tools.ts";
import { LOCAL_REPO_TOOLS, LocalRepoReader, registerLocalRepoTools } from "./local-repo-read-tools.ts";
import { MYINET_TOOLS, type PostFetch, registerMyinetTools } from "./myinet-read-tools.ts";
import { ONEDASH_TOOLS, OnedashReader, registerOnedashTools } from "./onedash-read-proxy.ts";
import type { WorkSources } from "./work-credentials.ts";
import type { FolderGate } from "./work-folder-access.ts";

export const WORK_FACTS_GROUP = "workfacts";

/** Every tool the group can have; a run lists those of its declared sources only. */
export const WORK_FACTS_TOOLS: readonly string[] = [...GITLAB_TOOLS, ...ONEDASH_TOOLS, ...MYINET_TOOLS, ...LOCAL_REPO_TOOLS];

export interface WorkFactsTools {
	table: ToolTable;
	/** Closes the run's connections (OneDash). */
	close(): Promise<void>;
}

export interface WorkFactsDeps {
	isSensitive: (path: string) => boolean;
	/** Where tunelo may enter (the local clones). */
	folders: FolderGate;
	/** GitLab's requests (tests); the global fetch when unset. */
	fetch?: FetchLike;
	/** The KPI portal's search request (tests); the global fetch when unset. */
	kpiFetch?: PostFetch;
}

export function workFactsTools(sources: WorkSources, deps: WorkFactsDeps): WorkFactsTools {
	const table = new ToolTable();
	if (sources.gitlab) registerGitlabTools(table, new GitlabReader(sources.gitlab, deps.fetch), sources.gitlab.projects);
	const onedash = sources.onedash.length > 0 ? new OnedashReader(sources.onedash) : undefined;
	if (onedash) registerOnedashTools(table, onedash);
	if (sources.myinet) registerMyinetTools(table, sources.myinet.label, sources.myinet.search, deps.kpiFetch);
	if (sources.localRepos.length > 0) registerLocalRepoTools(table, new LocalRepoReader(sources.localRepos, deps.isSensitive, deps.folders));
	return { table, close: async () => onedash?.close() };
}

/** The sources a run lacks, for the prompt: the analysis names them instead of guessing. */
export function missingSources(sources: WorkSources): string[] {
	const out: string[] = [];
	if (!sources.gitlab) out.push("GitLab");
	if (sources.onedash.length === 0 && sources.onedashDirect.length === 0) out.push("OneDash");
	if (sources.myinet && !sources.myinet.search) out.push(sources.myinet.label);
	return out;
}
