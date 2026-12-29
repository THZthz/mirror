import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultKeyboard, KEYBOARD_PROFILES, PROFILE_NAMES } from "../engine";
import { useMirrorStore } from "../store/useMirrorStore";
import { KeyboardMenu } from "./KeyboardMenu";
import { KeyboardSettings } from "./KeyboardSettings";

function renderMenu() {
  return renderToStaticMarkup(
    <KeyboardMenu triggerRef={null} triggerClassName="" pageFullscreen={false}
      onCaptureKeyboard={vi.fn()} onSendShortcut={vi.fn()} onReleaseAllKeys={vi.fn()} onCloseAutoFocus={vi.fn()} />,
  );
}

describe("Keyboard controls", () => {
  beforeEach(() => {
    vi.spyOn(React, "useSyncExternalStore").mockImplementation((_, getSnapshot) => getSnapshot());
    useMirrorStore.setState({ status: "connected", keyboardMenuOpen: true, keyboard: defaultKeyboard("Windows") });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useMirrorStore.setState(useMirrorStore.getInitialState());
  });

  it.each(KEYBOARD_PROFILES)("shows the active %s profile in the HUD and tester", (profile) => {
    useMirrorStore.getState().setKeyboardProfile(profile);
    expect(renderMenu()).toContain(`value="${profile}" selected="">${PROFILE_NAMES[profile]}`);
    const html = renderToStaticMarkup(<KeyboardSettings />);
    expect(html).toContain(profile === "everyday" ? "Copy" : "Interrupt");
    expect(html).toContain("Nothing sent to the Mac");
    expect(html).toContain("Modifier keys");
  });

  it("displays pinned actions and keeps the local recovery shortcut discoverable", () => {
    useMirrorStore.getState().setKeyboard({ ...defaultKeyboard(), favorites: ["Spotlight"] });
    const html = renderMenu();
    expect(html).toContain('aria-label="Unpin Spotlight"');
    expect(html).toContain('aria-label="⌘ Space"');
    expect(html).not.toContain('aria-label="⌃ Space"');
    expect(html).toContain("Ctrl+Alt+Shift+K");
    expect(html).toContain("Release All Stuck Keys");
  });

  it("indicates a temporary bypass in both surfaces", () => {
    useMirrorStore.getState().setKeyboardBypassed(true);
    expect(renderMenu()).toContain("Native keys until");
    expect(renderToStaticMarkup(<KeyboardSettings />)).toContain("Resume mappings");
  });

  it("shows saved local rules in the tester and changes them with the profile", () => {
    useMirrorStore.getState().updateProfile({ rules: [
      { enabled: true, source: { modifiers: ["ControlLeft"], key: "KeyC" }, target: { kind: "local" } },
    ] });
    const html = renderToStaticMarkup(<KeyboardSettings />);
    expect(html).toContain("Keep on this computer");
    expect(html).toContain("Use default");
    useMirrorStore.getState().setKeyboardProfile("mac");
    expect(renderToStaticMarkup(<KeyboardSettings />)).not.toContain("Keep on this computer");
  });
});
