// The head of a Knowledge page: its title and what it is for, the page's own
// actions, and on phones a way back to Knowledge's first page (wide screens
// keep the Knowledge column beside every page instead).
import type { ReactNode } from "react";
import { Icon } from "../components/screen-icons.tsx";
import { BackLink, paths } from "../router.tsx";
import { useKbCopy } from "./use-kb-copy.ts";

export function PageHead({ title, lede, actions, crumbs }: { title: string; lede?: ReactNode; actions?: ReactNode; crumbs?: ReactNode }) {
	const copy = useKbCopy();
	return (
		<header className="kb-page-head">
			<BackLink fallback={paths.kb()} className="icon-btn kb-back" label={copy.nav.back}>
				<Icon name="back" />
			</BackLink>
			<div className="kb-page-title">
				{crumbs}
				<h2>{title}</h2>
				{lede !== undefined && <p className="muted">{lede}</p>}
			</div>
			{actions !== undefined && <div className="kb-page-actions">{actions}</div>}
		</header>
	);
}
