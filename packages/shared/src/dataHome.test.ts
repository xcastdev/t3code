// @effect-diagnostics nodeBuiltinImport:off - builds real home directories on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { copyLegacyDataHome } from "./dataHome.ts";

let home: string;

beforeEach(() => {
  home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "xcode-datahome-"));
});

afterEach(() => {
  NodeFS.rmSync(home, { recursive: true, force: true });
});

const write = (relative: string, contents: string) => {
  const file = NodePath.join(home, relative);
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, contents);
};
const read = (relative: string) => NodeFS.readFileSync(NodePath.join(home, relative), "utf8");
const exists = (relative: string) => NodeFS.existsSync(NodePath.join(home, relative));

const seedLegacyHome = () => {
  write(".t3/userdata/statev2.sqlite", "db");
  write(".t3/userdata/statev2.sqlite-wal", "wal");
  write(".t3/userdata/statev2.sqlite-shm", "shm");
  write(".t3/userdata/settings.json", "{}");
  write(".t3/userdata/server-runtime.json", "{}");
  write(".t3/userdata/server-owner.sqlite", "");
  write(".t3/worktrees/repo/wt/file", "checkout");
  write(".t3/runtime/versions/1.0.0/t3", "binary");
  write(".t3/bin/t3", "launcher");
};

describe("copyLegacyDataHome", () => {
  it("copies the legacy home with its SQLite sidecars and leaves it untouched", () => {
    seedLegacyHome();
    const before = NodeFS.readdirSync(NodePath.join(home, ".t3/userdata")).toSorted();

    expect(copyLegacyDataHome(home)).toBe("copied");

    expect(read(".xcode/userdata/statev2.sqlite")).toBe("db");
    expect(read(".xcode/userdata/statev2.sqlite-wal")).toBe("wal");
    expect(read(".xcode/userdata/statev2.sqlite-shm")).toBe("shm");
    expect(read(".xcode/userdata/settings.json")).toBe("{}");
    expect(NodeFS.readdirSync(NodePath.join(home, ".t3/userdata")).toSorted()).toEqual(before);
    expect(read(".t3/userdata/statev2.sqlite")).toBe("db");
    expect(exists(".t3/worktrees/repo/wt/file")).toBe(true);
    expect(NodeFS.readdirSync(home).toSorted()).toEqual([".t3", ".xcode"]);
  });

  it("skips worktrees, the upstream CLI runtime and running-server state", () => {
    seedLegacyHome();

    copyLegacyDataHome(home);

    expect(exists(".xcode/worktrees")).toBe(false);
    expect(exists(".xcode/runtime")).toBe(false);
    expect(exists(".xcode/bin")).toBe(false);
    expect(exists(".xcode/userdata/server-runtime.json")).toBe(false);
    expect(exists(".xcode/userdata/server-owner.sqlite")).toBe(false);
  });

  it("does not copy when the new home already exists", () => {
    seedLegacyHome();
    write(".xcode/userdata/settings.json", "current");

    expect(copyLegacyDataHome(home)).toBe("target-exists");

    expect(read(".xcode/userdata/settings.json")).toBe("current");
    expect(exists(".xcode/userdata/statev2.sqlite")).toBe(false);
  });

  it("does nothing without a legacy home", () => {
    expect(copyLegacyDataHome(home)).toBe("no-legacy-home");
    expect(exists(".xcode")).toBe(false);
  });

  it("copies the directory a symlinked legacy home points at, not the link", () => {
    write("data/t3/userdata/settings.json", "{}");
    NodeFS.symlinkSync(NodePath.join(home, "data/t3"), NodePath.join(home, ".t3"));

    expect(copyLegacyDataHome(home)).toBe("copied");

    expect(NodeFS.lstatSync(NodePath.join(home, ".xcode")).isDirectory()).toBe(true);
    expect(read(".xcode/userdata/settings.json")).toBe("{}");
  });

  it("replaces a copy abandoned by a dead process", () => {
    seedLegacyHome();
    write(".xcode.migrating-2147483646/userdata/partial", "half");

    expect(copyLegacyDataHome(home)).toBe("copied");

    expect(exists(".xcode.migrating-2147483646")).toBe(false);
    expect(exists(".xcode/userdata/partial")).toBe(false);
  });
});
