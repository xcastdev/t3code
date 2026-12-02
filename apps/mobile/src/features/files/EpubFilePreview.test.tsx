import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { markVerificationRequired } from "../../connection/verified-route";

const harness = vi.hoisted(() => ({ webViewSources: [] as unknown[] }));

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native-webview", () => ({
  WebView: (props: { source: unknown }) => {
    harness.webViewSources.push(props.source);
    return null;
  },
}));
vi.mock("../../components/ui/useBarInset", () => ({
  useContentTopInset: () => 0,
  useContentBottomInset: () => 0,
}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));

import { EpubFilePreview } from "./EpubFilePreview";

async function renderPreview(uri: string) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.webViewSources.length = 0;
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(<EpubFilePreview uri={uri} name="book.epub" />));
  const text = container.textContent;
  await act(async () => root.unmount());
  return { text, sources: [...harness.webViewSources] };
}

it("loads the environment's viewer only where the route needs no pinning", async () => {
  const open = await renderPreview("https://open.example/api/assets/book?token=a");
  expect(open.sources).toHaveLength(1);

  markVerificationRequired("https://pinned.example");
  const pinned = await renderPreview("https://pinned.example/api/assets/book?token=a");
  expect(pinned.sources).toEqual([]);
  expect(pinned.text).toContain("No preview for this file");
});
