import { lazyCopy } from "../../i18n/i18n.tsx";
import { viReply } from "./reply-copy-vi.ts";

/**
 * Copy of the reply assistant and the contact profiles in the current UI
 * language. Vietnamese ships with those screens; the other languages are
 * fetched the first time they are needed (the screen suspends meanwhile).
 */
export const useReplyCopy = lazyCopy(viReply, {
	en: () => import("./reply-copy-en.ts").then((module) => module.enReply),
	"zh-CN": () => import("./reply-copy-zh-CN.ts").then((module) => module.zhCNReply),
});
