// The drawer's frame: the head names the file, tags it, holds its actions
// and the close button; below it what the actions have to say, then the view.
import type { ReactNode } from "react";
import { FileIcon } from "../explorer/file-icon.tsx";
import { baseName } from "../explorer/tree-model.ts";
import { PanelIcon } from "../panel-icons.tsx";
import { usePanelCopy } from "../use-panel-copy.ts";

export interface FileViewing {
	readonly kind: "file";
	readonly path: string;
	readonly line: number;
	/** Opened to be edited. */
	readonly edit: boolean;
}

interface ViewerFrameProps {
	path: string;
	oldPath?: string;
	tag: string | undefined;
	tagTone?: "warn" | undefined;
	actions?: ReactNode;
	below?: ReactNode;
	onClose: () => void;
	children: ReactNode;
}

export function ViewerFrame({ path, oldPath = "", tag, tagTone, actions, below, onClose, children }: ViewerFrameProps) {
	const p = usePanelCopy();
	return (
		<section className="ws-viewer" aria-label={path} data-id="workspace-viewer">
			<header className="ws-viewer-head">
				<FileIcon name={baseName(path)} />
				<div className="title">
					<strong>{baseName(path)}</strong>
					<span className="mono">{oldPath !== "" ? `${oldPath} → ${path}` : path}</span>
				</div>
				<span className="ws-viewer-tag" role="status">
					{tag !== undefined && <span className={tagTone === undefined ? "mx-tag" : `mx-tag ${tagTone}`}>{tag}</span>}
				</span>
				{actions}
				<button type="button" className="icon-btn" aria-label={p.preview.close} title={p.preview.close} onClick={onClose}>
					<PanelIcon name="x" />
				</button>
			</header>
			{below}
			<div className="ws-viewer-body">{children}</div>
		</section>
	);
}
