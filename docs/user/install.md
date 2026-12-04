# Install X Code

X Code runs coding agents on your computer (or server) and lets you control them from the desktop app, web app, or mobile app. Install X Code on the machine where your agents will run first.

## Requirements

You need at least one installed, authenticated coding agent (provider) before starting a thread. You can launch X Code first and set up providers from the [Welcome page](./welcome-page.md) or **Settings → Providers**.

## Command line

Install the `xcode-cli` command to `~/.local/bin` (X Code keeps its data in `~/.xcode`; the first run copies an existing T3 Code `~/.t3` there and leaves the original untouched):

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/xdevhq/xcode/main/scripts/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/xdevhq/xcode/main/scripts/install.ps1 | iex
```

Set `T3CODE_VERSION=<ver>` to pin a version.

| Task                          | Command                                                                        |
| ----------------------------- | ------------------------------------------------------------------------------ |
| Start server and open web app | `xcode-cli` (or `xcode-cli ./my-project`)                                      |
| Start server without browser  | `xcode-cli serve`                                                              |
| Set up remote access          | `xcode-cli up` ([Remote access](./remote-access.md))                           |
| Run in the background         | `xcode-cli service install` ([Background service](./background-service.md))    |
| Update                        | `xcode-cli update`                                                             |
| Reclaim database space        | `xcode-cli doctor` ([Details](./background-service.md#reclaim-database-space)) |
| Uninstall                     | `xcode-cli uninstall`                                                          |

If `xcode-cli` reports a server is already running, connect with `xcode-cli pair` or pass a separate `--base-dir`. Run `xcode-cli --help` for all commands.

### Intel Macs

There is no standalone `xcode-cli` binary for Intel Macs—use the desktop app, or build a server from source with `vp` ([development runbook](../operations/00_development.md#first-checkout)):

```bash
git clone https://github.com/xdevhq/xcode
cd t3code && vp i && vp run build:desktop
node apps/server/dist/bin.mjs
```

## Desktop app

Download the installer for your platform from [GitHub Releases](https://github.com/xdevhq/xcode/releases). On Debian / Ubuntu, install the `.deb` with `sudo apt install ./T3-Code-*.deb`.

- **Linux AppImage**: `chmod +x ./T3-Code-*.AppImage && ./T3-Code-*.AppImage` (x86_64 and ARM64). `.deb` self-updates with a password prompt.

### The `xcode-cli` command

The desktop app bundles `xcode-cli` and sets it up on first launch (manage anytime under **Settings → About → xcode-cli command**). Use **Add to PATH** if needed, then open a new terminal.

- **Open a folder in the running desktop app**: Run `xcode-cli app` (or `xcode-cli app ../my-project`) from a terminal, or drag folders from your file manager onto the desktop sidebar.

### Windows Subsystem for Linux

Select a WSL distro in **Settings → Sharing & access** to run agents and projects inside WSL (install provider CLIs inside that distro). X Code manages its own server runtime inside WSL automatically.

## Mobile app

There is no store listing; build the app from source (see the [mobile README](https://github.com/xdevhq/xcode/blob/main/apps/mobile/README.md)). The mobile app connects to a server on another machine via [remote access](./remote-access.md).

- If the mobile app crashes on launch, open **Settings → Diagnostics** on the next launch to copy recent startup crash reports.

## Providers

Open **Settings → Providers** (web or desktop), select the environment, and enable the providers you use. Installation and sign-in always happen on the **environment's machine**.

| Provider         | Install and authenticate                                                                                                 | Guide                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| **Codex**        | Connect with ChatGPT in Settings, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`. | [Codex](./providers-codex.md)             |
| **Claude**       | Install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`.                               | [Claude](./providers-claude.md)           |
| **Grok Build**   | Enable Grok Build and sign in in Settings, or set `CURSOR_API_KEY`.                                                      | [Grok Build](./providers-grok.md)         |
| **Antigravity**  | Install managed runtime and sign in with Google in Settings.                                                             | [Antigravity](./providers-antigravity.md) |
| **OpenCode**     | Install [OpenCode](https://opencode.ai) and run `opencode auth login`.                                                   | [OpenCode](./providers-opencode.md)       |
| **Kiro**         | Install [Kiro CLI](https://kiro.dev/docs/cli/) and run `kiro-cli login`.                                                 | [Kiro](./providers-kiro.md)               |
| **OMP**          | Install the supported OMP package and Bun runtime on the server, then authenticate.                                      | [OMP](./providers-omp.md#set-up-omp)      |
| **Pi**           | Install [Pi](./providers-pi.md) (Node.js 22.19+) and run `pi` → `/login`.                                                | [Pi](./providers-pi.md)                   |
| **Muse Code**    | Install [Muse Code](https://dev.meta.ai/docs/muse-code) and run `muse login`.                                            | [Muse Code](./providers-muse.md)          |
| **fx**           | Install [fx](https://fx.sh) and run `fx login`.                                                                          | [fx](./providers-fx.md)                   |
| **ACP Registry** | Add GitHub Copilot and other agents in **Settings → Providers → Add provider → Show more**.                              | [ACP](./providers-acp.md)                 |

- **Binary path**: If a CLI isn't on the server's `PATH` (common with version managers), set **Binary path** in the provider's settings.
- **Updates**: Click **Update now** on outdated provider cards (supports Homebrew, mise `latest`, npm/pnpm/Yarn/Bun/Volta/Vite+, or the CLI's own updater; update Nix, Chocolatey, or pinned mise installs manually).
- **Multiple instances**: Add extra provider instances for separate accounts, API keys, or custom endpoints (mark secret env vars as sensitive).

### Provider check timeouts

If a working CLI times out during X Code's readiness check, increase its probe deadline (in milliseconds) in the server's environment (or systemd override / `service.env`) and restart:

```bash
T3CODE_CODEX_PROBE_TIMEOUT_MS=60000 T3CODE_CLAUDE_PROBE_TIMEOUT_MS=60000 xcode-cli serve
```

| Provider     | Environment variable                   |
| ------------ | -------------------------------------- |
| Codex        | `T3CODE_CODEX_PROBE_TIMEOUT_MS`        |
| Claude       | `T3CODE_CLAUDE_PROBE_TIMEOUT_MS`       |
| Grok Build   | `T3CODE_CURSOR_PROBE_TIMEOUT_MS`       |
| Antigravity  | `T3CODE_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| Kiro         | `T3CODE_KIRO_PROBE_TIMEOUT_MS`         |
| fx           | `T3CODE_FX_PROBE_TIMEOUT_MS`           |
| Pi           | `T3CODE_PI_PROBE_TIMEOUT_MS`           |
| Muse Code    | `T3CODE_MUSE_PROBE_TIMEOUT_MS`         |
| OpenCode     | `T3CODE_OPENCODE_PROBE_TIMEOUT_MS`     |
| ACP Registry | `T3CODE_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

## Next steps

- [User guide index](./README.md): overview of how X Code works.
- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): control when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Updating X Code](./updating.md): keep apps, servers, and providers up to date.
