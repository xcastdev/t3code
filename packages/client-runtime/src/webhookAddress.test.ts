import { describe, expect, it } from "@effect/vitest";

import { webhookAddress, webhookRelayAddress } from "./webhookAddress.ts";

const path = "/api/hooks/task/token";
const retiredUrl = "https://relay.connect.invalid/v1/hooks/0123456789abcdef/task/token";
const relayUrl = "https://hooks.example/env/task/token";
const endpoint = { path: "/hooks/abc", url: null, hasSecret: true };

describe("webhookAddress", () => {
  it.each([
    {
      name: "a relay URL leaves the direct URL in place",
      endpoint: { path, url: null, relayUrl, retiredUrl },
    },
    {
      name: "direct URL replaces a retired Connect URL",
      endpoint: { path, url: null, retiredUrl },
    },
  ])("$name", ({ endpoint }) => {
    const resolved = webhookAddress({ ...endpoint, hasSecret: false }, "https://box.example/");
    expect(resolved).toMatchObject({
      address: "https://box.example/api/hooks/task/token",
      copyable: true,
      retiredUrl,
    });
    expect(resolved.note ?? "").not.toContain("T3 Connect");
  });

  it("returns the public endpoint URL copyable with no note", () => {
    const result = webhookAddress(
      { ...endpoint, url: "https://hooks.example.com/hooks/abc" },
      null,
    );
    expect(result.address).toBe("https://hooks.example.com/hooks/abc");
    expect(result.copyable).toBe(true);
    expect(result.note).toBeNull();
  });

  it("is not copyable and has no note when no base URL exists", () => {
    const result = webhookAddress(endpoint, null);
    expect(result.address).toBe("/hooks/abc");
    expect(result.copyable).toBe(false);
    expect(result.note).toBeNull();
  });

  it("warns that loopback addresses only work on this computer", () => {
    const result = webhookAddress(endpoint, "http://127.0.0.1:8787");
    expect(result.address).toBe("http://127.0.0.1:8787/hooks/abc");
    expect(result.copyable).toBe(true);
    expect(result.note).toContain("Only this computer");
  });

  it("explains reachability for non-loopback hosts", () => {
    const result = webhookAddress(endpoint, "https://home.example.net");
    expect(result.address).toBe("https://home.example.net/hooks/abc");
    expect(result.copyable).toBe(true);
    expect(result.note).toContain("Tailscale");
  });
});

describe("webhookRelayAddress", () => {
  const task = (relayEnabled: boolean, url?: string) => ({
    schedule: { type: "webhook" as const, signature: null, relayEnabled },
    webhook: { path, url: null, hasSecret: false, ...(url ? { relayUrl: url } : {}) },
  });
  it.each([
    { name: "switch off", enabled: false, saved: task(true, relayUrl), kind: "off" },
    { name: "new task", enabled: true, saved: null, kind: "afterSave" },
    { name: "turned on, not saved", enabled: true, saved: task(false), kind: "afterSave" },
    { name: "saved without a relay", enabled: true, saved: task(true), kind: "unavailable" },
    { name: "saved with a relay", enabled: true, saved: task(true, relayUrl), kind: "ready" },
  ])("$name", ({ enabled, saved, kind }) => {
    expect(webhookRelayAddress(enabled, saved)).toEqual(
      kind === "ready" ? { kind, url: relayUrl } : { kind },
    );
  });
});
