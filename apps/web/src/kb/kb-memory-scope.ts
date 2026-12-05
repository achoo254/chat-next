// Where a memory topic is true (ADR 0040): everywhere («Chung»), in one
// repository (repo: host/owner/name, shown as owner/name), on one machine, or
// in one chat. The filter of «Trí nhớ» picks every topic, the general ones,
// one repository's or one machine's.
import type { KbMemoryTopic } from "./kb-api.ts";

export type MemoryScope =
	| { readonly kind: "general" }
	| { readonly kind: "chat"; readonly chatId: number }
	| { readonly kind: "repo"; readonly repo: string }
	| { readonly kind: "machine"; readonly machine: string };

/** "all", "general", "repo:<host/owner/name>" or "machine:<name>". */
export type ScopeFilter = string;

export const ALL_SCOPES: ScopeFilter = "all";
export const GENERAL_SCOPE: ScopeFilter = "general";

export function scopeOf(topic: Pick<KbMemoryTopic, "chatId" | "repo" | "machine">): MemoryScope {
	if (topic.repo !== "") return { kind: "repo", repo: topic.repo };
	if (topic.machine !== "") return { kind: "machine", machine: topic.machine };
	if (topic.chatId !== 0) return { kind: "chat", chatId: topic.chatId };
	return { kind: "general" };
}

/** owner/name of host/owner/name; the whole id when it has no host part. */
export function shortRepo(repo: string): string {
	const parts = repo.split("/").filter((p) => p !== "");
	return parts.length > 2 ? parts.slice(1).join("/") : repo;
}

/** The filter that keeps exactly this scope; null for a chat's topic (only "all" shows it). */
export function filterOf(scope: MemoryScope): ScopeFilter | null {
	switch (scope.kind) {
		case "general":
			return GENERAL_SCOPE;
		case "repo":
			return `repo:${scope.repo}`;
		case "machine":
			return `machine:${scope.machine}`;
		case "chat":
			return null;
	}
}

export interface ScopeOption {
	readonly value: ScopeFilter;
	readonly scope: MemoryScope;
}

/** The repositories then the machines the topics name, each once, sorted by name. */
export function scopeOptions(topics: readonly Pick<KbMemoryTopic, "chatId" | "repo" | "machine">[]): ScopeOption[] {
	const repos = new Set<string>();
	const machines = new Set<string>();
	for (const t of topics) {
		if (t.repo !== "") repos.add(t.repo);
		else if (t.machine !== "") machines.add(t.machine);
	}
	const byName = (a: string, b: string) => a.localeCompare(b);
	return [
		...[...repos].sort((a, b) => byName(shortRepo(a), shortRepo(b))).map((repo) => ({ value: `repo:${repo}`, scope: { kind: "repo", repo } as const })),
		...[...machines].sort(byName).map((machine) => ({ value: `machine:${machine}`, scope: { kind: "machine", machine } as const })),
	];
}

export function matchesScope(topic: Pick<KbMemoryTopic, "chatId" | "repo" | "machine">, filter: ScopeFilter): boolean {
	return filter === ALL_SCOPES || filterOf(scopeOf(topic)) === filter;
}
