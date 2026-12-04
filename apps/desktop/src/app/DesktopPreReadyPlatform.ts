// @effect-diagnostics nodeBuiltinImport:off - pre-ready Electron setup reads settings, prepares the Linux desktop entry, and asks Hyprland for its version synchronously before app services are available.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import * as Option from "effect/Option";

import * as Electron from "electron";
import { startWithLegacyDataHome } from "@t3tools/shared/dataHome";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as DesktopEarlyElectronStartup from "./DesktopEarlyElectronStartup.ts";
import { trimmedString } from "./DesktopConfig.ts";
import { resolveDesktopAppBranding } from "./DesktopEnvironment.ts";
import {
  renderUrlHandlerDesktopEntry,
  replacedVersionedAppImagePath,
} from "./DesktopLinuxUrlHandler.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import {
  parseVerifiedRouteEnrollments,
  type VerifiedRouteEnrollment,
} from "../electron/VerifiedRoute.ts";

import { loadDesktopRelayCredentials } from "../electron/DesktopRelayPolicy.ts";

export interface DesktopPreReadyCommandLineReader {
  readonly hasSwitch: (switchName: string) => boolean;
  readonly getSwitchValue: (switchName: string) => string;
}

function readCommandLineSwitchValue(
  commandLine: DesktopPreReadyCommandLineReader,
  switchName: string,
): string | null {
  if (!commandLine.hasSwitch(switchName)) {
    return null;
  }

  const value = commandLine.getSwitchValue(switchName).trim();
  return value.length > 0 ? value : null;
}

export const resolveEarlyLinuxElectronOptionsFromProcess = (
  homeDirectory: string,
): DesktopEarlyElectronStartup.EarlyLinuxElectronOptions =>
  DesktopEarlyElectronStartup.resolveEarlyLinuxElectronOptions({
    env: process.env,
    homeDirectory,
    joinPath: NodePath.posix.join,
    readFileString: (path) => NodeFS.readFileSync(path, "utf8"),
  });

export class DesktopPreReadyElectronOptions extends Context.Service<
  DesktopPreReadyElectronOptions,
  {
    readonly linux: DesktopEarlyElectronStartup.EarlyLinuxElectronOptions | null;
    readonly linuxPasswordStoreCommandLine: string | null;
    readonly verifiedRoutes: ReadonlyArray<VerifiedRouteEnrollment>;
    readonly relayCredentials?: ReadonlyMap<string, Redacted.Redacted<string>>;
  }
>()("@t3tools/desktop/app/DesktopPreReadyPlatform/DesktopPreReadyElectronOptions") {}

const LinuxDesktopEntryConfig = Config.all({
  xdgDataHome: trimmedString("XDG_DATA_HOME"),
  launcherPath: trimmedString("T3CODE_DESKTOP_LAUNCHER_PATH"),
  appImagePath: trimmedString("APPIMAGE"),
  // electron-updater sets this on the AppImage it relaunches after installing an update.
  relaunchedByUpdater: trimmedString("APPIMAGE_SILENT_INSTALL"),
});

