import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  SelfHostedRelayRevokeEnvironmentInput,
  SelfHostedRelaySessionCredential,
} from "@t3tools/contracts/selfHostedRelay";
import { SelfHostedRelayArchivePassphrase } from "@t3tools/contracts/selfHostedRelayBackup";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import packageJson from "../../package.json" with { type: "json" };
import { RelayListenPort } from "../relay/relayListenPort.ts";

const homeDirectory = Flag.String("home-dir").pipe(
  Flag.withDescription("Explicit path to the relay data directory."),
);
const encodeCredential = Schema.encodeEffect(
  Schema.fromJsonString(SelfHostedRelaySessionCredential),
);

const storageMessages: Readonly<Record<string, string>> = {
  "ownership-conflict": "This relay home is in use. Stop its relay before opening it again.",
  moving:
    "This relay is frozen for a move. Finish it with `xcode-cli relay move finalize`, or cancel it with `xcode-cli relay move abort`.",
  moved: "This relay moved to another installation and must stay stopped.",
  "recovery-pending":
    "This relay was restored from a backup. Run `xcode-cli relay recovery activate` to issue a new owner credential.",
};

const storageUnavailable = (error: { readonly reason: string }) =>
  new CliError.UserError({
    cause: error.reason,
    userMessage:
      storageMessages[error.reason] ??
      "Could not open relay storage. Check the relay home and its permissions.",
  });

const archiveMessages: Readonly<Record<string, string>> = {
  invalid: "The archive is damaged, truncated, or not a relay archive.",
  unsupported: "The archive was written by a newer relay. Upgrade before restoring it.",
  authentication: "Could not decrypt the archive. Check the passphrase and the archive file.",
  limit: "The archive or a file it names exceeds the relay archive limits.",
  "target-in-use": "The target already holds a relay. Restore into a new, empty relay home.",
  permissions: "The relay home is accessible to other users. Restrict it to its owner (chmod 700).",
  "move-archive":
    "This is a move archive. Open it with `xcode-cli relay move stage` and `xcode-cli relay move activate`.",
  io: "Could not read or write the archive files.",
};
const moveMessages: Readonly<Record<string, string>> = {
  "not-frozen": "No move is in progress on this relay.",
  finalized: "This relay already finalized its move.",
  mismatch: "The move request or receipt does not match this relay, archive, or installation.",
  "other-destination": "This move was finalized for a different installation.",
  "not-staged": "No move archive is staged here. Run `xcode-cli relay move stage` first.",
};
const relayOperationError = (error: { readonly _tag: string; readonly reason?: string }) => {
  const reason = error.reason ?? error._tag;
  switch (error._tag) {
    case "RelayStorageError":
      return storageUnavailable({ reason });
    case "RelayArchiveError":
      return new CliError.UserError({
        cause: reason,
        userMessage: archiveMessages[reason] ?? "The relay archive operation failed.",
      });
    case "RelayMoveError":
      return new CliError.UserError({
        cause: reason,
        userMessage: moveMessages[reason] ?? "The relay move was refused.",
      });
    default:
      return new CliError.UserError({ cause: reason, userMessage: "The relay operation failed." });
  }
};

const resolveHomeDirectory = Effect.fn("RelayCli.resolveHomeDirectory")(function* (value: string) {
  if (value.trim().length === 0) {
    return yield* new CliError.UserError({
      cause: "missing_home_directory",
      userMessage: "Supply a relay data directory with --home-dir.",
    });
  }
  const path = yield* Path.Path;
  return path.resolve(value);
});

