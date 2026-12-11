// Settings tabs added with messaging (mockups/settings.html#privacy,
// #blocked, #notifications, #appearance, #shortcuts), and the MCP endpoint
// for AI tools (ADR 0012).
import type { NotificationSettings as CoreNotificationSettings, NotificationSound } from "@achoo254/chat-core";
import { requestNotificationPermission } from "@achoo254/chat-platform-web";
import { LanguageSwitch, ThemeSwitch } from "@achoo254/app-shell";
import "@achoo254/app-shell/app-shell.css";
import { Fragment, lazy, useState } from "react";
import { brand } from "../../brand.ts";
import { FONT_MAX, FONT_MIN, LEGACY_THEME_KEY, SCALE_MAX, SCALE_MIN, SCALE_STEP, setFontSize, setUiScale, storedFontSize, storedUiScale } from "../../appearance.ts";
import { useLoader } from "../../components/delayed-loader.tsx";
import { useLoad } from "../../components/preload.ts";
import { isPictureInPictureSupported } from "../../compact/compact-window-store.ts";
import { Icon, type IconName } from "../../components/screen-icons.tsx";
import { LOCALES, useI18n } from "../../i18n/i18n.tsx";
import { Link, paths, type SettingsTab } from "../../router.tsx";
import { useScreensCopy } from "../copy/use-screens-copy.ts";
import { useContacts } from "../data/contacts.ts";
import { clock } from "../data/format.ts";
import { blockedData, notificationSettingsData, privacyData } from "../data/screen-data.ts";
import type { Audience, BlockedPerson, Privacy } from "../data/remote.ts";
import { setSoundInChat, useSoundInChat } from "../data/device-settings.ts";
import { useNotificationSettings, useServices } from "../data/services.tsx";
import { ContactsGlyph } from "../ui/contacts-glyph.tsx";
import { DevicePush, usePushOnDevice } from "./device-push.tsx";
import { InstallSettings } from "./install-app.tsx";
import { AccountSettings } from "./account-settings.tsx";
import { McpSettings } from "./mcp-settings.tsx";
import { canRecordScreen, canShareScreen } from "../media/screen-share.ts";
import ProfilePhotoField from "./profile-photo.tsx";
import type { SelfUser } from "../../api/adapters.ts";
import { ChatAvatar, Choice, Switch, useDomId } from "../ui/parts.tsx";
import "../../styles/settings-extra.css";

/** Advisor's settings load with the machines' link code (each machine's key), only when opened. */
const AdvisorSettings = lazy(() => import("../../screens/settings/advisor-settings.tsx"));
/** The AI assistant's settings load with the Connect client of ReplyAssistantService, only when opened. */
const AssistantSettings = lazy(() => import("./assistant-settings.tsx"));
/** Connected apps load with the Connect client of BridgeService, only when opened. */
const BridgeSettings = lazy(() => import("./bridge-settings.tsx"));

/** `self` and `onSelfChange`: the Profile tab's photo field, the only part of that tab drawn here. */
export default function SettingsExtra({ tab, self, onSelfChange }: { tab: SettingsTab; self?: SelfUser; onSelfChange?: (self: SelfUser) => void }) {
	switch (tab) {
		case "profile":
			return self === undefined || onSelfChange === undefined ? null : <ProfilePhotoField self={self} onSelfChange={onSelfChange} />;
		case "privacy":
			return <PrivacySettings />;
		case "blocked":
			return <BlockedSettings />;
		case "notifications":
			return <NotificationSettings />;
		case "appearance":
			return <AppearanceSettings />;
		case "shortcuts":
			return <ShortcutSettings />;
		case "app":
			return <InstallSettings />;
		case "account":
			return <AccountSettings />;
		case "mcp":
			return <McpSettings />;
		case "assistant":
			return <AssistantSettings />;
		case "advisor":
			return <AdvisorSettings />;
		case "bridge":
			return <BridgeSettings />;
		default:
			return null;
	}
}

