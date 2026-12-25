#!/bin/sh
# Checks every commit of a git range, or the staged change, for secrets. Always looks for the key
# formats below, and runs gitleaks too when it is installed: it knows more, but not all of these.
# Usage: sh scripts/check/secrets.sh [--staged | base..head]   (default: origin/dev..HEAD)
set -eu
cd "$(git rev-parse --show-toplevel)"
target=${1:-origin/dev..HEAD}
keys='-----BEGIN (RSA |OPENSSH |EC |PGP )?PRIVATE KEY-----|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[A-Za-z0-9_-]{35}|oc_sk_[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}'
# these have hyphens inside, so without the start of a word they would match names like risk-of-...
keys="$keys|(^|[^A-Za-z0-9])sk-[a-z]+[0-9]*-[A-Za-z0-9_-]{20,}"
bad=0
# prints the place and the files, without the key, because the log of the CI is public
report() {
    echo "possible secret in $1${2:+: $(printf '%s' "$2" | tr '\n' ' ')}" >&2
    bad=1
}
# reads a diff; what it removes does not count
has_key() { LC_ALL=C grep -aEq -e "^\+.*($keys)|^\+(sk-[a-z]+[0-9]*-[A-Za-z0-9_-]{20,})"; }

if [ "$target" = --staged ]; then
    if git diff --cached -U0 --text --no-color --no-ext-diff --no-textconv | has_key; then
        report "the staged change" "$(git diff --cached --name-only --text -G"$keys")"
    fi
else
    # a key that a later commit removes stays in the history, so the ends are not enough
    commits=$(git rev-list "$target")
    for sha in $commits; do
        if git log -1 --no-color --format=%B "$sha" | sed 's/^/+/' | has_key; then
            report "the message of $(git rev-parse --short "$sha")" ""
        fi
        # -m: a merge can have a change that is in none of its parents
        if git show -m --format= -U0 --text --no-color --no-ext-diff --no-textconv "$sha" | has_key; then
            report "$(git rev-parse --short "$sha")" "$(git show -m --format= --name-only --text -G"$keys" "$sha" | sort -u)"
        fi
    done
fi
if command -v gitleaks >/dev/null 2>&1; then
    # it reads the output of git, and colors would hide a key from it
    n=${GIT_CONFIG_COUNT:-0}
    export "GIT_CONFIG_KEY_$n=color.diff" "GIT_CONFIG_VALUE_$n=false" "GIT_CONFIG_COUNT=$((n + 1))"
    if [ "$target" = --staged ]; then
        gitleaks git --staged --pre-commit --no-banner --redact . || bad=1
    else
        gitleaks git --no-banner --redact --log-opts="$target" . || bad=1
    fi
fi
[ "$bad" = 0 ] || {
    echo "remove the secret from every commit, and revoke it when it was pushed" >&2
    exit 1
}
