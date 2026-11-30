# shellcheck shell=bash
# Sourced by the root scripts under /opt/chat/infra (bash). Root reads, installs or runs from a release
# tree only when no other user could have placed or changed anything in it.

# Succeeds only when $1 is a directory (not a link to one) and every entry under it, itself included, is a
# plain directory or a regular file with a single link, owned by root:root, writable by nobody else and
# without a set-user-ID or set-group-ID bit. A failing `find` fails the check rather than passing it.
root_only_tree() {
	local dir="$1" found
	[ -d "$dir" ] && [ ! -L "$dir" ] || return 1
	found="$(find "$dir" \( \( ! -type f ! -type d \) -o \( -type f -links +1 \) \
		-o ! -user root -o ! -group root -o -perm /022 -o -perm /6000 \) -print -quit)" || return 1
	[ -z "$found" ]
}

# Succeeds only when the directory $1 itself (not its content) is root:root and writable by nobody else, so
# no other user can swap the entries in it.
root_only_dir() {
	local dir="$1" found
	[ -d "$dir" ] && [ ! -L "$dir" ] || return 1
	found="$(find "$dir" -maxdepth 0 \( ! -user root -o ! -group root -o -perm /022 \) -print)" || return 1
	[ -z "$found" ]
}

# Succeeds only when $1 is $2/releases/<release id> and the whole path to it can be trusted: $2 and
# $2/releases root-only directories, the release a root-only tree.
trusted_release() {
	local rel="$1" root="$2"
	[[ "$rel" == "$root"/releases/* ]] || return 1
	[[ "${rel#"$root"/releases/}" =~ ^[0-9]{8}-[0-9]{6}-[0-9a-f]{12}(-dirty)?$ ]] || return 1
	root_only_dir "$root" && root_only_dir "$root/releases" && root_only_tree "$rel"
}
