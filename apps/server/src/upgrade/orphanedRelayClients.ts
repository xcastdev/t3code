import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/** The ledger T3 Connect kept of the tunnel clients it started, under the state directory. */
const RELAY_CLIENT_LEDGER_DIRECTORY = "relay-clients";

const ProcessIdentity = Schema.Struct({
  pid: Schema.Int,
  startTime: Schema.String,
  command: Schema.optional(Schema.String),
});
type ProcessIdentity = typeof ProcessIdentity.Type;
const decodeEntry = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ version: Schema.Literal(1), client: ProcessIdentity, owner: ProcessIdentity }),
  ),
);

const ENTRY_FILE = /^\d+\.json$/;
const STOP_POLL_INTERVAL = "50 millis";
const STOP_POLL_ATTEMPTS = 40;
// ps lstart needs C locale and UTC for stable parsing.
const DARWIN_PS_LINE = /^\s*(\d+)\s+(\S+)\s+(\w{3} \w{3} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})\s+(.*)$/;

interface ObservedProcess {
  readonly startTime: string;
  readonly command: string;
  readonly zombie: boolean;
}

const processExists = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException | undefined)?.code !== "ESRCH";
  }
};

const signal = (pid: number, name: NodeJS.Signals) => {
  try {
    process.kill(pid, name);
  } catch {}
};

/**
 * Stops tunnel clients a crashed Connect server left running. A client is signalled only while it
 * still has its recorded pid, start time and command line, so a recycled pid is never touched.
 * Entries are removed once their client is gone; the directory goes when it is empty.
 */
export const reapOrphanedRelayClients = Effect.fn("HostedConnectRetirement.reapRelayClients")(
  function* (stateDir: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const platform = yield* HostProcess.Platform;
    const directory = path.join(stateDir, RELAY_CLIENT_LEDGER_DIRECTORY);
    const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => null));
    if (names === null) return;

    const observeLinux = Effect.fnUntraced(function* (pid: number) {
      const stat = yield* fs.readFileString(`/proc/${pid}/stat`);
      const fields = stat
        .slice(stat.lastIndexOf(")") + 2)
        .trim()
        .split(/\s+/);
      const startTime = fields[19];
      if (startTime === undefined) return undefined;
      const cmdline = yield* fs.readFileString(`/proc/${pid}/cmdline`);
      return {
        startTime,
        command: cmdline.replace(/\0$/, "").replaceAll("\0", " "),
        zombie: fields[0] === "Z",
      } satisfies ObservedProcess;
    });

    const observeDarwin = (pid: number) =>
      spawner
        .string(
          ChildProcess.make(
            "/bin/ps",
            ["-ww", "-o", "pid=,stat=,lstart=,args=", "-p", String(pid)],
            {
              env: { LC_ALL: "C", TZ: "UTC" },
              extendEnv: true,
              stdin: "ignore",
              stderr: "ignore",
            },
          ),
        )
        .pipe(
          Effect.timeout("5 seconds"),
          Effect.map((output) => {
            for (const line of output.split("\n")) {
              const match = DARWIN_PS_LINE.exec(line);
              if (match === null || Number(match[1]) !== pid) continue;
              return {
                zombie: match[2]!.startsWith("Z"),
                startTime: match[3]!,
                command: match[4]!.trimEnd(),
              } satisfies ObservedProcess;
            }
            return undefined;
          }),
        );

    const observe = (pid: number): Effect.Effect<ObservedProcess | undefined> => {
      if (platform === "linux")
        return observeLinux(pid).pipe(Effect.orElseSucceed(() => undefined));
      if (platform === "darwin")
        return observeDarwin(pid).pipe(Effect.orElseSucceed(() => undefined));
      return Effect.undefined;
    };

    // "unknown" means the pid exists but could not be read, so nothing may be concluded about it.
    const compare = (identity: ProcessIdentity) =>
      observe(identity.pid).pipe(
        Effect.map((observed): "same" | "gone" | "unknown" => {
          if (observed === undefined) return processExists(identity.pid) ? "unknown" : "gone";
          return !observed.zombie &&
            observed.startTime === identity.startTime &&
            (identity.command === undefined || observed.command === identity.command)
            ? "same"
            : "gone";
        }),
      );

    // Returns whether the client is gone.
    const stop = Effect.fnUntraced(function* (client: ProcessIdentity) {
      let state = yield* compare(client);
      if (state !== "same") return state === "gone";
      yield* Effect.logInfo("Stopping a T3 Connect tunnel client left by an earlier server", {
        pid: client.pid,
      });
      for (const name of ["SIGTERM", "SIGKILL"] as const) {
        signal(client.pid, name);
        for (let attempt = 0; attempt < STOP_POLL_ATTEMPTS && state === "same"; attempt++) {
          yield* Effect.sleep(STOP_POLL_INTERVAL);
          state = yield* compare(client);
        }
        if (state !== "same") break;
      }
      return state === "gone";
    });

    const reapEntry = Effect.fnUntraced(
      function* (entryPath: string) {
        const entry = decodeEntry(yield* fs.readFileString(entryPath));
        if (Option.isSome(entry)) {
          // A server that still runs owns its client.
          if ((yield* compare(entry.value.owner)) !== "gone") return;
          if (!(yield* stop(entry.value.client))) return;
        }
        yield* fs.remove(entryPath, { force: true });
      },
      (effect, entryPath) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not clean up a T3 Connect tunnel client", {
              entryPath,
              cause,
            }),
          ),
        ),
    );

    if (platform === "linux" || platform === "darwin") {
      yield* Effect.forEach(
        names.filter((name) => ENTRY_FILE.test(name)),
        (name) => reapEntry(path.join(directory, name)),
        { concurrency: "unbounded", discard: true },
      );
    }
    const remaining = yield* fs.readDirectory(directory);
    if (remaining.length === 0) yield* fs.remove(directory, { recursive: true, force: true });
  },
);
