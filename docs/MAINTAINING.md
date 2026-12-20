# Building, releasing and maintaining

How releases and binaries are built and published. See the [README](../README.md) for development setup.

## Releases

Every release ships prebuilt binaries for macOS/Linux (arm64/x64), the Windows
launcher (`sadbox-windows-x64.exe`), the licence and third-party notices
(`LICENSE`, `THIRD_PARTY_NOTICES.md`) and `SHA256SUMS`, built by
[`release.yml`](../.github/workflows/release.yml). Cut one either way:

- **push a tag** — `git tag vX.Y.Z && git push origin vX.Y.Z`; or
- **publish a release in the GitHub UI** — the tag can be created there, and the
  build attaches the binaries to the release while keeping hand-written notes.
  If you use GitHub's **Generate release notes**, the workflow replaces those
  with the commit-based notes a tag push gets: GitHub's button lists merged PR
  titles, while the workflow lists every non-merge commit since the previous
  release, grouped by prefix.

Both paths run the same build. A tag with a dash (`vX.Y.Z-beta.1`) is published
as a **pre-release** either way: never `/releases/latest`, no version bump on
`main`, no Homebrew update. If an event is missed, the workflow's manual run
takes the tag as input.

[`release.yml`](../.github/workflows/release.yml) and
[`update-readme-release.yml`](../.github/workflows/update-readme-release.yml)
rewrite the line above either way — on a tag push, and when a release is
published from the UI. Pre-releases are ignored.
Browse them all on the [releases page](https://github.com/sgsaravana/sadbox/releases).


## Building & releasing

```sh
bun run compile          # dist/sadbox for this platform
bun run compile:all      # darwin+linux × arm64+x64, plus the Windows launcher
```
Pushing a `vX.Y.Z` tag runs `.github/workflows/release.yml`, which
cross-compiles all five artifacts and attaches them (plus `LICENSE`,
`THIRD_PARTY_NOTICES.md` and `SHA256SUMS`) to a GitHub Release. The tag is the version: the workflow stamps
it into `src/config.ts` and `package.json` before building (via
`scripts/set-version.sh`) and commits the same bump to `main`, so there is no
version to edit by hand. The same commit updates the README's pin examples and
"latest release" line (`scripts/set-readme-release.sh`) and points
`packaging/homebrew/sadbox.rb` at the new release (both download URLs and their
sha256s, via `scripts/set-formula.sh`; the version is read from the URL), then
publishes it to the Homebrew tap
when the `TAP_TOKEN` secret is set ([packaging/homebrew/README.md](../packaging/homebrew/README.md)).

