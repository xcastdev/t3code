import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { resolvePreviousReleaseTag } from "./resolve-previous-release-tag.ts";

it.effect(
  "selects the latest earlier release tag and ignores retired nightly and preview tags",
  () =>
    Effect.gen(function* () {
      const previous = yield* resolvePreviousReleaseTag("v1.2.0", [
        "v1.1.0",
        "v1.1.2",
        "v1.2.0-nightly.20260619.1",
        "v1.2.0-preview.20260620.1",
        "v1.2.0",
      ]);

      assert.equal(previous, "v1.1.2");
    }),
);