const serve = Command.make("serve", {
  homeDirectory,
  forwardingConfig: Flag.String("forwarding-config").pipe(
    Flag.withDescription(
      "Provisioned HTTPS ingress, publisher control, and optional public hooks manifest.",
    ),
    Flag.optional,
  ),
  pushConfig: Flag.String("push-config").pipe(
    Flag.withDescription("Owner-only APNs and FCM provider credentials manifest."),
    Flag.optional,
  ),
  port: Flag.Int("port").pipe(
    Flag.withSchema(RelayListenPort),
    Flag.withDescription("Loopback port, or 0 for an OS-selected port."),
    Flag.withDefault(0),
  ),
}).pipe(
  Command.withDescription(
    "Run a standalone self-hosted relay on loopback. A forwarding manifest enables separate HTTPS listeners.",
  ),
  Command.withHandler(
    Effect.fn("RelayCli.serve")(function* (flags) {
      const directory = yield* resolveHomeDirectory(flags.homeDirectory);
      const { layer } = yield* Effect.promise(
        () => import("../relay/SelfHostedRelayApplication.ts"),
      );
      const forwardingConfigPath = Option.getOrUndefined(flags.forwardingConfig);
      const pushConfigPath = Option.getOrUndefined(flags.pushConfig);
      return yield* Layer.launch(
        layer({
          homeDirectory: directory,
          port: flags.port,
          ...(forwardingConfigPath === undefined ? {} : { forwardingConfigPath }),
          ...(pushConfigPath === undefined ? {} : { pushConfigPath }),
        }),
      ).pipe(
        Effect.catchTags({
          RelayStorageError: (error) => Effect.fail(storageUnavailable(error)),
          SelfHostedRelayConfigError: (error) =>
            Effect.fail(
              new CliError.UserError({
                cause: "invalid_relay_config",
                userMessage: error.message,
              }),
            ),
        }),
      );
    }),
  ),
);

const writeStdout = (text: string, cause: string, what: string) =>
  Effect.tryPromise({
    try: () =>
      new Promise<void>((resolve, reject) => {
        process.stdout.write(text, (error) => {
          if (error) reject(error);
          else resolve();
        });
      }),
    catch: () =>
      new CliError.UserError({
        cause,
        userMessage: `Could not write the ${what} to stdout.`,
      }),
  });

const ownerCommand = (
  command: "bootstrap-owner" | "recover-owner" | "activate",
  description: string,
) =>
  Command.make(command, { homeDirectory }).pipe(
    Command.withDescription(description),
    Command.withHandler(
      Effect.fn("RelayCli.owner")(function* (flags) {
        const directory = yield* resolveHomeDirectory(flags.homeDirectory);
        const { RelayRuntime, relayRuntimeLayer } = yield* Effect.promise(
          () => import("@t3tools/relay-core/RelayRuntime"),
        );
        const credential = yield* Effect.gen(function* () {
          const runtime = yield* RelayRuntime;
          if (command === "bootstrap-owner") return yield* runtime.bootstrapOwner();
          if (command === "recover-owner") return yield* runtime.recoverOwner();
          // A restored home may predate its owner; either way the generation moves past it.
          const { state } = yield* runtime.localStatus();
          return yield* state === "uninitialized"
            ? runtime.bootstrapOwner()
            : runtime.recoverOwner();
        }).pipe(
          Effect.provide(
            relayRuntimeLayer({ homeDirectory: directory, recovery: command === "activate" }),
          ),
          Effect.catchTags({
            RelayStorageError: (error) => Effect.fail(storageUnavailable(error)),
            RelayRuntimeStateError: (error) =>
              Effect.fail(
                new CliError.UserError({
                  cause: error.reason,
                  userMessage: error.message,
                }),
              ),
          }),
        );
        const output = yield* encodeCredential(credential).pipe(
          Effect.mapError(
            () =>
              new CliError.UserError({
                cause: "invalid_owner_credential_output",
                userMessage: "Could not encode the owner credential.",
              }),
          ),
        );
        yield* writeStdout(`${output}\n`, "owner_credential_output_failed", "owner credential");
      }),
    ),
  );

const withOriginHome = Effect.fn("RelayCli.withOriginHome")(function* (
  home: string,
  action: "initialize" | "register" | "retire",
  operate: (directory: string) => void,
) {
  const directory = yield* resolveHomeDirectory(home);
  const { RelayRuntime, relayRuntimeLayer } = yield* Effect.promise(
    () => import("@t3tools/relay-core/RelayRuntime"),
  );
  yield* RelayRuntime.pipe(
    Effect.flatMap((relay) => relay.localStatus()),
    // The origin authority sits outside the relay database's move freeze.
    Effect.flatMap(({ lifecycle }) =>
      lifecycle?.state === "frozen"
        ? Effect.fail(storageUnavailable({ reason: "moving" }))
        : Effect.void,
    ),
    Effect.andThen(
      Effect.try({
        try: () => operate(directory),
        catch: () =>
          new CliError.UserError({
            cause: "origin_authority_operation_failed",
            userMessage: `Could not ${action} relay origin authority. Check the authority and the supplied options.`,
          }),
      }),
    ),
    Effect.provide(relayRuntimeLayer({ homeDirectory: directory })),
    Effect.catchTags({ RelayStorageError: (error) => Effect.fail(storageUnavailable(error)) }),
  );
});

