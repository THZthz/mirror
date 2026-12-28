import * as Dialog from "@radix-ui/react-dialog";
import React, { type ChangeEvent, type ComponentProps, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EffectiveModifierMode } from "../engine";
import { useMirrorStore } from "../store/useMirrorStore";
import { KeyboardMenu } from "./KeyboardMenu";

vi.mock(import("@radix-ui/react-dialog"), async (importOriginal) => {
  const dialog = await importOriginal();
  return { ...dialog, Root: vi.fn(dialog.Root) };
});

const expected = {
  win_ctrl_to_cmd: {
    rows: [
      ["Ctrl", "⌘ Command"],
      ["Alt", "⌥ Option"],
      ["Win / Super", "⌃ Control"],
      ["Caps Lock", "Caps Lock"],
    ],
    shortcuts: [["Spotlight", "Ctrl+Space"], ["Input source", "Win+Space (Fullscreen)"]],
  },
  win_left_ctrl_to_cmd: {
    rows: [
      ["Left Ctrl", "⌘ Command"],
      ["Right Ctrl", "⌃ Control"],
      ["Alt", "⌥ Option"],
      ["Win / Super", "⌃ Control"],
      ["Caps Lock", "Caps Lock"],
    ],
    shortcuts: [["Spotlight", "LCtrl+Space"], ["Input source", "RCtrl+Space"]],
  },
  win_alt_to_cmd: {
    rows: [
      ["Ctrl", "⌃ Control"],
      ["Alt", "⌘ Command"],
      ["Win / Super", "⌥ Option"],
      ["Caps Lock", "Caps Lock"],
    ],
    shortcuts: [["Spotlight", "Alt+Space"], ["Input source", "Ctrl+Space"]],
  },
  passthrough: {
    rows: [
      ["Ctrl", "⌃ Control"],
      ["Alt", "⌥ Option"],
      ["⌘ Command", "⌘ Command"],
      ["Caps Lock", "Caps Lock"],
    ],
    shortcuts: [["Spotlight", "⌘+Space"], ["Input source", "⌃+Space"]],
  },
} satisfies Record<EffectiveModifierMode, { rows: string[][]; shortcuts: string[][] }>;

function renderMenu() {
  const html = renderToStaticMarkup(
    <KeyboardMenu
      triggerRef={null}
      triggerClassName=""
      pageFullscreen={false}
      onCaptureKeyboard={vi.fn()}
      onSendShortcut={vi.fn()}
      onReleaseAllKeys={vi.fn()}
      onCloseAutoFocus={vi.fn()}
    />,
  );
  const pairs = (pattern: RegExp) => Array.from(html.matchAll(pattern), ([, name, value]) => [
    name.replace(/<[^>]*>/g, ""), value.replace(/<[^>]*>/g, ""),
  ]);
  return {
    html,
    rows: pairs(/<th scope="row"[^>]*>(.*?)<\/th><td[^>]*>(.*?)<\/td>/g),
    shortcuts: pairs(/<dt[^>]*>(.*?)<\/dt><dd[^>]*>(.*?)<\/dd>/g),
  };
}

function findSelect(children: ReactNode): ComponentProps<"select"> | undefined {
  for (const child of React.Children.toArray(children)) {
    if (!React.isValidElement<ComponentProps<"select">>(child)) continue;
    if (child.type === "select") return child.props;
    const select = findSelect(child.props.children);
    if (select) return select;
  }
}

describe("Keyboard menu modifier mapping", () => {
  beforeEach(() => {
    // Read the live Zustand snapshot when rendering the menu in the Node test environment.
    vi.spyOn(React, "useSyncExternalStore").mockImplementation((_, getSnapshot) => getSnapshot());
    useMirrorStore.setState({ status: "connected", keyboardMenuOpen: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    useMirrorStore.setState(useMirrorStore.getInitialState());
  });

  it.each(Object.keys(expected) as EffectiveModifierMode[])("shows local keys and shortcuts for %s", (mode) => {
    useMirrorStore.getState().setModifierMode(mode);
    const menu = renderMenu();
    expect(menu).toMatchObject(expected[mode]);
    expect(menu.html).not.toContain("Auto →");
  });

  it.each([
    ["Win32", "win_ctrl_to_cmd", "Auto → Windows / Linux · Ctrl → ⌘"],
    ["Linux x86_64", "win_ctrl_to_cmd", "Auto → Windows / Linux · Ctrl → ⌘"],
    ["MacIntel", "passthrough", "Auto → Mac 1:1 Passthrough"],
  ] as const)("shows the resolved Auto preset on %s", (platform, mode, label) => {
    vi.stubGlobal("navigator", { platform });
    useMirrorStore.getState().setModifierMode("auto");
    const menu = renderMenu();
    expect(menu.html).toContain(label);
    expect(menu).toMatchObject(expected[mode]);
  });

  it("updates the open menu from Quick Modifier Preset and the shared settings action", () => {
    const dialog = vi.mocked(Dialog.Root).mockClear();
    useMirrorStore.getState().setModifierMode("win_ctrl_to_cmd");
    const original = renderMenu();
    expect(original).toMatchObject(expected.win_ctrl_to_cmd);
    const select = findSelect(dialog.mock.calls[0][0].children);
    expect(select?.value).toBe("win_ctrl_to_cmd");
    select?.onChange?.({ target: { value: "win_left_ctrl_to_cmd" } } as ChangeEvent<HTMLSelectElement>);
    expect(renderMenu()).toMatchObject(expected.win_left_ctrl_to_cmd);

    useMirrorStore.getState().setModifierMode("win_alt_to_cmd");
    expect(renderMenu()).toMatchObject(expected.win_alt_to_cmd);
  });
});
