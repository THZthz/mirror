export const MODIFIER_MAP_SETTINGS = [
  "auto",
  "win_ctrl_to_cmd",
  "win_left_ctrl_to_cmd",
  "win_alt_to_cmd",
  "passthrough",
] as const;
export type ModifierMapSetting = (typeof MODIFIER_MAP_SETTINGS)[number];
export type EffectiveModifierMode = Exclude<ModifierMapSetting, "auto">;

interface NavigatorUAData {
  platform?: string;
}

export function detectDefaultModifierMode(platformHint?: string): EffectiveModifierMode {
  let platform = platformHint;
  if (!platform && typeof navigator !== "undefined") {
    const uaData = (navigator as Navigator & { userAgentData?: NavigatorUAData }).userAgentData;
    platform = uaData?.platform || navigator.platform || navigator.userAgent || "";
  }
  const normalized = (platform ?? "").toLowerCase();
  if (normalized.includes("mac")) {
    return "passthrough";
  }
  return "win_ctrl_to_cmd";
}

export function resolveModifierMode(
  setting: ModifierMapSetting,
  platformHint?: string,
): EffectiveModifierMode {
  if (setting === "auto") {
    return detectDefaultModifierMode(platformHint);
  }
  return setting;
}

function normalizeMetaCode(code: string): string {
  if (code === "OSLeft") return "MetaLeft";
  if (code === "OSRight") return "MetaRight";
  return code;
}

/**
 * Remaps browser `KeyboardEvent.code` modifier keys for Windows/Linux clients controlling macOS.
 *
 * - `win_ctrl_to_cmd`: Ctrl -> Cmd (Meta), Win/Super (Meta) -> Control, Alt -> Option
 * - `win_left_ctrl_to_cmd`: Only left Ctrl becomes Cmd, preserving right Ctrl for the terminal
 * - `win_alt_to_cmd`: Alt -> Cmd (Meta), Win/Super (Meta) -> Option (Alt), Ctrl -> Control
 * - `passthrough`: 1:1 macOS mapping
 */
export function remapKeyboardCode(rawCode: string, mode: EffectiveModifierMode): string {
  const code = normalizeMetaCode(rawCode);
  if (mode === "passthrough") {
    return code;
  }
  if (mode === "win_ctrl_to_cmd" || mode === "win_left_ctrl_to_cmd") {
    switch (code) {
      case "ControlLeft":
        return "MetaLeft";
      case "ControlRight":
        return mode === "win_left_ctrl_to_cmd" ? "ControlRight" : "MetaRight";
      case "MetaLeft":
        return "ControlLeft";
      case "MetaRight":
        return "ControlRight";
      default:
        return code;
    }
  }
  // win_alt_to_cmd
  switch (code) {
    case "AltLeft":
      return "MetaLeft";
    case "AltRight":
      return "MetaRight";
    case "MetaLeft":
      return "AltLeft";
    case "MetaRight":
      return "AltRight";
    default:
      return code;
  }
}

export function isRemoteCommandCode(remappedCode: string): boolean {
  const code = normalizeMetaCode(remappedCode);
  return code === "MetaLeft" || code === "MetaRight";
}