const originInit = Command.make("init", { homeDirectory }).pipe(
  Command.withDescription("Provision a new independent origin authority offline."),
  Command.withHandler(
    Effect.fn("RelayCli.originInit")(function* (flags) {
      const { initializeRelayHomeOriginRegistry } = yield* Effect.promise(
        () => import("../relay/RelayOriginRegistry.ts"),
      );
      yield* withOriginHome(flags.homeDirectory, "initialize", initializeRelayHomeOriginRegistry);
    }),
  ),
);

const isRelayEnvironmentId = Schema.is(SelfHostedRelayRevokeEnvironmentInput.fields.environmentId);
const originChange = (operation: "register" | "retire", description: string) =>
  Command.make(operation, {
    homeDirectory,
    origin: Flag.String("origin").pipe(Flag.withDescription("Canonical HTTPS origin.")),
    environmentId: Flag.String("environment-id").pipe(
      Flag.withDescription("Identity of the environment bound to the origin."),
    ),
  }).pipe(
    Command.withDescription(description),
    Command.withHandler(
      Effect.fn("RelayCli.originChange")(function* (flags) {
        const { environmentId, origin } = flags;
        if (!isRelayEnvironmentId(environmentId) || environmentId.trim() !== environmentId) {
          return yield* new CliError.UserError({
            cause: "invalid_environment_id",
            userMessage: "Supply a valid relay environment identity with --environment-id.",
          });
        }
        const { openRelayHomeOriginRegistry } = yield* Effect.promise(
          () => import("../relay/RelayOriginRegistry.ts"),
        );
        yield* withOriginHome(flags.homeDirectory, operation, (directory) => {
          using registry = openRelayHomeOriginRegistry(directory);
          if (registry === undefined) throw new Error("Relay origin authority is missing");
          registry[operation](origin, environmentId);
        });
      }),
    ),
  );

const originCommand = Command.make("origin").pipe(
  Command.withDescription("Manage permanent relay origin bindings offline."),
  Command.withSubcommands([
    originInit,
    originChange("register", "Permanently reserve an HTTPS origin for an environment."),
    originChange("retire", "Permanently retire a registered HTTPS origin."),
  ]),
);

const passphraseFile = Flag.String("passphrase-file").pipe(
  Flag.withDescription(
    "Owner-only file holding the archive passphrase. Without it, the passphrase is read from stdin.",
  ),
  Flag.optional,
);
const archiveFlag = Flag.String("archive").pipe(Flag.withDescription("Encrypted relay archive."));
const outFlag = Flag.String("out").pipe(
  Flag.withDescription("New file to write the encrypted archive to."),
);
const configFlags = {
  forwardingConfig: Flag.String("forwarding-config").pipe(
    Flag.withDescription("Forwarding manifest whose files the archive carries."),
    Flag.optional,
  ),
  pushConfig: Flag.String("push-config").pipe(
    Flag.withDescription("Push manifest whose provider credentials the archive carries."),
    Flag.optional,
  ),
};
const isPassphrase = Schema.is(SelfHostedRelayArchivePassphrase);

// The passphrase never comes from argv, where other local users and shell history can see it.
const readPassphrase = Effect.fn("RelayCli.readPassphrase")(function* (
  file: Option.Option<string>,
) {
  const text = yield* Effect.gen(function* () {
    if (Option.isSome(file)) {
      const fs = yield* FileSystem.FileSystem;
      return yield* fs.readFileString(file.value);
    }
    const stdio = yield* Stdio.Stdio;
    return yield* stdio.stdin.pipe(Stream.decodeText(), Stream.mkString);
  }).pipe(
    Effect.mapError(
      () =>
        new CliError.UserError({
          cause: "passphrase_unreadable",
          userMessage: "Could not read the archive passphrase.",
        }),
    ),
  );
  const passphrase = text.replace(/\r?\n$/u, "");
  if (!isPassphrase(passphrase)) {
    return yield* new CliError.UserError({
      cause: "invalid_passphrase",
      userMessage: "The archive passphrase must be 12 to 1024 characters.",
    });
  }
  return passphrase;
});

const configPaths = (flags: {
  readonly forwardingConfig: Option.Option<string>;
  readonly pushConfig: Option.Option<string>;
}) => ({
  ...Option.match(flags.forwardingConfig, {
    onNone: () => ({}),
    onSome: (forwardingConfigPath) => ({ forwardingConfigPath }),
  }),
  ...Option.match(flags.pushConfig, {
    onNone: () => ({}),
    onSome: (pushConfigPath) => ({ pushConfigPath }),
  }),
});

