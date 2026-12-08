// The crystal a root branch of «Mục lục» wears when the owner's machine has
// not chosen one (branches older than the choice, or chosen «personal»): the
// first rule whose words appear in the branch name, Vietnamese marks aside.
// Rules run in order, so a name that holds two topics («Pháp lý & tiêu chuẩn
// an ninh mạng», «Lập trình web & API») takes the more specific one first.
// Pure functions only.

import type { CrystalKey } from "./kb-art.ts";

/** Words and phrases are written without marks, in lower case. */
const RULES: readonly (readonly [CrystalKey, readonly string[]])[] = [
	["git", ["repo", "git", "github", "gitlab", "gitlabs", "source code", "ma nguon"]],
	["legal", ["phap ly", "luat", "tieu chuan", "legal", "compliance", "nghi dinh", "thong tu", "iso"]],
	["security", ["bao mat", "an ninh", "security", "ssl", "tls", "firewall", "tuong lua", "xac thuc", "auth", "pentest", "cve"]],
	["kubernetes", ["kubernetes", "k8s", "helm", "k3s"]],
	["docker", ["docker", "compose", "container", "podman", "image"]],
	["observability", ["observability", "monitoring", "monitor", "giam sat", "log", "logging", "metric", "metrics", "prometheus", "grafana", "alert"]],
	["database", ["database", "co so du lieu", "csdl", "postgres", "postgresql", "mysql", "mariadb", "mongo", "mongodb", "redis", "sql"]],
	["devops", ["devops", "ci", "cd", "ci cd", "pipeline", "deploy", "trien khai", "ansible", "terraform", "van hanh", "bao tri"]],
	["cloud", ["cloud", "dam may", "aws", "gcp", "azure", "openstack", "vmware", "ceph", "luu tru", "storage"]],
	["webdev", ["web", "lap trinh", "frontend", "backend", "react", "vue", "javascript", "typescript", "node"]],
	["api", ["api", "rest", "graphql", "grpc", "webhook", "sdk"]],
	["networking", ["networking", "network", "mang", "dns", "giao thuc", "protocol", "tcp", "udp", "http", "nginx", "proxy", "vpn", "domain", "ten mien"]],
	["linux", ["linux", "ubuntu", "debian", "centos", "rocky", "almalinux", "bash", "shell", "systemd", "he dieu hanh"]],
	["email", ["email", "mail", "thu dien tu", "smtp", "imap"]],
	["marketing", ["marketing", "seo", "quang cao", "insight", "thuong hieu", "kinh doanh"]],
	["ai", ["ai", "llm", "claude", "gpt", "tri tue nhan tao", "machine learning", "agent"]],
	["weekly", ["weekly", "tuan", "bao cao", "tong ket"]],
	["personal", ["ca nhan", "personal", "ghi chu"]],
];

/** Lower case, Vietnamese marks and đ dropped, every run of other characters one space, padded with spaces. */
export function plainWords(text: string): string {
	const plain = text
		.normalize("NFD")
		.replace(/\p{Mn}/gu, "")
		.replace(/đ/giu, "d")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.trim();
	return ` ${plain} `;
}

/** The crystal whose words a branch name holds, or undefined when none does. */
export function guessCrystal(branch: string): CrystalKey | undefined {
	const words = plainWords(branch);
	for (const [crystal, phrases] of RULES) {
		if (phrases.some((p) => words.includes(` ${p} `))) return crystal;
	}
	return undefined;
}
