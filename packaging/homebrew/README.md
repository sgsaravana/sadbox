# The Homebrew tap

The formula `sadbox.rb` in this directory is published to
[`sgsaravana/homebrew-tap`](https://github.com/sgsaravana/homebrew-tap) as
`Formula/sadbox.rb`, which makes this the install:

```sh
brew install sgsaravana/tap/sadbox
sadbox setup
brew services start sadbox      # optional: run `sadbox serve` at login
```

`brew upgrade sadbox` then follows releases, and `sadbox update` runs it for a
Homebrew install (`src/core/update.ts` recognises a `Cellar/sadbox` path).

## One-time setup

1. Create the tap repository `sgsaravana/homebrew-tap` (public; empty is fine
   — the first publish creates `main` with `Formula/sadbox.rb`).
2. Create a **fine-grained personal access token** limited to that repository
   with **Contents: read and write** (expiring tokens are fine — rotate the
   secret when it does).
3. Add it to the `sadbox` repository as the **`TAP_TOKEN`** secret:
   *Settings → Secrets and variables → Actions → New repository secret*.
   Optionally set the repository **variable** `TAP_REPO` if the tap lives
   somewhere else.
4. Publish the current formula once by hand (or wait for the next release):

   ```sh
   git clone git@github.com:sgsaravana/homebrew-tap.git
   ./scripts/publish-tap.sh homebrew-tap
   ```

5. Check it:

   ```sh
   brew tap sgsaravana/tap
   brew audit --strict --online sgsaravana/tap/sadbox
   brew install sgsaravana/tap/sadbox && sadbox version
   ```

## How a release publishes it

`release.yml`'s `bump-main` job already points this file at the new release
(`scripts/set-formula.sh`: both download URLs and their sha256; the version is
read from the URL). A step
after that clones the tap with `TAP_TOKEN` and runs
[`scripts/publish-tap.sh`](../../scripts/publish-tap.sh), which copies the
formula to `Formula/sadbox.rb`, commits `sadbox X.Y.Z` and pushes. A tap that
already has the version is left alone, so retries do not make empty commits.

Without `TAP_TOKEN` the step prints a notice and the formula stays on `main`
only — nothing fails, and releases keep working for the install script.

Pre-releases are never published: the job skips tags with a dash.

## The formula itself

- The release assets are the raw `sadbox-darwin-arm64` / `-x64` binaries; the
  formula installs the matching one as `sadbox`.
- `depends_on "container"` on Apple silicon and `depends_on "vfkit"` on Intel;
  Docker is still needed for `sadbox setup` on Intel (it builds the guest
  kernel and disk). See the caveats in the formula.
- Do not edit the `url` or `sha256` lines by hand: the release workflow
  rewrites them (and the version comes from the URL). `scripts/set-formula.sh`
  refuses a version or a checksum that does not parse, so a broken release
  cannot reach the tap.
- The formula must stay `brew audit --strict` clean. `url` and `sha256` cannot
  live inside `on_arm`/`on_intel` blocks; the per-arch pair sits in one
  `on_macos` block with `if Hardware::CPU.arm?`, and the dependencies go there
  too.
