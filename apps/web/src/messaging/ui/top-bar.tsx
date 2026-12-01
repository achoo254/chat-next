// The top bar of narrow screens: the same one, its buttons in the same
// places, on the chats, contacts, AI Agent, Settings and the admin pages;
// only which button is marked as current changes. What a screen adds itself
// (a new chat, a new contact) sits beside its own search box. Wide screens
// show the folder rail instead (folder-rail.tsx), and an open chat or AI
// session its own bar with a way back.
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
import { useKbAccess } from "../../kb/kb-gate.ts";
import { KbIcon } from "../../kb/kb-icon.tsx";

export function TopBar({ self, route }: { self: SelfUser; route: Route }) {
	"use no memo";
	const { t } = useI18n();
	const copy = useCopy();
	const contacts = route.name === "contacts";
	const machines = route.name === "machines";
	const kb = route.name === "kb";
	const settings = inSettingsFrame(route);
	const { transport } = useServices();
	const kbAccess = useKbAccess(transport, self.id);
	return (
		<nav className="rail" aria-label={t.shell.nav}>
			<AccountMenuSlot self={self} />
			<Link to={paths.home} className="icon-btn" current={!contacts && !machines && !kb && !settings} aria-label={t.shell.chats}>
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
			{kbAccess.visible && (
				<Link to={paths.kb()} className="icon-btn" current={kb} aria-label={copy.folders.kb}>
					<KbIcon />
				</Link>
			)}
			<span className="spacer" />
			<EcosystemAppSwitcher placement="bottom-end" className="rail-switcher" />
			<Link to={paths.settingsList} className="icon-btn" current={settings} aria-label={t.shell.settings}>
				<Icon name="settings" />
			</Link>
		</nav>
	);
}
