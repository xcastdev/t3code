# AUR packaging

This directory maintains the [`t3code-bin`](https://aur.archlinux.org/packages/t3code-bin) package,
which repackages the official x86_64 and ARM64 AppImages from GitHub Releases.

## Publishing

`scripts/release.sh` takes a stable release tag, updates the package's version and both
architectures' asset names and checksums, builds it for the host architecture, regenerates
`.SRCINFO`, and pushes it to the AUR when `AUR_SSH_PRIVATE_KEY` is set.

To validate a release on Arch Linux:

```bash
sudo pacman -Syu --needed base-devel github-cli jq namcap
GH_TOKEN=$(gh auth token) RELEASE_TAG=v0.1.7 \
  packaging/aur/scripts/release.sh
```
