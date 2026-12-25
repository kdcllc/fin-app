# Releasing fin-app

This runbook covers publishing a signed release of fin-app. Releases are published
to this repo, [`kdcllc/fin-app`](https://github.com/kdcllc/fin-app/releases) (public):
release runs (a version bump merged to `main`, or a `v*` tag push — see [Release flow](#release-flow))
sign updater artifacts and attach installers, `.sig` files, and `latest.json` to the
GitHub Release for the `v<version>` tag.

## One-time setup checklist

Complete these steps **once** before your first tag release:

1. **Allow the workflow to write releases** — repo Settings → Actions → General →
   Workflow permissions → **Read and write permissions**. CI publishes with the
   workflow's own `GITHUB_TOKEN` (the workflow requests `contents: write`); no
   personal access token is needed.
2. **Confirm the updater endpoint** — `src-tauri/tauri.conf.json` must point at
   `https://github.com/kdcllc/fin-app/releases/latest/download/latest.json`.
3. **Store the signing secret** in the `fin-app` repo
   (Settings → Secrets and variables → Actions). It is **required before merging
   a version bump to `main` or pushing any `v*` tag**; a missing secret fails the release
   run loudly.
4. **Back up the minisign private key** — see [Private key backup](#private-key-backup).

## Required GitHub Actions secrets

| Secret | Purpose | How to set |
|--------|---------|------------|
| `TAURI_SIGNING_PRIVATE_KEY` | Minisign private key used to sign update bundles (`.sig` files) | Paste the **full contents** of `~/.tauri/fin-app.key` (local path: `~/.tauri/fin-app.key`). Never commit this file. |

Do **not** create a `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` secret. The keypair was
generated with an **empty password**. GitHub cannot store an empty secret value, and
a placeholder (such as a space) would be treated as the wrong password and minisign
decryption would fail.

The `tauri-apps/tauri-action` step (v1) reads the token from the `GITHUB_TOKEN`
environment variable (it has no `token:` input); the workflow passes its own
`GITHUB_TOKEN`.

## Local builds and updater artifacts

`src-tauri/tauri.conf.json` sets `bundle.createUpdaterArtifacts: true` and pins an
updater public key. Any build that produces updater artifacts (including
`npm run tauri build` locally) requires the minisign private key exported as
`TAURI_SIGNING_PRIVATE_KEY` — either the full key contents or a path to
`~/.tauri/fin-app.key`. Without it, Tauri fails the bundle when a pubkey is
configured but no signing key is present.

`npm install` (its `postinstall` script) and `npm run tauri dev` (the `pdfium:dev` step of
`beforeDevCommand`) already fetch PDFium for the host platform with
`node scripts/fetch-pdfium.mjs --soft`. The soft fetch does nothing when `CI` is set (to
anything but `""`, `0` or `false`) or `FIN_SKIP_PDFIUM=1`, skips when the pinned library is
already present, and on a failed download prints a warning and exits 0 instead of failing the
install. `npm run tauri build` does not fetch it (`beforeBuildCommand` is `npm run build`).

Before `npm run tauri build`, run `node scripts/fetch-pdfium.mjs` to download the
pinned PDFium library into `src-tauri/pdfium/` (`bundle.resources` in
`tauri.conf.json` lists `pdfium`). Without it, `build.rs` creates an empty
`src-tauri/pdfium/` and the bundle ships without PDFium, so PDF import fails at
runtime. The fetch script extracts the library and the archive's `LICENSE` (the PDFium
licence text) into `src-tauri/pdfium/`, so both ship in the bundle; its download stamp
lives in `src-tauri/target/pdfium-stamp/`, outside the bundled folder. Licence details are
in `THIRD_PARTY_NOTICES.md`.

On macOS, `libpdfium.dylib` ships under the app's Resources unsigned; code signing and
notarization of the bundle with it inside have not been tested.

In CI, the platform build jobs (`build-tauri`) run on PRs, pushes to `main`, and
`v*` tags. Non-release builds disable updater artifacts via a workflow overlay
(`src-tauri/ci-updater-off.json`, written at build time) so they never need the
signing secret, publish nothing, and run the three platforms in parallel; their
installers are uploaded as workflow artifacts and `verify-release` checks that
Linux, Windows, and macOS installers are all present. Because `fin-app` is a public
repo, these standard GitHub-hosted runner jobs (including macOS and Windows) do not
consume Actions minutes; the 10x/2x minute multipliers apply only to private repos.

Each `build-tauri` job runs `node scripts/fetch-pdfium.mjs --target <platform>`
(`linux-x64`, `win-x64`, or `mac-arm64`) so the bundle includes PDFium, and the
`quality-rust` job fetches PDFium plus the OCR models
(`scripts/fetch-ocr-models.mjs`) before `cargo test`. These explicit steps are what install
PDFium in CI: the `postinstall` soft fetch is skipped there, because `CI` is set on GitHub
Actions runners (the `npm ci` in the `quality-js` job) and the `build-tauri` jobs install with
`npm ci --ignore-scripts`.

## Private key backup

The minisign keypair lives at **`~/.tauri/fin-app.key`** (private) with the public
key pinned in `src-tauri/tauri.conf.json` under `plugins.updater.pubkey`.

**Back up the private key file** to secure offline storage. If you lose it:

- Existing installs can no longer verify updates signed with a new key.
- Users must **manually reinstall** from a fresh installer; the in-app updater
  cannot recover.

If you **regenerate** the keypair:

1. Update `plugins.updater.pubkey` in `src-tauri/tauri.conf.json` with the new public key.
2. Update the `TAURI_SIGNING_PRIVATE_KEY` secret.
3. **Re-release all platforms** so every `latest.json` entry and `.sig` file matches
   the new key.

## Release flow

Releases are cut **automatically when a version bump is merged to `main`**:

1. **Bump the version** in a PR — the same semver in all three files (CI fails on a
   mismatch):
   - `src-tauri/tauri.conf.json` → `"version"`
   - `package.json` → `"version"` (and `package-lock.json`, e.g. `npm version 0.2.1 --no-git-tag-version`)
   - `src-tauri/Cargo.toml` → `version` (and the `fin-app` entry in `src-tauri/Cargo.lock`)

   The same PR must also add a `## [X.Y.Z] - YYYY-MM-DD` section for the new version to
   `CHANGELOG.md`, in the format of the sections already there (see
   [Release notes](#release-notes)). On a PR whose version has no `v<version>` tag on
   origin yet (merging it would cut a release), the `release-meta` step "Require CHANGELOG
   section for a release PR" fails when that section is missing or empty. Because the
   platform builds (`build-tauri`) need `release-meta`, they are also skipped until the
   section is added. PRs whose version tag already exists skip this check.
2. **Merge the PR to `main`.** The `release-meta` job reads the version; if no
   `v<version>` tag exists yet, this run is a release run: it builds and signs on all
   three platforms and creates the GitHub Release **and the `v<version>` tag** on the
   merge commit.
3. A merge that does not change the version (its `v<version>` tag already exists) runs
   the normal unsigned builds and publishes nothing.

Pushing a `v*` tag by hand still works (e.g. to re-run a release); the tag must equal
`v<version>` from `tauri.conf.json`, or CI fails.

CI on a release run:

- Runs quality gates (lint, tests, clippy).
- Prepares the release notes: the `release-meta` step "Prepare release notes" extracts this
  version's `CHANGELOG.md` section with `scripts/release-notes.mjs` and passes it to
  `tauri-apps/tauri-action` as `releaseBody`, so it becomes the GitHub Release notes and
  the `notes` in `latest.json` (the update notice in Settings). If the section is missing,
  the step logs a warning and uses GitHub's generated release notes since the previous
  `v*` tag; if GitHub cannot generate them, it publishes a one-line minimal body. A
  missing section never fails a release; an unreadable or invalid `CHANGELOG.md` (for
  example a duplicate version heading) does.
- Builds installers on Linux, Windows, and macOS — on release runs these jobs are
  serialized to avoid a `latest.json` race (see workflow comments in
  `.github/workflows/ci.yml`); pushes to `main` never run concurrently. Each build
  job fetches the PDFium library for its target before bundling.
- Signs updater artifacts with the minisign key.
- Publishes bundles, `.sig` files, and `latest.json` to
  the GitHub Release for the tag on `kdcllc/fin-app`.
- Runs `verify-release` to ensure `latest.json` includes Linux, Windows, and macOS.

## Snap Store

`snap/snapcraft.yaml` repackages the `.deb` as a strictly confined snap. The CI job
"Snap package" builds it on every run. On a release run it also uploads the snap to the
`edge` channel, if the `SNAPCRAFT_STORE_CREDENTIALS` secret exists; without the secret the
job only builds. A snap problem never blocks the GitHub release.

One-time setup:

1. Register the name `fin-app` at <https://snapcraft.io/register-snap>.
2. Make a token that can only upload this snap to `edge`, and save the content of the file as
   the repo secret `SNAPCRAFT_STORE_CREDENTIALS`. Then delete the file.

   ```sh
   snapcraft export-login --snaps=fin-app --channels=edge \
     --acls=package_access,package_push,package_update,package_release snap-token.txt
   ```

   The token expires after a year by default; make a new one then.

To release to everyone, install the `edge` build and try it, then run the **Snap release**
workflow (`.github/workflows/snap-release.yml`) from the Actions tab: pick the target channel
(`stable` by default) and either promote what is in a channel (`edge` by default) or give a
revision number. It needs its own secret, `SNAPCRAFT_RELEASE_CREDENTIALS`, a token that can
only move revisions between channels:

```sh
snapcraft export-login --snaps=fin-app --channels=beta,candidate,stable \
  --acls=package_access,package_release release-token.txt
```

The job runs in the `snap-store` environment; add required reviewers there (Settings →
Environments) to make every release wait for an approval. From a terminal the same step is:

```sh
snapcraft status fin-app
snapcraft release fin-app <revision> stable
```

What differs in the snap:

- The store updates the app, so the in-app updater is off (`src-tauri/src/snap.rs`).
- App data is in `~/snap/fin-app/common/.local/share/com.kdcllc.finapp`. The launcher
  (`snap/local/launcher/fin-app-launch`) sets this, because the default folder changes with
  every update. `snap remove` deletes the folder, so keep the book somewhere else.
- The password store, removable drives and the lock on sleep (`login-session-observe`) need
  a `snap connect`; the commands are in the store description. The session `Lock` signal is
  not allowed even then, so a locked screen is seen through the screen saver signal only.

To build locally, put a `.deb` at `snap/local/build/fin-app.deb` and run `snapcraft pack`
(it needs LXD).

## Release notes

`CHANGELOG.md` holds one `## [X.Y.Z] - YYYY-MM-DD` section per version, newest first.
Each section becomes that version's GitHub Release notes and, for new releases, the
update notice in Settings. The Settings update notice shows the notes as plain text, so
Markdown marks such as `###` and `- ` appear as typed.

### Filling past releases (`release-notes-sync.yml`)

`.github/workflows/release-notes-sync.yml` ("Release notes sync") copies `CHANGELOG.md`
sections from the default branch onto existing GitHub Releases. It runs only by hand
(`workflow_dispatch`) and takes three inputs:

| Input | Default | Meaning |
|-------|---------|---------|
| `tags` | `all` | `all`, or tags separated by commas or spaces (e.g. `v0.13.0 v0.14.0`) |
| `overwrite` | `false` | Replace release bodies that already have text |
| `dry_run` | `true` | Only report what would change |

It fills only empty release bodies unless `overwrite` is set, and skips releases that
have no `CHANGELOG.md` section. It edits release bodies only: it never creates or deletes
releases, tags or assets, and it does not change the `latest.json` of past releases, so
their in-app update notice stays as it was.

## Unsigned installers (OS warnings)

fin-app does **not** use a Windows code-signing certificate or Apple Developer ID.
Installers are therefore **unsigned at the OS level**. The Tauri updater still
signs **update bundles** with minisign (see below) — OS signing and updater signing
are separate.

### Windows — SmartScreen

On first install, Windows may show **"Windows protected your PC"** / unknown publisher.

Workaround: click **More info**, then **Run anyway**.

### macOS — Gatekeeper

On first open, macOS may say the app **cannot be opened because the developer
cannot be verified**.

Workaround: **right-click** the app (or `.dmg`) → **Open** → confirm **Open** in
the dialog. You only need to do this once per install.

## How the in-app updater verifies integrity

1. On launch (and via Settings → Updates → Check for updates), the app fetches
   `latest.json` from the configured endpoint.
2. If a newer semver is available, it downloads the platform-specific update bundle.
3. The bundle's minisign **signature** (from the `.sig` file content embedded in
   `latest.json`) is checked against the pinned **`plugins.updater.pubkey`** in
   `tauri.conf.json`.
4. **Tampered or unsigned updates are rejected** — the app will not install them.

OS Gatekeeper/SmartScreen warnings apply to the **initial installer**, not to the
updater's minisign check.

## Post-merge verification limitation

Contract-time CI checks (YAML validity, tag-gated conditions) do **not** prove the
full release pipeline end-to-end. After you complete the [one-time setup](#one-time-setup-checklist),
run a **real tag build** (e.g. a patch release) and confirm:

- The GitHub Release appears on `kdcllc/fin-app` (Releases page).
- `latest.json` lists Linux, Windows, and macOS with `url` and `signature`.
- Installers and `.sig` assets are attached.
- An installed app can check for updates successfully.

Until that first tag build succeeds, treat the workflow as unverified in production.
