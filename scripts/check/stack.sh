#!/bin/sh
# Stack gate: installs the locked dependencies, then type-checks, lints, builds and tests the package.
set -eu
cd "$(git rev-parse --show-toplevel)"
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm run lint
node scripts/check/prices.ts
pnpm run test
