#!/bin/sh
# Probes ai-jail's mounts, git protection, egress and limits with plain shell commands. No harness, no login, no model call.
# Usage: SPIKE_HOME=<dir with bin/ai-jail> sh spikes/acpx-cli/jail-probes.sh
set -u
: "${SPIKE_HOME:=$HOME/.cache/estafeta-spike}"
jail=$SPIKE_HOME/bin/ai-jail
t=$(mktemp -d "$SPIKE_HOME/probe.XXXXXX")
trap 'rm -rf "$t"' EXIT
mkdir -p "$t/neutral" "$t/scratch" "$t/ws/src" "$t/ws/target"
cd "$t/ws" || exit 1
git init -q . && echo a > src/a.txt && echo 'target/' > .gitignore
git add . && git -c user.name=x -c user.email=x@example.com commit -qm init
base="--clean --no-save-config --no-status-bar --exec --no-toolchains --no-mise --no-agent-state --no-gpu --no-display"
run() { label=$1; dir=$2; shift 2; echo "== $label"; (cd "$dir" && "$jail" $base "$@" </dev/null 2>&1 | tail -n 14); }

echoscratch() { echo "on the host: scratch holds [$(ls "$t/scratch")], target holds [$(ls "$t/ws/target")]"; rm -f "$t"/scratch/* "$t"/ws/target/*; }

probe='for p in src/new .git/HEAD .git/index .git/objects/x .git/refs/x .git/hooks/x .git/config target/x; do if ( : >> "$0/$p" ) 2>/dev/null; then echo "writable $p"; else echo "denied   $p"; fi; done'
run "defaults, launched in the workspace" "$t/ws" --rw-map "$t/scratch:$t/ws/target" -- sh -c "$probe" "$t/ws"
echoscratch
git -C "$t/ws" clean -fdq; rm -f "$t"/ws/.git/objects/x "$t"/ws/.git/refs/x "$t"/ws/.git/hooks/x
run "--protect-git-metadata" "$t/ws" --protect-git-metadata --rw-map "$t/scratch:$t/ws/target" -- sh -c "$probe" "$t/ws"
git -C "$t/ws" clean -fdq; rm -f "$t"/ws/.git/objects/x "$t"/ws/.git/refs/x "$t"/ws/.git/hooks/x
echoscratch
run "neutral launch, workspace read-only" "$t/neutral" --map "$t/ws" -- sh -c "$probe" "$t/ws"
# ai-jail ignores a writable map inside a read-only one
run "neutral launch, whole workspace read-only plus writable src and scratch" "$t/neutral" --map "$t/ws" --rw-map "$t/ws/src" --rw-map "$t/scratch:$t/ws/target" -- sh -c "$probe" "$t/ws"
# so each entry is mapped on its own; what is not mapped lands in the jail's tmpfs
run "neutral launch, one map per entry" "$t/neutral" --map "$t/ws/.git" --map "$t/ws/.gitignore" --rw-map "$t/ws/src" --rw-map "$t/scratch:$t/ws/target" -- sh -c "$probe; : > \"\$0/newtop\" && echo 'writable newtop'; mv \"\$0/.git\" \"\$0/g\" 2>/dev/null && echo 'renamed .git'; true" "$t/ws"
echo "on the host: scratch holds [$(ls "$t/scratch")], target holds [$(ls "$t/ws/target")], git sees [$(git -C "$t/ws" status --short | tr '\n' ' ')]"
git -C "$t/ws" clean -fdq
run "git status and log on the read-only workspace" "$t/neutral" --map "$t/ws" -- git -C "$t/ws" -c safe.directory='*' status --short

net='for h in api.anthropic.com api.openai.com opencode.ai registry.npmjs.org github.com example.com; do printf "%s " "$h"; curl -sS -o /dev/null -m 8 -w "%{http_code}\n" "https://$h/" 2>&1 | tail -n 1; done'
run "egress: no flags" "$t/neutral" -- sh -c "$net"
run "egress: --allow-host example.com" "$t/neutral" --allow-host example.com -- sh -c "$net"
run "egress: --no-network --allow-host example.com" "$t/neutral" --no-network --allow-host example.com -- sh -c "$net"
run "egress: direct, ignoring the proxy" "$t/neutral" --no-network --allow-host example.com -- curl -sS --noproxy '*' -m 5 -o /dev/null https://example.com/

cat > "$t/hosts.sh" <<'EOF'
for h in chatgpt.com api.openai.com api.anthropic.com opencode.ai googleapis.com registry.npmjs.org github.com pypi.org example.com; do
  c=$(curl -sS -o /dev/null -m 8 -w '%{http_code}' "https://$h/" 2>/dev/null)
  [ "$c" = 000 ] || printf '%s ' "$h"
done
echo
EOF
echo "== hosts that answer without --allow-host"
for h in codex claude opencode antigravity; do
  echo "--harness $h: $(cd "$t/neutral" && "$jail" $base --map "$t/hosts.sh" --harness $h -- sh "$t/hosts.sh" </dev/null 2>/dev/null)"
done
echo "toolchains on: $(cd "$t/neutral" && "$jail" --clean --no-save-config --no-status-bar --exec --no-mise --no-agent-state --map "$t/hosts.sh" -- sh "$t/hosts.sh" </dev/null 2>/dev/null)"
echo "toolchains on, --no-network --allow-host example.com: $(cd "$t/neutral" && "$jail" --clean --no-save-config --no-status-bar --exec --no-mise --no-agent-state --no-network --allow-host example.com --map "$t/hosts.sh" -- sh "$t/hosts.sh" </dev/null 2>/dev/null)"

git -C "$t/ws" worktree add -q "$t/wt" -b wt
wt='git status --short 2>&1 | head -n 1; git log --oneline 2>&1 | head -n 1; for p in HEAD objects/x refs/heads/x worktrees/wt/index; do if ( : >> "$0/$p" ) 2>/dev/null; then echo "writable $p"; else echo "denied   $p"; fi; done'
run "linked worktree, default" "$t/wt" -- sh -c "$wt" "$t/ws/.git"
run "linked worktree, --worktree plus a read-only map of the main .git" "$t/wt" --worktree --map "$t/ws/.git" -- sh -c "$wt" "$t/ws/.git"
run "linked worktree, --worktree" "$t/wt" --worktree -- sh -c "$wt" "$t/ws/.git"
echo "on the host: $(ls "$t/ws/.git/objects/x" "$t/ws/.git/refs/heads/x" 2>&1 | sed "s|$t|<tmp>|g" | tr '\n' ' ')"

run "home and environment" "$t/neutral" -- sh -c 'echo "HOME=$HOME"; ls -A "$HOME"; echo "lines in .gitconfig: $(wc -l < "$HOME/.gitconfig")"; env | cut -d= -f1 | sort | tr "\n" " "'
run "with --mask ~/.gitconfig" "$t/neutral" --mask "$HOME/.gitconfig" -- sh -c 'echo "lines in .gitconfig: $(wc -l < "$HOME/.gitconfig")"'
run "limits" "$t/neutral" --rlimit nofile=256 --rlimit cpu=5 --cpus 0-1 -- sh -c 'ulimit -n; ulimit -t; nproc'
run "exit status" "$t/neutral" -- sh -c 'exit 7' ; (cd "$t/neutral" && "$jail" $base -- sh -c 'exit 7' </dev/null >/dev/null 2>&1); echo "exit=$?"
echo "== stdout and stderr"; (cd "$t/neutral" && "$jail" $base -- echo only-this </dev/null 2>"$t/err"); echo "stderr lines: $(wc -l < "$t/err")"; head -n 5 "$t/err"
echo "== run summary"; (cd "$t/neutral" && "$jail" $base --run-summary "$t/summary.json" -- true </dev/null >/dev/null 2>&1); head -c 2500 "$t/summary.json" | sed "s|$t|<tmp>|g; s|$HOME|<home>|g"; echo
echo "== capabilities --json"; "$jail" capabilities --json </dev/null 2>&1 | tr -d ' \n'; echo
echo "== status --json"; (cd "$t/neutral" && "$jail" $base --harness codex status --json </dev/null 2>&1 | head -c 2500 | sed "s|$t|<tmp>|g; s|$HOME|<home>|g")
