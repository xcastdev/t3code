// @effect-diagnostics nodeBuiltinImport:off -- Each archive test edits real files in a disposable directory.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as RelayArchive from "./RelayArchive.ts";
import * as RelayRuntime from "./RelayRuntime.ts";
import * as RelayStore from "./RelayStore.ts";

const passphrase = "correct horse battery staple";
const logN = 14;

const temporaryDirectory = Effect.acquireRelease(
  Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-relay-archive-"))),
  (directory) => Effect.promise(() => NodeFSP.rm(directory, { recursive: true, force: true })),
);

const withRuntime = <A, E>(
  homeDirectory: string,
  use: Effect.Effect<A, E, RelayRuntime.RelayRuntime | RelayStore.RelayStore>,
  recovery = false,
) =>
  Effect.scoped(
    Effect.flatMap(
      Layer.build(RelayRuntime.relayRuntimeLayer({ homeDirectory, recovery })),
      (context) => Effect.provideContext(use, context),
    ),
  );

/** Byte offsets of each encrypted chunk record in an archive file. */
const chunkRecords = (bytes: Buffer) => {
  const headerLength = bytes.readUInt32BE(9);
  const records: Array<{ start: number; end: number }> = [];
  let offset = 13 + headerLength;
  while (offset < bytes.length) {
    const end = offset + 5 + bytes.readUInt32BE(offset) + 16;
    records.push({ start: offset, end });
    offset = end;
  }
  return records;
};

const exportFixture = Effect.fn("RelayArchiveTest.exportFixture")(function* (root: string) {
  const source = NodePath.join(root, "source");
  const config = NodePath.join(root, "operator");
  yield* Effect.promise(async () => {
    await NodeFSP.mkdir(config, { mode: 0o700 });
    // Two large files force several encrypted chunks.
    await NodeFSP.writeFile(NodePath.join(config, "cert.pem"), Buffer.alloc(800_000, 1), {
      mode: 0o600,
    });
    await NodeFSP.writeFile(NodePath.join(config, "key.pem"), Buffer.alloc(800_000, 2), {
      mode: 0o600,
    });
    await NodeFSP.writeFile(
      NodePath.join(config, "forwarding.json"),
      JSON.stringify({
        version: 1,
        control: { certPath: "cert.pem", keyPath: "./key.pem" },
        bindings: [{ tunnelCertPath: NodePath.join(config, "cert.pem") }],
      }),
    );
  });
  const out = NodePath.join(root, "backup.t3relay");
  const owner = yield* withRuntime(
    source,
    Effect.gen(function* () {
      const relay = yield* RelayRuntime.RelayRuntime;
      const owner = yield* relay.bootstrapOwner();
      yield* RelayArchive.exportArchive({
        out,
        passphrase,
        kind: "backup",
        forwardingConfigPath: NodePath.join(config, "forwarding.json"),
        logN,
      });
      return owner;
    }),
  );
  return { out, owner, config };
});

it.effect("restores a backup inactive with its operator files until the owner activates it", () =>
  Effect.gen(function* () {
    const root = yield* temporaryDirectory;
    const { out, owner, config } = yield* exportFixture(root);
    const target = NodePath.join(root, "restored");
    const header = yield* RelayArchive.restoreArchive({
      archive: out,
      passphrase,
      homeDirectory: target,
    });
    assert.equal(header.kind, "backup");
    assert.equal(header.relayId, owner.relayId);

    const manifest = JSON.parse(
      yield* Effect.promise(() =>
        NodeFSP.readFile(NodePath.join(target, "config", "forwarding.json"), "utf8"),
      ),
    );
    assert.deepEqual(manifest, {
      version: 1,
      control: { certPath: "files/0-cert.pem", keyPath: "files/1-key.pem" },
      bindings: [{ tunnelCertPath: "files/0-cert.pem" }],
    });
    for (const [restored, original] of [
      ["0-cert.pem", "cert.pem"],
      ["1-key.pem", "key.pem"],
    ] as const) {
      const file = NodePath.join(target, "config", "files", restored);
      const [copy, source, stat] = yield* Effect.promise(() =>
        Promise.all([
          NodeFSP.readFile(file),
          NodeFSP.readFile(NodePath.join(config, original)),
          NodeFSP.stat(file),
        ]),
      );
      assert.isTrue(copy.equals(source));
      assert.equal(stat.mode & 0o777, 0o600);
    }

    const refused = yield* Effect.flip(withRuntime(target, RelayRuntime.RelayRuntime));
    assert.deepInclude(refused, { _tag: "RelayStorageError", reason: "recovery-pending" });

    const recovered = yield* withRuntime(
      target,
      Effect.gen(function* () {
        const relay = yield* RelayRuntime.RelayRuntime;
        const recovered = yield* relay.recoverOwner();
        assert.deepInclude(yield* Effect.flip(relay.status(owner.credential)), {
          _tag: "RelayAuthenticationError",
        });
        return recovered;
      }),
      true,
    );
    const status = yield* withRuntime(
      target,
      Effect.flatMap(RelayRuntime.RelayRuntime, (relay) => relay.status(recovered.credential)),
    );
    assert.equal(status.relayId, owner.relayId);
    assert.isUndefined(status.lifecycle);
  }),
);

