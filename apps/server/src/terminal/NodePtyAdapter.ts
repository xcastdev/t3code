// @effect-diagnostics-next-line nodeBuiltinImport:off -- Revalidate captured /proc identity and signal without an async gap.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as PtyAdapter from "@t3tools/shared/PtyAdapter";

export class NodePtyModuleLoadError extends Schema.TaggedError<NodePtyModuleLoadError>()(
  "NodePtyModuleLoadError",
  {
    platform: Schema.String,
    architecture: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to load node-pty for ${this.platform}-${this.architecture}.`;
  }
}

class NodePtyCancelError extends Schema.TaggedError<NodePtyCancelError>()("NodePtyCancelError", {
  terminalPid: Schema.Number,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to cancel Windows terminal startup for ${this.terminalPid}.`;
  }
}

class LinuxSessionReadError extends Schema.TaggedError<LinuxSessionReadError>()(
  "LinuxSessionReadError",
  { pid: Schema.Number, cause: Schema.Defect() },
) {}

type NodePtyModuleLoader = () => Promise<typeof import("node-pty")>;

// node-pty's native addon stays external; single-executables need require to resolve disk modules and spawn helpers.
const requireForNodePty = NodeModule.createRequire(import.meta.url);

const loadNodePty: NodePtyModuleLoader = () =>
  Promise.resolve().then(() => requireForNodePty("node-pty") as typeof import("node-pty"));

export const NodePtyModuleLoaderRef = Context.Reference<NodePtyModuleLoader>(
  "server/terminal/NodePtyModuleLoader",
  { defaultValue: () => loadNodePty },
);

const resolveNodePtySpawnHelperPath = Effect.gen(function* () {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;

  const packageJsonPath = requireForNodePty.resolve("node-pty/package.json");
  const packageDir = path.dirname(packageJsonPath);
  const candidates = [
    path.join(packageDir, "build", "Release", "spawn-helper"),
    path.join(packageDir, "build", "Debug", "spawn-helper"),
    path.join(packageDir, "prebuilds", `${platform}-${architecture}`, "spawn-helper"),
  ];

  for (const candidate of candidates) {
    if (yield* fs.exists(candidate)) {
      return candidate;
    }
  }
  return null;
}).pipe(Effect.orElseSucceed(() => null));

const ensureNodePtySpawnHelperExecutable = Effect.fn(function* () {
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  if (platform === "win32") return;

  const helperPath = yield* resolveNodePtySpawnHelperPath;
  if (helperPath && (yield* fs.exists(helperPath))) {
    yield* fs.chmod(helperPath, 0o755).pipe(Effect.orElseSucceed(() => undefined));
  }
});

// node-pty has no public readiness event; ready_datapipe sets pid before our listener.
// Deferred pipe creation: https://github.com/microsoft/node-pty/pull/885
const waitForWindowsPid = (
  process: import("node-pty").IPty,
  trackedProcess: NodePtyProcess,
  shell: string,
) =>
  Effect.callback<void, PtyAdapter.PtySpawnError>((resume) => {
    const hasPid = () => Number.isInteger(process.pid) && process.pid > 0;
    const failure = (cause: unknown) =>
      Effect.fail(new PtyAdapter.PtySpawnError({ adapter: "node-pty", shell, cause }));

    if (hasPid()) {
      resume(Effect.void);
      return;
    }

    if (!("_socket" in process) || !(process._socket instanceof NodeNet.Socket)) {
      resume(failure(new Error("Windows PTY readiness socket is unavailable.")));
      return;
    }

    const socket = process._socket;
    const onReady = () => {
      cleanup();
      resume(
        hasPid()
          ? Effect.void
          : failure(new Error("Windows PTY became ready without a valid PID.")),
      );
    };
    const onError = (cause: Error) => {
      cleanup();
      resume(failure(cause));
    };
    const onClose = () => onError(new Error("Windows PTY closed before its PID was available."));
    let stopExit = () => {};
    const cleanup = () => {
      socket.off("ready_datapipe", onReady);
      socket.off("error", onError);
      socket.off("close", onClose);
      stopExit();
    };
    socket.once("ready_datapipe", onReady);
    socket.once("error", onError);
    socket.once("close", onClose);
    stopExit = trackedProcess.onExit(({ exitCode }) =>
      onError(
        new Error(`Windows PTY exited before its PID was available (exit code ${exitCode}).`),
      ),
    );
    return Effect.sync(cleanup);
  });

