/** The intel sources as devices get them (ChatIntelState). */
import type { MessageInitShape } from "@bufbuild/protobuf";
import { ChatIntelItemState, type ChatIntelStateSchema } from "@achoo254/chat-proto/remote/remote";
import type { IntelItemView, IntelState } from "./intel-sources.ts";

const STATES: Readonly<Record<IntelState, ChatIntelItemState>> = {
	active: ChatIntelItemState.ACTIVE,
	hidden: ChatIntelItemState.HIDDEN,
	error: ChatIntelItemState.ERROR,
	"no-key": ChatIntelItemState.NO_KEY,
	"signed-out": ChatIntelItemState.SIGNED_OUT,
};

export function chatIntelStateBody(items: readonly IntelItemView[]): MessageInitShape<typeof ChatIntelStateSchema> {
	return { items: items.map((i) => ({ chatId: BigInt(i.chatId), title: i.title, app: i.app, state: STATES[i.state] })) };
}
