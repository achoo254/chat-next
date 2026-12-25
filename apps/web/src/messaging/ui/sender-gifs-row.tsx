// The switch that shows or hides the GIFs and stickers one person sends in Telegram chats,
// in the info column of the private chat with them. In a group the message
// menu does it (message-menu.tsx). A hidden one is a small button in its
// message (media/media-content.tsx).
import { Icon } from "../../components/screen-icons.tsx";
import { useScreensCopy } from "../copy/use-screens-copy.ts";
import { setGifsHiddenFrom, useGifsHiddenFrom } from "../data/device-settings.ts";
import { useServices } from "../data/services.tsx";
import { Switch } from "./parts.tsx";

export function SenderGifsRow({ userId }: { userId: number }) {
	const copy = useScreensCopy();
	const { store } = useServices();
	const hidden = useGifsHiddenFrom(store.selfId, userId);
	return (
		<div className="row">
			<Icon name="photo" />
			<span className="grow">
				{copy.info.telegramGifs}
				<small>{copy.info.telegramGifsHint}</small>
			</span>
			<Switch checked={!hidden} label={copy.info.telegramGifs} onChange={(on) => setGifsHiddenFrom(store.selfId, userId, !on)} />
		</div>
	);
}
