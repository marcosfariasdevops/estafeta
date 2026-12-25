#!/bin/sh
# Waits for a pull request's CI and prints failed checks and a bounded log summary.
# Uses the latest check run per name and the combined commit status, so superseded runs do not count.
# Stops with a reason when no check starts (CI_START_TIMEOUT) or one does not end (CI_TIMEOUT), in seconds.
# Usage: sh scripts/dev/ci.sh [--full-log] [<pr>]
set -eu
interval=${CI_INTERVAL:-30}
start_timeout=${CI_START_TIMEOUT:-120}
timeout=${CI_TIMEOUT:-3600}
full_log=
if [ "${1:-}" = --full-log ]; then full_log=1; shift; fi
pr=${1:-}
[ -n "$pr" ] || pr=$(gh pr view --json number | jq -r .number)
read_head() { gh pr view "$pr" --json headRefOid --jq .headRefOid; }
problem=$(mktemp)
trap 'rm -f "$problem"' EXIT
said=
waited=0
unread=0
last=
while :; do
    head=$(read_head)
    # a push during the wait starts new checks
    [ "$head" = "$last" ] || waited=0
    last=$head
    # a failed call says nothing about the checks, and gh prints the body of an error too
    if ! runs=$(gh api "repos/{owner}/{repo}/commits/$head/check-runs?filter=latest" --jq '{check_runs: (.check_runs | sort_by(.id) | group_by(.name) | map(last))}' 2>"$problem") ||
        ! status=$(gh api "repos/{owner}/{repo}/commits/$head/status" 2>"$problem"); then
        if [ "$unread" -ge "$start_timeout" ]; then
            echo "ci.sh: could not read the checks of #$pr for $unread s: $(tail -n 1 "$problem")" >&2
            exit 1
        fi
        sleep "$interval"
        waited=$((waited + interval))
        unread=$((unread + interval))
        continue
    fi
    unread=0
    total=$(printf '%s' "$runs" | jq '.check_runs | length')
    stat_total=$(printf '%s' "$status" | jq '.statuses | length')
    pending_runs=$(printf '%s' "$runs" | jq '[.check_runs[] | select(.status != "completed")] | length')
    pending_status=$(printf '%s' "$status" | jq '[.statuses[] | select(.state == "pending")] | length')
    # the combined state is no help: without any status it is "pending" for ever
    if [ "$((total + stat_total))" -gt 0 ] && [ "$pending_runs" = 0 ] && [ "$pending_status" = 0 ]; then
        break
    fi
    if [ "$((total + stat_total))" = 0 ] && [ "$waited" -ge "$start_timeout" ]; then
        # GitHub works this out only when somebody asks, and says UNKNOWN until then
        merge=UNKNOWN
        for _ in 1 2 3; do
            merge=$(gh pr view "$pr" --json mergeStateStatus --jq .mergeStateStatus) || merge=UNKNOWN
            [ "$merge" = UNKNOWN ] || break
            sleep 2
        done
        case $merge in
            DIRTY) why="it has a conflict, and GitHub runs nothing until the base branch is merged into it" ;;
            UNKNOWN) why="look at the Actions tab, and for a conflict with the base branch" ;;
            *) why="look at the Actions tab" ;;
        esac
        echo "ci.sh: no check has started for #$pr in $waited s: $why" >&2
        exit 1
    fi
    if [ "$waited" -ge "$timeout" ]; then
        names=$(printf '%s\n%s\n' "$runs" "$status" | jq -r '(.check_runs // [] | .[] | select(.status != "completed") | .name), (.statuses // [] | .[] | select(.state == "pending") | .context)' | paste -sd ' ' -)
        echo "ci.sh: not done within $waited s: $names" >&2
        exit 1
    fi
    [ -n "$said" ] || { echo "ci.sh: waiting for the checks of #$pr"; said=1; }
    sleep "$interval"
    waited=$((waited + interval))
done

failed=$(printf '%s' "$runs" | jq -r '.check_runs[] | select(.status == "completed" and (.conclusion == "failure" or .conclusion == "cancelled" or .conclusion == "timed_out")) | "FAIL \(.name) \(.html_url // "")"')
stat_failed=$(printf '%s' "$status" | jq -r '.statuses[] | select(.state == "failure" or .state == "error") | "FAIL \(.context) (status)"')
all_failed=$(printf '%s\n%s\n' "$failed" "$stat_failed" | sed '/^$/d')
if [ -z "$all_failed" ]; then
    echo "ci.sh: #$pr passed"
    exit 0
fi
printf '%s\n' "$all_failed" | while IFS= read -r line; do
    echo "$line"
    url=$(printf '%s' "$line" | awk '{print $3}')
    job=$(printf '%s' "$url" | sed -n 's|.*/job/\([0-9][0-9]*\).*|\1|p')
    [ -n "$job" ] || continue
    if [ -n "$full_log" ]; then
        gh run view --job "$job" --log-failed 2>&1 | sed 's/^/    /'
    else
        gh run view --job "$job" --log-failed 2>&1 | tail -n 15 | sed 's/^/    /'
    fi
done
exit 1
