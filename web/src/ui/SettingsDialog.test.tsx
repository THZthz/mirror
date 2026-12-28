import React, { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { useMirrorStore } from "../store/useMirrorStore";

vi.mock(import("@radix-ui/react-dialog"), async (importOriginal) => ({
  ...await importOriginal(),
  Portal: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));

describe("transport controls", () => {
  beforeEach(() => {
    vi.spyOn(React, "useSyncExternalStore").mockImplementation((_, getSnapshot) => getSnapshot());
    vi.stubGlobal("RTCPeerConnection", class {});
    useMirrorStore.setState({ status: "connected", settingsOpen: true, webrtcEnabled: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    useMirrorStore.setState(useMirrorStore.getInitialState());
  });

  it("shows Auto as the preference and the selected WebRTC link in the HUD and pipeline", () => {
    useMirrorStore.getState().updateStats({ transportMode: "webrtc", ipFamily: "IPv6" });
    const html = renderToStaticMarkup(<App />);
    expect(html).toContain('value="auto" selected="">Auto</option>');
    expect(html).toContain('value="webrtc">WebRTC</option>');
    expect(html).toContain('value="wss">WSS</option>');
    expect(html.match(/WebRTC IPv6/g)).toHaveLength(2);
  });

  it.each(["host", "browser"])("disables WebRTC when the %s lacks support", (missing) => {
    if (missing === "host") useMirrorStore.getState().setWebrtcEnabled(false);
    else vi.stubGlobal("RTCPeerConnection", undefined);
    useMirrorStore.getState().updateStats({ transportMode: "dual-ws" });
    const html = renderToStaticMarkup(<App />);
    expect(html).toContain('value="webrtc" disabled="">WebRTC</option>');
    expect(html).toContain("WSS (dual)");
  });
});
