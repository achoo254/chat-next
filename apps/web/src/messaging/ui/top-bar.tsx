// The top bar of narrow screens: the same one, its buttons in the same
// places, on the chats, contacts, AI Agent, Settings and the admin pages;
// only which button is marked as current changes. What a screen adds itself
// (a new chat, a new contact) sits beside its own search box. Wide screens
// show the folder rail instead (folder-rail.tsx), and an open chat or AI
// session its own bar with a way back.
import { lazy, Suspense } from "react";
import type { SelfUser } from "../../api/adapters.ts";
import { EcosystemAppSwitcher } from "../../components/ecosystem-app-switcher.tsx";
import { Icon } from "../../components/icon.tsx";
import { useI18n } from "../../i18n/i18n.tsx";
import { AgentIcon } from "../../machines/cpu-icon.tsx";
import { inSettingsFrame, Link, paths, type Route } from "../../router.tsx";
import { AccountMenuSlot } from "./account-menu-slot.tsx";
import { ContactsGlyph } from "./contacts-glyph.tsx";
import { AgentBadge } from "./folder-rail.tsx";
import { useCopy } from "../copy/use-copy.ts";
import { useServices } from "../data/services.tsx";

/** Knowledge's entry loads after the first screen (kb-nav-entry.tsx). */
const KbNavEntry = lazy(() => import("../../kb/kb-nav-entry.tsx"));
/** Metric boards' entry, likewise (metrics-nav-entry.tsx). */
const MetricsNavEntry = lazy(() => import("../../metrics/metrics-nav-entry.tsx"));
/** «Tình báo»'s entry, likewise (intel-nav-entry.tsx). */
const IntelNavEntry = lazy(() => import("../../intel/intel-nav-entry.tsx"));
/** «Kiến trúc»'s entry, likewise (architecture-nav-entry.tsx). */
const ArchitectureNavEntry = lazy(() => import("../../architecture/architecture-nav-entry.tsx"));

export function TopBar({ self, route }: { self: SelfUser; route: Route }) {
	"use no memo";
	const { t } = useI18n();
	const copy = useCopy();
	const contacts = route.name === "contacts";
	const machines = route.name === "machines";
	const kb = route.name === "kb";
	const metrics = route.name === "metrics";
	const intel = route.name === "intel";
	const architecture = route.name === "architecture";
	const settings = inSettingsFrame(route);
	const { transport } = useServices();
	return (
		<nav className="rail" aria-label={t.shell.nav}>
			<AccountMenuSlot self={self} />
			<Link to={paths.home} className="icon-btn" current={!contacts && !machines && !kb && !metrics && !intel && !architecture && !settings} aria-label={t.shell.chats}>
				<Icon name="message" />
			</Link>
			<Link to={paths.contacts()} className="icon-btn" current={contacts} aria-label={copy.folders.contacts}>
				<ContactsGlyph />
			</Link>
			<Link to={paths.machines()} className="icon-btn" current={machines}>
				<AgentIcon />
				<span className="sr-only">{copy.folders.machines}</span>
				<AgentBadge />
			</Link>
			<Suspense fallback={null}>
				<KbNavEntry transport={transport} userId={self.id} current={kb} label={copy.folders.kb} rail={false} />
			</Suspense>
			<Suspense fallback={null}>
				<MetricsNavEntry transport={transport} userId={self.id} current={metrics} label={copy.folders.metrics} rail={false} />
			</Suspense>
			<Suspense fallback={null}>
				<IntelNavEntry transport={transport} userId={self.id} current={intel} label={copy.folders.intel} hotLabel={copy.folders.intelHot} rail={false} />
			</Suspense>
			<Suspense fallback={null}>
				<ArchitectureNavEntry transport={transport} userId={self.id} current={architecture} label={copy.folders.architecture} unreadLabel={copy.folders.architectureUnread} rail={false} />
			</Suspense>
			<span className="spacer" />
			<EcosystemAppSwitcher placement="bottom-end" className="rail-switcher" />
			<Link to={paths.settingsList} className="icon-btn" current={settings} aria-label={t.shell.settings}>
				<Icon name="settings" />
			</Link>
		</nav>
	);
}
