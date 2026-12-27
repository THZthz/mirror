export const MODIFIER_PRESETS = {
  auto: {
    label: "Auto (OS-detected)",
    compact: "Auto",
    detail: "Ctrl = Cmd on Windows and Linux, 1:1 on Mac",
  },
  win_ctrl_to_cmd: {
    label: "Ctrl → ⌘",
    compact: "Ctrl → ⌘",
    detail: "Ctrl = Cmd, Win = Control, Alt = Option",
    activeLabel: "Ctrl → ⌘ · Win → ⌃",
  },
  win_left_ctrl_to_cmd: {
    label: "Left Ctrl → ⌘, Right Ctrl → ⌃",
    compact: "L-Ctrl → ⌘ / R-Ctrl → ⌃",
    detail: "Terminal-friendly: Left Ctrl = Cmd, Right Ctrl / Win = Control, Alt = Option",
    activeLabel: "L-Ctrl → ⌘ · R-Ctrl → ⌃",
  },
  win_alt_to_cmd: {
    label: "Alt → ⌘",
    compact: "Alt → ⌘",
    detail: "Alt = Cmd, Win = Option, Ctrl = Control",
    activeLabel: "Alt → ⌘ · Win → ⌥",
  },
  passthrough: {
    label: "Mac 1:1 Passthrough",
    compact: "Mac 1:1",
    detail: "Use the physical modifier keys unchanged",
    activeLabel: "Mac 1:1 Passthrough",
  },
};
