#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - A one-shot fixture generator.
// Writes client connection stores as the last build with hosted T3 Connect left them.
// Run from packages/client-runtime: node src/connection/fixtures/connect-upgrade/generate.ts
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import * as TokenStore from "../../../authorization/tokenStore.ts";
import { ConnectionCatalogDocument } from "../../../platform/storageDocument.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  SshConnectionProfile,
} from "../../catalog.ts";
import { BearerConnectionTarget, RelayConnectionTarget, SshConnectionTarget } from "../../model.ts";

const here = import.meta.dirname;
const write = (name: string, contents: string) =>
  NodeFS.writeFileSync(NodePath.join(here, name), contents);
// Desktop's safeStorage output depends on the machine; the stand-in cipher prefixes
// `encrypted:`, which the desktop tests' safeStorage stub reverses.
const desktopEncrypt = (plain: string) =>
  Buffer.from(`encrypted:${plain}`, "utf8").toString("base64");

const direct = EnvironmentId.make("environment-direct");
const connect = EnvironmentId.make("environment-connect");
const mixed = EnvironmentId.make("environment-mixed");
const ssh = EnvironmentId.make("environment-ssh");

const bearer = (
  environmentId: EnvironmentId,
  label: string,
  connectionId: string,
  origin: string,
  extra: Partial<ConstructorParameters<typeof BearerConnectionProfile>[0]> = {},
) => ({
  target: new BearerConnectionTarget({ environmentId, label, connectionId }),
  profile: new BearerConnectionProfile({
    connectionId,
    environmentId,
    label,
    httpBaseUrl: `${origin}/`,
    wsBaseUrl: `${origin.replace(/^http/, "ws")}/`,
    ...extra,
  }),
});

const studio = bearer(
  direct,
  "Studio",
  "bearer:environment-direct",
  "https://studio.example.invalid",
);
// A LAN address the server reported; it borrows the paired credential.
const studioLan = bearer(
  direct,
  "Studio",
  "learned:environment-direct:http://192.168.1.20:3773@bearer:environment-direct",
  "http://192.168.1.20:3773",
  { learned: true },
);
// A direct address hosted Connect signed for, learned while connected through it.
const connectLan = bearer(
  connect,
  "Connect box",
  "learned:environment-connect:https://box.example.invalid",
  "https://box.example.invalid",
  { learned: true, authorization: "t3-connect" },
);
const mixedDirect = bearer(
  mixed,
  "Laptop",
  "bearer:environment-mixed",
  "https://laptop.example.invalid",
);
const sshTarget = new SshConnectionTarget({
  environmentId: ssh,
  label: "Devbox",
  connectionId: "ssh:environment-ssh",
});

const catalog = Schema.encodeSync(Schema.fromJsonString(ConnectionCatalogDocument))({
  schemaVersion: 1,
  targets: [
    studio.target,
    studioLan.target,
    new RelayConnectionTarget({ environmentId: connect, label: "Connect box" }),
    connectLan.target,
    mixedDirect.target,
    new RelayConnectionTarget({ environmentId: mixed, label: "Laptop" }),
    sshTarget,
  ],
  profiles: [
    studio.profile,
    studioLan.profile,
    connectLan.profile,
    mixedDirect.profile,
    new SshConnectionProfile({
      connectionId: sshTarget.connectionId,
      environmentId: ssh,
      label: "Devbox",
      target: { alias: "devbox", hostname: "devbox.example.invalid", username: "dev", port: 22 },
    }),
  ],
  credentials: [
    {
      connectionId: "bearer:environment-direct",
      credential: new BearerConnectionCredential({ token: "fixture-studio-token" }),
    },
    {
      connectionId: "bearer:environment-mixed",
      credential: new BearerConnectionCredential({ token: "fixture-laptop-token" }),
    },
    {
      connectionId: "ssh:environment-ssh",
      credential: new BearerConnectionCredential({ token: "fixture-ssh-token" }),
    },
  ],
  remoteDpopTokens: [
    new TokenStore.RemoteDpopAccessToken({
      environmentId: connect,
      label: "Connect box",
      endpoint: {
        httpBaseUrl: "https://box.example.invalid",
        wsBaseUrl: "wss://box.example.invalid",
        providerKind: "cloudflare_tunnel",
      },
      accessToken: "fixture-dpop-token",
      expiresAtEpochMs: 1_796_000_000_000,
      dpopThumbprint: "fixture-thumbprint",
    }),
  ],
  githubRoutingPermissions: [],
  disabledEnvironmentIds: [],
});

// Web keeps this string in IndexedDB, mobile in SecureStore, desktop encrypted on disk.
write("catalog.json", `${catalog}\n`);
write(
  "desktop-connection-catalog.json",
  `${JSON.stringify({ version: 1, encryptedCatalog: desktopEncrypt(catalog) })}\n`,
);
write(
  "desktop-saved-environments.json",
  `${JSON.stringify(
    {
      version: 1,
      records: [
        {
          environmentId: connect,
          label: "Connect box",
          httpBaseUrl: "https://box.example.invalid/",
          wsBaseUrl: "wss://box.example.invalid/",
          createdAt: "2026-06-01T00:00:00.000Z",
          lastConnectedAt: null,
          relayManaged: { relayUrl: "https://relay.connect.invalid" },
        },
        {
          environmentId: direct,
          label: "Studio",
          httpBaseUrl: "https://studio.example.invalid/",
          wsBaseUrl: "wss://studio.example.invalid/",
          createdAt: "2026-06-02T00:00:00.000Z",
          lastConnectedAt: "2026-11-30T12:00:00.000Z",
          encryptedBearerToken: desktopEncrypt("fixture-studio-token"),
        },
        {
          environmentId: ssh,
          label: "Devbox",
          httpBaseUrl: "http://127.0.0.1:41773/",
          wsBaseUrl: "ws://127.0.0.1:41773/",
          createdAt: "2026-06-03T00:00:00.000Z",
          lastConnectedAt: null,
          desktopSsh: {
            alias: "devbox",
            hostname: "devbox.example.invalid",
            username: "dev",
            port: 22,
          },
        },
      ],
    },
    null,
    2,
  )}\n`,
);
const legacyConnection = {
  pairingUrl: "",
  displayUrl: "",
  bearerToken: null,
};
write(
  "mobile-legacy-connections.json",
  `${JSON.stringify({
    connections: [
      {
        ...legacyConnection,
        environmentId: connect,
        environmentLabel: "Connect box",
        httpBaseUrl: "https://box.example.invalid/",
        wsBaseUrl: "wss://box.example.invalid/",
        authenticationMethod: "dpop",
        dpopAccessToken: "fixture-dpop-token",
        relayManaged: true,
      },
      {
        ...legacyConnection,
        environmentId: direct,
        environmentLabel: "Studio",
        httpBaseUrl: "https://studio.example.invalid/",
        wsBaseUrl: "wss://studio.example.invalid/",
        bearerToken: "fixture-studio-token",
      },
    ],
  })}\n`,
);
console.log(`Wrote the Connect upgrade fixture to ${here}`);
