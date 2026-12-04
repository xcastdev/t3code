# Product usage data and diagnostics

X Code has no analytics service of its own. Product usage events and relay connection traces are sent only when whoever runs or builds X Code configures an endpoint for them. Prompts, responses, file contents, and credentials are never included (unless you explicitly approve an [agent feedback](#agent-feedback) card with conversation text attached).

## Product usage events

Usage events are off unless the server starts with both `T3CODE_TELEMETRY_KEY` and `T3CODE_TELEMETRY_HOST` set (a PostHog-compatible `/batch/` ingest). When configured, the server sends events under a hashed random install ID (plus random client device IDs). Events contain provider, catalog model name (non-catalog models report as custom), reasoning effort, permission mode, turn/request outcome, duration, release channel, and token counts.

## Disable telemetry

These switches turn off a configured ingest:

- **Server / CLI**: Set `T3CODE_TELEMETRY_ENABLED=false` or `DO_NOT_TRACK=1` before starting (`DO_NOT_TRACK=1` takes precedence). CI environments (`CI`, `GITHUB_ACTIONS`, `GITLAB_CI`, `JENKINS_URL`) disable telemetry by default unless `T3CODE_TELEMETRY_ENABLED=true`.
- **Desktop app**: Export `T3CODE_TELEMETRY_ENABLED=false` or `DO_NOT_TRACK=1` in your shell profile (macOS/Linux) or user environment variables (Windows) and restart.
- **Managed policy**: Administrators can set `"telemetry": false` in [managed policy](./managed-policy.md#other-capabilities) for servers and desktop apps.
- **Mobile app**: Toggle **Send crash reports** and **Send connection traces** separately in **Settings → About X Code → Diagnostics**. Crash and error reports go only to a [self-hosted relay](./self-hosted-relay.md#crash-reports-from-phones) the phone is paired with, never to the X Code team.

## Relay connection diagnostics

When a build has relay tracing configured, X Code sends connection timings, request paths, environment/thread IDs, and error types (no addresses, logs, or stack frames) to the traces endpoint the build was configured with. Disabled by the server telemetry opt-outs above or by `T3CODE_OTEL_SDK_DISABLED` / `OTEL_SDK_DISABLED`.

## Agent feedback

Optional tool for agents to report X Code bugs or missing capabilities. Configure in **Settings → Labs → Agent feedback**:

- **Off** (default): Feedback tools and `xcode-cli feedback` are disabled.
- **When I ask**: Agents submit a report only when you ask, shown as an interactive approval card before anything leaves your machine.
- **Automatic**: Also sends minimal automated reports (problem kind + tool/command name only—no text or conversation) when an agent hits a T3 tool failure; enables `xcode-cli feedback` CLI reporting (up to 10/hour).

Approval cards show exact payloads (expected/actual/workaround, turn outline with no text, and optional **Include the conversation** up to 16 KB). File paths, usernames, hostnames, git remotes, and secret-like strings are scrubbed before saving, and reports use one-off random IDs. Inspect local reports with `xcode-cli feedback list [--json]`.

## Agent activity for mobile notifications

An environment enrolled with your [self-hosted relay](./self-hosted-relay.md) sends project/thread titles, model names, turn status, and environment/thread IDs to that relay for [mobile notifications and live activities](./mobile-notifications.md). This data goes only to the relay you run and is independent of telemetry. To stop publishing, remove the connector manifest from that environment, or revoke its publisher grant in **Settings → Relay**. Turning off notifications on a phone controls only that phone's alerts.

## Export diagnostics to your own OpenTelemetry receiver

Open **Settings → Maintenance → Diagnostics** (per environment) and enter OTLP HTTP endpoints (e.g. `http://localhost:4318/v1/traces`), save, and restart the server. Use **Test** to verify connectivity.

`T3CODE_OTLP_*_URL` and standard `OTEL_EXPORTER_OTLP_*` env vars override saved settings (use `T3CODE_OTLP_HEADERS` / `T3CODE_OTLP_PROTOCOL=http/protobuf` or the standard `OTEL_EXPORTER_OTLP_*` equivalents for auth and protobuf).