/** dd/mm/yyyy of a unix second (the blocked list shows the year). */
function fullDate(unixSeconds: number, locale: string): string {
	const date = new Date(unixSeconds * 1000);
	const pad = (n: number) => String(n).padStart(2, "0");
	if (locale === "vi") return `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()}`;
	return new Intl.DateTimeFormat(locale, { day: "2-digit", month: "2-digit", year: "numeric" }).format(date);
}

/** What "Danh bạ" means in every option below: the list you add people to yourself. */
function ContactsDefinition() {
	const copy = useScreensCopy();
	const { remote } = useServices();
	const contacts = useContacts(remote);
	const t = copy.privacy;
	return (
		<div className="card pad contacts-def">
			<ContactsGlyph />
			<p>
				<b>{t.contactsDefTitle}</b> {t.contactsDefBody}
			</p>
			<Link to={paths.contacts()} className="btn">
				{contacts.status === "ready" ? t.openContactsCount(contacts.entries.length) : t.openContacts}
			</Link>
		</div>
	);
}

type AudienceKey = "lastSeen" | "profilePhoto" | "findByPhone" | "findByEmail" | "findByUsername" | "addToGroups" | "sendMessages";

/** A failed load with a way to try again, in place of a tab's content. */
function LoadFailed({ onRetry }: { onRetry: () => void }) {
	const copy = useScreensCopy();
	return (
		<div className="set-body">
			<div className="banner error" role="alert">
				<Icon name="alert" small />
				<span className="grow">{copy.common.loadFailed}</span>
				<button type="button" className="btn btn-sm" onClick={onRetry}>
					{copy.common.retry}
				</button>
			</div>
		</div>
	);
}

function PrivacySettings() {
	const copy = useScreensCopy();
	const { remote, toasts } = useServices();
	// The first load is started by the route with this tab's code (messaging-root.tsx).
	const [load, reload, update] = useLoad(privacyData(remote));
	const loader = useLoader(load.status === "loading", copy.common.loading);
	const t = copy.privacy;

	if (loader !== null) return loader;
	if (load.status !== "ready") return <LoadFailed onRetry={reload} />;
	const privacy = load.value;

	const save = (change: Partial<Privacy>) => {
		const previous = privacy;
		update((current) => ({ ...current, ...change }));
		remote.setPrivacy(change).then(
			(saved) => {
				update(() => saved);
				toasts.show(t.saved);
			},
			() => {
				update(() => previous);
				toasts.show(copy.common.failed);
			},
		);
	};

	const options = [
		{ value: "everyone" as const, label: t.everyone },
		{ value: "contacts" as const, label: t.contacts },
		{ value: "nobody" as const, label: t.nobody },
	];
	const row = (key: AudienceKey, label: string, aria: string, hint?: string) => (
		<div className="row opt-row" key={key}>
			<span className="grow">
				{label}
				{hint !== undefined && <small>{hint}</small>}
			</span>
			<Choice<Audience> label={aria} value={privacy[key]} options={options} onChange={(value) => save({ [key]: value })} />
		</div>
	);
	return (
		<div className="set-body">
			<p className="lede">
				<Icon name="shield" small />
				{t.lede}
			</p>
			<ContactsDefinition />
			<div className="card">
				<h2 className="card-title">{t.whoSees}</h2>
				{row("lastSeen", t.lastSeen, t.whoLastSeen, t.lastSeenHint)}
				{row("profilePhoto", t.photo, t.whoPhoto, t.photoHint)}
			</div>
			<div className="card">
				<h2 className="card-title">{t.whoFinds}</h2>
				{row("findByPhone", t.findByPhone, t.whoPhone, t.findByPhoneHint)}
				{row("findByEmail", t.findByEmail, t.whoEmail, t.findByEmailHint)}
				{row("findByUsername", t.findByUsername, t.whoUsername, t.findByUsernameHint)}
				{row("addToGroups", t.addToGroups, t.whoGroups, t.addToGroupsHint)}
				{row("sendMessages", t.sendMessages, t.whoMessages, t.sendMessagesHint)}
			</div>
			<div className="card">
				<h2 className="card-title">{t.notifications}</h2>
				<Link to={paths.settings("notifications")} className="row pad-x row-link">
					<span className="grow">
						{t.preview}
						<small>{t.previewHint}</small>
					</span>
					<Icon name="chevron-right" small />
				</Link>
				<div className="callout pad-x">
					<Icon name="lock" small />
					<p>{t.pushNote}</p>
				</div>
			</div>
		</div>
	);
}

