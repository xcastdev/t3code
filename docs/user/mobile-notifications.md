# Mobile notifications

Get push alerts, Live Activities, and home-screen widgets on iOS and Android when agents finish, fail, or need your approval or input.

## Prerequisites

- Push comes from your [self-hosted relay](./self-hosted-relay.md#push-notifications-on-phones). It needs a relay with push credentials and an app build signed for them; direct/Tailscale connections alone do not deliver background push notifications. A Personal Team iOS build cannot receive push or Live Activities.
- Pair the app with the relay in **Settings → Relay** using a **Device** pairing link. Each environment must be enrolled with the relay and publish its activity there.
- Choose alerts and activity in **Settings → Notifications** on mobile; **Activity scope** picks which environments this phone hears from (Android requires Android 7.0+ and Google Play services).

## Live updates and widgets

- **Live progress**: Enable **Live Activity Updates** (iOS), **Agent Live Updates** (Android 16+, check **Live Update Settings** if missing), or **Ongoing Agent Activity** (older Android). Finished results stay visible for up to 15 minutes.
- **Silent live updates (Android 8+)**: Keep **Ongoing agent activity** on and disable **Agent alerts** in Android system notification settings.
- **iOS widget**: Add the **Agent Activity** widget to your Home Screen or Lock Screen (shows the same agents as the Live Activity, from your relay; refreshes when you open T3; marks unfinished work stale after 10 minutes).

## Notes

- Ordinary alerts are muted while the mobile app is in the foreground, though viewing a thread on another device does not silence your phone.
- Force-stopping T3 Code in Android system Settings pauses push delivery until you reopen the app.

## Webhook notifications

Open **Settings → Devices → Notifications** on web or desktop, or **Settings → Notifications** on mobile. Select an environment, add a Home Assistant or generic webhook destination, and enter its URL. Select the events it should receive, enable the destination, and save. You can add several destinations of the same type with different URLs or event filters.

New destinations start disabled. Use **Send test** after saving to check the URL, even while the destination is disabled. Clearing the event selection stops automatic delivery for that destination. Saved URLs and signing keys stay hidden. Enter a new value to replace one.

If a webhook hostname uses split DNS to resolve to a private address, add its exact origin to the server’s `T3CODE_EXTERNAL_NOTIFICATION_PRIVATE_ORIGINS` environment variable and restart the server. For multiple origins, use a comma-separated list such as `https://home.example.com,http://automation.example.com:8123`. Include the scheme and any non-default port. Leave out paths and webhook credentials.

### Receive generic webhook events

Each JSON payload includes a schema version, an event type, a timestamp, an occurrence ID, and the originating environment ID and name. Events include the applicable thread, project, and task IDs. Use the environment ID and occurrence ID together to deduplicate events at the receiver.

Set a signing key on the destination to authenticate requests. Read the raw request body before parsing JSON. Compute HMAC-SHA256 using the signing key and the exact body bytes, then compare the lowercase hexadecimal digest with the value after `sha256=` in the `X-T3-Signature` header. Reject missing or malformed signatures and use a constant-time comparison for valid-length digests.
