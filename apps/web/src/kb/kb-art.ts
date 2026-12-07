// The art kept from the previous knowledge base (chosen 01/12/2026): the
// illustrations of the empty, error, offline, AI-off and private states plus
// "cannot be opened". The files are copies of kb-next's art, scaled to twice
// the size they show at.
import illAiCore from "./assets/ill-ai-core.webp";
import illBlackhole from "./assets/ill-blackhole.webp";
import illCrystalCracked from "./assets/ill-crystal-cracked.webp";
import illPlanetOffline from "./assets/ill-planet-offline.webp";
import illTelescopeEmpty from "./assets/ill-telescope-empty.webp";
import illVaultLock from "./assets/ill-vault-lock.webp";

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
