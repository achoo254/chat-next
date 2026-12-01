// The art kept from the previous knowledge base (chosen 01/12/2026): the
// crystal of each of the 14 topics, and the illustrations of the empty,
// error, offline, AI-off and private states plus "cannot be opened". The
// space background, document planets and orbits are not kept. The files are
// copies of kb-next's art, scaled to twice the size they show at.
import crystalAi from "./assets/crystal-ai.webp";
import crystalCloud from "./assets/crystal-cloud.webp";
import crystalDatabase from "./assets/crystal-database.webp";
import crystalDevops from "./assets/crystal-devops.webp";
import crystalDocker from "./assets/crystal-docker.webp";
import crystalEmail from "./assets/crystal-email.webp";
import crystalKubernetes from "./assets/crystal-kubernetes.webp";
import crystalLegal from "./assets/crystal-legal.webp";
import crystalLinux from "./assets/crystal-linux.webp";
import crystalMarketing from "./assets/crystal-marketing.webp";
import crystalNetworking from "./assets/crystal-networking.webp";
import crystalObservability from "./assets/crystal-observability.webp";
import crystalSecurity from "./assets/crystal-security.webp";
import crystalWebdev from "./assets/crystal-webdev.webp";
import illAiCore from "./assets/ill-ai-core.webp";
import illBlackhole from "./assets/ill-blackhole.webp";
import illCrystalCracked from "./assets/ill-crystal-cracked.webp";
import illPlanetOffline from "./assets/ill-planet-offline.webp";
import illTelescopeEmpty from "./assets/ill-telescope-empty.webp";
import illVaultLock from "./assets/ill-vault-lock.webp";
import { foldName } from "./kb-model.ts";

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

/**
 * A topic's crystal by the names its Space had (Vietnamese and English):
 * the Spaces became Library collections under the same names. Folded to
 * lower case without accents, so a name edited only in case or accents
 * keeps its crystal.
 */
const CRYSTALS: Readonly<Record<string, string>> = {
	cloud: crystalCloud,
	docker: crystalDocker,
	kubernetes: crystalKubernetes,
	linux: crystalLinux,
	networking: crystalNetworking,
	observability: crystalObservability,
	"bao mat ha tang": crystalSecurity,
	"infrastructure security": crystalSecurity,
	"co so du lieu": crystalDatabase,
	databases: crystalDatabase,
	"ha tang email": crystalEmail,
	"email infrastructure": crystalEmail,
	"lap trinh web & api": crystalWebdev,
	"web & api development": crystalWebdev,
	"ci/cd & tu dong hoa": crystalDevops,
	"ci/cd & automation": crystalDevops,
	"ai cho ky su": crystalAi,
	"ai for engineers": crystalAi,
	"marketing ky thuat & insight": crystalMarketing,
	"technical marketing & insights": crystalMarketing,
	"phap ly & tieu chuan an ninh mang": crystalLegal,
	"cybersecurity law & standards": crystalLegal,
};

/** The crystal of a topic collection, or null for any other collection. */
export function crystalFor(name: string): string | null {
	return CRYSTALS[foldName(name)] ?? null;
}
