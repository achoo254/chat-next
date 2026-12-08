// The art kept from the previous knowledge base (chosen 01/12/2026): the
// illustrations of the empty, error, offline, AI-off and private states plus
// "cannot be opened". The files are copies of kb-next's art, scaled to twice
// the size they show at. Since 07/12/2026 also its 16 crystals (one for each
// root branch of «Mục lục», copied as they were with their 336 px copies)
// and its 36 planets (one for each document, scaled to 144 px). Since
// 08/12/2026 two crystals drawn for topics the old ones did not fit: «git»
// (source repositories) and «api». Imported by
// Knowledge's screens only, so the files ship with its lazy chunk.
import illAiCore from "./assets/ill-ai-core.webp";
import illBlackhole from "./assets/ill-blackhole.webp";
import illCrystalCracked from "./assets/ill-crystal-cracked.webp";
import illPlanetOffline from "./assets/ill-planet-offline.webp";
import illTelescopeEmpty from "./assets/ill-telescope-empty.webp";
import illVaultLock from "./assets/ill-vault-lock.webp";
import type { KbDocument } from "./kb-api.ts";
import { guessCrystal } from "./kb-crystal-guess.ts";
import { rootBranchOf } from "./kb-toc.ts";

/** The state illustrations, by the state they stand for. */
export const STATE_ART = {
	empty: illTelescopeEmpty,
	error: illCrystalCracked,
	offline: illPlanetOffline,
	aiOff: illAiCore,
	private: illVaultLock,
	gone: illBlackhole,
} as const;

export type StateArt = keyof typeof STATE_ART;

const CRYSTAL_FILES = import.meta.glob<string>("./assets/crystals/*.webp", { eager: true, import: "default" });
const PLANET_FILES = import.meta.glob<string>("./assets/planets/*.webp", { eager: true, import: "default" });

function file(files: Record<string, string>, path: string): string {
	const url = files[path];
	if (url === undefined) throw new Error(`missing Knowledge art ${path}`);
	return url;
}

export const CRYSTAL_KEYS = [
	"networking",
	"kubernetes",
	"linux",
	"observability",
	"docker",
	"weekly",
	"personal",
	"cloud",
	"ai",
	"database",
	"devops",
	"email",
	"legal",
	"marketing",
	"security",
	"webdev",
	"git",
	"api",
] as const;

export type CrystalKey = (typeof CRYSTAL_KEYS)[number];

export interface CrystalArt {
	/** 336 px, what the grid shows. */
	readonly small: string;
	/** 480 px, for dense screens. */
	readonly large: string;
}

function isCrystal(key: string): key is CrystalKey {
	return (CRYSTAL_KEYS as readonly string[]).includes(key);
}

/** The crystal chosen for each root branch, by the branch in lower case; unknown crystals are left out. */
export function crystalChoices(art: readonly { readonly branch: string; readonly crystal: string }[]): ReadonlyMap<string, CrystalKey> {
	const out = new Map<string, CrystalKey>();
	for (const a of art) {
		const branch = a.branch.trim().toLowerCase();
		const crystal = a.crystal.trim().toLowerCase();
		if (branch !== "" && isCrystal(crystal) && !out.has(branch)) out.set(branch, crystal);
	}
	return out;
}

/**
 * The crystal key of a root branch: the one the machine chose for it, unless
 * that is «personal» and the name says otherwise; else the one its name
 * suggests; else one picked by the name, the same on every device, so the
 * grid never shows one crystal for every branch.
 */
export function crystalKeyFor(branch: string, choices: ReadonlyMap<string, CrystalKey>): CrystalKey {
	const chosen = choices.get(branch.trim().toLowerCase());
	if (chosen !== undefined && chosen !== "personal") return chosen;
	const guessed = guessCrystal(branch);
	if (guessed !== undefined) return guessed;
	if (chosen !== undefined) return chosen;
	return CRYSTAL_KEYS[stableHash(branch.trim().toLowerCase().normalize("NFC")) % CRYSTAL_KEYS.length] ?? "personal";
}

/** The crystal art of a root branch (crystalKeyFor). */
export function crystalFor(branch: string, choices: ReadonlyMap<string, CrystalKey>): CrystalArt {
	const key = crystalKeyFor(branch, choices);
	return { small: file(CRYSTAL_FILES, `./assets/crystals/crystal-${key}-336.webp`), large: file(CRYSTAL_FILES, `./assets/crystals/crystal-${key}.webp`) };
}

export const PLANET_COLOURS = ["blue", "crimson", "cyan", "ember", "emerald", "gold", "ice", "indigo", "lime", "magenta", "rose", "violet"] as const;
export const PLANET_KINDS = ["plain", "banded", "rocky"] as const;

export interface PlanetChoice {
	readonly colour: (typeof PLANET_COLOURS)[number];
	readonly kind: (typeof PLANET_KINDS)[number];
}

/** FNV-1a, 32 bits: the same text gives the same number on every device. */
export function stableHash(text: string): number {
	let hash = 0x811c9dc5;
	for (const ch of text) {
		hash ^= ch.codePointAt(0) ?? 0;
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash;
}

/** A document's planet: its colour from its root branch (its id without tags), its kind from its id. */
export function planetFor(document: Pick<KbDocument, "id" | "tags">): PlanetChoice {
	const branch = rootBranchOf(document).normalize("NFC");
	const colour = PLANET_COLOURS[stableHash(branch === "" ? document.id : branch) % PLANET_COLOURS.length] ?? "blue";
	const kind = PLANET_KINDS[stableHash(document.id) % PLANET_KINDS.length] ?? "plain";
	return { colour, kind };
}

/** The image of a planet. */
export function planetUrl({ colour, kind }: PlanetChoice): string {
	return file(PLANET_FILES, `./assets/planets/planet-${colour}${kind === "plain" ? "" : `-${kind}`}.webp`);
}
