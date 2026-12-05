// The account menu, then the built-in folders (R1): Tất cả, Cá nhân, Nhóm,
// Bot filtered on the client by chat kind, and Chưa đọc by read state, with
// AI Agent (chats with the AI on the user's machines, its badge counting the
// sessions that need the user) beside them; then Danh bạ, the app switcher
// and Cài đặt. Wide screens show the labelled rail, the same one on Settings and
// the admin pages so the frame does not change under the user; narrow screens
// the top bar (top-bar.tsx) with the folders as a tab row inside the list
// (mockups/chat.html#app, #contacts, #narrow). Badges count
// chats with unread messages, muted chats left out (Cần trả lời counts the chats that need an answer now). ⌘/Ctrl+1…6 pick a folder.
// Each app chats are synced with (Chat Bridge) has a folder after Chưa đọc, with its
// logo, holding that app's chats; Telegram and Zalo are always there, empty or not,
// and the shortcuts keep their positions.
import { lazy, Suspense, useEffect, useRef } from "react";
import type { SelfUser } from "../../api/adapters.ts";
import { AppLogo, hasAppLogo } from "../../components/app-logo.tsx";
import { EcosystemAppSwitcher } from "../../components/ecosystem-app-switcher.tsx";
import { Icon, type IconName } from "../../components/icon.tsx";
import { Link, paths } from "../../router.tsx";
import { useCopy } from "../copy/use-copy.ts";
import { appName, countLabel, FOLDERS, type Folder } from "../data/format.ts";
import { useAppFolders, useFolderCounts, useServices } from "../data/services.tsx";
import { ContactsGlyph } from "./contacts-glyph.tsx";
import { AccountMenuSlot } from "./account-menu-slot.tsx";
import { AgentIcon } from "../../machines/cpu-icon.tsx";
import { useAgentNeeds } from "../../machines/agent-needs.ts";

/** Knowledge's entry loads after the first screen (kb-nav-entry.tsx). */
const KbNavEntry = lazy(() => import("../../kb/kb-nav-entry.tsx"));
/** Metric boards' entry, likewise (metrics-nav-entry.tsx). */
const MetricsNavEntry = lazy(() => import("../../metrics/metrics-nav-entry.tsx"));
/** «Tình báo»'s entry, likewise (intel-nav-entry.tsx). */
const IntelNavEntry = lazy(() => import("../../intel/intel-nav-entry.tsx"));
/** «Kiến trúc»'s entry, likewise (architecture-nav-entry.tsx). */
const ArchitectureNavEntry = lazy(() => import("../../architecture/architecture-nav-entry.tsx"));

const FOLDER_ICONS: Record<Folder, IconName> = { all: "message", private: "user", group: "users", bot: "robot", unread: "message-dot", reply: "reply" };

interface FolderProps {
	folder: Folder;
	/** The app folder picked, or null when a built-in folder is. */
	app: string | null;
	onFolder: (folder: Folder) => void;
	onApp: (app: string) => void;
}

interface FolderRailProps {
	self: SelfUser;
	/** null: no folder is shown (the contacts list, Settings or an admin page is open). */
	folder: Folder | null;
	/** Settings is open: its link shows as current. */
	settings?: boolean;
	/** "My machines" is open: its link shows as current. */
	machines?: boolean;
	/** Knowledge is open: its link shows as current. */
	kb?: boolean;
	/** Metric boards are open: their link shows as current. */
	metrics?: boolean;
	/** «Tình báo» is open: its link shows as current. */
	intel?: boolean;
	/** «Kiến trúc» is open: its link shows as current. */
	architecture?: boolean;
	app: string | null;
	onFolder: (folder: Folder) => void;
	onApp: (app: string) => void;
}

