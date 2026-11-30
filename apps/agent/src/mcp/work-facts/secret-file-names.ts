// Which files the work fact tools never show, even when a project tracks
// them: the one rule for local clones and GitLab, by name. It is made of the
// workspace's own names (workspace/paths.ts: dotenv files, .npmrc, .netrc,
// .pypirc, keys and certificate stores, ssh keys, and at any depth git
// internals and folders such as .ssh and .aws), plus data files named after
// credentials or secrets, with any suffix (secrets.prod.yaml,
// credentials.json.bak).
//
// The workspace hides a folder named "credentials" whole. Here the code that
// handles credentials is often what a question is about, so a folder named
// after credentials or secrets shows its source files, and nothing else.
// Templates such as .env.example stay readable, as in the workspace: a
// project commits them to name its variables, not to hold values, and
// redact() still runs on what is read.
import { isSecretName, secretKey } from "../../workspace/paths.ts";

export const SECRET_FILE = "that is a secret file by its name: it is never read";

const SOURCE_FILE = /[^.]\.([cm]?[jt]sx?|vue|svelte|go|py|rb|php|java|kts?|scala|groovy|swift|rs|cs|fs|dart|ex|exs|c|h|cc|cpp|hpp|m|mm)$/;
/** Pages and styles about credentials hold none. */
const PAGE_FILE = /[^.]\.(mdx?|html|s?css|svg)$/;
const CREDENTIAL_FILE = /credential|secret/;
/** A folder of credentials: the word alone, or with a suffix or prefix (secrets-prod). */
const CREDENTIAL_FOLDER = /(^|[._-])(credentials?|secrets?)($|[._-])/;
/** The names a store of them goes by, whatever is in it. */
const HIDDEN_STORE = /^\.(credentials?|secrets?)$/;

function isSecretFolder(name: string): boolean {
	return HIDDEN_STORE.test(name) || (isSecretName(name) && name !== "credentials");
}

function isSecretFile(name: string): boolean {
	return isSecretName(name) || (CREDENTIAL_FILE.test(name) && !SOURCE_FILE.test(name) && !PAGE_FILE.test(name));
}

/** The path of a file inside a project ("/" or "\" between parts) names a secret file, or lies in a secret folder. */
export function isSecretProjectPath(path: string): boolean {
	const parts = path.replaceAll("\\", "/").split("/").map(secretKey).filter((part) => part !== "");
	const file = parts.pop() ?? "";
	if (parts.some(isSecretFolder) || isSecretFile(file)) return true;
	return parts.some((folder) => CREDENTIAL_FOLDER.test(folder)) && !SOURCE_FILE.test(file);
}
