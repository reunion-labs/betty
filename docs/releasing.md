# Releasing

Pushing a tag `v<version>` runs the `Release` workflow, which builds the package and sends it to npm's staging area with [`npm stage publish`](https://docs.npmjs.com/staged-publishing). The workflow cannot make a version public by itself: a maintainer still has to review the staged package and approve it with two-factor authentication, either on [npmjs.com](https://www.npmjs.com) or with the npm CLI. Only that approval publishes the version.

## One-time setup

Do this once, the first time this repository releases through the workflow.

1. On [npmjs.com](https://www.npmjs.com), open the package's **Settings** → **Trusted Publisher**, choose **GitHub Actions**, and fill in:
   - **Organization or user**: `reunion-labs`
   - **Repository**: `betty`
   - **Workflow filename**: `release.yml`
   - **Environment name**: leave empty
   - **Allowed actions**: leave both `npm publish` and `npm dist-tag` unchecked. Only `npm stage publish` is needed, and it is always allowed.

   npm does not check any of this when you save it; a mistake (for example a typo in the workflow filename) only shows up the first time the workflow tries to publish. An existing trusted publisher configuration cannot be edited — to fix one, delete it and create it again.

2. A new trusted publisher configuration expires if it is not validated by a successful publish within 2 days of creation. For that reason, do this step only once a version is actually ready to release — tag it right after, so the first staged publish happens inside the 2-day window, and approve it as soon as it is staged.

3. On GitHub, under **Actions**, find the `Release` workflow and enable it (it starts out disabled).

4. After the first staged release has been approved, go back to the package's **Settings** → **Publishing access** and select **"Require two-factor authentication and disallow tokens"**. This does not affect the trusted publisher above, and it does not affect a maintainer publishing by hand with 2FA (see [Release without the workflow](#release-without-the-workflow)); it only removes token-based publishing as an option.

## Steps

1. **Version bump pull request.** Move the `## Unreleased` entries in `CHANGELOG.md` under a new `## <version> — <date>` heading and leave an empty `## Unreleased`. Then run `npm version <version> --no-git-tag-version`: its `version` script syncs the bundled skill version, checks that the changelog has the section, and stages both. Merge after CI is green.
2. **Tag.** Create and push an annotated tag `v<version>` on the merge commit. This triggers the `Release` workflow (if the workflow was disabled when the tag was pushed, enable it and re-run it with `workflow_dispatch`, choosing that tag as the ref to run from).
3. **Wait for the workflow**, then open its job summary. It lists the package, version, dist-tag, commit, stage ID, shasum and integrity of what was staged.
4. **Review and approve.** Before approving, rebuild the package yourself instead of trusting only what the workflow reported: from a clean checkout of the same tag, run

   ```bash
   pnpm install --frozen-lockfile
   npm pack --dry-run --json --foreground-scripts=false
   ```

   and compare the `shasum` it prints against both the workflow's job summary and the entry on [npmjs.com](https://www.npmjs.com), in the **Staged Packages** tab of your account settings — all three must match (this build is reproducible: Node 22 with either npm 10 or npm 11 produces the same bytes). Also check the staged entry's version and dist-tag against the workflow summary. If anything does not match, **Reject** it instead of approving — a rejected version can be staged again by re-running the workflow for the same tag (a staged dist-tag cannot be changed any other way). Once everything matches, **Approve** with two-factor authentication. If **Approve** cannot be clicked, npm is still validating the version: wait a little and refresh the page.
5. **Verify.**

   ```bash
   npm view @reunion-labs/betty version dist.tarball
   npm view @reunion-labs/betty@<version> dist.attestations   # provenance present
   prefix=$(mktemp -d)
   BETTY_SKIP_AUTO_SKILL_INSTALL=1 npm install -g --prefix "$prefix" @reunion-labs/betty@<version>
   "$prefix/bin/betty" --version
   BETTY_ROOT=$(mktemp -d) "$prefix/bin/betty" init --json
   ```

   `BETTY_SKIP_AUTO_SKILL_INSTALL=1` keeps the smoke install from touching user-global skill directories. `dist.attestations` is only present for versions released through the workflow; see [Release without the workflow](#release-without-the-workflow) for the one case where it is missing. It can take a few minutes for a newly approved version to become downloadable; if `npm view` or the install above does not see it yet, wait rather than approving or publishing again.
6. **Create the GitHub release** from the tag, with the changelog section as notes.

## Release without the workflow

Use this only when GitHub Actions or npm trusted publishing is unavailable. Steps 1 and 2 above are the same. Then, instead of waiting on the workflow, a maintainer runs the following from a clean checkout of the tagged commit, on their own machine and logged in to npm with an account that may publish `@reunion-labs`:

```bash
pnpm install --frozen-lockfile
pnpm validate
npm publish --access public
```

Publish from the package directory, as shown above. If the version is already staged, reject it on npmjs.com first: npm accepts a version number only once. Steps 3 and 4 do not apply, because nothing is staged. Steps 5 and 6 apply as written, except that this publish has no provenance attestation, so skip the `dist.attestations` check.

## Rules

- A bad release is deprecated with `npm deprecate` and fixed forward with a new patch version; do not unpublish except for leaked secrets. `npm deprecate`, or moving the `latest` tag back, does not stop automatic updates: an installation takes the highest available version of its major. Users go back with the two commands in [Go back to an earlier version](auto-update.md#go-back-to-an-earlier-version).
- `npm deprecate`, `npm unpublish`, and moving the `latest` tag all need a maintainer logged in to npm with two-factor authentication; the workflow cannot do any of them, on purpose.
- Pre-releases use a semver prerelease version and a non-default dist-tag (the `Release` workflow picks `next` for any version with a `-`, `latest` otherwise). The workflow fails for a version lower than the newest one on npm.
- 0.2.1 and earlier versions have no provenance attestation.
- The CI secret scan runs the gitleaks CLI, pinned to a release and verified against a SHA-256 checksum in `ci.yml`. It replaces `gitleaks/gitleaks-action`, which needs a paid licence for organisation repositories; no secret or licence is required. To upgrade, change `GITLEAKS_VERSION` and `GITLEAKS_SHA256` together (the checksum comes from the release's `*_checksums.txt`).
