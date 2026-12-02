import { describe, expect, it } from "vite-plus/test";

import { resolveMcpGate } from "./mcpGate";

describe("resolveMcpGate", () => {
  it("blocks when disconnected", () => {
    expect(
      resolveMcpGate({
        connected: false,
        approvalCodes: true,
        relayPublicOrigin: "https://laptop.relay.example.com",
      }),
    ).toEqual({ kind: "disconnected" });
  });

  it("waits until server capabilities load", () => {
    expect(
      resolveMcpGate({
        connected: true,
        approvalCodes: undefined,
        relayPublicOrigin: "https://laptop.relay.example.com",
      }),
    ).toEqual({ kind: "checking" });
  });

  it("asks to update when the environment lacks approval code support", () => {
    expect(
      resolveMcpGate({
        connected: true,
        approvalCodes: false,
        relayPublicOrigin: "https://laptop.relay.example.com",
      }),
    ).toEqual({ kind: "update" });
  });

  it("asks for a relay public domain when none is configured", () => {
    expect(
      resolveMcpGate({
        connected: true,
        approvalCodes: true,
        relayPublicOrigin: null,
      }),
    ).toEqual({ kind: "needs-relay" });
  });

  it("opens with the relay public origin MCP URL", () => {
    expect(
      resolveMcpGate({
        connected: true,
        approvalCodes: true,
        relayPublicOrigin: "https://laptop.relay.example.com/",
      }),
    ).toEqual({ kind: "open", mcpUrl: "https://laptop.relay.example.com/mcp" });
  });
});
