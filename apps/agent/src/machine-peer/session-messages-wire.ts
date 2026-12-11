/** A thread's waiting messages and allowed pairs as devices get them (SessionMessagesState). */
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { SessionMessagesStateSchema } from "@achoo254/chat-proto/remote/remote";
import type { MessagesView } from "./session-messages.ts";

/** A machine id of the account (decimal) as the wire carries it; 0 when there is none (the owner's forward). */
const machineIdOf = (id: string): bigint => (/^\d{1,19}$/.test(id) ? BigInt(id) : 0n);

export function sessionMessagesStateBody(view: MessagesView): MessageInitShape<typeof SessionMessagesStateSchema> {
  return {
    threadId: view.threadId,
    messages: view.messages.map((m) => ({
      id: m.id,
      fromMachineId: machineIdOf(m.fromMachineId),
      fromMachine: m.fromMachine,
      fromThread: m.fromThread,
      fromTitle: m.fromTitle,
      text: m.text,
      at: BigInt(m.at),
      expiresAt: BigInt(m.expiresAt),
    })),
    pairs: view.pairs.map((p) => ({ peerMachineId: machineIdOf(p.machineId), peerMachine: p.machine, peerThread: p.peerThread, peerTitle: p.peerTitle })),
  };
}
