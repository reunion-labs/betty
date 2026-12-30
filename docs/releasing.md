# Releasing

Pushing a tag `v<version>` publishes that version on npm. The `Release` workflow builds the package and makes it public right away: nobody is asked again, installations with automatic updates start to take it, and it cannot be taken back. So everything has to be right before the tag is pushed. These are the safeguards:

- an independent review of every pull request, the version bump included;
- CI on the pull request and on `main`;
- a scan for private information, which a maintainer runs before pushing anything;
- the `shasum` in the tag. A maintainer builds the package in a clean checkout on their own machine and writes its shasum into the message of the tag. The workflow publishes a package only if it has exactly this shasum, so a build that was tampered with, or that is only different, stops there. It does not notice a locked dependency that does the same harm in both builds: that is for the review of dependency updates.

npm offers a stronger setup, [staged publishing](https://docs.npmjs.com/staged-publishing): a workflow may only stage a version, and a maintainer approves each one with two-factor authentication. npm [recommends it](https://docs.npmjs.com/trusted-publishers/) for the highest security. This repository does not use it, so no second person stands between the workflow and npm. The checks above catch mistakes and a bad build. They do not stop somebody with write access: npm looks at the repository and the file name of the workflow, and not at the branch or the tag, so a changed `release.yml` on any branch could publish. Give write access to few people.

## One-time setup

Do this once, the first time this repository releases through the workflow.

1. On [npmjs.com](https://www.npmjs.com), open the package's **Settings** → **Trusted Publisher**, choose **GitHub Actions**, and fill in:
   - **Label**: anything, or leave it empty
   - **Organization or user**: `reunion-labs`
   - **Repository**: `betty`
   - **Workflow filename**: `release.yml`
   - **Environment name**: leave empty
   - **Allowed actions**: check **Allow `npm publish`**. Leave **Allow `npm dist-tag`** unchecked. Only `npm stage publish` is allowed without the check mark, and the workflow does not use it.

   Then click **Set up connection**. npm does not check any of this when you save it; a mistake (for example a typo in the workflow filename) only shows up when the workflow tries to publish. A connection cannot be changed: to fix one, delete it and create it again.

2. A new connection expires unless a version is published with it within 2 days, and an expired one can only be deleted and created again. The first successful publish also binds it to the identity of this repository. For that reason, do step 1 only once a version is ready to release, and push its tag right after.

3. On GitHub, under **Actions**, find the `Release` workflow and enable it (it starts out disabled).

4. After the first release through the workflow, go back to the package's **Settings** → **Publishing access** and select **"Require two-factor authentication and disallow tokens"**. This does not affect the trusted publisher above, and it does not affect a maintainer publishing by hand with 2FA (see [Release without the workflow](#release-without-the-workflow)); it only removes token-based publishing as an option.

## Steps

1. **Version bump pull request.** Move the `## Unreleased` entries in `CHANGELOG.md` under a new heading `## <version> — <title>`, whose title says in a few words what the release is about, and leave an empty `## Unreleased`. Then run `npm version <version> --no-git-tag-version`: its `version` script syncs the bundled skill version, checks that the changelog has the section, and stages both. Merge after CI is green.
2. **Make the tag.** Use Node 22 and a new clone, so that nothing but the merge commit goes into the package:

   ```bash
   umask 022                                      # another umask can change the file modes, and with them the shasum
   git clone https://github.com/reunion-labs/betty.git betty-release
   cd betty-release
   git checkout <merge commit>
   corepack enable
   pnpm install --frozen-lockfile
   version=$(node -p "require('./package.json').version")
   shasum=$(npm pack --dry-run --json --foreground-scripts=false | node -p "Object.values(JSON.parse(require('node:fs').readFileSync(0, 'utf8')))[0].shasum")
   git config user.name "Betty Maintainers"       # the tag shows who made it, to everybody and for good
   git config user.email maintainers@reunion-labs.invalid
   TZ=UTC git tag -a "v$version" -m "betty $version" -m "shasum: $shasum"
   git show --no-patch "v$version"
   ```

   The package is reproducible: Node 22.14 to 22.24 and npm 10, 11 and 12 gave the same bytes for 0.3.0.
3. **Check it, then push it.** A `v*` tag cannot be changed or deleted once it is pushed, by anybody: a repository rule forbids it. A tag on the wrong commit costs the version number. Look at what `git show` printed:
   - The tag is `v` and the version of the pull request, and `npm view @reunion-labs/betty versions` does not have it yet.
   - `Tagger` is `Betty Maintainers <maintainers@reunion-labs.invalid>`, and not your own name and email address, which would stay public.
   - The commit is the merge commit of the version bump, it is on `main`, and CI is green for it.
   - The commit has the `release.yml` that is meant to run, because a tag runs the workflow of its own commit. When `release.yml` was changed after the version bump, as for 0.3.0, tag the later merge commit that has the change; the version in `package.json` still has to be the one of the tag.
   - There is one line `shasum:` with 40 hexadecimal digits.
   - For the first release through the workflow: the setup above is done, and less than 2 days old.

   Then publish it:

   ```bash
   git push origin "v$version"
   ```

   If the workflow was disabled when the tag was pushed, enable it and run it by hand: `gh workflow run release.yml --ref "v$version"`, or **Run workflow** with the tag, not a branch, under **Use workflow from**.
4. **Wait for the workflow.** The summary of its run lists the package, version, dist-tag, commit, shasum and integrity of what was published. If it failed, see [When a run fails](#when-a-run-fails).
5. **Verify.**

   ```bash
   npm view @reunion-labs/betty@<version> dist.shasum         # the one in the tag
   npm view @reunion-labs/betty@<version> dist.attestations   # provenance present
   npm view @reunion-labs/betty dist-tags                     # latest, or next for a prerelease
   prefix=$(mktemp -d)
   BETTY_SKIP_AUTO_SKILL_INSTALL=1 npm install -g --prefix "$prefix" @reunion-labs/betty@<version>
   "$prefix/bin/betty" --version
   BETTY_ROOT=$(mktemp -d) "$prefix/bin/betty" init --json
   ```

   npm scans a new version for malware first, so it can take a few minutes until it is there. If `npm view` or the installation does not see it yet, wait; do not publish again. The version can be listed, and be `latest`, some minutes before its package can be downloaded, and new installations fail in between. The release is only done when the installation above works, also when you run it again a few minutes later with a new `prefix` and `--cache "$(mktemp -d)"`. `BETTY_SKIP_AUTO_SKILL_INSTALL=1` keeps this installation from touching user-global skill directories. `dist.attestations` is only present for versions released through the workflow.
6. **Create the GitHub release** from the tag, with the changelog section as notes.

## When a run fails

The error of the run says what is wrong. Until the step `Publish the package` nothing is published. If only the step after it failed, the version is public: go on with **Verify**.

- **The shasum in the tag is missing or malformed**, or the tag is a lightweight one: run the workflow by hand for the same tag and give it the shasum. It then counts instead of the one in the tag.

  ```bash
  gh workflow run release.yml --ref v<version> -f shasum=<shasum>
  ```

- **The tag does not match the version, or its commit is not on `main`**: the tag cannot be moved, so release the next version number instead.
- **The version is already on npm**: npm takes each version once. The error says whether it is the same package. If it is, an earlier run published it: go on with **Verify**.
- **`ENEEDAUTH` while publishing**: npm does not take the workflow for a trusted publisher. Compare the connection on npmjs.com with [One-time setup](#one-time-setup), **Allow `npm publish`** and the 2 days included. Create it again if necessary, and re-run the failed job.
- **`error creating signing certificate`, `error creating tlog entry` or `error retrieving identity token` while publishing**: npm could not make the provenance, for which it needs GitHub and the public Sigstore services. The code before it is `CA_CREATE_SIGNING_CERTIFICATE_ERROR`, `TLOG_CREATE_ENTRY_ERROR` or `IDENTITY_TOKEN_READ_ERROR`. npm makes the provenance before it sends anything, so nothing was published. This is usually temporary: wait a little and re-run the failed job.
- **Another error while publishing**: look with `npm view @reunion-labs/betty@<version>` whether the version is there, and give it a few minutes, before you re-run the job.

### When the shasum differs

The package that the workflow built is not the one that you built. Find out why; do not just give the workflow the shasum that it reports.

1. Build the package again, in a new clone of the tag, with `umask 022` and with the versions of Node and npm that the error names.
2. If you now get the shasum of the workflow, the first one came from something else, such as another commit, a changed checkout or another version of Node. Run the workflow by hand with the new shasum, as above.
3. If you still get another one, download the artifact `package` of the run and compare: unpack both packages and run `diff -r` on them. Do not publish until you can explain every difference. A difference that you cannot explain can mean that the build was tampered with.

## When a release is bad

A published version stays public. Unpublishing is only for leaked secrets, and secrets have to be replaced anyway.

- **Users** go back to the version before with `update rollback`, or with the two commands for an exact version, in [Go back to an earlier version](auto-update.md#go-back-to-an-earlier-version). Say so in the notes of the GitHub release.
- **Maintainers** release a patch version through the workflow, with the fix or, if that takes time, with the change reverted. This is the only way that needs no login to npm, and the only one that repairs installations that already have the bad version: they take the highest version of their major that is not deprecated.
- With a login to npm and two-factor authentication, which the workflow does not have on purpose, a maintainer can also keep others from the bad version. After `npm deprecate`, automatic updates pass over it ([Deprecated versions](auto-update.md#deprecated-versions)), except those of 0.4.0 and earlier, which still install it. `npm dist-tag add` only changes what a new `npm install` takes.

  ```bash
  npm deprecate @reunion-labs/betty@<bad version> "<reason, and the version to use>"
  npm dist-tag add @reunion-labs/betty@<good version> latest
  ```

## Release without the workflow

Use this only when GitHub Actions or npm trusted publishing is unavailable. Steps 1 to 3 above are the same. Make sure that no run is publishing the version. Then a maintainer runs the following in the clone from step 2, on their own machine and logged in to npm with an account that may publish `@reunion-labs`:

```bash
pnpm validate
package=$(mktemp -d)
npm pack --pack-destination "$package"
git show --no-patch "v$version"                          # its shasum has to be the one that npm pack printed
npm publish "$package"/*.tgz --access public             # for a prerelease add: --tag next
```

If the two are not the same, stop and see [When the shasum differs](#when-the-shasum-differs). Publish the file and not the directory, so that what was compared is what is published. Keep it in a temporary directory, because npm writes the path of the file into the public metadata of the version. Steps 5 and 6 apply as written, except that this publish has no provenance attestation, so skip the `dist.attestations` check.

## Rules

- Pre-releases use a semver prerelease version and a non-default dist-tag (the `Release` workflow picks `next` for any version with a `-`, `latest` otherwise). npm refuses a version for `latest` that is lower than the newest one it has, and the workflow then fails.
- `npm deprecate`, `npm unpublish`, and moving the `latest` tag all need a maintainer logged in to npm with two-factor authentication; the workflow cannot do any of them, on purpose.
- 0.2.1 and earlier versions have no provenance attestation.
- The CI secret scan runs the gitleaks CLI, pinned to a release and verified against a SHA-256 checksum in `ci.yml`. It replaces `gitleaks/gitleaks-action`, which needs a paid licence for organisation repositories; no secret or licence is required. To upgrade, change `GITLEAKS_VERSION` and `GITLEAKS_SHA256` together (the checksum comes from the release's `*_checksums.txt`).
