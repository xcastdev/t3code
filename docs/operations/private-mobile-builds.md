# Private mobile builds

A signed build is an iOS or Android binary with its owner's Apple team, Firebase app and, optionally, Expo project, typically to receive push from a self-hosted relay. With none of these inputs the app builds as `com.xcode.xcode` (`com.xcode.xcode.dev` for development) with no Apple team, no Expo account, OTA updates off and no trace sink. Its identity comes from environment inputs that `apps/mobile/app.config.ts` reads during prebuild, bundling and fingerprinting. Set the same values for all three steps.

## Inputs

| Variable                              | Effect                                                                                                        |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `T3CODE_IOS_TEAM_ID`                  | Apple team that signs the app and its widget extension. Must be push-enabled (a paid Apple Developer team).   |
| `T3CODE_IOS_BUNDLE_ID`                | App bundle ID. The widget extension and App Group derive from it (`<id>.widgets`, `group.<id>`).              |
| `T3CODE_IOS_APS_ENVIRONMENT`          | `development` or `production` for the `aps-environment` entitlement. Defaults to the variant's mode.          |
| `T3CODE_ANDROID_APPLICATION_ID`       | Android package name.                                                                                         |
| `T3CODE_ANDROID_GOOGLE_SERVICES_FILE` | Absolute path to the owner's `google-services.json`.                                                          |
| `T3CODE_ANDROID_FIREBASE_PROJECT_ID`  | Optional guard. Config fails unless the Google services file has this `project_id` and registers the package. |
| `T3CODE_MOBILE_UPDATES_URL`           | Optional `https://` update manifest URL that the owner controls. OTA updates stay off without it.             |
| `T3CODE_EXPO_OWNER`                   | Optional Expo account that owns the EAS project.                                                              |
| `T3CODE_EAS_PROJECT_ID`               | Optional EAS project ID, needed for EAS builds and submissions.                                               |
| `EXPO_PUBLIC_OTLP_TRACES_URL`         | Optional OTLP traces endpoint. Mobile tracing stays off without it.                                           |

The APNs topic is the bundle ID, and the relay must send to the APNs host that matches the chosen `aps-environment`. Provider credentials (the APNs key and the FCM service account) belong on the relay only.

The Personal Team build (`T3CODE_IOS_PERSONAL_TEAM=1`, see the [mobile README](../../apps/mobile/README.md)) keeps its reduced capabilities: no widget or share extension, no `aps-environment`, no Sign in with Apple. It rejects the team, bundle ID and APNs inputs above.

Example, from `apps/mobile`:

```sh
APP_VARIANT=production \
T3CODE_IOS_TEAM_ID=ABCDE12345 \
T3CODE_IOS_BUNDLE_ID=com.example.t3code \
T3CODE_IOS_APS_ENVIRONMENT=production \
T3CODE_ANDROID_APPLICATION_ID=com.example.t3code \
T3CODE_ANDROID_GOOGLE_SERVICES_FILE=/abs/path/google-services.json \
T3CODE_ANDROID_FIREBASE_PROJECT_ID=example-push \
vp run ios:release
```

`npx expo config --type public` with the same environment shows the resolved team, identifiers and `updates`.

## Relay push credentials

The relay sends push only when it has a push manifest. Without one, devices still register their tokens and `GET /api/self-hosted-relay/v1/push/status` reports both providers as unconfigured. Keep the manifest and the files it names in a directory owned by the relay's user, each with mode `0600`. The relay refuses to start if any of them is readable by group or others, or owned by another user.

```json
{
  "version": 1,
  "apns": {
    "teamId": "ABCDE12345",
    "keyId": "KEY1234567",
    "keyPath": "AuthKey_KEY1234567.p8",
    "bundleIds": ["com.example.t3code"]
  },
  "fcm": {
    "serviceAccountPath": "firebase-service-account.json",
    "appIds": ["com.example.t3code"]
  }
}
```

- `apns`: the APNs authentication key (`.p8`) from the Apple Developer account, its key ID and team ID, and every bundle ID the relay may send to. One key serves both the sandbox and production hosts; each device reports which one its build uses.
- `fcm`: the Firebase service account JSON key for the project in the build's `google-services.json`, and every Android package the relay may send to.
- Either section can be omitted. Relative paths resolve from the manifest's directory. The relay refuses sends to a bundle ID or package the manifest does not list.

