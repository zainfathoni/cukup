# Install a Cukup plugin release

One release supplies both Amp plugins for all installations. It contains no account settings or credentials. You still need a [Cukup service](self-hosting.md) and permission to send activity to it. A release does not update any Amp account automatically.

## Verify the files before Amp loads them

Choose a published `plugins-vX.Y.Z` tag from [Releases](https://github.com/zainfathoni/cukup/releases). Use a new, empty directory outside all plugin directories. The example version below is a placeholder. Use a current GitHub CLI with `gh attestation verify`.

```sh
set -eu
repo=zainfathoni/cukup
tag=plugins-v1.0.0
sha=$(gh api "repos/$repo/git/ref/tags/$tag" --jq .object.sha)
gh release download "$tag" -R "$repo" -p cukup.js -p cukup-contributor.js -p LICENSE -p SHA256SUMS
shasum -a 256 cukup.js cukup-contributor.js LICENSE | cmp - SHA256SUMS
for file in cukup.js cukup-contributor.js LICENSE; do
  gh attestation verify "$file" -R "$repo" --source-ref refs/heads/main --source-digest "$sha" \
    --signer-workflow "$repo/.github/workflows/publish-plugins.yml"
done
```

Stop if a check fails. The checksums detect damaged downloads. The attestations identify the GitHub workflow and source commit that produced the files. Review the source before you grant it access to your machine.

## Install one bundle per account

1. Select the intended account in Amp. Run `amp plugins repositories` and verify the personal repository name. Use `amp clone user-plugins` for a new checkout, or update your clean personal checkout. Never put the files in Workspace Plugins.
2. Copy **one** verified file into the root of that checkout. Use `cukup.js` for the dashboard owner or `cukup-contributor.js` for a [contributor account](self-hosting.md#use-more-than-one-amp-account-for-the-same-owner). Keep the filename. If you already use a directory plugin, replace its entry point instead of installing a second copy. Remove duplicate project or system installations first. A system plugin can run under other accounts on the same machine.
3. Review, commit and push the file to that account's personal repository. Follow its signing policy. Apply the [account settings](self-hosting.md#use-more-than-one-amp-account-for-the-same-owner) separately. Never commit credentials. Keep the license with any copies you distribute.
4. Start a new thread or reload configuration. Check `amp plugins list` and the Cukup status command. A successful Git push alone does not prove that Amp serves the new bundle. Compare a fresh download with the verified file. For example, for a contributor on macOS or Linux, run this outside the checkout in the download directory:

```sh
(
  set -eu
  cache=$(mktemp -d)
  trap 'rm -rf "$cache"' EXIT
  XDG_CACHE_HOME="$cache" amp plugins list
  cmp cukup-contributor.js "$cache"/amp/global-plugins/ampcode.com/user/cukup-contributor@*/cukup-contributor.js
)
```

For an upgrade or rollback, repeat these steps with another compatible tag. Replace the same file. Keep the local database and credential files. Confirm that uploads succeed and pending events drain. A previous plugin can lack features from a newer service.

## Publish a release

Maintainers can run `bash scripts/package-plugins.sh` with Bun 1.3.10 after `bun install --frozen-lockfile`. The [packaging script](../scripts/package-plugins.sh) checks the two entry points and writes `dist/plugins/`. CI tests this step without release permissions.

After release approval, run [Publish Amp plugins](../.github/workflows/publish-plugins.yml) on `main`. Supply the full signed tip SHA and a new numeric version such as `1.0.0`. The workflow checks the build, creates attestations, creates a new lightweight tag, uploads the assets to a draft and publishes it. It does not deploy the service or change Amp repositories. If publication stops after it creates a tag, inspect the tag and draft. Do not move the tag or replace published files. Use a new version for a corrected build.
