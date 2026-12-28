#!/bin/sh
# Recipe revision 2026-12-29 of the betty Skill (references/hook-examples).
# Explicit repo-owned choice; run with cwd=repo. No tool installation or fallback.
set -eu
go version
go mod download
