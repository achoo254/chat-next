// The drawer over the session's main area that shows what the panel opened:
// a file (its preview, or its text being edited) or one file's diff. Esc
// closes it.
import { useEffect } from "react";
import { WsGitDiffSource } from "@achoo254/chat-proto/remote/remote";
import type { PanelCopy } from "../panel-copy-vi.ts";
import { usePanelCopy } from "../use-panel-copy.ts";
import type { WsLink } from "../ws-client.ts";
import { DiffView, type DiffTarget } from "./diff-view.tsx";
import { FileViewer } from "./file-viewer.tsx";
import { ViewerFrame, type FileViewing } from "./viewer-frame.tsx";

export type Viewing = FileViewing | { readonly kind: "diff"; readonly target: DiffTarget };

interface ViewerProps {
	link: WsLink;
	workspaceId: string;
	viewing: Viewing;
	/** The machine takes changes to files (tunelo 3.109.0+). */
	writable: boolean;
	onClose: () => void;
	/** Switches the session to its terminal; undefined when it has none (or shows it already). */
	onTerminal: (() => void) | undefined;
	errorText: (err: unknown) => string;
}

/** The tag of a diff: which comparison it is. */
function sourceTag(p: PanelCopy, source: WsGitDiffSource): string {
	switch (source) {
		case WsGitDiffSource.STAGED:
			return p.scm.staged;
		case WsGitDiffSource.BRANCH:
			return p.scm.committedOnBranch;
		case WsGitDiffSource.COMMIT:
			return p.scm.commits;
		default:
			return p.scm.unstaged;
	}
}

export function Viewer({ link, workspaceId, viewing, writable, onClose, onTerminal, errorText }: ViewerProps) {
	const p = usePanelCopy();
	useEffect(() => {
		// Esc closes the drawer first, wherever the focus is (captured: the session's own Esc, which
		// denies a pending approval, must not take it); a dialog over the drawer takes Esc before it.
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || document.querySelector("dialog[open]") !== null) return;
			event.preventDefault();
			event.stopPropagation();
			onClose();
		};
		document.addEventListener("keydown", onKey, true);
		return () => document.removeEventListener("keydown", onKey, true);
	}, [onClose]);
	if (viewing.kind === "file") {
		return <FileViewer key={viewing.path} link={link} workspaceId={workspaceId} viewing={viewing} writable={writable} onClose={onClose} onTerminal={onTerminal} errorText={errorText} />;
	}
	const { target } = viewing;
	return (
		<ViewerFrame path={target.path} oldPath={target.oldPath} tag={sourceTag(p, target.source)} onClose={onClose}>
			<DiffView link={link} workspaceId={workspaceId} target={target} errorText={errorText} />
		</ViewerFrame>
	);
}
