# FAQ

## Is T3 Code a harness?

No. A harness turns an LLM into an agent (tools, execution loop, and results)—like Claude Code's Agent SDK or Codex App Server. T3 Code drives those harnesses through one fast interface; it does not work without at least one installed agent.

Bring your own: Claude Code, Codex, Grok Build, OpenCode, Google Antigravity, Kiro, Pi, Muse Code, fx, or any [ACP agent](./providers-acp.md). See [Provider setup](./install.md#providers). (Longer read: [What is a harness?](https://t3.gg/blog/post/what-is-a-harness))

## Why use T3 Code instead of Claude Code or the Codex app?

- **Bring your own subscription**: Use Claude, Codex, and every other agent you already have installed in one place.
- **Remote-first**: Run `t3 up` on any box and drive it from anywhere.
- **Native mobile app**: Approve steps, review PRs, and steer threads from iOS and Android.
- **Open source (MIT)**: Fork the source code under your own branding if you ever want something different.

## Can I use T3 Code with my Claude Code subscription?

Yes.

## How much does T3 Code cost?

Nothing. You pay your own model/agent providers. Remote access is free too: pair over your LAN or Tailscale, or run your own relay.

## Can I fork or redistribute T3 Code?

Yes, for the source code. The [MIT License](../../LICENSE) covers source code only—not T3 Code's trademarks, name, wordmark, logos, or icons. Any public fork or build must use its own branding and clearly state that it is unofficial and not affiliated with T3 Tools, Inc. See [TRADEMARK.md](../../TRADEMARK.md).

## Why is my Claude 5-hour limit draining so fast?

Since v0.1.7, Claude in T3 Code drains your 5-hour limit at the same rate as Claude Code directly (an earlier Anthropic Agent SDK discrepancy has been resolved). If you still see it, [update T3 Code](./updating.md) on the machine running your agents.

## How do I use T3 Code remotely?

Your agents run wherever the T3 Code server runs (desktop, server, or VPS). Run `t3 up` on that machine and connect via LAN, Tailscale, a [self-hosted relay](./self-hosted-relay.md), or [app.t3.codes](https://app.t3.codes). See [Remote access](./remote-access.md).

## How do I use T3 Code on my phone?

Install the [iOS](https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824) or [Android](https://play.google.com/store/apps/details?id=com.t3tools.t3code) app and connect it to your computer with a pairing link. The phone is a remote control—your host computer runs the agents and must stay on. See [Mobile app](./install.md#mobile-app) and [Remote access](./remote-access.md).

## Where did T3 Connect go?

We removed it. T3 Code no longer has its own sign-in, hosted tunnel or hosted relay. Pair directly over your LAN or Tailscale, or run a [self-hosted relay](./self-hosted-relay.md) for discovery, relayed access and push. Machines you only reached through T3 Connect show **Needs re-pair**. See [Upgrading from T3 Connect](./self-hosted-relay.md#upgrading-from-t3-connect).

## Will I get banned for using my subscription?

No. T3 Code stays within the TOS of Claude Code, Codex, Google Antigravity, Grok Build, and official ACP bindings.

## Can I add a bunch of accounts for one provider?

T3 Code intentionally does not include an automatic multi-account switcher to avoid risking provider TOS bans. Adding a separate work/personal account is supported ([Codex](./providers-codex.md#use-multiple-accounts), [Claude](./providers-claude.md#multiple-accounts-and-presets)). For larger pools managed externally (e.g. via [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)), T3 Code can display pooled limits under Usage ([Connect a hub](./usage.md#connect-a-cliproxyapi-hub)).

## Can I use an API key or OpenRouter instead of a subscription?

Yes. Add another provider instance in **Settings → Providers** with its own environment variables and endpoint (your subscription setup stays untouched). See [OpenRouter for Claude](./providers-claude.md#openrouter-and-local-routers) and [Providers](./install.md#providers).

## My model can't see images. Can it still read a screenshot?

Yes. Turn on **View image tool** in **Settings → Threads → Image viewing** and choose a Codex or OpenCode vision model. New agent sessions get a `t3_view_image` tool: the agent says what to look for and names an image file in its workspace, and the vision model's description comes back to it. PNG, JPEG, WebP and GIF files up to 10 MiB work. Each call is a request to the vision model's provider.

## My agent has no web search. Can it still look things up online?

Yes. Turn on **Web search tool** in **Settings → Threads → Web search** and choose a Claude or Codex search model. New agent sessions get a tool that hands the query to that model, which searches with its own web search and returns an answer with sources. Claude, Codex, Cursor, Grok and OMP agents have their own web search, so they don't get the tool. Each search is a request to the search model's provider.

## Does T3 Code support local models?

No. T3 Code focuses on frontier coding agents.

## Does my code go to T3 servers?

No. Code and prompts go directly from your machine to your chosen provider. Remote connections go directly to your machine or through a relay you run yourself.

T3 Code sends basic product usage events (provider, model, token totals—no prompts or file contents). Disable with `T3CODE_TELEMETRY_ENABLED=false` or `DO_NOT_TRACK=1`. See [Product usage data](./telemetry.md).

## Worktrees are eating my disk. How do I clean them up?

Enable automatic cleanup or run **Delete now** in **Settings → Worktrees → Cleanup**. See [Storage cleanup](./project-settings.md#storage-cleanup).

## Is there voice input?

Yes—on-device speech on iOS, Android, and macOS 26+ desktop, or via a paired environment on web/desktop/mobile. See [Voice input](./voice-input.md).

## Does it work on Windows, Mac, and Linux?

Yes, all three (desktop app and CLI). Note: there is no standalone `t3` binary for Intel Macs (use the desktop app there), and Windows users can also run agents inside WSL. See [Install](./install.md).

## Why is my provider not showing up?

Usually the provider CLI is not installed, not signed in, or not on the `PATH` of the **server machine** (especially with version managers). Authenticate on the server machine first (e.g. `codex login` or `claude auth login`) and set **Binary path** in **Settings → Providers** if needed.
