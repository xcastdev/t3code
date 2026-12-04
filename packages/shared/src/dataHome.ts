// @effect-diagnostics nodeBuiltinImport:off - the desktop copies before Electron is ready, where startup must not yield.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const DATA_HOME_DIRECTORY = ".xcode";
/** Upstream T3 Code's home. X Code copies it once and never writes to it. */
const LEGACY_DATA_HOME_DIRECTORY = ".t3";

// Git worktrees can't be duplicated by copying, and the rest belongs to the
// upstream install's own CLI, service and running servers.
const SKIPPED_TOP_LEVEL = new Set(["worktrees", "runtime", "wsl-runtime", "bin", "ssh-launch"]);
const SKIPPED_NAMES = new Set([
  "server-runtime.json",
  "server-owner.sqlite",
  "server-owner.sqlite-journal",
  "server-owner.sqlite-wal",
  "server-owner.sqlite-shm",
  "server.lock",
]);
const TEMP_MARKER = ".migrating-";

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

function removeAbandonedCopies(target: string): void {
  const prefix = `${NodePath.basename(target)}${TEMP_MARKER}`;
  for (const name of NodeFS.readdirSync(NodePath.dirname(target))) {
    if (!name.startsWith(prefix)) continue;
    const pid = Number(name.slice(prefix.length));
    if (Number.isInteger(pid) && pid > 0 && isAlive(pid)) continue;
    NodeFS.rmSync(NodePath.join(NodePath.dirname(target), name), { recursive: true, force: true });
  }
}

export type LegacyDataHomeCopy = "copied" | "target-exists" | "no-legacy-home";

/**
 * Copies `~/.t3` to `~/.xcode` when only the legacy home exists. The copy lands
 * in a temporary sibling and is renamed into place, so an interrupted copy is
 * never mistaken for a finished one. Callers skip this when the home is explicit.
 */
export function copyLegacyDataHome(homeDirectory: string): LegacyDataHomeCopy {
  const target = NodePath.join(homeDirectory, DATA_HOME_DIRECTORY);
  if (NodeFS.existsSync(target)) return "target-exists";
  let legacy: string;
  try {
    legacy = NodeFS.realpathSync(NodePath.join(homeDirectory, LEGACY_DATA_HOME_DIRECTORY));
  } catch {
    return "no-legacy-home";
  }
  if (!NodeFS.statSync(legacy).isDirectory()) return "no-legacy-home";

  removeAbandonedCopies(target);
  const temporary = `${target}${TEMP_MARKER}${process.pid}`;
  try {
    NodeFS.cpSync(legacy, temporary, {
      recursive: true,
      verbatimSymlinks: true,
      preserveTimestamps: true,
      filter: (source) => {
        const relative = NodePath.relative(legacy, source);
        if (relative === "") return true;
        if (SKIPPED_TOP_LEVEL.has(relative)) return false;
        if (SKIPPED_NAMES.has(NodePath.basename(source))) return false;
        const info = NodeFS.lstatSync(source);
        return info.isDirectory() || info.isFile() || info.isSymbolicLink();
      },
    });
    if (NodeFS.existsSync(target)) {
      NodeFS.rmSync(temporary, { recursive: true, force: true });
      return "target-exists";
    }
    NodeFS.renameSync(temporary, target);
    return "copied";
  } catch (error) {
    NodeFS.rmSync(temporary, { recursive: true, force: true });
    if (NodeFS.existsSync(target)) return "target-exists";
    throw error;
  }
}

class LegacyDataHomeCopyError extends Schema.TaggedError<LegacyDataHomeCopyError>()(
  "LegacyDataHomeCopyError",
  { cause: Schema.Defect() },
) {}

/** {@link copyLegacyDataHome} for startup, where a failed copy is logged and never fatal. */
export const startWithLegacyDataHome = Effect.fn("dataHome.startWithLegacyDataHome")(function* (
  homeDirectory: string,
) {
  const result = yield* Effect.try({
    try: () => copyLegacyDataHome(homeDirectory),
    catch: (cause) => new LegacyDataHomeCopyError({ cause }),
  }).pipe(
    Effect.catch((cause) =>
      Effect.logError(
        `Could not copy ~/${LEGACY_DATA_HOME_DIRECTORY} into ~/${DATA_HOME_DIRECTORY}; X Code starts with an empty data directory.`,
        cause,
      ).pipe(Effect.as("failed" as const)),
    ),
  );
  if (result === "copied") {
    yield* Effect.logInfo(
      `Copied ~/${LEGACY_DATA_HOME_DIRECTORY} into ~/${DATA_HOME_DIRECTORY}; ~/${LEGACY_DATA_HOME_DIRECTORY} is unchanged.`,
    );
  }
});
