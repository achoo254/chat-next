// The contact entry of a person of the user's Telegram or Zalo accounts: an
// item of the person card (mention-menu.tsx) and the contact line of profiles
// and info columns (contact-row.tsx). Without a contact profile it opens the
// profile dialog with the person's name filled in; with one it says so and
// opens the profile in Danh bạ. Until the profiles are in, nothing shows: an
// «add» there could be for someone already added. Who
// is such a person is the server's to say for sure (it refuses anyone else);
// here a synced chat with them, or the synced chat they were mentioned in,
// is enough to offer it. Loaded on demand by both, so its copy stays out of
// their chunks; each renders nothing for an app with no contact profiles.
import { Icon } from "../../components/screen-icons.tsx";
import { navigate, paths } from "../../router.tsx";
import { useScreensCopy } from "../copy/use-screens-copy.ts";
import { useContactProfiles } from "../data/contact-profiles.ts";
import { Glyph } from "./glyphs.tsx";
import { useUi } from "./ui-context.tsx";
import { useReplyCopy } from "./use-reply-copy.ts";

/** The chat is synced with Telegram or Zalo, whose people may have a contact profile. */
export function isProfileApp(chat: { readonly externalApp?: string | undefined } | null | undefined): boolean {
	return profileApp(chat) !== null;
}

/** The app of a chat synced with Telegram or Zalo; null for any other chat. */
export function profileApp(chat: { readonly externalApp?: string | undefined } | null | undefined): "telegram" | "zalo" | null {
	const app = chat?.externalApp;
	return app === "telegram" || app === "zalo" ? app : null;
}

/** The person card's item; `apps`: the apps of the synced chats the person is seen in. */
export function AddProfileItem({ userId, name, apps, onDone }: { userId: number; name: string; apps: readonly (string | undefined)[]; onDone: () => void }) {
	const t = useReplyCopy();
	const ui = useUi();
	const [, profiles] = useContactProfiles();
	if (profiles.status !== "ready" || !apps.some((app) => isProfileApp({ externalApp: app }))) return null;
	if (profiles.byId.has(userId)) {
		return (
			<button
				type="button"
				role="menuitem"
				data-id="person-open-profile"
				onClick={() => {
					onDone();
					navigate(paths.contacts(userId));
				}}
			>
				<Glyph name="user-check" />
				{t.person.open}
			</button>
		);
	}
	return (
		<button
			type="button"
			role="menuitem"
			data-id="person-add-profile"
			onClick={() => {
				onDone();
				ui.dialog.set({ kind: "contactProfile", userId, prefill: { displayName: name } });
			}}
		>
			<Icon name="user-plus" />
			{t.person.add}
		</button>
	);
}

/** The contact line of a person from `app`; nothing for an app with no contact profiles. */
export function ProfileRow({ userId, name, app }: { userId: number; name: string; app: string }) {
	const t = useReplyCopy();
	const copy = useScreensCopy();
	const ui = useUi();
	const [, profiles] = useContactProfiles();
	if (profiles.status !== "ready" || !isProfileApp({ externalApp: app })) return null;
	if (profiles.byId.has(userId)) {
		const open = () => {
			// The line may be in the profile dialog, which would stay over the contacts screen.
			ui.dialog.set(null);
			navigate(paths.contacts(userId));
		};
		return (
			<button type="button" className="row link-row" data-id="info-open-profile" onClick={open}>
				<Glyph name="user-check" />
				<span className="grow">
					{copy.contacts.inList}
					<small>{t.person.open}</small>
				</span>
				<Icon name="chevron-right" small />
			</button>
		);
	}
	return (
		<button type="button" className="row link-row" data-id="info-add-profile" onClick={() => ui.dialog.set({ kind: "contactProfile", userId, prefill: { displayName: name } })}>
			<Icon name="user-plus" />
			<span className="grow">{t.person.add}</span>
			<Icon name="chevron-right" small />
		</button>
	);
}
