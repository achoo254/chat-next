// «Thêm vào danh bạ» for a person of the user's Telegram or Zalo accounts: an
// item of the person card (mention-menu.tsx) and a row of a synced private
// chat's info column (info-panel.tsx). It opens the profile dialog with the
// person's name filled in; the dialog edits the profile when one exists. Who
// is such a person is the server's to say for sure (it refuses anyone else);
// here a synced chat with them, or the synced chat they were mentioned in,
// is enough to offer it.
import type { Chat } from "@achoo254/chat-core";
import { Icon } from "../../components/screen-icons.tsx";
import { useUi } from "./ui-context.tsx";
import { useReplyCopy } from "./use-reply-copy.ts";

/** The chat is synced with Telegram or Zalo, whose people may have a contact profile. */
export function isProfileApp(chat: Pick<Chat, "externalApp"> | null | undefined): boolean {
	return profileApp(chat) !== null;
}

/** The app of a chat synced with Telegram or Zalo; null for any other chat. */
export function profileApp(chat: Pick<Chat, "externalApp"> | null | undefined): "telegram" | "zalo" | null {
	const app = chat?.externalApp;
	return app === "telegram" || app === "zalo" ? app : null;
}

/** The person card's item. */
export function AddProfileItem({ userId, name, onDone }: { userId: number; name: string; onDone: () => void }) {
	const t = useReplyCopy();
	const ui = useUi();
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

/** The info column's row, naming the app: the contact list's own «Thêm vào danh bạ» is just above. */
export function AddProfileRow({ userId, name, app }: { userId: number; name: string; app: "telegram" | "zalo" }) {
	const t = useReplyCopy();
	const ui = useUi();
	return (
		<button type="button" className="row link-row" data-id="info-add-profile" onClick={() => ui.dialog.set({ kind: "contactProfile", userId, prefill: { displayName: name } })}>
			<Icon name="user-plus" />
			<span className="grow">{t.person.addTo(t.apps[app])}</span>
			<Icon name="chevron-right" small />
		</button>
	);
}
