// «Đưa vào ô soạn tin» (or «Dùng cho thẻ gợi ý») under a text of the AI in the Chat app's AI panel.
import { useEffect, useState } from "react";
import { Icon } from "../../components/screen-icons.tsx";
import type { MachinesCopy } from "../copy-vi.ts";
import type { UseText } from "./use-text-context.ts";

/** How long the button says the text went in. */
const USED_MS = 2_000;

/**
 * Once the text went in, the button itself says so for a moment (a notice elsewhere would cover the composer it went
 * into), then offers it again. `plain`: the text is not the AI's markdown (a draft written for the chat).
 */
export function UseTextButton({ text, onUseText, t, forCard = false, plain = false }: { text: string; onUseText: UseText; t: MachinesCopy; forCard?: boolean; plain?: boolean }) {
	const [used, setUsed] = useState(false);
	useEffect(() => {
		if (!used) return;
		const timer = window.setTimeout(() => setUsed(false), USED_MS);
		return () => window.clearTimeout(timer);
	}, [used]);
	return (
		<button
			type="button"
			className="btn btn-sm"
			aria-live="polite"
			onClick={() => {
				void onUseText(text, plain).then((went) => {
					if (went) setUsed(true);
				});
			}}
		>
			<Icon name={used ? "check" : "edit"} small />
			{forCard ? (used ? t.transcript.usedForCard : t.transcript.useForCard) : used ? t.transcript.usedText : t.transcript.useText}
		</button>
	);
}