it.effect("rejects damaged, wrong-passphrase and unsupported archives without a relay", () =>
  Effect.gen(function* () {
    const root = yield* temporaryDirectory;
    const { out } = yield* exportFixture(root);
    const original = yield* Effect.promise(() => NodeFSP.readFile(out));
    const records = chunkRecords(original);
    assert.isAtLeast(records.length, 2);
    const [first, second] = records;

    const variants: Array<[string, Buffer, string, RelayArchive.RelayArchiveError["reason"]]> = [
      ["bad passphrase", original, "wrong passphrase entirely", "authentication"],
      [
        "flipped ciphertext",
        Buffer.from(original).fill(7, first!.start + 10, first!.start + 11),
        passphrase,
        "authentication",
      ],
      [
        "edited header",
        Buffer.concat([original.subarray(0, 14), Buffer.from("X"), original.subarray(15)]),
        passphrase,
        "invalid",
      ],
      [
        "reordered chunks",
        Buffer.concat([
          original.subarray(0, first!.start),
          original.subarray(second!.start, second!.end),
          original.subarray(first!.start, first!.end),
          original.subarray(second!.end),
        ]),
        passphrase,
        "authentication",
      ],
      ["truncated at a chunk", original.subarray(0, records.at(-1)!.start), passphrase, "invalid"],
      ["truncated mid-chunk", original.subarray(0, first!.end - 3), passphrase, "invalid"],
      ["trailing bytes", Buffer.concat([original, Buffer.of(0)]), passphrase, "invalid"],
      ["not an archive", Buffer.from("not a relay archive at all"), passphrase, "invalid"],
      [
        "newer format",
        Buffer.concat([original.subarray(0, 8), Buffer.of(2), original.subarray(9)]),
        passphrase,
        "unsupported",
      ],
    ];
    for (const [label, bytes, secret, reason] of variants) {
      const archive = NodePath.join(root, `${label.replaceAll(" ", "-")}.t3relay`);
      yield* Effect.promise(() => NodeFSP.writeFile(archive, bytes));
      const homeDirectory = NodePath.join(root, `home-${label.replaceAll(" ", "-")}`);
      const error = yield* Effect.flip(
        RelayArchive.restoreArchive({ archive, passphrase: secret, homeDirectory }),
      );
      assert.deepInclude(error, { _tag: "RelayArchiveError", reason }, label);
      assert.notInclude(JSON.stringify(error), secret, label);
      assert.deepEqual(yield* Effect.promise(() => NodeFSP.readdir(homeDirectory)), [], label);
    }

    // A header edit is authenticated as AAD even when it still parses.
    const headerLength = original.readUInt32BE(9);
    const header = original.subarray(13, 13 + headerLength).toString("utf8");
    const edited = Buffer.from(header.replace('"generation":1', '"generation":2'), "utf8");
    assert.equal(edited.length, headerLength);
    const reheadered = Buffer.concat([
      original.subarray(0, 13),
      edited,
      original.subarray(13 + headerLength),
    ]);
    const reheaderedPath = NodePath.join(root, "reheadered.t3relay");
    yield* Effect.promise(() => NodeFSP.writeFile(reheaderedPath, reheadered));
    assert.deepInclude(
      yield* Effect.flip(
        RelayArchive.restoreArchive({
          archive: reheaderedPath,
          passphrase,
          homeDirectory: NodePath.join(root, "home-reheadered"),
        }),
      ),
      { _tag: "RelayArchiveError", reason: "authentication" },
    );

    const occupied = NodePath.join(root, "source");
    assert.deepInclude(
      yield* Effect.flip(
        RelayArchive.restoreArchive({ archive: out, passphrase, homeDirectory: occupied }),
      ),
      { _tag: "RelayArchiveError", reason: "target-in-use" },
    );
  }),
);

