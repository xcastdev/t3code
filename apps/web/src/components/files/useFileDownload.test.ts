import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { useFileDownload } from "./useFileDownload";

const state = vi.hoisted(() => ({
  canRead: true,
  createUrl: vi.fn(async () => ({
    _tag: "Success",
    value: { relativeUrl: "/api/assets/t/a.zip" },
  })),
  download: vi.fn(async () => {}),
  verified: vi.fn(async () => new Blob(["bytes"])),
  baseUrl: "https://host.example/",
  pick: vi.fn((): Promise<FileSystemFileHandle | null> | undefined => undefined),
  saveAdmitted: vi.fn(),
}));

vi.mock("gt-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("gt-react")>()),
  useGT: () => (text: string) => text,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => state.canRead,
  readPreparedConnection: () => ({ httpBaseUrl: state.baseUrl }) as never,
}));
vi.mock("~/state/use-atom-query-runner", () => ({ useAtomQueryRunner: () => state.createUrl }));
vi.mock("../media/mediaContent", () => ({ downloadMedia: state.download }));
vi.mock("../media/saveAdmittedMedia", () => ({
  pickMediaDownload: state.pick,
  saveAdmittedMedia: state.saveAdmitted,
}));
vi.mock(import("~/browser/readVerifiedPreviewAsset"), async (original) => ({
  ...(await original()),
  readVerifiedPreviewAsset: state.verified,
}));
vi.mock(import("~/connection/environmentTransport"), async (original) => ({
  ...(await original()),
  environmentRelayAdmissionRequired: (url: string) => url.startsWith("https://relay.example/"),
}));

const environmentId = EnvironmentId.make("env");

it("saves the host file through an attachment asset URL, and only with file access", async () => {
  const downloaded = Promise.withResolvers<void>();
  state.download.mockImplementationOnce(async () => downloaded.resolve());
  useFileDownload(environmentId)!("/repo", Promise.resolve("/repo/dist/a.zip"));
  await downloaded.promise;
  expect(state.download).toHaveBeenCalledWith("https://host.example/api/assets/t/a.zip", "a.zip");
  expect(state.createUrl).toHaveBeenCalledWith({
    environmentId,
    input: {
      resource: {
        _tag: "draft-workspace-file",
        cwd: "/repo",
        path: "/repo/dist/a.zip",
        disposition: "attachment",
      },
    },
  });
  state.canRead = false;
  expect(useFileDownload(environmentId)).toBeNull();
});

it("buffers a learned route through the verified reader with a download limit and deadline", async () => {
  state.canRead = true;
  const relativeUrl = "https://peer.example/api/assets/t/a.zip";
  state.createUrl.mockResolvedValueOnce({
    _tag: "Success",
    value: { relativeUrl, learnedRoute: true } as never,
  });
  const downloaded = Promise.withResolvers<void>();
  state.download.mockImplementationOnce(async () => downloaded.resolve());
  useFileDownload(environmentId)!("/repo", "/repo/dist/a.zip");
  await downloaded.promise;
  expect(state.verified).toHaveBeenCalledWith(environmentId, relativeUrl, expect.any(AbortSignal), {
    maxBytes: 1024 ** 3,
    tooLarge: "This file exceeds the download size limit.",
  });
  expect(state.download).toHaveBeenLastCalledWith(expect.any(Blob), "a.zip");
  expect(state.saveAdmitted).not.toHaveBeenCalled();
});

it("streams a relay-admitted file to the picked destination and starts the download", async () => {
  state.canRead = true;
  state.baseUrl = "https://relay.example/";
  const destination = {} as FileSystemFileHandle;
  state.pick.mockReturnValueOnce(Promise.resolve(destination));
  state.createUrl.mockResolvedValueOnce({
    _tag: "Success",
    value: { relativeUrl: "/api/assets/t/a.zip" },
  });
  const started = Promise.withResolvers<void>();
  state.saveAdmitted.mockResolvedValueOnce({ download: started.resolve, dispose: () => {} });
  state.download.mockClear();
  state.verified.mockClear();
  useFileDownload(environmentId)!("/repo", "/repo/dist/a.zip");
  await started.promise;
  expect(state.pick).toHaveBeenCalledWith("https://relay.example/", "a.zip");
  expect(state.saveAdmitted).toHaveBeenCalledWith(
    environmentId,
    "https://relay.example/api/assets/t/a.zip",
    "a.zip",
    destination,
    expect.any(AbortSignal),
  );
  expect(state.verified).not.toHaveBeenCalled();
  expect(state.download).not.toHaveBeenCalled();
});
