import { describe, expect, it } from "@effect/vitest";

import { webhookAddress } from "./webhookAddress.ts";

const path = "/api/hooks/task/token";
const retiredUrl = "https://relay.connect.invalid/v1/hooks/0123456789abcdef/task/token";

describe("webhookAddress", () => {
  it.each([
    {
      name: "relay URL replaces a retired Connect URL",
      endpoint: { path, url: null, relayUrl: "https://hooks.example/task/token", retiredUrl },
      address: "https://hooks.example/task/token",
    },
    {
      name: "direct URL replaces a retired Connect URL",
      endpoint: { path, url: null, retiredUrl },
      address: "https://box.example/api/hooks/task/token",
    },
  ])("$name", ({ endpoint, address }) => {
    const resolved = webhookAddress({ ...endpoint, hasSecret: false }, "https://box.example/");
    expect(resolved).toMatchObject({ address, copyable: true, retiredUrl });
    expect(resolved.note ?? "").not.toContain("T3 Connect");
  });
});
