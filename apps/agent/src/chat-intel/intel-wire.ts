/** The intel sources as devices get them (ChatIntelState). */
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { ChatIntelStateSchema } from "@achoo254/chat-proto/remote/remote";
import type { IntelItemView } from "./intel-sources.ts";

export function chatIntelStateBody(items: readonly IntelItemView[]): MessageInitShape<typeof ChatIntelStateSchema> {
	return { items: items.map((i) => ({ chatId: BigInt(i.chatId), title: i.title, app: i.app })) };
}