/** People you blocked, most recent first (GetBlockedUsers), with Bỏ chặn. */
function BlockedSettings() {
	const copy = useScreensCopy();
	const { locale } = useI18n();
	const { remote, toasts } = useServices();
	const [state, reload, update] = useLoad(blockedData(remote));
	const loader = useLoader(state.status === "loading", copy.common.loading);
	const [busy, setBusy] = useState(0);
	const t = copy.blocked;

	const more = () => {
		if (state.status !== "ready" || state.value.nextCursor === "") return;
		remote.blockedUsers(state.value.nextCursor).then(
			(page) => update((current) => ({ items: [...current.items, ...page.items], nextCursor: page.nextCursor })),
			() => toasts.show(copy.common.failed),
		);
	};

	const unblock = ({ person }: BlockedPerson) => {
		setBusy(person.id);
		remote.unblock(person.id).then(
			() => {
				update((current) => ({ ...current, items: current.items.filter((item) => item.person.id !== person.id) }));
				toasts.show(t.unblocked(person.name));
				setBusy(0);
			},
			() => {
				setBusy(0);
				toasts.show(copy.common.failed);
			},
		);
	};

	if (loader !== null) return loader;
	return (
		<div className="set-body">
			<div className="card">
				{state.status !== "ready" ? (
					<div className="banner error" role="alert">
						<Icon name="alert" small />
						<span className="grow">{copy.common.loadFailed}</span>
						<button type="button" className="btn btn-sm" onClick={reload}>
							{copy.common.retry}
						</button>
					</div>
				) : state.value.items.length > 0 ? (
					<ul className="plain">
						{state.value.items.map((entry) => (
							<li className="row pad-x" key={entry.person.id}>
								<ChatAvatar id={entry.person.id} name={entry.person.name} photoOf={entry.person.id} photoId={entry.person.photoId} bot={entry.person.isBot} />
								<span className="grow">
									{entry.person.name} {entry.person.isBot && <span className="tag">{copy.info.bot}</span>}
									<small>{t.blockedOn(entry.person.username, fullDate(entry.blockedAt, locale))}</small>
								</span>
								<button
									type="button"
									className="btn btn-sm"
									aria-busy={busy === entry.person.id}
									disabled={busy !== 0}
									onClick={() => unblock(entry)}
								>
									{busy === entry.person.id ? t.unblocking : t.unblock}
								</button>
							</li>
						))}
						{state.value.nextCursor !== "" && (
							<li className="pad-x">
								<button type="button" className="see-all" onClick={more}>
									{t.more}
								</button>
							</li>
						)}
					</ul>
				) : (
					<div className="empty">
						<Icon name="ban" />
						<strong>{t.emptyTitle}</strong>
						<span>{t.blockHint}</span>
					</div>
				)}
			</div>
			<p className="note">{t.note}</p>
		</div>
	);
}

type PermissionState = NotificationPermission | "unsupported";

function currentPermission(): PermissionState {
	return typeof Notification === "undefined" ? "unsupported" : Notification.permission;
}

