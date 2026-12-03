# Release Runbook

There are two channels: **stable**, published by `.github/workflows/release.yml`, and **dev**, which is a local `vp run dev`. There are no nightly or preview builds.

## Cutting a release

Push a `vX.Y.Z` tag on a commit that is already on `main`, or dispatch **Release** from `main` with a `version` (the workflow then creates the tag on the dispatched commit). Preflight refuses commits that are not on `main`. A version with a suffix such as `1.2.3-rc.1` publishes as a prerelease and is never marked latest.

The run checks, typechecks, and tests the commit, builds the JS bundle once, then packages the desktop app and the standalone CLI archive for macOS (arm64, x64), Linux (x64, arm64), and Windows (x64, arm64). Once every job passes, `release` attaches the installers, updater manifests, CLI archives, and `SHA256SUMS` to the GitHub Release, and `finalize` commits the version bump to `main` with the workflow's own token. If `main` is protected against pushes from GitHub Actions, `finalize` fails after the release is already public; bump the versions by hand in that case.

## Secrets

The release needs no secrets. Everything below is optional and only adds polish:

- **macOS signing and notarization:** secrets `CSC_LINK` (base64 `.p12`), `CSC_KEY_PASSWORD`, `APPLE_API_KEY` (raw `.p8`), `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`, `MACOS_PROVISIONING_PROFILE` (base64, for `com.t3tools.t3code`), plus the `APPLE_TEAM_ID` variable. Without them the app and CLI are signed ad hoc and Gatekeeper warns on first launch. In-app browser passkeys need the entitlements in that provisioning profile.
- **Windows signing:** `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_TRUSTED_SIGNING_ENDPOINT`, `AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`, `AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME`, `AZURE_TRUSTED_SIGNING_PUBLISHER_NAME`. Without them the installers are unsigned and SmartScreen warns.
- **Release notes:** `OPENAI_API_KEY` writes a short summary; without it GitHub's generated notes are used.

## Invariants

- **CLI archives before clients notice:** desktop clients update connected servers from the release's CLI archives as soon as they see the release, so a release (or prerelease) goes public only after every asset is attached.
- **Node pin:** `engines.node` in the root `package.json` must stay exact, because Node single-executable builds reject a mismatch. There is no macOS x64 CLI archive (unsupported there; the x64 desktop app is unaffected).
- **Smoke fixture:** `scripts/fixtures/desktop-launch` is an intentionally old SQLite snapshot that proves forward migrations on packaged builds. Never regenerate it on schema changes.

## Windows payload topology and update validation

The server and its unpacked native modules ship in `resources/server.asar` (+ `server.asar.unpacked`), and the same-arch Linux CLI archive is embedded as `resources/wsl-runtime.tar.gz` for the WSL backend (passed via `--wsl-runtime`). Avoid whole-package smart unpacking, which bloats file counts and NSIS blockmaps. `scripts/build-desktop-artifact.ts` enforces these checks at build time.
