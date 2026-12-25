# Releasing

Releases are published to npm by [`release.yml`](../.github/workflows/release.yml) when you push a
tag. It uses trusted publishing, so there is no token to store or leak.

The Python harness in `verifier/` ships inside the npm package, because it calls the ErrorShield CLI.
It isn't published to PyPI.

## Once: npm

npm only accepts a trusted publisher for a package that already exists, so the first version is
published by hand.

1. Sign in to npm with two-factor authentication turned on.
2. From a clean checkout of the release commit, run `npm ci`, `npm test` and then
   `npm publish --access public`. If npm stages the version, approve it on the package's page.
3. On GitHub, create an environment called `npm` under Settings → Environments. Add yourself as a
   required reviewer if you want to confirm each release.
4. On npmjs.com, open the package's settings and add GitHub Actions as a trusted publisher:

   | Field | Value |
   | --- | --- |
   | Owner | `jana-han` |
   | Repository | `MCP-ErrorShield` |
   | Workflow | `release.yml` |
   | Environment | `npm` |

5. Change the install line in the README and the v0.1.0 release notes to
   `npm install -g mcp-errorshield`, and add an npm version badge next to the CI badge.

## Each release

1. Change the version with `npm version --no-git-tag-version <x.y.z>`.
2. Move the changelog's "Unreleased" entries under the new version and merge to `main`.
3. Tag that commit. The tag must match the version, or the release stops.

```bash
git tag v0.2.0
git push origin v0.2.0
```

4. Create a GitHub release from the tag with the changelog entries, so users of the GitHub Action can
   pin `jana-han/MCP-ErrorShield@v0.2.0`.

A published version can never be replaced, only followed by a new one.