/** The browser's permission (top banner), per chat type on/off and preview, sound and badge (#notifications). */
function NotificationSettings() {
	const copy = useScreensCopy();
	const t = copy.notifications;
	const [permission, setPermission] = useState<PermissionState>(currentPermission);
	const ask = () => {
		requestNotificationPermission().then(setPermission, () => setPermission(currentPermission()));
	};
	return (
		<>
			{permission === "default" && (
				<div className="banner warn">
					<Icon name="alert-triangle" small />
					<span className="grow">{t.denied}</span>
					<button type="button" className="btn btn-sm" onClick={ask}>
						{t.allow}
					</button>
				</div>
			)}
			{permission === "denied" && (
				<div className="banner warn">
					<Icon name="alert-triangle" small />
					<span className="grow">{t.blockedByBrowser}</span>
				</div>
			)}
			{permission === "unsupported" && (
				<div className="banner warn">
					<Icon name="alert-triangle" small />
					<span className="grow">{t.unsupported}</span>
				</div>
			)}
			{permission === "granted" && (
				<div className="banner ok" role="status">
					<Icon name="check" small />
					<span className="grow">{t.granted}</span>
				</div>
			)}
			<NotificationOptions onPermission={setPermission} />
		</>
	);
}

const CHAT_TYPES = [
	{ icon: "user", enabled: "privateEnabled", preview: "privatePreview" },
	{ icon: "users", enabled: "groupsEnabled", preview: "groupsPreview" },
	{ icon: "megaphone", enabled: "channelsEnabled", preview: "channelsPreview" },
] as const satisfies readonly { icon: IconName; enabled: keyof CoreNotificationSettings; preview: keyof CoreNotificationSettings }[];

/** This device's Web Push, the synced settings (Get/SetNotificationSettings) and the device-only sound in the open chat. */
function NotificationOptions({ onPermission }: { onPermission: (permission: NotificationPermission) => void }) {
	const copy = useScreensCopy();
	const { store, self, toasts } = useServices();
	const synced = useNotificationSettings();
	const inChat = useSoundInChat(self.id);
	const pushed = usePushOnDevice(self.id);
	// The store keeps the settings; the first load is started by the route (messaging-root.tsx).
	const [load, reload] = useLoad(notificationSettingsData(store));
	const loader = useLoader(load.status === "loading", copy.common.loading);
	// Changes on their way to the server, shown at once.
	const [pending, setPending] = useState<Partial<CoreNotificationSettings>>({});
	const t = copy.notifications;

	if (loader !== null) return loader;
	if (load.status !== "ready") return <LoadFailed onRetry={reload} />;

	const settings: CoreNotificationSettings = { ...synced, ...pending };
	const save = (change: Partial<CoreNotificationSettings>) => {
		setPending((current) => ({ ...current, ...change }));
		const done = () =>
			setPending((current) => Object.fromEntries(Object.entries(current).filter(([key]) => !(key in change))));
		store.setNotificationSettings(change).then(
			() => {
				done();
				toasts.show(t.saved);
			},
			() => {
				done();
				toasts.show(copy.common.failed);
			},
		);
	};
	const names = [t.private, t.groups, t.channels] as const;
	const hints = [t.privateHint, undefined, undefined] as const;
	const sounds: { value: NotificationSound; label: string }[] = [
		{ value: "default", label: t.soundDefault },
		{ value: "soft", label: t.soundSoft },
		{ value: "off", label: t.soundOff },
	];
	return (
		<div className="set-body">
			<DevicePush onPermission={onPermission} />
			<div className="card">
				<h2 className="card-title">{t.byType}</h2>
				{CHAT_TYPES.map((type, index) => {
					const name = names[index] ?? "";
					const hint = hints[index];
					const enabled = settings[type.enabled];
					return (
						<Fragment key={type.enabled}>
							<div className="row pad-x">
								<span className="device">
									<Icon name={type.icon} />
								</span>
								<span className="grow">
									{name}
									{hint !== undefined && <small>{hint}</small>}
								</span>
								<Switch checked={enabled} label={t.typeSwitch(name)} onChange={(on) => save({ [type.enabled]: on })} />
							</div>
							<div className="row pad-x sub-row">
								<span className="grow">
									{t.preview}
									{!settings[type.preview] && <small>{t.previewOff}</small>}
								</span>
								<Switch
									checked={settings[type.preview]}
									disabled={!enabled}
									label={t.previewSwitch(name)}
									onChange={(on) => save({ [type.preview]: on })}
								/>
							</div>
						</Fragment>
					);
				})}
			</div>
			<div className="card">
				<h2 className="card-title">{t.soundAndCount}</h2>
				<div className="row opt-row">
					<span className="grow">{t.sound}</span>
					<Choice<NotificationSound> label={t.sound} value={settings.sound} options={sounds} onChange={(sound) => save({ sound })} />
				</div>
				<div className="row pad-x">
					<span className="grow">
						{t.soundInChat}
						<small>{t.soundInChatHint}</small>
					</span>
					<Switch checked={inChat} label={t.soundInChat} onChange={(on) => setSoundInChat(self.id, on)} />
				</div>
				<div className="row pad-x">
					<span className="grow">
						{t.badgeMuted}
						<small>{t.badgeMutedHint}</small>
					</span>
					<Switch checked={settings.badgeMuted} label={t.badgeMuted} onChange={(on) => save({ badgeMuted: on })} />
				</div>
			</div>
			<p className="note">{pushed ? t.whileClosed : t.whileOpen}</p>
		</div>
	);
}