const printJson = (value: unknown) =>
  writeStdout(`${JSON.stringify(value)}\n`, "relay_output_failed", "result");

const relayStoreLayer = (directory: string) =>
  Effect.map(
    Effect.promise(() => import("@t3tools/relay-core/RelayRuntime")),
    // The runtime layer carries the store, so offline commands share its startup checks.
    ({ relayRuntimeLayer }) => relayRuntimeLayer({ homeDirectory: directory }),
  );

// Finalize and abort must still open a home whose move froze or finalized it.
const relayStoreLayerOffline = (directory: string) =>
  Effect.map(
    Effect.promise(() => import("@t3tools/relay-core/RelayStore")),
    (RelayStore) => RelayStore.layer(directory),
  );

const exportCommand = Command.make("export", {
  homeDirectory,
  out: outFlag,
  passphraseFile,
  ...configFlags,
}).pipe(
  Command.withDescription("Write an encrypted backup of a stopped relay."),
  Command.withHandler(
    Effect.fn("RelayCli.export")(function* (flags) {
      const directory = yield* resolveHomeDirectory(flags.homeDirectory);
      const passphrase = yield* readPassphrase(flags.passphraseFile);
      const RelayArchive = yield* Effect.promise(() => import("@t3tools/relay-core/RelayArchive"));
      const { digest } = yield* RelayArchive.exportArchive({
        out: flags.out,
        passphrase,
        kind: "backup",
        ...configPaths(flags),
      }).pipe(
        Effect.provide(yield* relayStoreLayer(directory)),
        Effect.mapError(relayOperationError),
      );
      yield* printJson({ archive: flags.out, archiveDigest: digest });
    }),
  ),
);

const restoreCommand = Command.make("restore", {
  homeDirectory,
  archive: archiveFlag,
  passphraseFile,
}).pipe(
  Command.withDescription(
    "Restore a backup into a new relay home. It stays inactive until `xcode-cli relay recovery activate`.",
  ),
  Command.withHandler(
    Effect.fn("RelayCli.restore")(function* (flags) {
      const directory = yield* resolveHomeDirectory(flags.homeDirectory);
      const passphrase = yield* readPassphrase(flags.passphraseFile);
      const RelayArchive = yield* Effect.promise(() => import("@t3tools/relay-core/RelayArchive"));
      const header = yield* RelayArchive.restoreArchive({
        archive: flags.archive,
        passphrase,
        homeDirectory: directory,
      }).pipe(Effect.mapError(relayOperationError));
      yield* printJson({ relayId: header.relayId, state: "inactive" });
    }),
  ),
);

const recoveryCommand = Command.make("recovery").pipe(
  Command.withDescription("Activate a relay restored from a backup."),
  Command.withSubcommands([
    ownerCommand(
      "activate",
      "Retire every credential from the backup, enable intake, and print a new owner credential JSON.",
    ),
  ]),
);

const moveBegin = Command.make("begin", {
  homeDirectory,
  out: outFlag,
  passphraseFile,
  ...configFlags,
}).pipe(
  Command.withDescription("Freeze a stopped relay for a move and write its move archive."),
  Command.withHandler(
    Effect.fn("RelayCli.moveBegin")(function* (flags) {
      const directory = yield* resolveHomeDirectory(flags.homeDirectory);
      const passphrase = yield* readPassphrase(flags.passphraseFile);
      const RelayMove = yield* Effect.promise(() => import("@t3tools/relay-core/RelayMove"));
      const began = yield* RelayMove.beginMove({
        out: flags.out,
        passphrase,
        ...configPaths(flags),
      }).pipe(
        Effect.provide(yield* relayStoreLayer(directory)),
        Effect.mapError(relayOperationError),
      );
      yield* printJson(began);
    }),
  ),
);

const moveStage = Command.make("stage", {
  homeDirectory,
  archive: archiveFlag,
  passphraseFile,
}).pipe(
  Command.withDescription(
    "On the destination: check a move archive into a new relay home and print the move request for `move finalize`.",
  ),
  Command.withHandler(
    Effect.fn("RelayCli.moveStage")(function* (flags) {
      const directory = yield* resolveHomeDirectory(flags.homeDirectory);
      const passphrase = yield* readPassphrase(flags.passphraseFile);
      const RelayMove = yield* Effect.promise(() => import("@t3tools/relay-core/RelayMove"));
      const request = yield* RelayMove.stageMove({
        archive: flags.archive,
        passphrase,
        homeDirectory: directory,
      }).pipe(Effect.mapError(relayOperationError));
      yield* printJson(request);
    }),
  ),
);