// The private agent cancels pending connections before a child exists; public kill waits for first output.
const killStartingWindowsPty = (process: import("node-pty").IPty) =>
  Effect.try({
    try: () => {
      if (
        "_agent" in process &&
        typeof process._agent === "object" &&
        process._agent !== null &&
        "kill" in process._agent &&
        typeof process._agent.kill === "function"
      ) {
        process._agent.kill();
      } else {
        process.kill();
      }
    },
    catch: (cause) => new NodePtyCancelError({ terminalPid: process.pid, cause }),
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("failed to cancel Windows terminal startup", {
        terminalPid: process.pid,
        cause: error,
      }),
    ),
  );

const isPtyDrainError = Schema.is(PtyAdapter.PtyDrainError);

interface LinuxProcessFileSystem {
  readFileSync(path: string, encoding: "utf8"): string;
  readdirSync(path: string): ReadonlyArray<string>;
}

interface LinuxProcessIdentity {
  pid: number;
  group: number;
  session: number;
  start: string;
  state: string;
}

const readLinuxIdentity = (
  pid: number,
  fileSystem: LinuxProcessFileSystem = NodeFS,
): LinuxProcessIdentity | undefined => {
  let stat: string;
  try {
    stat = fileSystem.readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (cause) {
    if (
      cause instanceof Error &&
      "code" in cause &&
      (cause.code === "ENOENT" || cause.code === "ESRCH")
    )
      return undefined;
    throw cause;
  }
  // comm is parenthesized and may itself contain spaces or parentheses.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const group = Number(fields[2]);
  const session = Number(fields[3]);
  const start = fields[19];
  const state = fields[0];
  if (!Number.isSafeInteger(group) || !Number.isSafeInteger(session) || !start || !state) {
    throw new PtyAdapter.PtyDrainError({ reason: "inspection-failed" });
  }
  return { pid, group, session, start, state };
};

const captureLinuxSession = Effect.fn("NodePtyAdapter.captureLinuxSession")(
  function* (pid: number) {
    const initial = yield* Effect.try({
      try: () => readLinuxIdentity(pid),
      catch: (cause) => new LinuxSessionReadError({ pid, cause }),
    });
    if (!initial) return undefined;
    // forkpty's child establishes its session before exec; the parent may return first.
    for (let attempt = 0; attempt < 20; attempt++) {
      const current = yield* Effect.try({
        try: () => readLinuxIdentity(pid),
        catch: (cause) => new LinuxSessionReadError({ pid, cause }),
      });
      if (!current || current.start !== initial.start) return undefined;
      if (current.session === pid && current.group === pid) return current;
      yield* Effect.sleep("10 millis");
    }
    return undefined;
  },
  Effect.orElseSucceed(() => undefined),
);

export const makeLinuxSessionDrain = (
  leader: LinuxProcessIdentity,
  fileSystem: LinuxProcessFileSystem = NodeFS,
) => {
  let drained = false;
  const assertLeader = () => {
    const current = readLinuxIdentity(leader.pid, fileSystem);
    if (current && (current.start !== leader.start || current.session !== leader.session)) {
      throw new PtyAdapter.PtyDrainError({ reason: "ownership-changed" });
    }
  };
  const snapshot = () => {
    if (drained) return { members: [], complete: true };
    assertLeader();
    const members: LinuxProcessIdentity[] = [];
    let complete = true;
    for (const entry of fileSystem.readdirSync("/proc")) {
      if (!/^[1-9][0-9]*$/.test(entry)) continue;
      const member = readLinuxIdentity(Number(entry), fileSystem);
      if (!member) complete = false;
      else if (member.session === leader.session) members.push(member);
    }
    assertLeader();
    return { members, complete };
  };
  const failure = (cause: unknown) =>
    isPtyDrainError(cause)
      ? cause
      : new PtyAdapter.PtyDrainError({ reason: "inspection-failed", cause });
  const signalOwned = Effect.fn("NodePtyAdapter.signalOwned")(function* (
    signal: "SIGHUP" | "SIGTERM" | "SIGKILL",
  ) {
    yield* Effect.try({
      try: () => {
        const { members } = snapshot();
        // Keep the captured leader until its foreground/background job groups are signalled.
        const groups = [...new Set(members.map((member) => member.group))].sort((a, b) =>
          a === leader.group ? 1 : b === leader.group ? -1 : a - b,
        );
        for (const group of groups) {
          if (!Number.isSafeInteger(group) || group <= 1) {
            throw new PtyAdapter.PtyDrainError({ reason: "ownership-changed" });
          }
          const owned = members.some((member) => {
            if (member.group !== group) return false;
            const current = readLinuxIdentity(member.pid, fileSystem);
            if (!current) return false;
            if (
              current.start !== member.start ||
              current.session !== leader.session ||
              current.group !== group
            ) {
              throw new PtyAdapter.PtyDrainError({ reason: "ownership-changed" });
            }
            return current.state !== "Z" && current.state !== "X";
          });
          if (!owned) continue;
          assertLeader();
          try {
            process.kill(-group, signal);
          } catch (cause) {
            if (cause instanceof Error && "code" in cause && cause.code === "ESRCH") continue;
            throw new PtyAdapter.PtyDrainError({ reason: "signal-failed", cause });
          }
        }
      },
      catch: failure,
    });
  });
  const awaitOwnedExit = Effect.gen(function* () {
    if (drained) return;
    let previousEmpty: string | undefined;
    while (true) {
      const census = yield* Effect.try({ try: snapshot, catch: failure });
      const hasLiveMember = census.members.some(
        (member) => member.state !== "Z" && member.state !== "X",
      );
      if (census.complete && !hasLiveMember) {
        // A parent may fork after readdir and exit before stat. Keep zombie identities:
        // only matching complete censuses prove no unseen child replaced that parent.
        const identities = census.members
          .map((member) => `${member.pid}:${member.start}`)
          .sort()
          .join(",");
        if (identities === previousEmpty) {
          drained = true;
          return;
        }
        previousEmpty = identities;
      } else previousEmpty = undefined;
      yield* Effect.sleep("10 millis");
    }
  }).pipe(
    Effect.timeoutOrElse({
      duration: "2 seconds",
      orElse: () => Effect.fail(new PtyAdapter.PtyDrainError({ reason: "deadline" })),
    }),
  );
  return { signalOwned, awaitOwnedExit };
};

const MAX_PENDING_STARTUP_SEQUENCE = 256;
const LEADING_STARTUP_SEQUENCE =
  /^(?:\u001b\[[\x20-\x3f]*[\x40-\x7e]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\))/;
const INCOMPLETE_STARTUP_SEQUENCE = /^\u001b(?:\[[\x20-\x3f]*|\][^\u0007\u001b]*\u001b?)?$/;

const isAlternateScreenEnter = (sequence: string) =>
  sequence.startsWith("\u001b[?") &&
  sequence.endsWith("h") &&
  sequence
    .slice(3, -1)
    .split(";")
    .some((part) => {
      const mode = Number(part);
      return mode === 47 || mode === 1047 || mode === 1049;
    });

// ConPTY initializes every new PTY with CSI 2 J, which erases active viewport rows in place
// instead of scrolling them into scrollback, wiping the tail of restored session history.
// Rewriting that initial erase to CSI 22 J preserves active rows in scrollback on Ghostty
// while remaining a no-op on an empty screen.
function createWindowsInitialClearRewriter() {
  let done = false;
  let pending = "";

  const push = (chunk: string): string => {
    if (done) return chunk;
    const input = pending + chunk;
    pending = "";
    let index = 0;

    while (index < input.length) {
      const rest = input.slice(index);
      const match = LEADING_STARTUP_SEQUENCE.exec(rest);
      if (match) {
        const sequence = match[0];
        if (sequence === "\u001b[2J") {
          done = true;
          return `${input.slice(0, index)}\u001b[22J${input.slice(index + sequence.length)}`;
        }
        if (isAlternateScreenEnter(sequence)) {
          done = true;
          return input;
        }
        index += sequence.length;
        continue;
      }
      if (rest.length <= MAX_PENDING_STARTUP_SEQUENCE && INCOMPLETE_STARTUP_SEQUENCE.test(rest)) {
        pending = rest;
        return input.slice(0, index);
      }
      done = true;
      return input;
    }

    return input;
  };

  const flush = (): string => {
    done = true;
    const remainder = pending;
    pending = "";
    return remainder;
  };

  return { push, flush };
}

class NodePtyProcess implements PtyAdapter.PtyProcess {
  private readonly process: import("node-pty").IPty;
  private readonly platform: NodeJS.Platform;
  private exitEvent: PtyAdapter.PtyExitEvent | undefined;
  private readonly dataFlushers = new Set<() => void>();
  private readonly exitListeners = new Set<(event: PtyAdapter.PtyExitEvent) => void>();
  private readonly exitSubscription: import("node-pty").IDisposable;
  signalOwned?: NonNullable<PtyAdapter.PtyProcess["signalOwned"]>;
  awaitOwnedExit?: NonNullable<PtyAdapter.PtyProcess["awaitOwnedExit"]>;

  constructor(process: import("node-pty").IPty, platform: NodeJS.Platform) {
    this.process = process;
    this.platform = platform;
    this.exitSubscription = process.onExit((event) => {
      if (this.exitEvent) return;
      this.exitEvent = { exitCode: event.exitCode, signal: event.signal ?? null };
      this.exitSubscription.dispose();
      for (const flush of this.dataFlushers) flush();
      this.dataFlushers.clear();
      for (const listener of this.exitListeners) listener(this.exitEvent);
      this.exitListeners.clear();
    });
  }

  get pid(): number {
    return this.process.pid;
  }

  write(data: string | Buffer): void {
    this.process.write(data);
  }

  resize(cols: number, rows: number): void {
    this.process.resize(cols, rows);
  }

  kill(signal?: string): void {
    // node-pty terminates the Windows process tree without a POSIX signal.
    this.process.kill(this.platform === "win32" ? undefined : signal);
  }

  onData(callback: (data: string) => void): () => void {
    if (this.platform !== "win32") {
      const disposable = this.process.onData(callback);
      return () => {
        disposable.dispose();
      };
    }

    const rewriter = createWindowsInitialClearRewriter();
    const flush = () => {
      const tail = rewriter.flush();
      if (tail.length > 0) callback(tail);
    };
    this.dataFlushers.add(flush);
    const disposable = this.process.onData((data) => {
      const rewritten = rewriter.push(data);
      if (rewritten.length > 0) callback(rewritten);
    });
    return () => {
      this.dataFlushers.delete(flush);
      disposable.dispose();
    };
  }

  onExit(callback: (event: PtyAdapter.PtyExitEvent) => void): () => void {
    if (this.exitEvent) {
      callback(this.exitEvent);
      return () => {};
    }
    this.exitListeners.add(callback);
    return () => {
      this.exitListeners.delete(callback);
    };
  }

  disposeExitSubscription(): void {
    this.exitSubscription.dispose();
    this.dataFlushers.clear();
    this.exitListeners.clear();
  }
}

const make = Effect.fn("NodePtyAdapter.make")(function* () {
  const loadNodePtyModule = yield* NodePtyModuleLoaderRef;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;

  const nodePty = yield* Effect.tryPromise({
    try: loadNodePtyModule,
    catch: (cause) =>
      new NodePtyModuleLoadError({
        platform,
        architecture,
        cause,
      }),
  }).pipe(Effect.orDie);

  let checkedSpawnHelper = false;
  const ensureSpawnHelperExecutable = ensureNodePtySpawnHelperExecutable().pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.provideService(HostProcess.Platform, platform),
    Effect.provideService(HostProcess.Architecture, architecture),
    Effect.orElseSucceed(() => undefined),
    Effect.tap(() =>
      Effect.sync(() => {
        checkedSpawnHelper = true;
      }),
    ),
    // Terminal startup runs uninterruptibly; a stalled helper check must not hold its locks.
    Effect.interruptible,
    Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.void }),
  );

  return PtyAdapter.PtyAdapter.of({
    spawn: Effect.fn("NodePtyAdapter.spawn")(function* (input) {
      if (!checkedSpawnHelper) yield* ensureSpawnHelperExecutable;
      // ConPTY ignores node-pty's name option for TERM; set it explicitly to avoid missing/16-color values.
      const env =
        platform === "win32" && input.env["TERM"] === undefined
          ? { ...input.env, TERM: "xterm-256color" }
          : input.env;
      const ptyProcess = yield* Effect.try({
        try: () => {
          const nativeProcess = nodePty.spawn(input.shell, input.args ?? [], {
            cwd: input.cwd,
            cols: input.cols,
            rows: input.rows,
            env,
            name: "xterm-256color",
          });
          return { nativeProcess, process: new NodePtyProcess(nativeProcess, platform) };
        },
        catch: (cause) =>
          new PtyAdapter.PtySpawnError({
            adapter: "node-pty",
            shell: input.shell,
            cause,
          }),
      });
      if (platform === "win32") {
        yield* waitForWindowsPid(ptyProcess.nativeProcess, ptyProcess.process, input.shell).pipe(
          Effect.onError(() =>
            Effect.sync(() => ptyProcess.process.disposeExitSubscription()).pipe(
              Effect.andThen(killStartingWindowsPty(ptyProcess.nativeProcess)),
            ),
          ),
        );
      }
      if (platform === "linux") {
        const ownership = yield* captureLinuxSession(ptyProcess.process.pid);
        if (ownership) {
          const drain = makeLinuxSessionDrain(ownership);
          ptyProcess.process.signalOwned = drain.signalOwned;
          ptyProcess.process.awaitOwnedExit = drain.awaitOwnedExit;
        }
      }
      return ptyProcess.process;
    }),
  });
});

export const layer = Layer.effect(PtyAdapter.PtyAdapter, make());
