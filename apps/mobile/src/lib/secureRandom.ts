import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Layer from "effect/Layer";
import * as ExpoCrypto from "expo-crypto";

// Hermes has no WebCrypto, so Effect's default SecureRandom cannot back this.
export const layer = Layer.succeed(
  SecureRandom.SecureRandom,
  SecureRandom.make(ExpoCrypto.getRandomBytes),
);