/**
 * Language and theme (the shared switches of every hoandat.com app, as in
 * the footer of the public pages), and message text size kept on this
 * device (#appearance).
 */
function AppearanceSettings() {
	const copy = useScreensCopy();
	const { locale, followStoredLocale } = useI18n();
	const [size, pickSize] = useState(storedFontSize);
	const [scale, pickScale] = useState(storedUiScale);
	const id = useDomId("font");
	const scaleId = useDomId("scale");
	const t = copy.appearance;
	return (
		<div className="set-body">
			<div className="card pad" data-id="appearance-switches">
				<h2 className="card-title flush">{t.languageAndTheme}</h2>
				{/* The native app keeps its choice in its own WebView: no other app follows it there. */}
				{import.meta.env.VITE_NATIVE !== "true" && <p className="note">{t.sharedHint}</p>}
				<div className="shared-switches">
					<LanguageSwitch locale={locale} locales={LOCALES} domain={brand.domain} onLocaleChange={followStoredLocale} />
					<ThemeSwitch locale={locale} domain={brand.domain} legacyThemeKey={LEGACY_THEME_KEY} />
				</div>
			</div>
			<div className="card pad">
				<div className="size-head">
					<label htmlFor={scaleId}>{t.uiScale}</label>
					<output htmlFor={scaleId} className="mono">
						{t.percent(scale)}
					</output>
				</div>
				<div className="size-row">
					<span className="a-small" aria-hidden="true">
						A
					</span>
					<input
						id={scaleId}
						type="range"
						min={SCALE_MIN}
						max={SCALE_MAX}
						step={SCALE_STEP}
						value={scale}
						onChange={(event) => {
							const next = Number(event.target.value);
							setUiScale(next);
							pickScale(next);
						}}
					/>
					<span className="a-big" aria-hidden="true">
						A
					</span>
				</div>
				<p className="note">{t.uiScaleHint}</p>
			</div>
			<div className="card pad">
				<div className="size-head">
					<label htmlFor={id}>{t.fontSize}</label>
					<output htmlFor={id} className="mono">
						{t.px(size)}
					</output>
				</div>
				<div className="size-row">
					<span className="a-small" aria-hidden="true">
						A
					</span>
					<input
						id={id}
						type="range"
						min={FONT_MIN}
						max={FONT_MAX}
						step={1}
						value={size}
						onChange={(event) => {
							const next = Number(event.target.value);
							setFontSize(next);
							pickSize(next);
						}}
					/>
					<span className="a-big" aria-hidden="true">
						A
					</span>
				</div>
				<div className="size-preview" aria-hidden="true">
					<div className="msg">
						<ChatAvatar id={7} name={t.previewName} size="sm" />
						<div className="bubble">
							<span className="who">{t.previewName}</span>
							<p>
								{t.previewTheirs}
								<span className="stamp">{clock(1_760_000_520, locale)}</span>
							</p>
						</div>
					</div>
					<div className="msg mine">
						<div className="bubble">
							<p>
								{t.previewMine}
								<span className="stamp">{clock(1_760_000_580, locale)}</span>
							</p>
						</div>
					</div>
				</div>
			</div>
		</div>
	);
}

