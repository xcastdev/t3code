import { resolveRemotePairingTarget } from "@t3tools/shared/remote";
import { describe, expect, it } from "vite-plus/test";

import { readVerifiedPairing } from "../../connection/verified-route";
import { buildPairingUrl, extractPairingUrlFromQrPayload, parsePairingUrl } from "./pairing";

describe("buildPairingUrl", () => {
  it("uses HTTP for a schemeless IP address", () => {
    expect(buildPairingUrl("192.168.1.100:3773", "pairing-token")).toBe(
      "http://192.168.1.100:3773/#token=pairing-token",
    );
  });

  it("keeps HTTPS as the default for a schemeless hostname", () => {
    expect(buildPairingUrl("remote.example.com", "pairing-token")).toBe(
      "https://remote.example.com/#token=pairing-token",
    );
  });

  it("preserves an explicit scheme for an IP address", () => {
    expect(buildPairingUrl("https://192.168.1.100:3773", "pairing-token")).toBe(
      "https://192.168.1.100:3773/#token=pairing-token",
    );
  });

  it("pairs with the address's own origin when the address carries a query", () => {
    const pairingUrl = buildPairingUrl(
      "https://remote.example.com/?host=https%3A%2F%2Fother.example.com",
      "pairing-token",
    );

    expect(pairingUrl).toBe("https://remote.example.com/#token=pairing-token");
    expect(resolveRemotePairingTarget({ pairingUrl })).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });
});

describe("extractPairingUrlFromQrPayload", () => {
  it("unwraps mobile deep links that carry an encoded pairing url", () => {
    expect(
      extractPairingUrlFromQrPayload(
        "xcodeapp://pair?pairingUrl=https%3A%2F%2Fremote.example.com%2Fpair%23token%3Dpairing-token",
      ),
    ).toBe("https://remote.example.com/pair#token=pairing-token");
  });
});

describe("parsePairingUrl", () => {
  it("preserves a trusted route from a QR code through the form submit URL", () => {
    const pin = "++++++++++++++++++++++++++++++++++++++++++8=";
    const url = `https://relay.example.com:8443/pair#${new URLSearchParams({
      token: "only-once",
      environmentId: "env",
      leafSpkiSha256: pin,
    })}`;
    const decoded = parsePairingUrl(
      extractPairingUrlFromQrPayload(`xcodeapp://pair?${new URLSearchParams({ pairingUrl: url })}`),
    );
    expect(decoded.code).toBe("only-once");
    expect(readVerifiedPairing(buildPairingUrl(decoded.host, decoded.code))).toEqual({
      httpsOrigin: "https://relay.example.com:8443",
      environmentId: "env",
      leafSpkiSha256: pin,
    });
  });

  it("pairs with the link's own host, never one named in its query", () => {
    expect(
      parsePairingUrl(
        "https://desktop.tailnet.ts.net/pair?host=https%3A%2F%2Fother.example.com%2F#token=pairing-token",
      ),
    ).toEqual({
      host: "https://desktop.tailnet.ts.net",
      code: "pairing-token",
    });
  });
});
