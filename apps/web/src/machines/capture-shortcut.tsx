// ⌥S / Alt+S from any app while Chat is open: every open page asks "this
// computer" (native-capture.ts) to hold the shortcut, and tunelo-capture
// opens its overlay without waiting for the page. What the user adds to the
// tray comes to the page that was in front last, into the chat it shows. The
// machine lets the shortcut go with the last page. Loaded once Chat is up.
import { useEffect, useEffectEvent } from "react";
import { useServices } from "../messaging/data/services.tsx";
import { useScreensCopy } from "../messaging/copy/use-screens-copy.ts";
import { captureTray } from "../messaging/media/media-state.ts";
import { useHubSlot } from "./link/connection-provider.tsx";
import { holdCaptureShortcut, hubOf, resolveCaptureTarget } from "./native-capture.ts";

export default function CaptureShortcut() {
	const slot = useHubSlot();
	const { transport, toasts } = useServices();
	const copy = useScreensCopy();
	const onPicture = useEffectEvent((file: File | null) => {
		const add = captureTray.get();
		if (file !== null && add !== null) add(file);
		// No chat to put it in: tunelo-capture always copies the picture too.
		else toasts.show(copy.composer.shotOnClipboard);
	});

	useEffect(() => {
		let live = true;
		let finding = false;
		let held: { readonly ref: string; readonly release: () => void } | null = null;
		// Again whenever the page comes to the front: the machine may have come online, or another one been picked.
		const find = () => {
			if (finding) return;
			finding = true;
			// Inside the promise: a browser without the links' storage only goes without the shortcut.
			Promise.resolve()
				.then(() => hubOf(slot, transport, ""))
				.then(async (hub) => ({ hub, target: await resolveCaptureTarget(hub) }))
				.then(
					({ hub, target }) => {
						if (!live) return;
						const ref = target.kind === "native" ? target.machine.ref : null;
						// A machine out of reach for a moment keeps its hold, which comes back with the link.
						if (ref === null || ref === held?.ref) return;
						held?.release();
						held = { ref, release: holdCaptureShortcut(hub, ref, onPicture) };
					},
					() => undefined,
				)
				.finally(() => {
					finding = false;
				});
		};
		find();
		window.addEventListener("focus", find);
		return () => {
			live = false;
			window.removeEventListener("focus", find);
			held?.release();
		};
	}, [slot, transport]);
	return null;
}
