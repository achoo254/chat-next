// The repo a chat's AI session can be tied to on a machine: the machine's projects that its chat access lets a session
// use. The machine checks again when the session opens (tunelo's assertChatRepo); this only decides what is offered.
import type { ChatAccessState, Project, ThreadSummary } from "@achoo254/chat-proto/remote/remote";
import { inFolder, samePath } from "../../machines/projects-view.ts";
import { scopeOf } from "../settings/chat-access-model.ts";

/** Projects a chat's session may be tied to: present, not sensitive, inside the machine's chat access and not closed. */
export function repoChoices(projects: readonly Project[], access: ChatAccessState | null): Project[] {
	const settings = access?.settings;
	if (settings === undefined) return [];
	const scope = scopeOf(settings.scope);
	if (scope === "chat-only") return [];
	return projects.filter(
		(p) =>
			!p.missing &&
			!p.sensitive &&
			(scope === "machine" || settings.folders.some((folder) => inFolder(p.dir, folder))) &&
			!settings.blockedFolders.some((folder) => inFolder(p.dir, folder)),
	);
}

/** The project the chat's session works in; null in the chat's own folder (no repo) or in a folder that is no project. */
export function repoOf(thread: Pick<ThreadSummary, "dir"> | null, projects: readonly Project[]): Project | null {
	return thread === null ? null : (projects.find((p) => samePath(p.dir, thread.dir)) ?? null);
}
