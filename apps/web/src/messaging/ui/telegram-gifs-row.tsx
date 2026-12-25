// The switch that shows or hides the GIFs of every Telegram chat on this
// device: in the info column of such a chat and on the Telegram account's
// card in Settings. A hidden GIF is a small button in its message
// (media/media-content.tsx).
import { Icon } from "../../components/screen-icons.tsx";
import { useScreensCopy } from "../copy/use-screens-copy.ts";
import { setTelegramGifsShown, useTelegramGifsShown } from "../data/device-settings.ts";
import { useServices } from "../data/services.tsx";
import { Switch } from "./parts.tsx";

export function TelegramGifsRow() {
	const copy = useScreensCopy();
	const { self } = useServices();
	const shown = useTelegramGifsShown(self.id);
	return (
		<div className="row">
			<Icon name="photo" />
			<span className="grow">
				{copy.info.telegramGifs}
				<small>{copy.info.telegramGifsHint}</small>
			</span>
			<Switch checked={shown} label={copy.info.telegramGifs} onChange={(on) => setTelegramGifsShown(self.id, on)} />
		</div>
	);
}
