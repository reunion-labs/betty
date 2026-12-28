#!/bin/sh
# Recipe revision 2026-12-29 of the betty Skill (references/hook-examples).
# Explicit repo-owned choice; run with cwd=repo. No tool installation or fallback.
set -eu
# Task worktrees share Git hooks and config with their mirror; keep husky out of them.
export HUSKY=0 HUSKY_SKIP_INSTALL=1
# Skip the browsers that puppeteer and playwright packages download when they are
# installed. Remove this line when a test or script of the repository needs them.
export PUPPETEER_SKIP_DOWNLOAD=1 PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=1 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
node common/scripts/install-run-rush.js install
