/**
 * What stands between the user and the MCP wizard's steps. Only `open` lets them go on: cloud AI
 * apps need a public HTTPS address, which comes from the environment's self-hosted relay binding.
 */
export type McpGate =
  | { readonly kind: "checking" }
  | { readonly kind: "disconnected" }
  | { readonly kind: "update" }
  | { readonly kind: "needs-relay" }
  | { readonly kind: "open"; readonly mcpUrl: string };

export function resolveMcpGate(input: {
  readonly connected: boolean;
  /** The environment's `mcpApprovalCodes` capability; undefined until its config loads. */
  readonly approvalCodes: boolean | undefined;
  /** The environment's self-hosted relay `publicOrigin` (e.g. `https://laptop.relay.example.com`). */
  readonly relayPublicOrigin: string | null | undefined;
}): McpGate {
  if (!input.connected) return { kind: "disconnected" };
  if (input.approvalCodes === undefined) return { kind: "checking" };
  if (!input.approvalCodes) return { kind: "update" };
  const origin = input.relayPublicOrigin?.trim();
  if (!origin) return { kind: "needs-relay" };
  const normalized = origin.endsWith("/") ? origin.slice(0, -1) : origin;
  return { kind: "open", mcpUrl: `${normalized}/mcp` };
}