type KeyOs = "mac" | "pc";

/** One key of a shortcut; "mod" and "alt" follow the platform (⌘/⌥ on macOS, Ctrl/Alt elsewhere). */
function Key({ name, os }: { name: string; os: KeyOs }) {
	const label = name === "mod" ? (os === "mac" ? "⌘" : "Ctrl") : name === "alt" ? (os === "mac" ? "⌥" : "Alt") : name;
	return <kbd>{label}</kbd>;
}

/** The keys that work in the web app (#shortcuts); ⌘/Ctrl+/ opens this tab from anywhere. */
function ShortcutSettings() {
	const copy = useScreensCopy();
	const [os, setOs] = useState<KeyOs>(() => (/Mac|iPhone|iPad/.test(navigator.userAgent) ? "mac" : "pc"));
	const t = copy.shortcuts;
	const rows = (items: readonly { label: string; hint?: string; keys: readonly (readonly string[])[]; joiner?: string; text?: string }[]) =>
		items.map((item) => (
			<div className="key-row" key={item.label}>
				<dt>
					{item.label}
					{item.hint !== undefined && <small>{item.hint}</small>}
				</dt>
				<dd>
					{item.text !== undefined && <span>{item.text}</span>}
					{item.keys.map((combo, index) => (
						<Fragment key={combo.join("+")}>
							{index > 0 && <span>{item.joiner ?? t.or}</span>}
							{combo.map((key) => (
								<Key key={key} name={key} os={os} />
							))}
						</Fragment>
					))}
				</dd>
			</div>
		));
	return (
		<div className="set-body">
			<div className="set-tools">
				<Choice<KeyOs>
					label={t.keyStyle}
					value={os}
					options={[
						{ value: "mac", label: t.mac },
						{ value: "pc", label: t.pc },
					]}
					onChange={setOs}
				/>
			</div>
			<p className="lede">
				<Icon name="command" small />
				<span>
					{t.ledeBefore} <Key name="mod" os={os} />
					<kbd>/</kbd> {t.ledeAfter}
				</span>
			</p>
			<div className="card">
				<h2 className="card-title">{t.findMove}</h2>
				<dl className="keys">
					{rows([
						{ label: t.search, keys: [["mod", "K"], ["mod", "F"]] },
						{ label: t.upDown, keys: [["alt", "↑"], ["alt", "↓"]], joiner: "/" },
						{ label: t.folders, keys: [["mod", "1"], ["6"]], joiner: "…" },
						{ label: t.list, keys: [["mod", "/"]] },
						...(isPictureInPictureSupported()
							? [
									{ label: t.compactWindow, keys: [["alt", "P"]] },
									{ label: t.compactPin, keys: [["alt", "Shift", "P"]] },
								]
							: []),
					])}
				</dl>
			</div>
			<div className="card">
				<h2 className="card-title">{t.compose}</h2>
				<dl className="keys">
					{rows([
						{ label: t.send, keys: [["Enter"]] },
						{ label: t.newline, keys: [["Shift", "Enter"]] },
						{ label: t.editLast, hint: t.editLastHint, keys: [["↑"]] },
						{ label: t.markdown, hint: t.markdownHint, keys: [], text: t.markdownKeys },
						{ label: t.styles, keys: [["mod", "B"], ["mod", "I"], ["mod", "U"]], joiner: "/" },
						{ label: t.strike, keys: [["mod", "Shift", "X"]] },
						{ label: t.code, keys: [["mod", "Shift", "M"]] },
						{ label: t.spoiler, keys: [["mod", "Shift", "P"]] },
						{ label: t.reply, keys: [], text: t.doubleClick },
						{ label: t.escape, keys: [["Esc"]] },
						...(canShareScreen() ? [{ label: t.screenshot, keys: [["alt", "S"]] }] : []),
						...(canRecordScreen() ? [{ label: t.recordScreen, keys: [["alt", "R"]] }] : []),
					])}
				</dl>
			</div>
		</div>
	);
}
