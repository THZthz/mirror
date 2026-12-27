export type ScalingMode = "auto" | "catmull-rom" | "lanczos2" | "bilinear";

export type ActiveFilterMode =
  | "passthrough"
  | "catmull-rom"
  | "lanczos2"
  | "bilinear"
  | "canvas2d";

export type RendererBackend = "webgpu" | "canvas2d";

export interface FrameColorSpaceInfo {
  primaries: string | null;
  transfer: string | null;
  matrix: string | null;
  fullRange: boolean | null;
}

export interface RenderDiagnostics {
  backend: RendererBackend;
  mode: "webgpu-direct" | "webgpu-cas" | "canvas2d";
  canvasFormat: string;
  sourceSize: { width: number; height: number };
  outputPhysicalSize: { width: number; height: number };
  frameColorSpace: FrameColorSpaceInfo | null;
  activeFilter: ActiveFilterMode;
}

export interface RendererOptions {
  scalingMode: ScalingMode;
  casSharpness: number;
}

export const DEFAULT_RENDERER_OPTIONS: RendererOptions = {
  scalingMode: "auto",
  casSharpness: 0.25,
};

export interface VideoRenderer {
  readonly backend: RendererBackend;
  readonly pendingSubmissions: number;
  init(): Promise<void>;
  /** True only when the current frame has been submitted for presentation. */
  render(frame: VideoFrame): boolean;
  rerenderLastFrame(): boolean;
  setOptions(opts: Partial<RendererOptions>): void;
  resize(physicalW: number, physicalH: number): void;
  getDiagnostics(): RenderDiagnostics;
  dispose(): void;
}

export function extractFrameColorSpace(frame: VideoFrame): FrameColorSpaceInfo | null {
  const cs = frame.colorSpace;
  if (!cs) {
    return null;
  }
  return {
    primaries: cs.primaries ?? null,
    transfer: cs.transfer ?? null,
    matrix: cs.matrix ?? null,
    fullRange: typeof cs.fullRange === "boolean" ? cs.fullRange : null,
  };
}

export function renderDiagnosticsEqual(
  a: RenderDiagnostics | null,
  b: RenderDiagnostics,
): boolean {
  if (!a) return false;
  if (
    a.backend !== b.backend ||
    a.mode !== b.mode ||
    a.canvasFormat !== b.canvasFormat ||
    a.activeFilter !== b.activeFilter ||
    a.sourceSize.width !== b.sourceSize.width ||
    a.sourceSize.height !== b.sourceSize.height ||
    a.outputPhysicalSize.width !== b.outputPhysicalSize.width ||
    a.outputPhysicalSize.height !== b.outputPhysicalSize.height
  ) {
    return false;
  }
  const acs = a.frameColorSpace;
  const bcs = b.frameColorSpace;
  if (acs === bcs) return true;
  if (!acs || !bcs) return false;
  return (
    acs.primaries === bcs.primaries &&
    acs.transfer === bcs.transfer &&
    acs.matrix === bcs.matrix &&
    acs.fullRange === bcs.fullRange
  );
}