const readJsonFile = Effect.fn("RelayCli.readJsonFile")(function* (path: string, what: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(path).pipe(
    Effect.mapError(
      () =>
        new CliError.UserError({
          cause: "unreadable_move_file",
          userMessage: `Could not read the move ${what}.`,
        }),
    ),
  );
});

const invalidMoveFile = (what: string) => () =>
  new CliError.UserError({
    cause: "invalid_move_file",
    userMessage: `The move ${what} is not valid.`,
  });

const moveFinalize = Command.make("finalize", {
  homeDirectory,
  request: Flag.String("request").pipe(
    Flag.withDescription("Move request JSON printed by `move stage` on the destination."),
  ),
}).pipe(
  Command.withDescription(
    "On the stopped source: fence it for one destination and print the signed move receipt.",
  ),
  Command.withHandler(
    Effect.fn("RelayCli.moveFinalize")(function* (flags) {
      const directory = yield* resolveHomeDirectory(flags.homeDirectory);
      const RelayMove = yield* Effect.promise(() => import("@t3tools/relay-core/RelayMove"));
      const request = yield* RelayMove.decodeMoveRequestJson(
        yield* readJsonFile(flags.request, "request"),
      ).pipe(Effect.mapError(invalidMoveFile("request")));
      const receipt = yield* RelayMove.finalizeMove(request).pipe(
        Effect.provide(yield* relayStoreLayerOffline(directory)),
        Effect.mapError(relayOperationError),
      );
      yield* printJson(receipt);
    }),
  ),
);

const moveAbort = Command.make("abort", { homeDirectory }).pipe(
  Command.withDescription("On the stopped source: cancel a move that was not finalized."),
  Command.withHandler(
    Effect.fn("RelayCli.moveAbort")(function* (flags) {
      const directory = yield* resolveHomeDirectory(flags.homeDirectory);
      const RelayMove = yield* Effect.promise(() => import("@t3tools/relay-core/RelayMove"));
      yield* RelayMove.abortMove().pipe(
        Effect.provide(yield* relayStoreLayerOffline(directory)),
        Effect.mapError(relayOperationError),
      );
      yield* printJson({ state: "aborted" });
    }),
  ),
);

const moveActivate = Command.make("activate", {
  homeDirectory,
  receipt: Flag.String("receipt").pipe(
    Flag.withDescription("Move receipt JSON printed by `move finalize` on the source."),
  ),
}).pipe(
  Command.withDescription("On the destination: verify the receipt and activate the moved relay."),
  Command.withHandler(
    Effect.fn("RelayCli.moveActivate")(function* (flags) {
      const directory = yield* resolveHomeDirectory(flags.homeDirectory);
      const RelayMove = yield* Effect.promise(() => import("@t3tools/relay-core/RelayMove"));
      const receipt = yield* RelayMove.decodeMoveReceiptJson(
        yield* readJsonFile(flags.receipt, "receipt"),
      ).pipe(Effect.mapError(invalidMoveFile("receipt")));
      const activated = yield* RelayMove.activateMove({ homeDirectory: directory, receipt }).pipe(
        Effect.mapError(relayOperationError),
      );
      yield* printJson({ ...activated, state: "arrived" });
    }),
  ),
);

const moveCommand = Command.make("move").pipe(
  Command.withDescription(
    "Move a relay to another installation with its identity, grants and pending work.",
  ),
  Command.withSubcommands([moveBegin, moveStage, moveFinalize, moveAbort, moveActivate]),
);

export const relayCommand = Command.make("relay").pipe(
  Command.withDescription("Run or administer a self-hosted relay."),
  Command.withSubcommands([
    serve,
    originCommand,
    exportCommand,
    restoreCommand,
    recoveryCommand,
    moveCommand,
    ownerCommand(
      "bootstrap-owner",
      "Create the initial owner and print its private credential JSON.",
    ),
    ownerCommand(
      "recover-owner",
      "Rotate owner access offline and print its private credential JSON.",
    ),
  ]),
);

export function runRelayCli(args: ReadonlyArray<string>) {
  Command.runWith(relayCommand, { version: packageJson.version })(args).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