Pass the manifest with `xcode-cli relay serve --push-config <path>` for a standalone relay, or set `T3CODE_RELAY_PUSH_CONFIG=<path>` for the relay embedded in a T3 server started with `--relay`. Restart the relay after changing it. Include the manifest and its key files in relay backups.

## Reaching the relay from devices

Phones and browsers connect to the relay's management API over HTTPS only. Add a `management` section to the forwarding manifest to serve it on a TLS listener next to the loopback one:

```json
"management": {
  "listen": { "host": "100.64.0.10", "port": 8444 },
  "origin": "https://relay.example.ts.net:8444",
  "certPath": "relay.example.ts.net.crt",
  "keyPath": "relay.example.ts.net.key"
}
```

The listener answers only requests whose `Host` is the origin's authority, and allows cross-origin bearer requests so the web app can reach it. On a tailnet, `tailscale cert` issues a trusted certificate for the machine name. A device connects in Settings → Relay with a pairing link of the form `https://<management authority>/#relay=<relay id>&pairing=<pairing credential>`.

## Inspecting a signed artifact

Record these values for each build and check them against the inputs above.

iOS (unzip the `.ipa` and use `Payload/<App>.app`):

```sh
codesign -d --entitlements :- Payload/*.app          # aps-environment, application-identifier, team-identifier
codesign -d --entitlements :- Payload/*.app/PlugIns/*.appex
plutil -p Payload/*.app/Info.plist | grep CFBundleIdentifier
security cms -D -i Payload/*.app/embedded.mobileprovision | plutil -p - | grep -E 'TeamIdentifier|aps-environment' -A1
plutil -p Payload/*.app/Expo.plist | grep EXUpdates    # EXUpdatesEnabled false, no EXUpdatesURL unless the owner set one
```

Android:

```sh
aapt2 dump badging app.apk | grep package:            # package name
apksigner verify --print-certs app.apk                # signing certificate
apkanalyzer resources value --config default --name project_id --type string app.apk
aapt2 dump xmltree --file AndroidManifest.xml app.apk | grep -A1 expo.modules.updates
```

## Push acceptance runbook

Simulated sends never satisfy these checks. Use a bundled release build, not a development client, for every cold-start check.

### AC-5a: Personal Team iPhone

1. Install the Personal Team release build on the owner's iPhone. Confirm the entitlements contain no `aps-environment`.
2. Pair with the relay, discover two environments, connect to each directly and over the relay, and open threads.
3. Settings shows alerts and Live Activities as unavailable on this build.
4. The relay's device record for this phone has no push section and its diagnostics show no `POST /devices/:deviceId/live-activities`. The app made zero native registration attempts.

### AC-5c: push-enabled iPhone

Needs a build signed with `T3CODE_IOS_TEAM_ID`. Until one exists, this check and its entitlement inspection stay pending.

1. Inspect the artifact as above. The relay's APNs topic and host must match the bundle ID and `aps-environment`.
2. Enable alerts and Live Activities, then lock the phone. Run a real agent turn in one environment. A real APNs alert arrives for approval, input, completion and failure as configured.
3. With the phone still locked, a Live Activity starts by push, updates as work progresses and ends with the terminal state when work finishes. Start a second environment's work and finish one; the activity keeps running until both finish.
4. The activity's update token reaches the relay without the app being opened after the push start. Relay diagnostics show the live-activity registration for the activity's generation.
5. Force-quit the app, tap the alert and then the Live Activity. Each opens the originating environment and thread.

### Android signed build

1. Inspect the artifact as above. The Firebase `project_id` and package must match the relay's FCM service account.
2. With notification permission granted, an agent turn delivers a real FCM alert while the phone is locked.
3. With ongoing activity enabled, the ongoing card (a Live Update on Android 16+) appears during work and settles when work finishes.
4. Force-stop is not a valid test. Swipe the app away, then tap a notification. It opens the originating environment and thread.
5. Clear the app's data or reinstall to rotate the FCM token, pair again and confirm the relay replaces the old token rather than keeping both.
6. Deny notification permission. The relay records the denied permission and sends no alerts to the device.
