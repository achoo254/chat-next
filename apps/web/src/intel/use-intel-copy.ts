import { lazyCopy } from "../i18n/i18n.tsx";
import { viIntel } from "./copy-vi.ts";

/**
 * Copy of «Tình báo» in the current UI language. Vietnamese ships with the
 * screen; other languages load the first time they are needed (the screen
 * suspends meanwhile).
 */
export const useIntelCopy = lazyCopy(viIntel, {
	en: () => import("./copy-en.ts").then((module) => module.enIntel),
	"zh-CN": () => import("./copy-zh-CN.ts").then((module) => module.zhCNIntel),
});