it.effect("keeps an interrupted restore from starting a fresh relay until it is retried", () =>
  Effect.gen(function* () {
    const root = yield* temporaryDirectory;
    const { out, owner } = yield* exportFixture(root);
    const target = NodePath.join(root, "restored");
    yield* RelayArchive.stageArchive({ archive: out, passphrase, homeDirectory: target });
    // Stopping between staging and activation must not let a start create a new identity.
    assert.deepInclude(yield* Effect.flip(withRuntime(target, RelayRuntime.RelayRuntime)), {
      _tag: "RelayStorageError",
      reason: "invalid-state",
    });
    const header = yield* RelayArchive.restoreArchive({
      archive: out,
      passphrase,
      homeDirectory: target,
    });
    assert.equal(header.relayId, owner.relayId);
    const entries = yield* Effect.promise(() => NodeFSP.readdir(target));
    assert.deepEqual(
      entries.filter((name) => name.startsWith(".")),
      [],
    );
  }),
);

it.effect("refuses newer schemas, oversized operator sets and shared restore targets", () =>
  Effect.gen(function* () {
    const root = yield* temporaryDirectory;
    const source = NodePath.join(root, "source");
    const newer = NodePath.join(root, "newer.t3relay");
    const config = NodePath.join(root, "operator");
    yield* Effect.promise(async () => {
      await NodeFSP.mkdir(config, { mode: 0o700 });
      const paths: Record<string, string> = {};
      for (let index = 0; index <= 60; index++) {
        await NodeFSP.writeFile(NodePath.join(config, `${index}.pem`), `${index}`);
        paths[`file${index}Path`] = `${index}.pem`;
      }
      await NodeFSP.writeFile(NodePath.join(config, "forwarding.json"), JSON.stringify(paths));
    });
    yield* withRuntime(
      source,
      Effect.gen(function* () {
        const store = yield* RelayStore.RelayStore;
        // An export never writes what restore would refuse.
        assert.deepInclude(
          yield* Effect.flip(
            RelayArchive.exportArchive({
              out: NodePath.join(root, "too-many.t3relay"),
              passphrase,
              kind: "backup",
              forwardingConfigPath: NodePath.join(config, "forwarding.json"),
              logN,
            }),
          ),
          { _tag: "RelayArchiveError", reason: "limit" },
        );
        // The snapshot carries the schema version of a newer relay build.
        yield* store.sql.unsafe("PRAGMA user_version = 99");
        yield* RelayArchive.exportArchive({ out: newer, passphrase, kind: "backup", logN });
        yield* store.sql.unsafe("PRAGMA user_version = 7");
      }),
    );
    assert.deepInclude(
      yield* Effect.flip(
        RelayArchive.restoreArchive({
          archive: newer,
          passphrase,
          homeDirectory: NodePath.join(root, "restored"),
        }),
      ),
      { _tag: "RelayArchiveError", reason: "unsupported" },
    );
    const shared = NodePath.join(root, "shared");
    yield* Effect.promise(() => NodeFSP.mkdir(shared, { mode: 0o755 }));
    assert.deepInclude(
      yield* Effect.flip(
        RelayArchive.restoreArchive({ archive: newer, passphrase, homeDirectory: shared }),
      ),
      { _tag: "RelayArchiveError", reason: "permissions" },
    );
  }),
);
