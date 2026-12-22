#!/bin/sh
# Fetches every price source, rewrites pricing/prices.toml and prints the diff.
# A source that cannot be read changes nothing and fails.
set -eu
cd "$(git rev-parse --show-toplevel)"
node scripts/dev/prices.ts
git --no-pager diff --stat -- pricing/prices.toml
git --no-pager diff --unified=0 -- pricing/prices.toml
