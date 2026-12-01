// «So và gộp» after a conflict (approved mockup Editor.dc.html): the user's
// copy stays editable on the left; on the right, the other device's copy,
// block by block against the user's: what only it has (with «Chèn» to add it
// to the user's copy) and what only the user's has. Nothing is written until
// «Lưu bản đã gộp».
import { diffBlocks } from "./kb-diff.ts";
import { KbMarkdown, type MarkdownContext } from "./kb-markdown.tsx";
import type { KbCopy } from "./copy-vi.ts";

export interface TheirCopy {
	readonly version: number;
	readonly title: string;
	readonly markdown: string;
	/** Unix seconds. */
	readonly updatedAt: number;
}

export function clockTime(seconds: number, locale: string): string {
	return new Date(seconds * 1000).toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
}

export function MergePanel({
	mine,
	theirs,
	context,
	copy,
	onInsert,
}: {
	mine: string;
	theirs: TheirCopy;
	context: MarkdownContext;
	copy: KbCopy;
	onInsert: (markdown: string) => void;
}) {
	const blocks = diffBlocks(mine, theirs.markdown);
	return (
		<section className="kb-merge-theirs" aria-label={copy.conflict.theirs(clockTime(theirs.updatedAt, copy.locale))}>
			<h2>{copy.conflict.theirs(clockTime(theirs.updatedAt, copy.locale))}</h2>
			{theirs.title !== "" && <p className="kb-merge-title">{theirs.title}</p>}
			{blocks.map((block, i) => (
				<div key={i} className={`kb-diff kb-diff-${block.op}`}>
					{block.op !== "same" && <span className="kb-diff-label">{block.op === "added" ? copy.conflict.onlyTheirs : copy.conflict.onlyMine}</span>}
					<KbMarkdown markdown={block.text} context={context} />
					{block.op === "added" && (
						<button type="button" className="btn btn-sm" onClick={() => onInsert(block.text)}>
							{copy.conflict.insert}
						</button>
					)}
				</div>
			))}
		</section>
	);
}
