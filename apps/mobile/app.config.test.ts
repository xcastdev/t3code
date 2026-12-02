import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/hostedAppUrl";
import { afterEach, expect, it, vi } from "vite-plus/test";

import appleAppSiteAssociation from "../web/public/.well-known/apple-app-site-association.json";
import assetLinks from "../web/public/.well-known/assetlinks.json";

// Keep config parsing independent of local env files and build credentials.
const CONFIG_ENV_KEYS = [
  "APP_VARIANT",
  "T3CODE_IOS_PERSONAL_TEAM",
  "T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID",
  "T3CODE_IOS_TEAM_ID",
  "T3CODE_IOS_BUNDLE_ID",
  "T3CODE_IOS_APS_ENVIRONMENT",
  "T3CODE_ANDROID_APPLICATION_ID",
  "T3CODE_ANDROID_FIREBASE_PROJECT_ID",
  "T3CODE_ANDROID_GOOGLE_SERVICES_FILE",
  "T3CODE_MOBILE_UPDATES_URL",
] as const;

vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => Object.fromEntries(CONFIG_ENV_KEYS.map((key) => [key, process.env[key]])),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(
  variant: string | undefined,
  env: Record<string, string> = {},
  googleServices?: { projectId: string; packageName: string },
) {
  vi.resetModules();
  for (const key of CONFIG_ENV_KEYS) vi.stubEnv(key, undefined);
  vi.stubEnv("APP_VARIANT", variant);
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const dir = googleServices
    ? NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-app-config-"))
    : undefined;
  try {
    if (dir && googleServices) {
      const file = NodePath.join(dir, "google-services.json");
      NodeFS.writeFileSync(
        file,
        JSON.stringify({
          project_info: { project_id: googleServices.projectId },
          client: [
            { client_info: { android_client_info: { package_name: googleServices.packageName } } },
          ],
        }),
      );
      vi.stubEnv("T3CODE_ANDROID_GOOGLE_SERVICES_FILE", file);
    }
    return (await import("./app.config.ts")).default;
  } finally {
    if (dir) NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

function notificationsMode(config: Awaited<ReturnType<typeof loadConfig>>) {
  const plugin = config.plugins?.find(
    (entry) => Array.isArray(entry) && entry[0] === "expo-notifications",
  );
  return (plugin as [string, { mode: string }] | undefined)?.[1].mode;
}

it.each(["prod", ""])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "com.t3tools.t3code"],
  ["development", "com.t3tools.t3code.dev"],
  ["preview", "com.t3tools.t3code.preview"],
  ["production", "com.t3tools.t3code"],
])("keeps the iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  // Copied thread links open this app only while app.t3.codes lists it.
  const host = new URL(DEFAULT_HOSTED_APP_URL).host;
  expect(config.ios?.associatedDomains).toContain(`applinks:${host}`);
  expect(appleAppSiteAssociation.applinks.details[0]?.appIDs).toContain(
    `${config.ios?.appleTeamId}.${identifier}`,
  );
  expect(config.android?.intentFilters?.[0]?.data).toEqual([
    { scheme: "https", host, pathPrefix: "/threads/" },
  ]);
  expect(assetLinks.map((link) => link.target.package_name)).toContain(identifier);
});

it("keeps the upstream identity and update channel without owner inputs", async () => {
  const config = await loadConfig("production");
  expect(config.ios?.appleTeamId).toBe("ARK85ZXQ4Z");
  expect(config.updates?.url).toMatch(/^https:\/\/u\.expo\.dev\//);
  expect(notificationsMode(config)).toBe("production");
  expect(config.extra?.apsEnvironment).toBe("production");
});

it("builds a private artifact from the owner's Apple team and Firebase app", async () => {
  const config = await loadConfig(
    "production",
    {
      T3CODE_IOS_TEAM_ID: "ABCDE12345",
      T3CODE_IOS_BUNDLE_ID: "com.example.t3code",
      T3CODE_IOS_APS_ENVIRONMENT: "development",
      T3CODE_ANDROID_APPLICATION_ID: "com.example.t3code",
      T3CODE_ANDROID_FIREBASE_PROJECT_ID: "owner-push",
    },
    { projectId: "owner-push", packageName: "com.example.t3code" },
  );
  expect(config.ios?.appleTeamId).toBe("ABCDE12345");
  expect(config.ios?.bundleIdentifier).toBe("com.example.t3code");
  expect(config.android?.package).toBe("com.example.t3code");
  expect(notificationsMode(config)).toBe("development");
  // Registration must name the environment the entitlement grants, not the one the variant implies.
  expect(config.extra?.apsEnvironment).toBe("sandbox");
  expect(config.updates).toEqual({ enabled: false });
  const widgets = config.plugins?.find(
    (entry) => Array.isArray(entry) && entry[0] === "expo-widgets",
  );
  expect((widgets as [string, { bundleIdentifier: string }])[1].bundleIdentifier).toBe(
    "com.example.t3code.widgets",
  );
});

it("uses only the owner's update channel in a private artifact", async () => {
  const config = await loadConfig("production", {
    T3CODE_ANDROID_APPLICATION_ID: "com.example.t3code",
    T3CODE_MOBILE_UPDATES_URL: "https://updates.example.com/manifest",
  });
  expect(config.updates?.url).toBe("https://updates.example.com/manifest");
});

it("drops the upstream update channel from Personal Team builds", async () => {
  const config = await loadConfig("development", {
    T3CODE_IOS_PERSONAL_TEAM: "1",
    T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID: "com.example.t3code.dev",
  });
  expect(config.ios?.bundleIdentifier).toBe("com.example.t3code.dev");
  expect(config.updates).toEqual({ enabled: false });
  expect(config.plugins).toContain("./plugins/withoutIosPersonalTeamCapabilities.cjs");
});

it.each<[Record<string, string>, string, { projectId: string; packageName: string }?]>([
  [
    {
      T3CODE_IOS_PERSONAL_TEAM: "1",
      T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID: "com.example.t3code",
      T3CODE_IOS_TEAM_ID: "ABCDE12345",
    },
    "need a push-enabled team",
  ],
  [{ T3CODE_IOS_TEAM_ID: "abc" }, "T3CODE_IOS_TEAM_ID must be"],
  [{ T3CODE_IOS_APS_ENVIRONMENT: "sandbox" }, "T3CODE_IOS_APS_ENVIRONMENT must be"],
  [{ T3CODE_ANDROID_APPLICATION_ID: "com.example.1app" }, "T3CODE_ANDROID_APPLICATION_ID must be"],
  [
    { T3CODE_ANDROID_FIREBASE_PROJECT_ID: "owner-push" },
    "needs T3CODE_ANDROID_GOOGLE_SERVICES_FILE",
  ],
  [
    { T3CODE_ANDROID_FIREBASE_PROJECT_ID: "owner-push" },
    "belongs to Firebase project upstream",
    { projectId: "upstream", packageName: "com.t3tools.t3code" },
  ],
  [
    {
      T3CODE_ANDROID_APPLICATION_ID: "com.example.t3code",
      T3CODE_ANDROID_FIREBASE_PROJECT_ID: "owner-push",
    },
    "has no Android app registered for com.example.t3code",
    { projectId: "owner-push", packageName: "com.t3tools.t3code" },
  ],
])("rejects inconsistent private build inputs %#", async (env, message, googleServices) => {
  await expect(loadConfig("production", env, googleServices)).rejects.toThrow(message);
});