/** @public */
export const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  // Before anything below writes into the data directory and makes it look settled.
  // Development never copies the live home.
  const explicitHome = yield* trimmedString("T3CODE_HOME");
  const devServerUrl = yield* trimmedString("VITE_DEV_SERVER_URL");
  if (Option.isNone(explicitHome) && Option.isNone(devServerUrl)) {
    yield* startWithLegacyDataHome(homeDirectory);
  }
  const linuxDesktopEntryConfig = yield* LinuxDesktopEntryConfig;
  const verifiedRouteConfig = yield* Config.String("T3CODE_DESKTOP_VERIFIED_ROUTE").pipe(
    Config.option,
  );
  const relayCredentialsConfig = yield* Config.String("T3CODE_DESKTOP_RELAY_FORWARDING").pipe(
    Config.option,
  );
  return yield* Effect.sync((): DesktopPreReadyElectronOptions["Service"] => {
    const linuxPasswordStoreCommandLine =
      platform === "linux"
        ? readCommandLineSwitchValue(Electron.app.commandLine, "password-store")
        : null;
    const linux =
      platform === "linux" ? resolveEarlyLinuxElectronOptionsFromProcess(homeDirectory) : null;

    if (linux !== null) {
      DesktopEarlyElectronStartup.restoreEarlyLinuxDeviceScaleFactor({
        env: process.env,
        homeDirectory,
        joinPath: NodePath.posix.join,
        commandLine: Electron.app.commandLine,
        readFileString: (path) => NodeFS.readFileSync(path, "utf8"),
        writeFileString: (path, value) => {
          NodeFS.mkdirSync(NodePath.posix.dirname(path), { recursive: true });
          NodeFS.writeFileSync(path, value, "utf8");
        },
      });
      // The portal also requires a valid desktop entry. An AppImage update may
      // have removed the executable referenced by the previous launch's entry.
      try {
        const applicationsDir = NodePath.posix.join(
          Option.getOrElse(linuxDesktopEntryConfig.xdgDataHome, () =>
            NodePath.posix.join(homeDirectory, ".local", "share"),
          ),
          "applications",
        );
        NodeFS.mkdirSync(applicationsDir, { recursive: true });
        const iconPath = Electron.app.isPackaged
          ? NodePath.posix.join(
              applicationsDir,
              "..",
              "icons",
              `${linux.linuxDesktopEntryName}.png`,
            )
          : undefined;
        if (iconPath !== undefined) {
          try {
            NodeFS.mkdirSync(NodePath.posix.dirname(iconPath), { recursive: true });
            // Electron's copyFileSync from app.asar extracts to a temp file it never deletes.
            NodeFS.writeFileSync(
              iconPath,
              NodeFS.readFileSync(
                NodePath.posix.join(
                  Electron.app.getAppPath(),
                  "apps/desktop/prod-resources/icon.png",
                ),
              ),
            );
          } catch {}
        }
        const desktopEntryPath = NodePath.posix.join(applicationsDir, linux.linuxDesktopEntryName);
        const { appImagePath } = linuxDesktopEntryConfig;
        if (
          Option.isSome(appImagePath) &&
          Option.isNone(linuxDesktopEntryConfig.launcherPath) &&
          Option.contains(linuxDesktopEntryConfig.relaunchedByUpdater, "true")
        ) {
          try {
            const replacedPath = replacedVersionedAppImagePath({
              previousEntry: NodeFS.readFileSync(desktopEntryPath, "utf8"),
              appImagePath: appImagePath.value,
            });
            // Relative, so the pair survives a moved folder; symlink never overwrites a file.
            if (replacedPath !== null) {
              NodeFS.symlinkSync(NodePath.posix.basename(appImagePath.value), replacedPath);
            }
          } catch {}
        }
        NodeFS.writeFileSync(
          desktopEntryPath,
          renderUrlHandlerDesktopEntry({
            displayName: resolveDesktopAppBranding({ isDevelopment: linux.isDevelopment })
              .displayName,
            execTarget:
              Option.getOrUndefined(
                Option.orElse(
                  linuxDesktopEntryConfig.launcherPath,
                  () => linuxDesktopEntryConfig.appImagePath,
                ),
              ) ?? process.execPath,
            scheme: ElectronProtocol.getDesktopScheme(linux.isDevelopment),
            ...(iconPath === undefined ? {} : { iconPath }),
          }),
          "utf8",
        );
      } catch {}
      // Chromium caches portal identity; set it before any asynchronous initialization.
      Electron.app.setDesktopName(linux.linuxDesktopEntryName);
      if (linux.passwordStore !== null && linuxPasswordStoreCommandLine === null) {
        Electron.app.commandLine.appendSwitch("password-store", linux.passwordStore);
      }
      // Chromium keeps only the last --disable-features value, so pass the merged list.
      const disableFeatures = DesktopEarlyElectronStartup.resolveLinuxDisableFeaturesSwitch({
        env: process.env,
        ozonePlatform: readCommandLineSwitchValue(Electron.app.commandLine, "ozone-platform"),
        enableFeatures: readCommandLineSwitchValue(Electron.app.commandLine, "enable-features"),
        disableFeatures: readCommandLineSwitchValue(Electron.app.commandLine, "disable-features"),
        readHyprctlVersionJson: () =>
          NodeChildProcess.execFileSync("hyprctl", ["version", "-j"], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
            timeout: 1000,
            maxBuffer: 64 * 1024,
          }),
      });
      if (disableFeatures !== null) {
        Electron.app.commandLine.appendSwitch("disable-features", disableFeatures);
      }
    }

    const verifiedRoutes = parseVerifiedRouteEnrollments(
      Option.getOrUndefined(verifiedRouteConfig),
    );
    if (verifiedRoutes.length > 0) {
      const commandLine = Electron.app.commandLine;
      if (
        commandLine.hasSwitch("ignore-certificate-errors") ||
        commandLine.hasSwitch("ignore-certificate-errors-spki-list")
      ) {
        throw new Error("Verified desktop routes require Chromium certificate verification.");
      }
      // Cross-origin connection coalescing can bypass the hostname verifier.
      commandLine.appendSwitch("disable-http2");
      commandLine.appendSwitch("disable-quic");
      commandLine.appendSwitch("disable-http-cache");
      // Electron 44 installs the JS verifier on the current NetworkContext only.
      const networkFeature = "NetworkServiceInProcess2";
      const disabledFeatures = commandLine.getSwitchValue("disable-features").split(",");
      if (disabledFeatures.includes(networkFeature)) {
        throw new Error("Verified desktop routes require an in-process Chromium network service.");
      }
      const enabledFeatures = commandLine.getSwitchValue("enable-features");
      commandLine.appendSwitch(
        "enable-features",
        enabledFeatures ? `${enabledFeatures},${networkFeature}` : networkFeature,
      );
    }

    const relayCredentials = loadDesktopRelayCredentials(
      Option.getOrUndefined(relayCredentialsConfig),
      verifiedRoutes,
      platform,
    );
    return {
      linux,
      linuxPasswordStoreCommandLine,
      verifiedRoutes,
      ...(relayCredentials.size === 0 ? {} : { relayCredentials }),
    };
  });
}).pipe(Effect.withSpan("desktop.electron.configureBeforeReady"));

// Complete scheme privileges and switches before later layers can observe app readiness.
export const layer = Layer.mergeAll(
  ElectronProtocol.layerSchemePrivileges,
  Layer.effect(DesktopPreReadyElectronOptions, make),
);