export function FolderRail({ self, folder, settings = false, machines = false, kb = false, metrics = false, intel = false, architecture = false, app, onFolder, onApp }: FolderRailProps) {
	"use no memo";
	const copy = useCopy();
	const { transport } = useServices();
	const counts = useFolderCounts();
	const apps = useAppFolders();
	return (
		<nav className="folder-rail" aria-label={copy.folders.nav}>
			<AccountMenuSlot self={self} />
			{FOLDERS.map((item) => (
				<button
					key={item}
					type="button"
					className="folder"
					aria-current={item === folder && app === null ? "true" : undefined}
					onClick={() => onFolder(item)}
				>
					<Icon name={FOLDER_ICONS[item]} />
					{copy.folders[item]}
					{item !== "unread" && counts[item] > 0 && (
						<span className="badge" aria-label={item === "reply" ? copy.folders.replyNow(counts[item]) : copy.folders.unreadChats(counts[item])}>
							{countLabel(counts[item])}
						</span>
					)}
				</button>
			))}
			{[...apps].map(([name, unread]) => (
				<button key={`app:${name}`} type="button" className="folder" aria-current={name === app && folder !== null ? "true" : undefined} onClick={() => onApp(name)}>
					{hasAppLogo(name) ? <AppLogo app={name} size={20} /> : <Icon name="message" />}
					{appName(name)}
					{unread > 0 && (
						<span className="badge" aria-label={copy.folders.unreadChats(unread)}>
							{countLabel(unread)}
						</span>
					)}
				</button>
			))}
			<Link to={paths.machines()} className="folder" current={machines}>
				<AgentIcon />
				{copy.folders.machines}
				<AgentBadge />
			</Link>
			<Suspense fallback={null}>
				<KbNavEntry transport={transport} userId={self.id} current={kb} label={copy.folders.kb} rail />
			</Suspense>
			<Suspense fallback={null}>
				<MetricsNavEntry transport={transport} userId={self.id} current={metrics} label={copy.folders.metrics} rail />
			</Suspense>
			<Suspense fallback={null}>
				<IntelNavEntry transport={transport} userId={self.id} current={intel} label={copy.folders.intel} hotLabel={copy.folders.intelHot} rail />
			</Suspense>
			<Suspense fallback={null}>
				<ArchitectureNavEntry transport={transport} userId={self.id} current={architecture} label={copy.folders.architecture} unreadLabel={copy.folders.architectureUnread} rail />
			</Suspense>
			<span className="spacer" />
			<Link to={paths.contacts()} className="folder" current={folder === null && !settings && !machines && !kb && !metrics && !intel && !architecture}>
				<ContactsGlyph />
				{copy.folders.contacts}
			</Link>
			<EcosystemAppSwitcher placement="right-end" className="folder-switcher" />
			<Link to={paths.settingsList} className="folder" current={settings}>
				<Icon name="settings" />
				{copy.folders.settings}
			</Link>
		</nav>
	);
}

/** The filters that stand in for the rail on narrow screens: one row that scrolls sideways, as in Telegram; the picked one stays in view. */
export function FolderTabs({ folder, app, onFolder, onApp }: FolderProps) {
	"use no memo";
	const copy = useCopy();
	const apps = useAppFolders();
	const row = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const tabs = row.current;
		const picked = tabs?.querySelector<HTMLElement>('[aria-selected="true"]');
		if (tabs && picked) tabs.scrollLeft = picked.offsetLeft - (tabs.clientWidth - picked.offsetWidth) / 2;
	}, [folder, app]);
	return (
		<div
			className="tabs folder-tabs"
			role="tablist"
			data-scroll-x=""
			aria-label={copy.folders.filterTabs}
			ref={row}
			onWheel={(event) => {
				// A mouse wheel turns one way only: it moves the row sideways.
				if (event.deltaX === 0) event.currentTarget.scrollLeft += event.deltaY;
			}}
		>
			{FOLDERS.map((item) => (
				<button key={item} type="button" role="tab" aria-selected={item === folder && app === null} onClick={() => onFolder(item)}>
					{copy.folders[item]}
				</button>
			))}
			{[...apps.keys()].map((name) => (
				<button key={`app:${name}`} type="button" role="tab" aria-selected={name === app} onClick={() => onApp(name)}>
					{hasAppLogo(name) && <AppLogo app={name} size={16} />}
					{appName(name)}
				</button>
			))}
		</div>
	);
}

/** AI sessions waiting for the user on any machine (agent-needs.ts). */
export function AgentBadge() {
	"use no memo";
	const copy = useCopy();
	const needs = useAgentNeeds();
	return needs > 0 ? (
		<span className="badge" aria-label={copy.folders.agentNeeds(needs)}>
			{countLabel(needs)}
		</span>
	) : null;
}
