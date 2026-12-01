import { lazyCopy } from "../i18n/i18n.tsx";
import { viKb } from "./copy-vi.ts";

/**
 * Copy of the Knowledge screens in the current UI language. Vietnamese ships
 * with the screens; other languages load the first time they are needed (the
 * screen suspends meanwhile).
 */
export const useKbCopy = lazyCopy(viKb, {
	en: () => import("./copy-en.ts").then((module) => module.enKb),
	"zh-CN": () => import("./copy-zh-CN.ts").then((module) => module.zhCNKb),
});
