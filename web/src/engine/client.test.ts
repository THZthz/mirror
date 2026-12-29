import { afterEach, describe, expect, it, vi } from "vitest";
import { MirrorClient, RECONNECT_BACKOFF_MS, shouldAutoReconnect, type MirrorClientOptions } from "./client";
import { chunkMessage, ChunkReassembler } from "./transport/chunk";
import { MirrorVideoDecoder, selectHevcProbeCodecs } from "./decoder";
import { selectActiveFilter, WebGpuVideoRenderer } from "./renderer";
import {
  CAP_FLAG_HEVC_420,
  CAP_FLAG_HEVC_422,
  encodeAttachVideoChannel,
  encodeVideoChannelOffer,
  encodeHeartbeatPing,
  encodeClipboardImageReady,
  encodeClipboardText,
  encodeHeartbeatPong,
  encodeInputEvent,
  encodeSetCursorMode,
  MessageType,
  STREAM_INFO_HEADER_LEN,
  VIDEO_FRAME_HEADER_LEN,
} from "./protocol";

function createTestCanvas(): HTMLCanvasElement {
  return Object.assign(new EventTarget(), {
    focus: vi.fn(),
    setPointerCapture: vi.fn(),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
    getContext: () => null,
  }) as unknown as HTMLCanvasElement;
}

function createTestClient({ canvas = createTestCanvas(), ...options }: Partial<MirrorClientOptions> = {}) {
  return new MirrorClient({
    canvas,
    isInputPaused: () => false,
    ...options,
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function clipboardSession(
  clipboard: Partial<Clipboard>,
  { focused = true, ...options }: Partial<MirrorClientOptions> & { focused?: boolean } = {},
) {
  const win = Object.assign(new EventTarget(), {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  });
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", Object.assign(new EventTarget(), { hasFocus: () => focused }));
  vi.stubGlobal("navigator", { clipboard });
  const packets: ArrayBuffer[] = [];
  const send = vi.fn((packet: ArrayBuffer) => { packets.push(packet); });
  const socket = { readyState: 1 };
  let currentSocket: WebSocket;
  vi.stubGlobal("WebSocket", class {
    static OPEN = 1;
    constructor() { currentSocket = this as unknown as WebSocket; }
    get readyState() { return socket.readyState; }
    send = send;
    close() {}
  });
  const client = createTestClient({
    wsUrl: "wss://localhost/ws",
    getModifierMode: () => "win_ctrl_to_cmd",
    ...options,
  });
  client.connect();
  const announce = (text: string) => client["handleBinaryMessage"](encodeClipboardText(text));
  const announceImage = () => client["handleBinaryMessage"](encodeClipboardImageReady(5n, 123));
  const paste = () => client["prepareForPaste"]();
  return { client, win, send, socket, packets, announce, announceImage, paste, getSocket: () => currentSocket };
}

function clipboardItem(type: string, contents: string): ClipboardItem {
  return {
    types: [type],
    presentationStyle: "unspecified",
    getType: async () => new Blob([contents], { type }),
  };
}

describe("MirrorClient canvas input and cursor transport", () => {
  function openSession({ canvas = createTestCanvas(), ...options }: Partial<MirrorClientOptions> = {}) {
    vi.useFakeTimers();
    vi.spyOn(console, "info").mockImplementation(() => {});
    const session = clipboardSession({}, { canvas, ...options });
    Object.assign(session.win, { setInterval: globalThis.setInterval });
    const open = () => {
      const ws = session.getSocket();
      ws.onopen?.(new Event("open"));
      return ws;
    };
    const ws = open();
    return { ...session, canvas, ws, open };
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("focuses the canvas on connect and returns focus there after local controls close", () => {
    let paused = false;
    const { client, canvas } = openSession({ isInputPaused: () => paused });
    expect(canvas.focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    paused = true;
    client.focusInput();
    expect(canvas.focus).toHaveBeenCalledOnce();
    paused = false;
    client.focusInput();
    expect(canvas.focus).toHaveBeenCalledTimes(2);
    client.disconnect();
  });

  it("defaults to local and sends the latest cursor mode on reconnect", () => {
    const { client, packets, open } = openSession();
    expect(packets).toEqual([encodeSetCursorMode("local")]);
    client.setCursorMode("embedded");
    client.connect();
    const beforeOpen = packets.length;
    open();
    expect(packets.slice(beforeOpen)).toEqual([encodeSetCursorMode("embedded")]);
    client.disconnect();
  });

  it("negotiates a saved embedded preference and sends each mode change once", () => {
    const { client, packets } = openSession({ initialCursorMode: "embedded" });
    client.setCursorMode("local");
    client.setCursorMode("local");
    client.setCursorMode("embedded");
    expect(packets).toEqual([
      encodeSetCursorMode("embedded"),
      encodeSetCursorMode("local"),
      encodeSetCursorMode("embedded"),
    ]);
    client.disconnect();
  });

  it("falls back to Canvas2D when WebGPU initialization fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(WebGpuVideoRenderer, "isSupported").mockReturnValue(true);
    vi.spyOn(WebGpuVideoRenderer.prototype, "init").mockRejectedValue(new Error("no adapter"));
    const { client } = openSession();
    await client["rendererInitPromise"];
    expect(client.getRenderDiagnostics().backend).toBe("canvas2d");
    client.disconnect();
  });

  it("uses the socket's buffered byte count for moves and clears delayed input on disconnect", () => {
    const { client, canvas, packets, ws } = openSession();
    const move = () => canvas.dispatchEvent(Object.assign(new Event("pointermove"), { clientX: 25, clientY: 50 }));
    Object.assign(ws, { bufferedAmount: 65537 });
    move();
    vi.advanceTimersByTime(32);
    expect(packets).toHaveLength(1);
    Object.assign(ws, { bufferedAmount: 65536 });
    vi.advanceTimersByTime(16);
    expect(packets[1]).toEqual(encodeInputEvent({ type: "mouse_move", x: 0.25, y: 0.5 }));
    move();
    client.disconnect();
    expect(vi.getTimerCount()).toBe(0);
    expect(packets).toHaveLength(3);
    expect(packets[2]).toEqual(encodeInputEvent({ type: "release_all_modifiers" }));
  });
});

function controlledDecoder() {
  const configs: VideoDecoderConfig[] = [];
  const submitted: number[] = [];
  const reset = vi.fn();
  const close = vi.fn();
  let output!: VideoFrameOutputCallback;
  let queued = 0;
  vi.stubGlobal("EncodedVideoChunk", class {
    constructor(init: EncodedVideoChunkInit) { Object.assign(this, init); }
  });
  vi.stubGlobal("VideoDecoder", class {
    state = "unconfigured";
    static async isConfigSupported() { return { supported: true }; }
    constructor(init: VideoDecoderInit) { output = init.output; }
    get decodeQueueSize() { return queued; }
    configure(config: VideoDecoderConfig) {
      configs.push(config);
      this.state = "configured";
    }
    decode(chunk: EncodedVideoChunk) {
      if (this.state !== "configured") throw new Error("decoder is unconfigured");
      submitted.push(chunk.timestamp);
      queued++;
    }
    reset() {
      reset();
      queued = 0;
      this.state = "unconfigured";
    }
    close() {
      close();
      queued = 0;
      this.state = "closed";
    }
  });
  const present = (timestamp: number) => {
    queued--;
    const release = vi.fn();
    output({ timestamp, displayWidth: 1280, displayHeight: 720, close: release } as unknown as VideoFrame);
    expect(release).toHaveBeenCalledOnce();
  };
  return { configs, submitted, reset, close, present, setQueue: (size: number) => { queued = size; }, size: () => queued };
}

function acknowledgements(packets: ArrayBuffer[]) {
  return packets.map((packet) => new DataView(packet))
    .filter((view) => view.getUint8(1) === MessageType.DecodeAck)
    .map((view) => [view.getUint32(4), view.getUint8(2), view.getBigUint64(8)]);
}

describe("MirrorClient pipeline telemetry", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("retires discarded Direct deltas during the entire keyframe wait", () => {
    const { client, packets } = clipboardSession({});
    const decoder = controlledDecoder();
    vi.spyOn(client["renderer"], "render").mockReturnValue(true);
    client.setConnectionProfile("direct");
    client["handleBinaryMessage"](makeStreamInfoBuffer());
    for (let seq = 1; seq <= 4; seq++) {
      client["handleBinaryMessage"](makeVideoFramePacket(seq, BigInt(seq), seq === 1));
      decoder.present(seq);
    }
    decoder.setQueue(3);
    for (let seq = 5; seq <= 8; seq++) {
      client["handleBinaryMessage"](makeVideoFramePacket(seq, BigInt(seq)));
      decoder.setQueue(0);
    }
    expect(acknowledgements(packets)).toEqual([
      [1, 0, 1n], [2, 0, 2n], [3, 0, 3n], [4, 0, 4n],
      [5, 1, 5n], [6, 1, 6n], [7, 1, 7n], [8, 1, 8n],
    ]);
    expect(packets.filter((packet) => new DataView(packet).getUint8(1) === MessageType.KeyFrameRequest)).toHaveLength(1);
    expect(client["pendingAckSeqs"].size).toBe(0);
    client["handleBinaryMessage"](makeVideoFramePacket(9, 9n, true));
    decoder.present(9);
    expect(decoder.submitted).toEqual([1, 2, 3, 4, 9]);
    expect(decoder.reset).not.toHaveBeenCalled();
    client.disconnect();
  });

  it("resets saturated Direct work before accepting a recovery keyframe", () => {
    const { client, packets } = clipboardSession({});
    const decoder = controlledDecoder();
    client.setConnectionProfile("direct");
    client["handleBinaryMessage"](makeStreamInfoBuffer());
    for (let seq = 1; seq <= 5; seq++) {
      client["handleBinaryMessage"](makeVideoFramePacket(seq, BigInt(seq), seq === 1));
    }
    expect(decoder.size()).toBe(3);
    client["handleBinaryMessage"](makeVideoFramePacket(6, 6n, true));
    expect(decoder.size()).toBe(1);
    expect(decoder.reset).toHaveBeenCalledOnce();
    expect(decoder.configs).toEqual([decoder.configs[0], decoder.configs[0]]);
    expect([...client["pendingAckSeqs"].keys()]).toEqual([6]);
    expect(acknowledgements(packets).every(([, pressure]) => pressure === 1)).toBe(true);
    for (let seq = 7; seq <= 12; seq++) {
      client["handleBinaryMessage"](makeVideoFramePacket(seq, BigInt(seq), true));
      expect(decoder.size()).toBeLessThanOrEqual(3);
    }
    expect(decoder.reset).toHaveBeenCalledTimes(3);
    expect(packets.filter((packet) => new DataView(packet).getUint8(1) === MessageType.KeyFrameRequest)).toHaveLength(1);
    client.disconnect();
  });

  it("presents on the same canvas after an explicit disconnect and reconnect", () => {
    const drawImage = vi.fn();
    const canvas = Object.assign(new EventTarget(), {
      getContext: () => ({ drawImage }), focus: vi.fn(),
      style: {}, parentElement: { clientWidth: 640, clientHeight: 360 },
    });
    const { client, packets } = clipboardSession({}, { canvas: canvas as unknown as HTMLCanvasElement });
    const decoder = controlledDecoder();
    for (const timestamp of [1, 2]) {
      if (timestamp === 2) client.connect();
      client["handleBinaryMessage"](makeStreamInfoBuffer());
      client["handleBinaryMessage"](makeVideoFramePacket(1, BigInt(timestamp), true));
      decoder.present(timestamp);
      expect(drawImage).toHaveBeenCalledTimes(timestamp);
      expect(drawImage).toHaveBeenLastCalledWith(expect.objectContaining({ timestamp }), 0, 0, 640, 360);
      client.disconnect();
    }
    expect(acknowledgements(packets)).toEqual([[1, 0, 1n], [1, 0, 2n]]);
  });

  it("ignores initialization of a disposed GPU renderer during reconnect", async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    vi.spyOn(WebGpuVideoRenderer, "isSupported").mockReturnValue(true);
    vi.spyOn(WebGpuVideoRenderer.prototype, "init")
      .mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { client } = clipboardSession({});
    const decoder = controlledDecoder();
    client.disconnect();
    client.connect();
    const draw = vi.spyOn(client["renderer"], "render").mockReturnValue(true);
    client["handleBinaryMessage"](makeStreamInfoBuffer());
    first.resolve();
    await Promise.resolve();
    expect(decoder.configs).toHaveLength(0);
    expect(client["rendererReady"]).toBe(false);
    second.resolve();
    await client["rendererInitPromise"];
    expect(decoder.configs).toHaveLength(1);
    client["handleBinaryMessage"](makeVideoFramePacket(1, 1n, true));
    decoder.present(1);
    expect(draw).toHaveBeenCalledOnce();
    client.disconnect();
  });

  it("uses the latest chroma depth for keyframe gating and decoder recovery", () => {
    const { client, packets } = clipboardSession({});
    const decoder = controlledDecoder();
    const configure = (codecString: string) => client["handleBinaryMessage"](
      makeStreamInfoPacket({ codecId: 4, width: 1280, height: 720, codecString }),
    );
    const eight = "hvc1.4.10.L120.BE.8";
    const ten = "hvc1.4.10.L120.BC.8";
    configure(eight);
    client["handleBinaryMessage"](makeVideoFramePacket(1, 1n, true));
    configure(ten);
    expect(decoder.close).toHaveBeenCalledOnce();
    client["handleBinaryMessage"](makeVideoFramePacket(2, 2n));
    client["handleBinaryMessage"](makeVideoFramePacket(3, 3n, true));
    expect(decoder.submitted).toEqual([1, 3]);
    expect(acknowledgements(packets)).toEqual([[1, 1, 1n], [2, 1, 2n]]);
    client["decoder"].reconfigure();
    configure(eight);
    expect(decoder.configs.map((config) => config.codec)).toEqual([eight, ten, ten, eight]);
    client.disconnect();
  });

  it.each(["unavailable", "draw failure", "exception"])("reports %s as skipped and requests a still refresh", (failure) => {
    vi.useFakeTimers();
    let available = failure !== "unavailable";
    const drawImage = vi.fn(() => { if (failure === "draw failure") throw new Error("lost"); });
    const canvas = Object.assign(new EventTarget(), { getContext: () => available ? { drawImage } : null });
    const { client, packets } = clipboardSession({}, { canvas: canvas as unknown as HTMLCanvasElement });
    const decoder = controlledDecoder();
    client["handleBinaryMessage"](makeStreamInfoBuffer());
    if (failure === "exception") {
      vi.spyOn(client["renderer"], "render").mockImplementationOnce(() => { throw new Error("failed"); });
    }
    client["handleBinaryMessage"](makeVideoFramePacket(1, 1n, true));
    decoder.present(1);
    expect(client["framesInWindow"]).toBe(0);
    expect(client["pipeline"].skippedPresentations).toBe(1);
    expect(acknowledgements(packets)).toEqual([[1, 1, 1n]]);
    available = true;
    drawImage.mockImplementation(() => {});
    vi.advanceTimersByTime(200);
    expect(new DataView(packets.at(-1)!).getUint8(1)).toBe(MessageType.KeyFrameRequest);
    client["handleBinaryMessage"](makeVideoFramePacket(2, 2n, true));
    decoder.present(2);
    expect(client["framesInWindow"]).toBe(1);
    expect(acknowledgements(packets).at(-1)).toEqual([2, 0, 2n]);
    client.disconnect();
  });

  it("sends stream controls, samples monotonic RTT every two seconds and reports server timings", () => {
    vi.useFakeTimers();
    const onStats = vi.fn();
    const onPipelineMetrics = vi.fn();
    const { client, packets, win } = clipboardSession({}, { onStats, onPipelineMetrics });
    Object.assign(win, { setInterval: globalThis.setInterval });
    const clock = vi.spyOn(performance, "now").mockReturnValue(2000.125);
    client["startTimers"]();
    client.setConnectionProfile("direct");
    client.setTargetFps(120);
    expect(packets.map((p) => [...new Uint8Array(p)])).toEqual([[1, 0x11, 3, 0], [1, 0x12, 0, 120]]);
    vi.advanceTimersByTime(1999);
    expect(packets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    const ping = new DataView(packets[2]);
    expect(ping.getUint8(1)).toBe(MessageType.HeartbeatPing);
    expect(ping.getBigUint64(4)).toBe(2000125n);
    clock.mockReturnValue(2000.562);
    client["handleBinaryMessage"](encodeHeartbeatPong(ping.getBigUint64(4)));
    client["handleBinaryMessage"](new Uint8Array([
      1, 0x13, 3, 0, 0, 120, 0, 0, 0, 1, 251, 208, 0, 3, 52, 80,
      0, 0, 4, 226, 0, 0, 0, 75, 108, 49, 48, 114,
    ]).buffer);
    const metrics = {
      connectionProfile: "direct", targetFps: 120, capturePixelFormat: "l10r",
      activeBitrateKbps: 130000, activeMaxBitrateKbps: 210000, encodeMs: 1.25, queueMs: 0.075,
    };
    expect(onPipelineMetrics).toHaveBeenCalledWith(expect.objectContaining(metrics));
    vi.advanceTimersByTime(500);
    expect(onStats).toHaveBeenLastCalledWith(expect.objectContaining({ ...metrics, rttMs: 0.437 }));
    client.disconnect();
  });

  it("acknowledges skipped GPU presentations without losing decoder references or leaking frames", () => {
    vi.useFakeTimers();
    const { client, packets } = clipboardSession({});
    let output!: VideoFrameOutputCallback;
    const decode = vi.fn();
    vi.stubGlobal("EncodedVideoChunk", class {
      constructor(init: EncodedVideoChunkInit) { Object.assign(this, init); }
    });
    vi.stubGlobal("VideoDecoder", class {
      state = "configured";
      decodeQueueSize = 0;
      constructor(init: VideoDecoderInit) { output = init.output; }
      configure() {}
      decode = decode;
      close() {}
    });
    client["decoder"].configure({ codec: "avc1.640033" });
    const render = vi.spyOn(client["renderer"], "render").mockReturnValue(true);
    const close = vi.fn();
    for (let seq = 1; seq <= 3; seq++) {
      Object.assign(client["renderer"], { pendingSubmissions: seq === 3 ? 1 : 2 });
      client["handleBinaryMessage"](makeVideoFramePacket(seq, BigInt(seq), seq === 1));
      output({ timestamp: seq, displayWidth: 320, displayHeight: 180, close } as unknown as VideoFrame);
      expect(close).toHaveBeenCalledTimes(seq);
    }
    expect(decode).toHaveBeenCalledTimes(3);
    expect(render).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ timestamp: 3 }));
    expect(client["pipeline"].skippedPresentations).toBe(2);
    expect(client["pendingAckSeqs"].size).toBe(0);
    expect(packets.map((p) => [...new Uint8Array(p).slice(1, 3)])).toEqual([
      [MessageType.DecodeAck, 1], [MessageType.DecodeAck, 1], [MessageType.DecodeAck, 0],
    ]);
    vi.advanceTimersByTime(200);
    expect(packets).toHaveLength(3);
    Object.assign(client["renderer"], { pendingSubmissions: 2 });
    client["handleBinaryMessage"](makeVideoFramePacket(4, 4n));
    output({ timestamp: 4, displayWidth: 320, displayHeight: 180, close } as unknown as VideoFrame);
    vi.advanceTimersByTime(200);
    expect(new DataView(packets.at(-1)!).getUint8(1)).toBe(MessageType.KeyFrameRequest);
    expect(close).toHaveBeenCalledTimes(4);
    client.disconnect();
  });

  it.each([
    ["tunnel", 12], ["wifi-lan", 6], ["wired-lan", 4], ["direct", 3],
  ] as const)("enters decoder recovery once at the %s queue threshold", (profile, limit) => {
    const { client } = clipboardSession({});
    let size = 0;
    const decode = vi.fn();
    vi.stubGlobal("VideoDecoder", class {
      state = "configured";
      get decodeQueueSize() { return size; }
      reset() { size = 0; }
      configure() {}
      decode = decode;
      close() {}
    });
    const decoder = client["decoder"];
    decoder.configure({ codec: "avc1.640033" });
    client.setConnectionProfile(profile);
    const key = { type: "key" } as EncodedVideoChunk;
    const delta = { type: "delta" } as EncodedVideoChunk;
    expect(decoder.decode(key)).toBe("decoded");
    size = limit - 1;
    expect(decoder.decode(delta)).toBe("decoded");
    size = limit;
    expect(decoder.decode(delta)).toBe("dropped_backpressure");
    expect(decoder.decode(delta)).toBe("waiting_for_keyframe");
    expect(decoder.decode(key)).toBe("decoded");
    expect(decode).toHaveBeenCalledTimes(3);
    client.disconnect();
  });

  it("measures decode until WebCodecs output and render only during submission", () => {
    const { client, packets } = clipboardSession({});
    const clock = vi.spyOn(performance, "now").mockReturnValue(100);
    vi.stubGlobal("EncodedVideoChunk", class {
      constructor(init: EncodedVideoChunkInit) { Object.assign(this, init); }
    });
    let output!: VideoFrameOutputCallback;
    vi.stubGlobal("VideoDecoder", class {
      state = "configured";
      decodeQueueSize = 0;
      constructor(init: VideoDecoderInit) { output = init.output; }
      configure() {}
      decode() {}
      close() {}
    });
    client["decoder"].configure({ codec: "avc1.640033" });
    vi.spyOn(client["renderer"], "render").mockImplementation(() => { clock.mockReturnValue(103.75); return true; });
    client["handleBinaryMessage"](new Uint8Array([
      1, 1, 1, 0, 0, 0, 0, 42, 0, 0, 0, 0, 0, 0, 0, 99, 1,
    ]).buffer);
    clock.mockReturnValue(103.25);
    const close = vi.fn();
    output({ timestamp: 99, displayWidth: 320, displayHeight: 180, close } as unknown as VideoFrame);
    expect(close).toHaveBeenCalledTimes(1);
    expect(client["pipeline"]).toMatchObject({ decodeMs: 3.25, renderMs: 0.5 });
    expect(new DataView(packets[0]).getUint32(4)).toBe(42);
    expect(client["pendingAckSeqs"].size).toBe(0);
    client.disconnect();
  });
});

describe("MirrorClient remote shortcuts", () => {
  const down = (code: string) => encodeInputEvent({ type: "key", code, pressed: true });
  const up = (code: string) => encodeInputEvent({ type: "key", code, pressed: false });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("sends canonical Mac codes synchronously and releases modifiers in reverse order", () => {
    const { client, packets } = clipboardSession({});
    const modifiers = Object.freeze(["MetaLeft", "ShiftLeft"]);
    client.sendRemoteShortcut(modifiers, "Tab");
    client.sendRemoteShortcut(["ControlLeft"], "ArrowLeft");
    client.sendRemoteShortcut([], "Escape");
    expect(packets).toEqual([
      down("MetaLeft"), down("ShiftLeft"), down("Tab"), up("Tab"), up("ShiftLeft"), up("MetaLeft"),
      down("ControlLeft"), down("ArrowLeft"), up("ArrowLeft"), up("ControlLeft"),
      down("Escape"), up("Escape"),
    ]);
  });

  it("keeps HUD Spotlight and Input source distinct under Ctrl to Command remapping", () => {
    const { client, packets } = clipboardSession({}, { getModifierMode: () => "win_ctrl_to_cmd" });
    client.sendRemoteShortcut(["MetaLeft"], "Space");
    client.sendRemoteShortcut(["ControlLeft"], "Space");
    expect(packets).toEqual([
      down("MetaLeft"), down("Space"), up("Space"), up("MetaLeft"),
      down("ControlLeft"), down("Space"), up("Space"), up("ControlLeft"),
    ]);
    client.disconnect();
  });

  it("orders a HUD paste with clipboard transfer and typing after dismissal", async () => {
    const read = deferred<string>();
    const { client, win, packets } = clipboardSession({ readText: () => read.promise });
    client["inputCapture"].attach();
    client.sendRemoteShortcut(["MetaLeft"], "KeyV");
    win.dispatchEvent(Object.assign(new Event("keydown"), { code: "KeyJ" }));
    expect(packets).toEqual([down("MetaLeft")]);
    read.resolve("example");
    await vi.waitFor(() => expect(packets).toEqual([
      down("MetaLeft"), encodeClipboardText("example"), down("KeyV"), up("KeyV"), up("MetaLeft"), down("KeyJ"),
    ]));
    client.disconnect();
  });

  it("resets held input before a shortcut and ignores the late physical release", () => {
    vi.useFakeTimers();
    const { client, win, packets } = clipboardSession({});
    client["inputCapture"].attach();
    win.dispatchEvent(Object.assign(new Event("keydown"), { code: "ControlLeft", ctrlKey: true }));
    vi.advanceTimersByTime(100);
    client.sendRemoteShortcut(["ControlLeft"], "KeyC");
    win.dispatchEvent(Object.assign(new Event("keyup"), { code: "ControlLeft", ctrlKey: false }));
    expect(packets).toEqual([
      down("MetaLeft"), encodeInputEvent({ type: "release_all_modifiers" }),
      down("ControlLeft"), down("KeyC"), up("KeyC"), up("ControlLeft"),
    ]);
    client.disconnect();
  });

  it("does nothing without an open socket", () => {
    const { client, socket, packets } = clipboardSession({});
    for (const state of [0, 2, 3]) {
      socket.readyState = state;
      client.sendRemoteShortcut(["MetaLeft"], "KeyW");
    }
    client.disconnect();
    client.sendRemoteShortcut([], "Escape");
    expect(packets).toEqual([]);
  });
});

describe("MirrorClient clipboard ownership", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(["denied", "unfocused", "unsupported"])("protects the Mac copy after a %s browser write", async (reason) => {
    let local = "old browser";
    const writeText = vi.fn().mockRejectedValue(new Error("permission denied"));
    const { client, packets, announce, paste } = clipboardSession({
      readText: async () => local,
      writeText: reason === "unsupported" ? undefined : writeText,
    }, { focused: reason !== "unfocused" });
    expect(await client.syncClipboardFromBrowser()).toBe(true);
    announce("fresh Mac copy");
    await Promise.resolve();
    expect(writeText.mock.calls).toEqual(reason === "denied" ? [["fresh Mac copy"]] : []);
    expect(client["remoteAuthoritative"]).toBe(true);
    expect(client["lastConfirmedBrowserText"]).toBe("old browser");
    expect(await paste()).toBe(true);
    expect(await client.syncClipboardFromBrowser()).toBe(false);
    expect(packets).toEqual([encodeClipboardText("old browser")]);
    local = "new browser";
    expect(await paste()).toBe(true);
    expect(client["remoteAuthoritative"]).toBe(false);
    expect(await client.syncClipboardFromBrowser()).toBe(false);
    expect(packets).toEqual([encodeClipboardText("old browser"), encodeClipboardText("new browser")]);
  });

  it("confirms a browser write only on resolution and never echoes the successful write", async () => {
    const write = deferred<void>();
    let local = "old";
    const { client, packets, announce, paste } = clipboardSession({
      read: async () => [clipboardItem("text/plain", local)],
      writeText: () => write.promise,
    });
    await client.syncClipboardFromBrowser();
    announce("Mac");
    expect(client["lastConfirmedBrowserText"]).toBe("old");
    expect(client["remoteAuthoritative"]).toBe(true);
    expect(await paste()).toBe(true);
    local = "Mac";
    write.resolve();
    await write.promise;
    expect(client["lastConfirmedBrowserText"]).toBe("Mac");
    expect(client["lastSyncedToHostText"]).toBeNull();
    expect(client["remoteAuthoritative"]).toBe(false);
    expect(await client.syncClipboardFromBrowser()).toBe(false);
    local = "old";
    expect(await client.syncClipboardFromBrowser()).toBe(true);
    expect(packets).toEqual([encodeClipboardText("old"), encodeClipboardText("old")]);
  });

  it("treats an unknown browser value as a baseline until a local change is observed", async () => {
    let local = "pre-existing";
    const { client, announce, paste, packets } = clipboardSession({ readText: async () => local });
    announce("Mac");
    expect(await paste()).toBe(true);
    expect(client["lastConfirmedBrowserText"]).toBe(local);
    expect(await paste()).toBe(true);
    expect(packets).toEqual([]);
    local = "copied here";
    expect(await paste()).toBe(true);
    expect(packets).toEqual([encodeClipboardText("copied here")]);
  });

  it.each(["denied text", "successful text", "image"])("protects newer Mac %s from a late write", async (newer) => {
    let local = "A";
    const finishB = deferred<void>();
    const writeText = vi.fn(async (text: string) => {
      if (text === "B") await finishB.promise;
      if (text === "C" && newer === "denied text") throw new Error("denied");
      local = text;
    });
    const { client, announce, announceImage, paste, packets } = clipboardSession({
      readText: async () => local, writeText,
    });
    expect(await client.syncClipboardFromBrowser()).toBe(true);
    announce("B");
    if (newer === "image") announceImage();
    else announce("C");
    await Promise.resolve();
    expect(local).toBe(newer === "successful text" ? "C" : "A");

    finishB.resolve();
    await writeText.mock.results[0].value;
    expect(local).toBe("B");
    expect(client["remoteAuthoritative"]).toBe(true);
    expect(await paste()).toBe(true);
    expect(await client.syncClipboardFromBrowser()).toBe(false);
    expect(packets).toEqual([encodeClipboardText("A")]);

    local = "D";
    expect(await paste()).toBe(true);
    expect(packets).toEqual([encodeClipboardText("A"), encodeClipboardText("D")]);
  });

  it("accepts a successful HUD retry after a permission failure and a late write", async () => {
    const older = deferred<void>();
    const writeText = vi.fn()
      .mockReturnValueOnce(older.promise)
      .mockRejectedValueOnce(new Error("denied"))
      .mockResolvedValueOnce(undefined);
    const { client, announce, paste, packets } = clipboardSession({
      readText: async () => "second", writeText,
    });
    announce("first");
    announce("second");
    await Promise.resolve();
    older.resolve();
    await older.promise;
    expect(client["lastConfirmedBrowserText"]).toBe("first");
    expect(client["remoteAuthoritative"]).toBe(true);
    expect(await client.copyRemoteClipboardText("second")).toBe(true);
    expect(client["lastConfirmedBrowserText"]).toBe("second");
    expect(client["remoteAuthoritative"]).toBe(false);
    expect(await paste()).toBe(true);
    expect(writeText.mock.calls).toEqual([["first"], ["second"], ["second"]]);
    expect(packets).toEqual([]);
  });

  it("sends unchanged browser text on explicit request after a denied Mac write", async () => {
    const { client, announce, paste, packets, socket } = clipboardSession({
      readText: async () => "A",
      writeText: vi.fn().mockRejectedValue(new Error("denied")),
    });
    expect(await client.syncClipboardFromBrowser()).toBe(true);
    announce("B");
    await Promise.resolve();
    expect(await paste()).toBe(true);
    expect(packets).toEqual([encodeClipboardText("A")]);
    expect(client["remoteAuthoritative"]).toBe(true);

    socket.readyState = 3;
    expect(await client.syncClipboardFromBrowser({ force: true })).toBe(false);
    expect(client["remoteAuthoritative"]).toBe(true);
    socket.readyState = 1;
    expect(await client.syncClipboardFromBrowser({ force: true })).toBe(true);
    expect(client["remoteAuthoritative"]).toBe(false);
    expect(await client.syncClipboardFromBrowser()).toBe(false);
    expect(packets).toEqual([encodeClipboardText("A"), encodeClipboardText("A")]);
  });

  it.each(["text/plain", "image/png"])("honors explicit sends of %s even for a known clipboard value", async (type) => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);
    const { client, packets, announceImage } = clipboardSession({
      read: async () => [clipboardItem(type, "A")],
    });
    expect(await client.syncClipboardFromBrowser()).toBe(true);
    announceImage();
    expect(await client.syncClipboardFromBrowser()).toBe(false);
    expect(await client.syncClipboardFromBrowser({ force: true })).toBe(true);
    expect(await client.syncClipboardFromBrowser({ force: true })).toBe(true);
    expect(await client.syncClipboardFromBrowser()).toBe(false);
    if (type === "image/png") expect(fetchMock).toHaveBeenCalledTimes(3);
    else expect(packets).toEqual(Array(3).fill(encodeClipboardText("A")));
  });

  it("preserves fresh host images across unchanged browser text and image reads", async () => {
    let item = clipboardItem("text/plain", "old");
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);
    const { client, announceImage, packets, paste } = clipboardSession({ read: async () => [item] });
    await client.syncClipboardFromBrowser();
    announceImage();
    expect(await paste()).toBe(true);
    expect(client["remoteAuthoritative"]).toBe(true);
    item = clipboardItem("image/png", "png1");
    expect(await client.syncClipboardFromBrowser()).toBe(true);
    expect(client["remoteAuthoritative"]).toBe(false);
    announceImage();
    expect(await paste()).toBe(true);
    expect(client["remoteAuthoritative"]).toBe(true);
    item = clipboardItem("image/png", "png2");
    expect(await paste()).toBe(true);
    expect(await client.syncClipboardFromBrowser()).toBe(false);
    expect(fetchMock.mock.calls.map(([, init]) => new TextDecoder().decode(init.body))).toEqual(["png1", "png2"]);
    expect(packets).toEqual([encodeClipboardText("old")]);
  });

  it("only confirms a remote image after the browser finishes writing it", async () => {
    const bytes = new TextEncoder().encode("png");
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, arrayBuffer: async () => bytes.buffer })));
    vi.stubGlobal("ClipboardItem", class {
      constructor(readonly data: Record<string, Promise<Blob>>) {}
    });
    const write = vi.fn()
      .mockRejectedValueOnce(new Error("denied"))
      .mockResolvedValueOnce(undefined);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { client, announceImage } = clipboardSession({ write, readText: async () => "old" });
    await client.syncClipboardFromBrowser();
    announceImage();
    expect(await client.copyRemoteClipboardImage("5")).toBe(false);
    expect(client["lastConfirmedBrowserText"]).toBe("old");
    expect(client["remoteAuthoritative"]).toBe(true);
    expect(await client.copyRemoteClipboardImage("5")).toBe(true);
    expect(client["lastConfirmedBrowserText"]).toBeNull();
    expect(client["remoteAuthoritative"]).toBe(false);
    expect(await client.uploadClipboardImage(bytes)).toBe(false);
  });

  it("enforces a 1 MiB UTF-8 payload including the exact multibyte boundary", async () => {
    const exact = "🪞".repeat(1024 * 1024 / 4);
    const { client, packets, paste } = clipboardSession({ readText: async () => exact + "!" });
    expect(client.sendClipboardText("")).toBe(false);
    expect(client.sendClipboardText("X".repeat(1024 * 1024 + 1))).toBe(false);
    expect(await paste()).toBe(false);
    expect(await client.syncClipboardFromBrowser({ force: true })).toBe(false);
    expect(client["lastSyncedToHostText"]).toBeNull();
    expect(packets).toEqual([]);
    expect(client.sendClipboardText(exact)).toBe(true);
    expect(client["lastSyncedToHostText"]).toBe(exact);
    expect(packets.map((packet) => packet.byteLength)).toEqual([1024 * 1024 + 4]);
  });

  it("retries the same browser value after a closed socket or a throwing send", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { client, packets, socket, send } = clipboardSession({ readText: async () => "retry" });
    socket.readyState = 3;
    expect(await client.syncClipboardFromBrowser()).toBe(false);
    expect(send).not.toHaveBeenCalled();
    socket.readyState = 1;
    send.mockImplementationOnce(() => { throw new Error("send failed"); });
    expect(await client.syncClipboardFromBrowser()).toBe(false);
    expect(client["lastSyncedToHostText"]).toBeNull();
    expect(client["lastConfirmedBrowserText"]).toBe("retry");
    expect(await client.syncClipboardFromBrowser()).toBe(true);
    expect(await client.syncClipboardFromBrowser()).toBe(false);
    expect(packets).toEqual([encodeClipboardText("retry")]);
    expect(client["lastSyncedToHostText"]).toBe("retry");
  });

  it.each(["connect", "disconnect"])("resets ownership, deduplication and unfinished writes on %s", async (action) => {
    const write = deferred<void>();
    const { client, announce, packets } = clipboardSession({
      readText: async () => "same local", writeText: () => write.promise,
    });
    expect(await client.syncClipboardFromBrowser()).toBe(true);
    announce("previous session");
    if (action === "connect") client.connect();
    else client.disconnect();
    write.resolve();
    await write.promise;
    expect(client["remoteAuthoritative"]).toBe(false);
    expect(client["lastConfirmedBrowserText"]).toBeNull();
    expect(client["lastSyncedToHostText"]).toBeNull();
    if (action === "disconnect") client.connect();
    expect(await client.syncClipboardFromBrowser()).toBe(true);
    expect(packets).toEqual([encodeClipboardText("same local"), encodeClipboardText("same local")]);
    client.disconnect();
  });
});

describe("MirrorClient clipboard operations", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("never reads the clipboard or sends Command for Right Ctrl+V across a menu pause", () => {
    let paused = false;
    const read = vi.fn(async () => []);
    const readText = vi.fn(async () => "private");
    const { client, win, packets } = clipboardSession({ read, readText }, {
      getModifierMode: () => "win_left_ctrl_to_cmd",
      isInputPaused: () => paused,
    });
    client["inputCapture"].attach();
    const key = (type: string, code: string, ctrlKey = true) =>
      win.dispatchEvent(Object.assign(new Event(type), { code, key: code, ctrlKey }));
    key("keydown", "ControlRight");
    paused = true;
    client.releaseAllModifiers();
    key("keydown", "Escape");
    paused = false;
    client.focusInput();
    key("keyup", "Escape");
    key("keydown", "KeyV");
    key("keyup", "KeyV");
    key("keyup", "ControlRight", false);
    expect(read).not.toHaveBeenCalled();
    expect(readText).not.toHaveBeenCalled();
    const packet = (code: string, pressed: boolean) => encodeInputEvent({ type: "key", code, pressed });
    expect(packets).toEqual([
      packet("ControlRight", true), encodeInputEvent({ type: "release_all_modifiers" }),
      packet("ControlRight", true), packet("KeyV", true), packet("KeyV", false), packet("ControlRight", false),
    ]);
    client.disconnect();
  });

  it.each(["ready", "timeout"])("delivers Ctrl+V then plain W with clipboard status %s", async (status) => {
    vi.useFakeTimers();
    const read = deferred<string>();
    const { client, win, packets } = clipboardSession({ readText: () => read.promise });
    client["inputCapture"].attach();
    const key = (type: string, code: string, ctrlKey: boolean) => {
      const event = Object.assign(new Event(type, { cancelable: true }), { code, key: code, ctrlKey });
      expect(win.dispatchEvent(event)).toBe(false);
    };
    key("keydown", "ControlLeft", true);
    key("keydown", "KeyV", true);
    key("keyup", "KeyV", true);
    key("keyup", "ControlLeft", false);
    key("keydown", "KeyW", false);
    key("keyup", "KeyW", false);
    const packet = (code: string, pressed: boolean) => encodeInputEvent({ type: "key", code, pressed });
    expect(packets).toEqual([packet("MetaLeft", true)]);
    const expected = [packet("MetaLeft", true)];
    if (status === "ready") {
      read.resolve("new browser copy");
      await vi.advanceTimersByTimeAsync(0);
      expected.push(encodeClipboardText("new browser copy"));
    } else {
      await vi.advanceTimersByTimeAsync(1499);
      expect(packets).toEqual(expected);
      await vi.advanceTimersByTimeAsync(1);
    }
    expected.push(
      packet("KeyV", true), packet("KeyV", false), packet("MetaLeft", false),
      packet("KeyW", true), packet("KeyW", false),
    );
    expect(packets).toEqual(expected);
    if (status === "timeout") {
      read.resolve("late browser copy");
      await vi.advanceTimersByTimeAsync(0);
      expect(packets).toEqual(expected);
    }
    client.disconnect();
  });

  it("aborts and invalidates a delayed readText at 1500 ms and allows the next sync immediately", async () => {
    vi.useFakeTimers();
    const read = deferred<string>();
    const readText = vi.fn().mockReturnValueOnce(read.promise).mockResolvedValue("current");
    const { client, packets, paste } = clipboardSession({ readText });
    const pending = paste();
    const op = client["clipboardSyncOpId"];
    const signal = client["clipboardSync"]!.signal;
    await vi.advanceTimersByTimeAsync(1499);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.aborted).toBe(true);
    expect(client["clipboardSyncOpId"]).toBeGreaterThan(op);
    expect(await pending).toBe(true);
    expect(await paste()).toBe(true);
    read.resolve("stale after timeout");
    await vi.advanceTimersByTimeAsync(0);
    expect(client["lastConfirmedBrowserText"]).toBe("current");
    expect(client["lastSyncedToHostText"]).toBe("current");
    expect(packets).toEqual([encodeClipboardText("current")]);
  });

  it("invalidates text extracted from a rich clipboard item after the deadline", async () => {
    vi.useFakeTimers();
    const contents = deferred<string>();
    const blob = new Blob(["stale"]);
    const text = vi.spyOn(blob, "text").mockReturnValue(contents.promise);
    const item = clipboardItem("text/plain", "stale");
    item.getType = async () => blob;
    const { client, paste, packets } = clipboardSession({ read: async () => [item] });
    const pending = paste();
    await vi.advanceTimersByTimeAsync(1500);
    expect(text).toHaveBeenCalledTimes(1);
    expect(await pending).toBe(true);
    contents.resolve("stale");
    await vi.advanceTimersByTimeAsync(0);
    expect(client["lastConfirmedBrowserText"]).toBeNull();
    expect(packets).toEqual([]);
  });

  it.each(["paste", "sync"])("supersedes an unfinished read with a new %s and disarms the older deadline", async (action) => {
    vi.useFakeTimers();
    const first = deferred<string>();
    const next = deferred<string>();
    const readText = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise);
    const { client, packets, paste } = clipboardSession({ readText });
    const oldSync = action === "sync" ? paste() : client.syncClipboardFromBrowser();
    const signal = client["clipboardSync"]!.signal;
    const op = client["clipboardSyncOpId"];
    const current = action === "sync" ? client.syncClipboardFromBrowser() : paste();
    expect(client["clipboardSyncOpId"]).toBeGreaterThan(op);
    expect(signal.aborted).toBe(true);
    expect(await oldSync).toBe(false);
    if (action === "sync") await vi.advanceTimersByTimeAsync(1600);
    expect(client["clipboardSync"]!.signal.aborted).toBe(false);
    next.resolve("fresh");
    expect(await current).toBe(true);
    first.resolve("stale");
    await vi.advanceTimersByTimeAsync(0);
    expect(packets).toEqual([encodeClipboardText("fresh")]);
    expect(client["lastConfirmedBrowserText"]).toBe("fresh");
  });

  it("does not start a readText fallback after a superseded rich read rejects", async () => {
    let reject!: (error: Error) => void;
    const read = vi.fn()
      .mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }))
      .mockResolvedValueOnce([clipboardItem("text/plain", "fresh")]);
    const readText = vi.fn().mockResolvedValue("stale");
    const { client, packets } = clipboardSession({ read, readText });
    const pending = client.syncClipboardFromBrowser();
    expect(await client.syncClipboardFromBrowser()).toBe(true);
    reject(new Error("denied"));
    expect(await pending).toBe(false);
    expect(readText).not.toHaveBeenCalled();
    expect(packets).toEqual([encodeClipboardText("fresh")]);
  });

  it.each(["timeout", "superseded", "disconnect", "release"])("aborts an image POST on %s and ignores late success", async (reason) => {
    vi.useFakeTimers();
    const uploaded = deferred<{ ok: boolean }>();
    const started = deferred<AbortSignal>();
    const fetchMock = vi.fn((_url: string, init: { signal: AbortSignal }) => {
      started.resolve(init.signal);
      return uploaded.promise;
    });
    vi.stubGlobal("fetch", fetchMock);
    const read = vi.fn()
      .mockResolvedValueOnce([clipboardItem("image/png", "image")])
      .mockResolvedValueOnce([clipboardItem("text/plain", "fresh")]);
    const { client, paste, packets } = clipboardSession({ read });
    const pending = paste();
    const signal = await started.promise;
    expect(signal.aborted).toBe(false);
    if (reason === "timeout") await vi.advanceTimersByTimeAsync(1500);
    if (reason === "superseded") expect(await client.syncClipboardFromBrowser()).toBe(true);
    if (reason === "disconnect") client.disconnect();
    if (reason === "release") client.releaseAllModifiers();
    expect(signal.aborted).toBe(true);
    expect(await pending).toBe(reason === "timeout");
    uploaded.resolve({ ok: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(client["lastSyncedImageFingerprint"]).toBeNull();
    expect(client["lastSyncedToHostText"]).toBe(reason === "superseded" ? "fresh" : null);
    const expected = reason === "superseded" ? [encodeClipboardText("fresh")] : [];
    if (reason === "release") expected.push(encodeInputEvent({ type: "release_all_modifiers" }));
    expect(packets).toEqual(expected);
  });

  it.each(["text/plain", "image/png", "announced text"])("resends %s after an image POST times out", async (type) => {
    vi.useFakeTimers();
    const started = deferred<AbortSignal>();
    const response = deferred<{ ok: boolean }>();
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);
    const original = clipboardItem(type === "image/png" ? type : "text/plain", "A");
    let local = original;
    const { client, paste, packets, announce } = clipboardSession({
      read: async () => [local], writeText: async () => {},
    });
    if (type === "announced text") {
      announce("A");
      await Promise.resolve();
    } else {
      expect(await client.syncClipboardFromBrowser()).toBe(true);
    }

    fetchMock.mockImplementationOnce((_url, init) => {
      started.resolve(init.signal);
      return response.promise;
    });
    local = clipboardItem("image/png", "B");
    const pending = paste();
    const signal = await started.promise;
    await vi.advanceTimersByTimeAsync(1500);
    expect(signal.aborted).toBe(true);
    expect(await pending).toBe(true);
    response.resolve({ ok: true });
    await vi.advanceTimersByTimeAsync(0);

    local = original;
    expect(await client.syncClipboardFromBrowser()).toBe(true);
    expect(await client.syncClipboardFromBrowser()).toBe(false);
    const uploads = fetchMock.mock.calls.map(([, init]) => new TextDecoder().decode(init.body));
    expect(uploads).toEqual(type === "image/png" ? ["A", "B", "A"] : ["B"]);
    const expectedTexts = type === "text/plain" ? ["A", "A"] : type === "announced text" ? ["A"] : [];
    expect(packets).toEqual(expectedTexts.map(encodeClipboardText));
  });

  it("cancels a forced sync if a newer Mac announcement supersedes the read", async () => {
    const read = deferred<string>();
    const { client, packets, announce } = clipboardSession({ readText: () => read.promise });
    const pending = client.syncClipboardFromBrowser({ force: true });
    announce("newer");
    expect(await pending).toBe(false);
    read.resolve("stale");
    await read.promise;
    expect(packets).toEqual([]);
  });

  it("uses a new Mac copy that arrives during a paste instead of an older unfinished browser read", async () => {
    const read = deferred<string>();
    const { client, paste, packets, announce } = clipboardSession({ readText: () => read.promise });
    const pending = paste();
    announce("fresh remote");
    expect(await pending).toBe(true);
    read.resolve("stale");
    await read.promise;
    expect(client["lastConfirmedBrowserText"]).toBeNull();
    expect(client["remoteAuthoritative"]).toBe(true);
    expect(packets).toEqual([]);
  });
});

describe("MirrorClient clipboard image sync", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("uploads identical image bytes once per viewer across reconnects", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    const sockets: URL[] = [];
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", class {
      constructor(url: string) { sockets.push(new URL(url)); }
      close() {}
    });
    const client = createTestClient({ wsUrl: "wss://localhost/ws?mode=test" });
    for (const index of [0, 1]) {
      client.connect();
      const viewer = sockets[index].searchParams.get("viewer");
      expect(viewer).toBeTruthy();
      expect(sockets[index].searchParams.get("mode")).toBe("test");
      expect(await client.uploadClipboardImage(new Uint8Array([42]))).toBe(true);
      expect(await client.uploadClipboardImage(new Uint8Array([42]))).toBe(false);
      const upload = new URL(fetchMock.mock.calls[index][0], "https://localhost");
      expect(upload.searchParams.get("viewer")).toBe(viewer);
      client.disconnect();
    }
    expect(sockets[0].search).not.toBe(sockets[1].search);
  });

  it("cancels pending clipboard reads and resets text deduplication on direct reconnect", async () => {
    const send = vi.fn();
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", class {
      static OPEN = 1;
      readyState = 1;
      send = send;
      close() {}
    });
    let finishRead!: (items: unknown[]) => void;
    const read = vi.fn().mockImplementationOnce(() => new Promise((resolve) => {
      finishRead = resolve;
    })).mockRejectedValue(new Error("use text"));
    vi.stubGlobal("navigator", { clipboard: { read, readText: async () => "same text" } });
    const client = createTestClient({ wsUrl: "wss://localhost/ws" });
    client.connect();
    client.sendClipboardText("same text");
    const pending = client.syncClipboardFromBrowser();
    const transfer = client.uploadClipboardImage(new Uint8Array([1]), "image");
    const signal = fetchMock.mock.calls[0][1].signal;
    client.connect();
    expect(signal.aborted).toBe(true);
    finishRead([{ types: ["image/png"], getType: async () => new Blob(["prior image"]) }]);
    expect(await pending).toBe(false);
    expect(await transfer).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await client.syncClipboardFromBrowser()).toBe(true);
    expect(await client.syncClipboardFromBrowser()).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
    client.disconnect();
  });

  it("permits a deduplicated paste but cancels a rejected image upload", async () => {
    vi.stubGlobal("window", globalThis);
    const fetchMock = vi.fn().mockResolvedValueOnce({ ok: false, status: 409 }).mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("navigator", { clipboard: { read: async () => [
      { types: ["image/png"], getType: async () => new Blob(["png"]) },
    ] } });
    const client = createTestClient();
    const paste = () => client["prepareForPaste"]();
    expect(await paste()).toBe(false);
    expect(await paste()).toBe(true);
    expect(await paste()).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("discards a clipboard read that resolves after the paste timeout", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", globalThis);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    let finishRead!: (items: unknown[]) => void;
    const read = () => new Promise((resolve) => { finishRead = resolve; });
    vi.stubGlobal("navigator", { clipboard: { read } });
    const client = createTestClient();
    const paste = client["prepareForPaste"]();
    await vi.advanceTimersByTimeAsync(1500);
    expect(await paste).toBe(true);
    const getType = vi.fn(async () => new Blob(["image"]));
    finishRead([{ types: ["image/png"], getType }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(getType).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("resets lastSyncedImageFingerprint on clipboard_image_ready so the same image can be re-uploaded", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal("fetch", fetchMock);

    const onRemoteClipboardImage = vi.fn();
    const client = createTestClient({ onRemoteClipboardImage });
    const pngA = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);

    // First upload succeeds; immediate duplicate upload is suppressed.
    expect(await client.uploadClipboardImage(pngA)).toBe(true);
    expect(await client.uploadClipboardImage(pngA)).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Host announces a new image over WebSocket.
    const handleBinaryMessage = (
      client as unknown as { handleBinaryMessage: (buf: ArrayBuffer) => void }
    ).handleBinaryMessage.bind(client);
    handleBinaryMessage(encodeClipboardImageReady(9n, 1234));
    expect(onRemoteClipboardImage).toHaveBeenCalledWith({ imageId: "9", byteLen: 1234 });

    // Re-uploading image A must now succeed instead of being suppressed by stale fingerprint.
    expect(await client.uploadClipboardImage(pngA)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("records fingerprint when copying remote clipboard image so it is not re-uploaded back to host", async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x02]);
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      arrayBuffer: async () => pngBytes.slice().buffer,
    });
    vi.stubGlobal("fetch", fetchMock);

    class FakeClipboardItem {
      items: Record<string, Blob | Promise<Blob>>;
      constructor(items: Record<string, Blob | Promise<Blob>>) {
        this.items = items;
      }
    }
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);

    const writeMock = vi.fn(async (items: FakeClipboardItem[]) => {
      const entry = items[0].items["image/png"];
      await entry;
    });
    vi.stubGlobal("navigator", {
      clipboard: { write: writeMock },
    });

    const client = createTestClient();
    expect(await client.copyRemoteClipboardImage("42")).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(writeMock).toHaveBeenCalledTimes(1);

    // Subsequent upload of the same PNG bytes must be suppressed.
    expect(await client.uploadClipboardImage(pngBytes)).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("logs a warning and skips upload when image exceeds 16 MiB limit", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const client = createTestClient();
    const oversized = new Uint8Array(16 * 1024 * 1024 + 1);
    expect(await client.uploadClipboardImage(oversized)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it("does not upload clipboard images read after a session ends", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);
    const item = {
      types: ["image/png"],
      getType: async () => new Blob(["image"]),
    };
    vi.stubGlobal("navigator", { clipboard: { read: async () => [item] } });
    const client = createTestClient();
    const sync = client.syncClipboardFromBrowser();
    client.disconnect();
    expect(await sync).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("aborts in-flight clipboard transfers on disconnect", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);
    const client = createTestClient();
    const transfer = client.uploadClipboardImage(new Uint8Array([1]), "image");
    client.disconnect();
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
    expect(await transfer).toBe(false);
  });
});

function makeStreamInfoBuffer(codecString = "avc1.640033"): ArrayBuffer {
  const codecBytes = new TextEncoder().encode(codecString);
  const buf = new ArrayBuffer(STREAM_INFO_HEADER_LEN + codecBytes.byteLength);
  const view = new DataView(buf);
  view.setUint8(0, 1); // version
  view.setUint8(1, MessageType.StreamInfo);
  view.setUint8(2, 0); // h264
  view.setUint8(3, 1); // scaleFactor
  view.setUint32(4, 1280, false);
  view.setUint32(8, 720, false);
  view.setUint32(12, 60, false);
  view.setUint32(16, 9000, false);
  view.setUint32(20, 12000, false);
  new Uint8Array(buf, STREAM_INFO_HEADER_LEN).set(codecBytes);
  return buf;
}

const offerToken = Uint8Array.from({ length: 16 }, (_, i) => i);

function openVideo<T extends {
  open(): void;
  onmessage: ((event: { data: ArrayBuffer }) => void) | null;
}>(sockets: T[]): T {
  const index = sockets.length;
  sockets[index - 1].onmessage?.({ data: encodeVideoChannelOffer(offerToken) });
  const video = sockets[index];
  video.open();
  return video;
}

describe("MirrorClient reconnect behavior", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("classifies close codes and reasons correctly in shouldAutoReconnect", () => {
    expect(shouldAutoReconnect(1000, "client disconnect", false)).toBe(false);
    expect(shouldAutoReconnect(1011, "server error", true)).toBe(false);
    expect(shouldAutoReconnect(1008, "policy", false)).toBe(false);
    expect(shouldAutoReconnect(4001, "closed", false)).toBe(false);
    expect(shouldAutoReconnect(4003, "closed", false)).toBe(false);
    expect(shouldAutoReconnect(1011, "Unauthorized session", false)).toBe(false);
    expect(shouldAutoReconnect(1011, "Screen Recording permission denied", false)).toBe(false);
    expect(shouldAutoReconnect(1011, "user declined capture", false)).toBe(false);

    expect(shouldAutoReconnect(1011, "capture stream restarted", false)).toBe(true);
    expect(shouldAutoReconnect(1006, "", false)).toBe(true);
  });

  function socketSession(options: Partial<MirrorClientOptions> = {}) {
    vi.useFakeTimers();
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const sockets: FakeWebSocket[] = [];
    class FakeWebSocket {
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = FakeWebSocket.CONNECTING;
      binaryType = "";
      bufferedAmount = 0;
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: ArrayBuffer | string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((event: { code: number; reason: string; wasClean: boolean }) => void) | null =
        null;
      send = vi.fn();
      close = vi.fn();
      constructor(public url: string) {
        sockets.push(this);
      }
      open(): void {
        this.readyState = FakeWebSocket.OPEN;
        this.onopen?.();
      }
      triggerClose(code: number, reason: string): void {
        this.readyState = 3;
        this.onclose?.({ code, reason, wasClean: false });
      }
    }

    const fakeWindow = {
      location: { protocol: "https:", host: "127.0.0.1:8443" },
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const fakeDocument = {
      hidden: false,
      hasFocus: () => false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    vi.stubGlobal("window", fakeWindow);
    vi.stubGlobal("document", fakeDocument);
    vi.stubGlobal("WebSocket", FakeWebSocket);

    const onReconnecting = vi.fn();
    const onDisconnected = vi.fn();
    const onStreamInfo = vi.fn();
    const onPipelineMetrics = vi.fn();
    const canvas = Object.assign(new EventTarget(), {
      getContext: () => null, focus: vi.fn(),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
    });
    const client = createTestClient({
      canvas: canvas as unknown as HTMLCanvasElement,
      onReconnecting,
      onDisconnected,
      onStreamInfo,
      onPipelineMetrics,
      ...options,
    });
    vi.spyOn(
      client as unknown as { configureDecoderWithFallback: () => void },
      "configureDecoderWithFallback",
    ).mockImplementation(() => {});

    return { client, sockets, canvas, onReconnecting, onDisconnected, onStreamInfo, onPipelineMetrics };
  }

  function rtcSession(options: Partial<MirrorClientOptions> = {}) {
    const onConnected = vi.fn();
    const onStats = vi.fn();
    const onRemoteClipboard = vi.fn();
    const session = socketSession({ webrtcEnabled: true, onConnected, onStats, onRemoteClipboard, ...options });
    class Channel {
      binaryType = "blob";
      readyState = "connecting";
      bufferedAmount = 0;
      onopen?: () => void;
      onclose?: () => void;
      onerror?: () => void;
      onmessage?: (event: { data: ArrayBuffer | string }) => void;
      send = vi.fn<(packet: ArrayBuffer) => void>();
      close = vi.fn(() => { this.readyState = "closed"; });
      open() {
        this.readyState = "open";
        this.onopen?.();
      }
      receive(id: number, packet: ArrayBuffer) {
        for (const data of chunkMessage(id, packet)) this.onmessage?.({ data });
      }
    }

    const peers: Peer[] = [];
    class Peer {
      control = new Channel();
      video = new Channel();
      iceConnectionState = "new";
      connectionState = "new";
      oniceconnectionstatechange?: () => void;
      onconnectionstatechange?: () => void;
      onicecandidate?: (event: { candidate: RTCIceCandidateInit | null }) => void;
      createDataChannel = vi.fn((label: "control" | "video", _init: RTCDataChannelInit) => this[label]);
      createOffer = vi.fn(async () => ({ type: "offer", sdp: "local" }));
      setLocalDescription = vi.fn(async () => {});
      setRemoteDescription = vi.fn(async () => {});
      addIceCandidate = vi.fn(async () => {});
      getStats = vi.fn(async (): Promise<RTCStatsReport> => new Map());
      close = vi.fn();
      constructor(readonly config: RTCConfiguration) {
        peers.push(this);
      }
    }
    vi.stubGlobal("RTCPeerConnection", Peer);
    session.client.connect();
    const signaling = session.sockets[0];
    function signal(message: unknown) {
      signaling.onmessage?.({ data: JSON.stringify(message) });
    }
    async function open() {
      signaling.open();
      await vi.advanceTimersByTimeAsync(0);
      signal({ type: "answer", sdp: "remote" });
      await vi.advanceTimersByTimeAsync(0);
      peers[0].control.open();
      peers[0].video.open();
      await vi.advanceTimersByTimeAsync(0);
    }
    return { ...session, peers, peer: peers[0], signaling, signal, open, onConnected, onStats, onRemoteClipboard };
  }

  it("offers only ordered reliable data channels and trickles ICE in signaling order", async () => {
    const { client, peer, signaling, signal, onConnected, onPipelineMetrics } = rtcSession();
    expect(signaling.url).toMatch(/^wss:\/\/127\.0\.0\.1:8443\/ws\/rtc\?viewer=[\da-f-]+$/);
    expect(peer.config).toEqual({ iceServers: [] });
    expect(peer.createDataChannel.mock.calls).toEqual([
      ["control", { ordered: true }], ["video", { ordered: true }],
    ]);
    expect([peer.control.binaryType, peer.video.binaryType]).toEqual(["arraybuffer", "arraybuffer"]);
    const candidate = { candidate: "candidate:1 1 udp 1 192.168.1.1 1234 typ host", sdpMid: "0", sdpMLineIndex: 0 };
    peer.setLocalDescription.mockImplementation(async () => { peer.onicecandidate?.({ candidate }); });
    signaling.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(peer.setLocalDescription).toHaveBeenCalledWith({ type: "offer", sdp: "local" });
    peer.onicecandidate?.({ candidate: { candidate: "" } });
    peer.onicecandidate?.({ candidate: null });
    expect(signaling.send.mock.calls.map(([json]) => JSON.parse(json))).toEqual([
      { type: "offer", sdp: "local" }, { type: "ice_candidate", ...candidate }, { type: "ice_complete" },
    ]);
    const answer = deferred<void>();
    peer.setRemoteDescription.mockReturnValue(answer.promise);
    signal({ type: "answer", sdp: "remote" });
    signal({ type: "ice_candidate", ...candidate });
    signal({ type: "ice_candidate", candidate: candidate.candidate, sdpMid: null });
    signal({ type: "ice_complete" });
    await vi.advanceTimersByTimeAsync(0);
    expect(peer.setRemoteDescription).toHaveBeenCalledWith({ type: "answer", sdp: "remote" });
    expect(peer.addIceCandidate).not.toHaveBeenCalled();
    answer.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(peer.addIceCandidate.mock.calls).toEqual([[candidate], [{ ...candidate, sdpMid: null }], [null]]);
    peer.video.open();
    expect(onConnected).not.toHaveBeenCalled();
    peer.control.open();
    expect(onConnected).toHaveBeenCalledOnce();
    expect(onPipelineMetrics).toHaveBeenCalledWith(expect.objectContaining({ transportMode: "webrtc" }));
    expect(peer.control.send.mock.calls[0]).toEqual(chunkMessage(0, encodeSetCursorMode("local")));
    expect(signaling.close).not.toHaveBeenCalled();
    client.disconnect();
    for (const resource of [peer.control, peer.video, peer, signaling]) expect(resource.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps channel counters independent and delivers complete frames and full clipboard packets", async () => {
    const { client, peer, open, sockets, onStreamInfo, onRemoteClipboard } = rtcSession();
    await open();
    const { control, video } = peer;
    const text = "A".repeat(1024 * 1024);
    const clipboard = encodeClipboardText(text);
    const chunks = chunkMessage(0, clipboard);
    control.onmessage?.({ data: chunks[0] });
    expect(onRemoteClipboard).not.toHaveBeenCalled();
    video.receive(0, makeStreamInfoBuffer());
    expect(onStreamInfo).toHaveBeenCalledOnce();
    const packet = new Uint8Array(300 * 1024);
    packet.set(new Uint8Array(makeVideoFramePacket(23, 111n, true)));
    const frames = chunkMessage(1, packet);
    const nextId = control.send.mock.calls.length;
    for (const data of frames.slice(0, -1)) video.onmessage?.({ data });
    expect(control.send).toHaveBeenCalledTimes(nextId);
    video.onmessage?.({ data: frames.at(-1)! });
    const ack = new ChunkReassembler().push(control.send.mock.calls[nextId][0]);
    expect(acknowledgements([ack!])).toEqual([[23, 1, 111n]]);
    for (const data of chunks.slice(1)) control.onmessage?.({ data });
    expect(onRemoteClipboard).toHaveBeenCalledExactlyOnceWith(text);
    control.receive(1, encodeVideoChannelOffer(offerToken));
    expect(sockets).toHaveLength(1);
    video.receive(2, encodeHeartbeatPing(50n));
    expect(control.send).toHaveBeenCalledTimes(nextId + 1);
    control.receive(2, encodeHeartbeatPing(50n));
    expect(control.send.mock.calls.at(-1)).toEqual(chunkMessage(nextId + 1, encodeHeartbeatPong(50n)));
    expect(client.sendClipboardText(text)).toBe(true);
    expect(control.send.mock.calls.slice(nextId + 2).map(([data]) => data)).toEqual(chunkMessage(nextId + 2, clipboard));
    expect(video.send).not.toHaveBeenCalled();
    client.disconnect();
  });

  it("uses control pressure for pointer moves and samples only the selected ICE pair", async () => {
    const { client, canvas, peer, open, onStats } = rtcSession();
    peer.getStats.mockResolvedValueOnce(new Map<string, unknown>([
      ["other", { type: "candidate-pair", state: "succeeded", nominated: true, currentRoundTripTime: 1 }],
      ["transport", { type: "transport", selectedCandidatePairId: "pair" }],
      ["pair", { type: "candidate-pair", remoteCandidateId: "host", currentRoundTripTime: 0.0035 }],
      ["host", { type: "remote-candidate", address: "2001:db8::1" }],
    ])).mockRejectedValueOnce(new Error("redacted"));
    await open();
    peer.control.send.mockClear();
    peer.video.bufferedAmount = 1_000_000;
    peer.control.bufferedAmount = 65537;
    canvas.dispatchEvent(Object.assign(new Event("pointermove"), { clientX: 25, clientY: 50 }));
    vi.advanceTimersByTime(32);
    expect(peer.control.send).not.toHaveBeenCalled();
    peer.control.bufferedAmount = 0;
    vi.advanceTimersByTime(468);
    expect(peer.control.send).toHaveBeenCalledOnce();
    expect(onStats).toHaveBeenLastCalledWith(expect.objectContaining({
      transportMode: "webrtc", ipFamily: "IPv6", rtcRttMs: 3.5, rttMs: 3.5,
    }));
    await vi.advanceTimersByTimeAsync(4500);
    expect(peer.getStats).toHaveBeenCalledTimes(2);
    expect(peer.close).not.toHaveBeenCalled();
    client.disconnect();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["timeout", "offer", "error", "ICE", "channel", "bad chunk", "signaling", "partial send"])(
    "falls back once from RTC to dual then single WSS on %s failure", async (failure) => {
      const { client, peer, sockets, signaling, signal, onConnected, onReconnecting, onPipelineMetrics } = rtcSession();
      if (failure === "offer") peer.createOffer.mockRejectedValueOnce(new Error("unavailable"));
      signaling.open();
      await vi.advanceTimersByTimeAsync(0);
      if (failure === "timeout") {
        peer.control.open();
        vi.advanceTimersByTime(4999);
        expect(sockets).toHaveLength(1);
        expect(onConnected).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
      } else if (failure === "error") {
        signal({ type: "error", message: "WebRTC negotiation failed" });
      } else if (failure === "ICE") {
        peer.iceConnectionState = "failed";
        peer.oniceconnectionstatechange?.();
      } else if (failure === "signaling") {
        signaling.triggerClose(1011, "WebRTC peer failed");
      } else if (failure === "channel" || failure === "bad chunk" || failure === "partial send") {
        peer.control.open();
        peer.video.open();
        if (failure === "partial send") {
          peer.control.send.mockImplementationOnce(() => {}).mockImplementationOnce(() => {
            throw new Error("SCTP buffer full");
          });
          expect(client.sendClipboardText("x".repeat(64 * 1024))).toBe(false);
          expect(client.sendClipboardText("retry")).toBe(false);
        } else if (failure === "channel") {
          peer.video.onerror?.();
        } else {
          peer.control.onmessage?.({ data: new ArrayBuffer(10) });
        }
      }
      await vi.advanceTimersByTimeAsync(500);
      expect(sockets).toHaveLength(2);
      expect(peer.close).toHaveBeenCalledOnce();
      const fallback = new URL(sockets[1].url);
      expect(fallback.pathname).toBe("/ws/control");
      expect(fallback.searchParams.get("previous")).toBe(new URL(signaling.url).searchParams.get("viewer"));
      expect(fallback.searchParams.get("viewer")).not.toBe(fallback.searchParams.get("previous"));
      signaling.triggerClose(1000, "late");
      peer.video.onclose?.();
      sockets[1].triggerClose(1006, "");
      expect(new URL(sockets[2].url).pathname).toBe("/ws");
      expect(new URL(sockets[2].url).searchParams.get("previous")).toBe(fallback.searchParams.get("previous"));
      sockets[2].open();
      vi.advanceTimersByTime(6000);
      expect(sockets).toHaveLength(3);
      expect(onPipelineMetrics).toHaveBeenLastCalledWith(expect.objectContaining({
        transportMode: "single-ws",
        ipFamily: null,
        rtcRttMs: null,
        rtcFallbackReason: expect.stringMatching(/WebRTC/i),
      }));
      expect(onReconnecting).not.toHaveBeenCalled();
      client.disconnect();
    },
  );

  it.each([
    [1000, "Another connection took over this session"],
    [1008, "Invalid session"],
    [4001, "Session expired"],
    [1011, "Authentication required"],
  ] as const)("stops on signaling close %i even when the channel closes first", async (code, reason) => {
    const { client, peer, open, signaling, sockets, onReconnecting, onDisconnected } = rtcSession();
    await open();
    peer.video.onclose?.();
    vi.advanceTimersByTime(250);
    signaling.triggerClose(code, reason);
    vi.advanceTimersByTime(65_000);
    expect(sockets).toHaveLength(1);
    expect(onReconnecting).not.toHaveBeenCalled();
    expect(onDisconnected).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(reason));
    client.disconnect();
  });

  it("checks an opaque upgrade failure for an expired session before falling back", async () => {
    const { client, signaling, sockets, onDisconnected } = rtcSession();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ authenticated: false }) }));
    signaling.triggerClose(1006, "");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);
    expect(onDisconnected).toHaveBeenCalledWith(expect.stringContaining("Authentication required"));
    client.disconnect();
  });

  it("stops negotiating on takeover and ignores pending ICE and SDP work", async () => {
    const { client, peer, signaling, signal, sockets, onConnected, onDisconnected } = rtcSession();
    const answer = deferred<void>();
    peer.setRemoteDescription.mockReturnValue(answer.promise);
    signaling.open();
    await vi.advanceTimersByTimeAsync(0);
    signal({ type: "answer", sdp: "remote" });
    signal({ type: "ice_complete" });
    await vi.advanceTimersByTimeAsync(0);
    signaling.triggerClose(1000, "Another connection took over this session");
    answer.resolve();
    peer.control.open();
    peer.video.open();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(peer.addIceCandidate).not.toHaveBeenCalled();
    expect(onConnected).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(1);
    expect(onDisconnected).toHaveBeenCalledOnce();
    client.disconnect();
  });

  it("uses WSS in Auto on a browser without WebRTC, but keeps forced WebRTC exclusive", () => {
    vi.stubGlobal("RTCPeerConnection", undefined);
    const { client, sockets, onDisconnected } = socketSession({ webrtcEnabled: true });
    client.connect();
    expect(new URL(sockets[0].url).pathname).toBe("/ws/control");
    client.setTransportPreference("webrtc");
    expect(onDisconnected).toHaveBeenCalledWith(expect.stringContaining("unavailable"));
    expect(sockets).toHaveLength(1);
    client.disconnect();
  });

  it("retries forced WebRTC only and cancels the pending negotiation on disconnect", async () => {
    const { client, sockets, signaling, peers, onReconnecting } = rtcSession({
      transportPreference: "webrtc", rtcTimeoutMs: 100,
    });
    signaling.open();
    await vi.advanceTimersByTimeAsync(100);
    expect(onReconnecting).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets.map((s) => new URL(s.url).pathname)).toEqual(["/ws/rtc", "/ws/rtc"]);
    const pending = deferred<{ type: string; sdp: string }>();
    peers[1].createOffer.mockReturnValue(pending.promise);
    sockets[1].open();
    client.disconnect();
    pending.resolve({ type: "offer", sdp: "late" });
    await vi.advanceTimersByTimeAsync(65_000);
    expect(sockets[1].send).not.toHaveBeenCalled();
    expect(peers[1].setLocalDescription).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses WSS directly when disabled and reports a forced, unavailable transport", () => {
    const { client, peers, sockets, onDisconnected } = rtcSession({ webrtcEnabled: false });
    expect(peers).toHaveLength(0);
    expect(new URL(sockets[0].url).pathname).toBe("/ws/control");
    sockets[0].open();
    client.setTransportPreference("webrtc");
    expect(onDisconnected).toHaveBeenCalledWith(expect.stringContaining("disabled"));
    expect(sockets).toHaveLength(1);
    client.disconnect();
  });

  it("retries WebRTC with backoff after a mid-stream drop instead of immediately downgrading to WSS", async () => {
    const { client, peer, open, signaling, sockets, onReconnecting } = rtcSession();
    await open();
    peer.video.receive(0, makeStreamInfoBuffer());
    peer.video.receive(1, makeVideoFramePacket(1, 1000n, true));
    signaling.triggerClose(1006, "network hiccup");
    expect(sockets).toHaveLength(1);
    expect(onReconnecting).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(RECONNECT_BACKOFF_MS[0]);
    expect(sockets.map((s) => new URL(s.url).pathname)).toEqual(["/ws/rtc", "/ws/rtc"]);
    client.disconnect();
  });

  it("handles host-disabled WebRTC discovered during an opaque upgrade failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ authenticated: true, webrtcEnabled: false }),
    }));
    const onWebrtcEnabledChange = vi.fn();
    const forced = rtcSession({ transportPreference: "webrtc", onWebrtcEnabledChange });
    forced.signaling.triggerClose(1006, "");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onWebrtcEnabledChange).toHaveBeenCalledWith(false);
    expect(forced.sockets).toHaveLength(1);
    expect(forced.onReconnecting).not.toHaveBeenCalled();
    expect(forced.onDisconnected).toHaveBeenCalledWith(expect.stringContaining("disabled"));
    forced.client.disconnect();

    const onAutoChange = vi.fn();
    const auto = rtcSession({ transportPreference: "auto", onWebrtcEnabledChange: onAutoChange });
    auto.signaling.triggerClose(1006, "");
    await vi.advanceTimersByTimeAsync(0);
    expect(onAutoChange).toHaveBeenCalledWith(false);
    expect(auto.sockets.map((s) => new URL(s.url).pathname)).toEqual(["/ws/rtc", "/ws/control"]);
    auto.client.disconnect();
  });

  it("avoids reconnecting when the new transport preference matches the active link", async () => {
    const { client, open, sockets } = rtcSession({ transportPreference: "auto" });
    await open();
    client.setTransportPreference("webrtc");
    expect(sockets).toHaveLength(1);
    client.setTransportPreference("auto");
    expect(sockets).toHaveLength(1);
    client.disconnect();
  });

  it("times out WebRTC if no first video frame arrives within 60 seconds and clears once video starts", async () => {
    const stalled = rtcSession({ transportPreference: "webrtc" });
    await stalled.open();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stalled.onReconnecting).toHaveBeenCalledWith(1, RECONNECT_BACKOFF_MS[0], expect.stringContaining("first frame"));
    stalled.client.disconnect();

    const healthy = rtcSession({ transportPreference: "webrtc" });
    await healthy.open();
    healthy.peer.video.receive(0, makeStreamInfoBuffer());
    healthy.peer.video.receive(1, makeVideoFramePacket(1, 1000n, true));
    await vi.advanceTimersByTimeAsync(65_000);
    expect(healthy.onReconnecting).not.toHaveBeenCalled();
    healthy.client.disconnect();
  });

  it("switches transports without reusing a viewer or accepting events from retired peers", async () => {
    const { client, peers, sockets, onDisconnected, onStreamInfo } = rtcSession({ transportPreference: "wss" });
    expect(peers).toHaveLength(0);
    sockets[0].open();
    const video = openVideo(sockets);
    client.setTransportPreference("auto");
    client.setTransportPreference("auto");
    expect(sockets).toHaveLength(3);
    expect(video.close).toHaveBeenCalledOnce();
    const rtc = new URL(sockets[2].url);
    expect(rtc.pathname).toBe("/ws/rtc");
    expect(rtc.searchParams.get("previous")).toBe(new URL(sockets[0].url).searchParams.get("viewer"));
    sockets[2].open();
    await vi.advanceTimersByTimeAsync(0);
    peers[0].control.open();
    peers[0].video.open();
    client.setTransportPreference("wss");
    expect(peers[0].close).toHaveBeenCalledOnce();
    expect(sockets[2].close).toHaveBeenCalledOnce();
    const ws = new URL(sockets[3].url);
    expect(ws.pathname).toBe("/ws/control");
    expect(ws.searchParams.get("previous")).toBe(rtc.searchParams.get("viewer"));
    sockets[2].triggerClose(1000, "stale");
    peers[0].video.receive(0, makeStreamInfoBuffer());
    expect(onStreamInfo).not.toHaveBeenCalled();
    expect(onDisconnected).not.toHaveBeenCalled();
    client.disconnect();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("attaches on the same origin and keeps decoding, control and pointer pressure independent", () => {
    const { client, sockets, canvas, onStreamInfo, onPipelineMetrics, onDisconnected } = socketSession();
    client.connect();
    const control = sockets[0];
    expect(control.url).toMatch(/^wss:\/\/127\.0\.0\.1:8443\/ws\/control\?viewer=[\da-f-]+$/);
    control.open();
    const video = openVideo(sockets);
    expect(video.url).toBe("wss://127.0.0.1:8443/ws/video");
    expect(video.binaryType).toBe("arraybuffer");
    expect(new Uint8Array(video.send.mock.calls[0][0])).toEqual(new Uint8Array(encodeAttachVideoChannel(offerToken)));
    control.onmessage?.({ data: encodeVideoChannelOffer(offerToken) });
    control.onmessage?.({ data: makeStreamInfoBuffer() });
    expect(onStreamInfo).not.toHaveBeenCalled();
    video.onmessage?.({ data: makeStreamInfoBuffer() });
    video.onmessage?.({ data: makeVideoFramePacket(1, 1n, true) });
    expect(onStreamInfo).toHaveBeenCalledTimes(1);
    expect(onPipelineMetrics).toHaveBeenLastCalledWith(expect.objectContaining({ transportMode: "dual-ws" }));
    control.send.mockClear();
    video.onmessage?.({ data: encodeHeartbeatPing(123n) });
    expect(control.send).not.toHaveBeenCalled();
    control.onmessage?.({ data: encodeHeartbeatPing(123n) });
    expect(new Uint8Array(control.send.mock.calls[0][0])).toEqual(new Uint8Array(encodeHeartbeatPong(123n)));

    const move = () => canvas.dispatchEvent(Object.assign(new Event("pointermove"), { clientX: 25, clientY: 50 }));
    const position = encodeInputEvent({ type: "mouse_move", x: 0.25, y: 0.5 });
    video.bufferedAmount = 1_000_000;
    move();
    vi.advanceTimersByTime(16);
    expect(new Uint8Array(control.send.mock.calls[1][0])).toEqual(new Uint8Array(position));
    control.send.mockClear();
    control.bufferedAmount = 65537;
    move();
    vi.advanceTimersByTime(32);
    expect(control.send).not.toHaveBeenCalled();
    control.bufferedAmount = 0;
    vi.advanceTimersByTime(3200);
    expect(new Uint8Array(control.send.mock.calls[0][0])).toEqual(new Uint8Array(position));
    expect(video.send).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(2);
    client.disconnect();
    expect(control.close).toHaveBeenCalledTimes(1);
    expect(video.close).toHaveBeenCalledTimes(1);
    video.triggerClose(1006, "");
    control.triggerClose(1006, "");
    expect(onDisconnected).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["control rejection", "missing offer", "video rejection", "video timeout", "lost video"])(
    "falls back once on %s and ignores stale callbacks",
    (failure) => {
      const { client, sockets, onReconnecting, onDisconnected, onStreamInfo, onPipelineMetrics } = socketSession();
      client.connect();
      const control = sockets[0];
      if (failure === "control rejection") {
        control.triggerClose(1006, "");
      } else {
        control.open();
        if (failure === "missing offer") {
          vi.advanceTimersByTime(6000);
        } else {
          const video = openVideo(sockets);
          if (failure === "video timeout") {
            vi.advanceTimersByTime(5000);
            expect(video.close).toHaveBeenCalledTimes(1);
          } else {
            video.triggerClose(failure === "video rejection" ? 1008 : 1006, "Rejected");
            expect(sockets).toHaveLength(2);
            vi.advanceTimersByTime(500);
          }
          video.triggerClose(1000, "late close");
        }
        expect(control.close).toHaveBeenCalledTimes(1);
      }
      const single = sockets.at(-1)!;
      expect(new URL(single.url).pathname).toBe("/ws");
      expect(new URL(single.url).search).not.toBe(new URL(control.url).search);
      if (failure !== "control rejection") {
        expect(new URL(single.url).searchParams.get("previous")).toBe(new URL(control.url).searchParams.get("viewer"));
      }
      single.open();
      expect(onPipelineMetrics).toHaveBeenLastCalledWith(expect.objectContaining({ transportMode: "single-ws" }));
      control.triggerClose(1000, "late close");
      control.onmessage?.({ data: encodeVideoChannelOffer(offerToken) });
      onStreamInfo.mockClear();
      single.onmessage?.({ data: makeStreamInfoBuffer() });
      expect(onStreamInfo).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(4000);
      expect(sockets.at(-1)).toBe(single);
      expect(onReconnecting).not.toHaveBeenCalled();
      expect(onDisconnected).not.toHaveBeenCalled();
      client.disconnect();
    },
  );

  it.each([
    [1008, "Video offer revoked or invalid", false],
    [1008, "Video attachment rejected", false],
    [1008, "", false],
    [1006, "", false],
    [1006, "", true],
  ] as const)("honors control takeover after video close %i %s (streaming %s)", (code, reason, streaming) => {
    const { client, sockets, onDisconnected, onReconnecting } = socketSession();
    client.connect();
    const control = sockets[0];
    control.open();
    const video = openVideo(sockets);
    if (streaming) {
      video.onmessage?.({ data: makeStreamInfoBuffer() });
      video.onmessage?.({ data: makeVideoFramePacket(1, 1n, true) });
    }
    video.triggerClose(code, reason);
    vi.advanceTimersByTime(250);
    expect(control.close).not.toHaveBeenCalled();
    control.triggerClose(1000, "Another connection took over this session");
    vi.advanceTimersByTime(65_000);
    expect(sockets).toHaveLength(2);
    expect(onReconnecting).not.toHaveBeenCalled();
    expect(onDisconnected).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("took over"));
    client.disconnect();
  });

  it("treats a revoked offer as terminal even if the control close is lost", () => {
    const { client, sockets, onReconnecting } = socketSession();
    client.connect();
    sockets[0].open();
    openVideo(sockets).triggerClose(1008, "Video offer revoked or invalid");
    vi.advanceTimersByTime(65_000);
    expect(sockets).toHaveLength(2);
    expect(onReconnecting).not.toHaveBeenCalled();
    client.disconnect();
  });

  it.each(["confirmation", "stream info"])("allows slow capture startup after video %s", (confirmation) => {
    const { client, sockets, onReconnecting, onPipelineMetrics } = socketSession();
    client.connect();
    sockets[0].open();
    vi.advanceTimersByTime(4500);
    expect(sockets).toHaveLength(1);
    const video = openVideo(sockets);
    vi.advanceTimersByTime(4000);
    const data = confirmation === "confirmation"
      ? new Uint8Array([1, MessageType.VideoChannelAttached, 0, 0]).buffer : makeStreamInfoBuffer();
    video.onmessage?.({ data });
    expect(onPipelineMetrics).toHaveBeenLastCalledWith(expect.objectContaining({ transportMode: "dual-ws" }));
    vi.advanceTimersByTime(22_000);
    video.onmessage?.({ data: makeStreamInfoBuffer() });
    video.onmessage?.({ data: makeVideoFramePacket(1, 1n, true) });
    vi.advanceTimersByTime(65_000);
    expect(sockets).toHaveLength(2);
    expect(onReconnecting).not.toHaveBeenCalled();
    client.disconnect();
  });

  it("bounds the first-frame wait independently of repeated stream information", () => {
    const { client, sockets, onReconnecting } = socketSession();
    client.connect();
    sockets[0].open();
    const video = openVideo(sockets);
    video.onmessage?.({ data: makeStreamInfoBuffer() });
    vi.advanceTimersByTime(59_000);
    video.onmessage?.({ data: makeStreamInfoBuffer() });
    vi.advanceTimersByTime(1000);
    expect(onReconnecting).toHaveBeenCalledExactlyOnceWith(1, 1000, expect.stringContaining("first frame"));
    expect(sockets).toHaveLength(2);
    client.disconnect();
  });

  it.each([0, 1])("stops both sockets on displacement from socket %i during attachment", (index) => {
    const { client, sockets, onReconnecting, onDisconnected } = socketSession();
    client.connect();
    sockets[0].open();
    openVideo(sockets);
    sockets[index].triggerClose(1000, "Another connection took over this session");
    expect(sockets[1 - index].close).toHaveBeenCalledTimes(1);
    sockets[1 - index].triggerClose(1006, "");
    vi.advanceTimersByTime(5000);
    expect(sockets).toHaveLength(2);
    expect(onReconnecting).not.toHaveBeenCalled();
    expect(onDisconnected).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("took over"));
  });

  it.each([0, 1])("reconnects once on unexpected loss of streaming socket %i", (index) => {
    const { client, sockets, onReconnecting, onDisconnected } = socketSession();
    client.connect();
    sockets[0].open();
    const video = openVideo(sockets);
    video.onmessage?.({ data: makeStreamInfoBuffer() });
    video.onmessage?.({ data: makeVideoFramePacket(1, 1n, true) });
    sockets[index].triggerClose(1006, "");
    if (index === 1) vi.advanceTimersByTime(500);
    expect(sockets[1 - index].close).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(RECONNECT_BACKOFF_MS[0]);
    sockets[1 - index].triggerClose(1000, "stale");
    expect(onReconnecting).toHaveBeenCalledTimes(1);
    expect(onDisconnected).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(3);
    expect(new URL(sockets[2].url).pathname).toBe("/ws/control");
    expect(new URL(sockets[2].url).searchParams.get("previous")).toBe(new URL(sockets[0].url).searchParams.get("viewer"));
    client.disconnect();
  });

  it("does not reset reconnectAttempt on open+immediate 1011 close, caps backoff, and resets after StreamInfo", () => {
    const { client, sockets, onReconnecting, onDisconnected } = socketSession();
    // Exhaust bounded backoff when onopen is always followed by immediate 1011 close.
    client.connect();
    for (let i = 0; i < RECONNECT_BACKOFF_MS.length; i += 1) {
      const ws = sockets[sockets.length - 1];
      ws.open();
      ws.triggerClose(1011, "pipeline failed");
      expect(onReconnecting).toHaveBeenNthCalledWith(
        i + 1,
        i + 1,
        RECONNECT_BACKOFF_MS[i],
        "pipeline failed (code 1011)",
      );
      vi.advanceTimersByTime(RECONNECT_BACKOFF_MS[i]);
    }
    const cappedWs = sockets[sockets.length - 1];
    cappedWs.open();
    cappedWs.triggerClose(1011, "pipeline failed");
    expect(onReconnecting).toHaveBeenCalledTimes(RECONNECT_BACKOFF_MS.length);
    expect(onDisconnected).toHaveBeenCalledWith("pipeline failed (code 1011)");

    // Fresh reconnect that receives StreamInfo resets backoff back to attempt 1 / 1000ms.
    client.connect();
    const ws1 = sockets[sockets.length - 1];
    ws1.open();
    ws1.triggerClose(1011, "temporary blip");
    expect(onDisconnected).toHaveBeenCalledTimes(2); // reconnectAttempt was still capped

    // Once StreamInfo arrives on a live connection, reconnectAttempt resets to 0.
    client.connect();
    const ws2 = sockets[sockets.length - 1];
    ws2.open();
    const video = openVideo(sockets);
    video.onmessage?.({ data: makeStreamInfoBuffer() });
    video.onmessage?.({ data: makeVideoFramePacket(1, 1n, true) });
    ws2.triggerClose(1011, "after stream info");
    expect(onReconnecting).toHaveBeenLastCalledWith(
      1,
      RECONNECT_BACKOFF_MS[0],
      "after stream info (code 1011)",
    );
  });
});

function makeStreamInfoPacket(opts: {
  codecId: number;
  width: number;
  height: number;
  codecString: string;
}): ArrayBuffer {
  const codecBytes = new TextEncoder().encode(opts.codecString);
  const buf = new ArrayBuffer(STREAM_INFO_HEADER_LEN + codecBytes.byteLength);
  const view = new DataView(buf);
  view.setUint8(0, 1);
  view.setUint8(1, MessageType.StreamInfo);
  view.setUint8(2, opts.codecId);
  view.setUint8(3, 2);
  view.setUint32(4, opts.width, false);
  view.setUint32(8, opts.height, false);
  view.setUint32(12, 60, false);
  view.setUint32(16, 18000, false);
  view.setUint32(20, 24000, false);
  new Uint8Array(buf, STREAM_INFO_HEADER_LEN).set(codecBytes);
  return buf;
}

function makeVideoFramePacket(seq: number, timestampUs: bigint, keyframe = false): ArrayBuffer {
  const buf = new ArrayBuffer(VIDEO_FRAME_HEADER_LEN + 4);
  const view = new DataView(buf);
  view.setUint8(0, 1);
  view.setUint8(1, MessageType.VideoFrame);
  view.setUint8(2, keyframe ? 0x01 : 0x00);
  view.setUint8(3, 0);
  view.setUint32(4, seq, false);
  view.setBigUint64(8, timestampUs, false);
  return buf;
}

function getSentCapabilityFlags(sendMock: ReturnType<typeof vi.fn>): number[] {
  const flags: number[] = [];
  for (const [arg] of sendMock.mock.calls) {
    if (arg instanceof ArrayBuffer && arg.byteLength >= 4) {
      const view = new DataView(arg);
      if (view.getUint8(1) === MessageType.ClientCapabilities) {
        flags.push(view.getUint8(2));
      }
    }
  }
  return flags;
}

describe("MirrorClient HEVC RExt probing, refinement debounce, and backpressure downgrade", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("selects resolution-appropriate HEVC probe codec strings", () => {
    expect(selectHevcProbeCodecs(1920, 1080)).toEqual({
      hevc420: "hvc1.1.6.L120.B0",
      hevc422: "hvc1.4.10.L120.BD.8",
      hevcMain10: "hvc1.2.4.L120.B0",
      hevc444TenBit: "hvc1.4.10.L120.BC.8",
      hevc444EightBit: "hvc1.4.10.L120.BE.8",
    });
    expect(selectHevcProbeCodecs(2560, 1440)).toEqual({
      hevc420: "hvc1.1.6.L153.B0",
      hevc422: "hvc1.4.10.L153.BD.8",
      hevcMain10: "hvc1.2.4.L153.B0",
      hevc444TenBit: "hvc1.4.10.L153.BC.8",
      hevc444EightBit: "hvc1.4.10.L153.BE.8",
    });
    expect(selectHevcProbeCodecs(3840, 2160)).toEqual({
      hevc420: "hvc1.1.6.L153.B0",
      hevc422: "hvc1.4.10.L153.BD.8",
      hevcMain10: "hvc1.2.4.L153.B0",
      hevc444TenBit: "hvc1.4.10.L153.BC.8",
      hevc444EightBit: "hvc1.4.10.L153.BE.8",
    });
  });

  it.each([
    ["hvc1.4.10.L120.BE.8", 0x20],
    ["hvc1.4.10.L120.BC.8", 0x08],
  ] as const)("advertises only the probed 4:4:4 variant %s", async (supported, flag) => {
    const { client, packets } = clipboardSession({}, { initialCodecPreference: "hevc_444" });
    vi.spyOn(MirrorVideoDecoder, "isCodecSupported").mockImplementation(async (codec) => codec === supported);
    await client["ensureCapabilitiesProbedForResolution"](1920, 1080);
    expect(client["probedCaps"]).toMatchObject({
      hevc444TenBit: flag === 0x08, hevc444EightBit: flag === 0x20, hevc422: false, hevcMain10: false,
    });
    expect([...new Uint8Array(packets[0])]).toEqual([1, 6, flag, 5]);
    client.disconnect();
  });

  it.each([
    [4, "hevc_444", "hvc1.4.10.L120.BC.8", 0x33],
    [4, "hevc_444", "hvc1.4.10.L120.BE.8", 0x1b],
    [3, "hevc_main10", "hvc1.2.4.L120.B0", 0x2b],
  ] as const)("withdraws only the rejected profile for stream ID %i", async (codecId, preferred, codecString, flags) => {
    const { client, packets } = clipboardSession({}, { initialCodecPreference: preferred });
    vi.spyOn(MirrorVideoDecoder, "probeVideoCapabilities").mockResolvedValue({
      h264: true, hevc420: true, hevc422: true, hevcMain10: true, hevc444TenBit: true, hevc444EightBit: true,
    });
    vi.spyOn(MirrorVideoDecoder.prototype, "configure").mockImplementation(() => {});
    vi.spyOn(MirrorVideoDecoder, "isCodecSupported").mockResolvedValue(false);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await client["ensureCapabilitiesProbedForResolution"](1920, 1080);
    client["handleBinaryMessage"](makeStreamInfoPacket({ codecId, codecString, width: 1920, height: 1080 }));
    await Promise.resolve();
    expect(packets.map((p) => new DataView(p).getUint8(2))).toEqual([0x3b, flags]);
    await client["ensureCapabilitiesProbedForResolution"](3840, 2160);
    expect(client["probedCaps"]).toMatchObject({ hevc422: true, hevc420: true });
    expect(new DataView(packets.at(-1)!).getUint8(2)).toBe(flags);
    client.disconnect();
  });

  it("ignores delayed HEVC fallback and capability results after disconnect", async () => {
    vi.useFakeTimers();
    vi.spyOn(MirrorVideoDecoder.prototype, "configure").mockImplementation(() => {});
    vi.spyOn(MirrorVideoDecoder, "isCodecSupported").mockResolvedValue(false);
    const onCapabilities = vi.fn();
    const client = createTestClient({ onCapabilitiesProbed: onCapabilities });
    const message = makeStreamInfoPacket({
      codecId: 2,
      width: 3840,
      height: 2160,
      codecString: "hvc1.4.10.L153.BD.8",
    });
    const engine = client as unknown as { handleBinaryMessage: (data: ArrayBuffer) => void };
    engine.handleBinaryMessage(message);
    client.disconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(onCapabilities).not.toHaveBeenCalled();
  });

  it("advertises capabilities on open, probes the stream resolution and debounces codec string refinement", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const sockets: FakeSocket[] = [];
    class FakeSocket {
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = FakeSocket.CONNECTING;
      binaryType = "arraybuffer";
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((event: { code: number; reason: string; wasClean: boolean }) => void) | null = null;
      send = vi.fn();
      close = vi.fn();
      constructor(public url: string) {
        sockets.push(this);
      }
      open(): void {
        this.readyState = FakeSocket.OPEN;
        this.onopen?.();
      }
    }

    const configuredConfigs: VideoDecoderConfig[] = [];
    class FakeVideoDecoder {
      state: CodecState = "unconfigured";
      decodeQueueSize = 0;
      static isConfigSupported = vi.fn().mockResolvedValue({ supported: true });
      configure(config: VideoDecoderConfig): void {
        this.state = "configured";
        configuredConfigs.push(config);
      }
      decode(): void {}
      close(): void {
        this.state = "closed";
      }
    }

    const fakeWindow = {
      location: { protocol: "https:", host: "127.0.0.1:8443" },
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const fakeDocument = {
      hidden: false,
      hasFocus: () => false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    vi.stubGlobal("window", fakeWindow);
    vi.stubGlobal("document", fakeDocument);
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("VideoDecoder", FakeVideoDecoder);

    const probeVideoSpy = vi
      .spyOn(MirrorVideoDecoder, "probeVideoCapabilities")
      .mockResolvedValue({ h264: true, hevc420: true, hevc422: true, hevcMain10: true, hevc444TenBit: true, hevc444EightBit: true });

    const onStreamInfo = vi.fn();
    const canvas = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      focus: vi.fn(),
      setPointerCapture: vi.fn(),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
      getContext: () => null,
    } as unknown as HTMLCanvasElement;

    const client = new MirrorClient({
      canvas,
      wsUrl: "wss://127.0.0.1:8443/ws",
      isInputPaused: () => false,
      onStreamInfo,
    });

    client.connect();
    const ws = sockets[0];
    ws.open();
    expect(probeVideoSpy).toHaveBeenCalledWith(1920, 1080);
    await vi.advanceTimersByTimeAsync(0);
    expect(getSentCapabilityFlags(ws.send)).toEqual([0x3b]);

    const video = openVideo(sockets);
    // First StreamInfo arrives at 4K with default HEVC 4:2:2 codecString.
    video.onmessage?.({
      data: makeStreamInfoPacket({
        codecId: 2,
        width: 3840,
        height: 2160,
        codecString: "hvc1.4.10.L153.BD.8",
      }),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(probeVideoSpy).toHaveBeenCalledTimes(2);
    expect(probeVideoSpy).toHaveBeenCalledWith(3840, 2160);
    expect(configuredConfigs).toHaveLength(1);
    expect(configuredConfigs[0].codec).toBe("hvc1.4.10.L153.BD.8");

    // A level-only refinement preserves the decoder reference chain.
    video.onmessage?.({
      data: makeStreamInfoPacket({
        codecId: 2,
        width: 3840,
        height: 2160,
        codecString: "hvc1.4.10.L150.BD.8",
      }),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(configuredConfigs).toHaveLength(1);
    expect(onStreamInfo).toHaveBeenCalledTimes(2);
    expect(onStreamInfo).toHaveBeenLastCalledWith(
      expect.objectContaining({ codecString: "hvc1.4.10.L150.BD.8" }),
    );

    // Capabilities are independent of the first video packet.
    const client2 = new MirrorClient({
      canvas,
      wsUrl: "wss://127.0.0.1:8443/ws",
      isInputPaused: () => false,
    });
    client2.connect();
    sockets[2].open();
    await vi.advanceTimersByTimeAsync(0);
    expect(probeVideoSpy).toHaveBeenLastCalledWith(1920, 1080);

    client.disconnect();
    client2.disconnect();
  });

  it("downgrades hevc_422 after sustained backpressure in auto mode, but not when explicitly selected", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const sockets: FakeSocket[] = [];
    class FakeSocket {
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = FakeSocket.CONNECTING;
      binaryType = "arraybuffer";
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((event: { code: number; reason: string; wasClean: boolean }) => void) | null = null;
      send = vi.fn();
      close = vi.fn();
      constructor(public url: string) {
        sockets.push(this);
      }
      open(): void {
        this.readyState = FakeSocket.OPEN;
        this.onopen?.();
      }
    }

    class FakeEncodedVideoChunk {
      type: EncodedVideoChunkType;
      timestamp: number;
      constructor(init: EncodedVideoChunkInit) {
        this.type = init.type;
        this.timestamp = init.timestamp;
      }
    }

    class FakeVideoDecoder {
      state: CodecState = "unconfigured";
      decodeQueueSize = 0;
      static isConfigSupported = vi.fn().mockResolvedValue({ supported: true });
      configure(): void {
        this.state = "configured";
      }
      decode(): void {}
      close(): void {
        this.state = "closed";
      }
    }

    const fakeWindow = {
      location: { protocol: "https:", host: "127.0.0.1:8443" },
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const fakeDocument = {
      hidden: false,
      hasFocus: () => false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    vi.stubGlobal("window", fakeWindow);
    vi.stubGlobal("document", fakeDocument);
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("VideoDecoder", FakeVideoDecoder);
    vi.stubGlobal("EncodedVideoChunk", FakeEncodedVideoChunk);

    vi.spyOn(MirrorVideoDecoder, "probeVideoCapabilities").mockResolvedValue({
      h264: true,
      hevc420: true,
      hevc422: true,
      hevcMain10: true,
      hevc444TenBit: true, hevc444EightBit: true,
    });

    const canvas = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      focus: vi.fn(),
      setPointerCapture: vi.fn(),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
      getContext: () => null,
    } as unknown as HTMLCanvasElement;

    const autoClient = new MirrorClient({
      canvas,
      wsUrl: "wss://127.0.0.1:8443/ws",
      initialCodecPreference: "auto",
      isInputPaused: () => false,
    });
    autoClient.connect();
    const autoWs = sockets[0];
    autoWs.open();
    const autoVideo = openVideo(sockets);
    autoVideo.onmessage?.({
      data: makeStreamInfoPacket({
        codecId: 2,
        width: 3840,
        height: 2160,
        codecString: "hvc1.4.10.L153.BD.8",
      }),
    });
    await vi.advanceTimersByTimeAsync(0);

    // Simulate 3 backpressure drops within 15s.
    const autoDecoder = (autoClient as unknown as { decoder: MirrorVideoDecoder }).decoder;
    vi.spyOn(autoDecoder, "decode").mockReturnValue("dropped_backpressure");
    for (let i = 1; i <= 3; i += 1) {
      autoVideo.onmessage?.({ data: makeVideoFramePacket(i, BigInt(i * 16_666)) });
      vi.advanceTimersByTime(1000);
    }
    const autoFlags = getSentCapabilityFlags(autoWs.send);
    expect(autoFlags.length).toBeGreaterThanOrEqual(2);
    // Initial capabilities advertised HEVC 4:2:2; downgraded capabilities clear HEVC 4:2:2 while keeping 4:2:0.
    expect(autoFlags[0] & CAP_FLAG_HEVC_422).toBe(CAP_FLAG_HEVC_422);
    expect(autoFlags[autoFlags.length - 1] & CAP_FLAG_HEVC_422).toBe(0);
    expect(autoFlags[autoFlags.length - 1] & CAP_FLAG_HEVC_420).toBe(CAP_FLAG_HEVC_420);

    // Re-probing on a resolution change must NOT re-enable permanently disabled hevc_422.
    autoVideo.onmessage?.({
      data: makeStreamInfoPacket({
        codecId: 1,
        width: 2560,
        height: 1440,
        codecString: "hvc1.1.6.L153.B0",
      }),
    });
    await vi.advanceTimersByTimeAsync(0);
    const flagsAfterResize = getSentCapabilityFlags(autoWs.send);
    expect(flagsAfterResize[flagsAfterResize.length - 1] & CAP_FLAG_HEVC_422).toBe(0);

    // Explicit hevc_422 preference must NOT auto-downgrade on backpressure.
    const explicitClient = new MirrorClient({
      canvas,
      wsUrl: "wss://127.0.0.1:8443/ws",
      initialCodecPreference: "hevc_422",
      isInputPaused: () => false,
    });
    explicitClient.connect();
    const explicitWs = sockets[2];
    explicitWs.open();
    const explicitVideo = openVideo(sockets);
    explicitVideo.onmessage?.({
      data: makeStreamInfoPacket({
        codecId: 2,
        width: 3840,
        height: 2160,
        codecString: "hvc1.4.10.L153.BD.8",
      }),
    });
    await vi.advanceTimersByTimeAsync(0);
    const explicitDecoder = (explicitClient as unknown as { decoder: MirrorVideoDecoder }).decoder;
    vi.spyOn(explicitDecoder, "decode").mockReturnValue("dropped_backpressure");
    for (let i = 1; i <= 3; i += 1) {
      explicitVideo.onmessage?.({ data: makeVideoFramePacket(i, BigInt(i * 16_666)) });
      vi.advanceTimersByTime(1000);
    }
    const explicitFlags = getSentCapabilityFlags(explicitWs.send);
    expect(explicitFlags).toHaveLength(1);
    expect(explicitFlags[0] & CAP_FLAG_HEVC_422).toBe(CAP_FLAG_HEVC_422);

    autoClient.disconnect();
    explicitClient.disconnect();
  });
});

describe("WebGPU renderer filter selection, init gating, and lossless canvas rebind", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("selects passthrough, catmull-rom, or lanczos2 based on scale ratio and manual override", () => {
    expect(selectActiveFilter(1920, 1080, 1920, 1080, "auto")).toBe("passthrough");
    expect(selectActiveFilter(3840, 2160, 1920, 1080, "auto")).toBe("lanczos2");
    expect(selectActiveFilter(2560, 1440, 1920, 1080, "auto")).toBe("catmull-rom");
    expect(selectActiveFilter(1280, 720, 2560, 1440, "auto")).toBe("catmull-rom");
    expect(selectActiveFilter(1920, 1080, 1920, 1080, "bilinear")).toBe("bilinear");
    expect(selectActiveFilter(1920, 1080, 1920, 1080, "lanczos2")).toBe("lanczos2");
    expect(selectActiveFilter(3840, 2160, 1920, 1080, "catmull-rom")).toBe("catmull-rom");
  });

  it("gates decoder.configure until WebGPU init completes without blocking capability probing, then requests a keyframe", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});

    let resolveInit!: () => void;
    const initPromise = new Promise<void>((resolve) => {
      resolveInit = resolve;
    });
    vi.spyOn(WebGpuVideoRenderer, "isSupported").mockReturnValue(true);
    vi.spyOn(WebGpuVideoRenderer.prototype, "init").mockReturnValue(initPromise);

    const sockets: FakeSocket[] = [];
    class FakeSocket {
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = FakeSocket.CONNECTING;
      binaryType = "arraybuffer";
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((event: { code: number; reason: string; wasClean: boolean }) => void) | null = null;
      send = vi.fn();
      close = vi.fn();
      constructor(public url: string) {
        sockets.push(this);
      }
      open(): void {
        this.readyState = FakeSocket.OPEN;
        this.onopen?.();
      }
    }

    const configuredConfigs: VideoDecoderConfig[] = [];
    class FakeVideoDecoder {
      state: CodecState = "unconfigured";
      decodeQueueSize = 0;
      static isConfigSupported = vi.fn().mockResolvedValue({ supported: true });
      configure(config: VideoDecoderConfig): void {
        this.state = "configured";
        configuredConfigs.push(config);
      }
      decode(): void {}
      close(): void {
        this.state = "closed";
      }
    }

    const fakeWindow = {
      location: { protocol: "https:", host: "127.0.0.1:8443" },
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const fakeDocument = {
      hidden: false,
      hasFocus: () => false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    vi.stubGlobal("window", fakeWindow);
    vi.stubGlobal("document", fakeDocument);
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("VideoDecoder", FakeVideoDecoder);

    const probeVideoSpy = vi
      .spyOn(MirrorVideoDecoder, "probeVideoCapabilities")
      .mockResolvedValue({ h264: true, hevc420: true, hevc422: true, hevcMain10: true, hevc444TenBit: true, hevc444EightBit: true });

    const canvas = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      focus: vi.fn(),
      setPointerCapture: vi.fn(),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
      getContext: () => null,
    } as unknown as HTMLCanvasElement;

    const client = new MirrorClient({
      canvas,
      wsUrl: "wss://127.0.0.1:8443/ws",
      isInputPaused: () => false,
    });
    client.connect();
    const ws = sockets[0];
    ws.open();

    const video = openVideo(sockets);
    // First StreamInfo arrives while WebGPU init is still pending.
    video.onmessage?.({
      data: makeStreamInfoPacket({
        codecId: 2,
        width: 3840,
        height: 2160,
        codecString: "hvc1.4.10.L153.BD.8",
      }),
    });
    // Refined StreamInfo arrives before init completes.
    video.onmessage?.({
      data: makeStreamInfoPacket({
        codecId: 2,
        width: 3840,
        height: 2160,
        codecString: "hvc1.4.10.L153.B0.8",
      }),
    });
    await vi.advanceTimersByTimeAsync(0);

    // Capability probing must NOT wait for renderer.init(), while decoder.configure() IS gated.
    expect(probeVideoSpy).toHaveBeenCalledWith(3840, 2160);
    expect(configuredConfigs).toHaveLength(0);

    // Complete renderer.init() -> configures with latest pendingStreamInfo and requests a keyframe.
    resolveInit();
    await vi.advanceTimersByTimeAsync(0);

    expect(configuredConfigs).toHaveLength(1);
    expect(configuredConfigs[0].codec).toBe("hvc1.4.10.L153.B0.8");
    const sentTypes = ws.send.mock.calls.map(([arg]) =>
      arg instanceof ArrayBuffer ? new DataView(arg).getUint8(1) : -1,
    );
    expect(sentTypes).toContain(MessageType.KeyFrameRequest);

    // Rebinding to a fresh Canvas2D element keeps WebSocket open and requests a keyframe.
    const nextCanvas = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      focus: vi.fn(),
      setPointerCapture: vi.fn(),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 100 }),
      getContext: () => null,
    } as unknown as HTMLCanvasElement;

    ws.send.mockClear();
    client.rebindCanvas(nextCanvas);
    expect(ws.close).not.toHaveBeenCalled();
    expect(client.getRenderDiagnostics().backend).toBe("canvas2d");
    const rebindTypes = ws.send.mock.calls.map(([arg]) =>
      arg instanceof ArrayBuffer ? new DataView(arg).getUint8(1) : -1,
    );
    expect(rebindTypes).toContain(MessageType.KeyFrameRequest);

    client.disconnect();
  });

  it("re-renders locally on CAS sharpness changes without requesting a keyframe, and requests one only on WebGPU scalingMode change", async () => {
    vi.useFakeTimers();
    const sockets: FakeSocket[] = [];
    class FakeSocket {
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = FakeSocket.CONNECTING;
      binaryType = "arraybuffer";
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((event: { code: number; reason: string; wasClean: boolean }) => void) | null = null;
      send = vi.fn();
      close = vi.fn();
      constructor(public url: string) {
        sockets.push(this);
      }
      open(): void {
        this.readyState = FakeSocket.OPEN;
        this.onopen?.();
      }
    }

    const fakeWindow = {
      location: { protocol: "https:", host: "127.0.0.1:8443" },
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const fakeDocument = {
      hidden: false,
      hasFocus: () => false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    vi.stubGlobal("window", fakeWindow);
    vi.stubGlobal("document", fakeDocument);
    vi.stubGlobal("WebSocket", FakeSocket);

    vi.spyOn(WebGpuVideoRenderer, "isSupported").mockReturnValue(true);
    vi.spyOn(WebGpuVideoRenderer.prototype, "init").mockResolvedValue(undefined);
    const rerenderSpy = vi
      .spyOn(WebGpuVideoRenderer.prototype, "rerenderLastFrame")
      .mockReturnValue(true);
    vi.spyOn(MirrorVideoDecoder, "probeVideoCapabilities").mockResolvedValue({
      h264: true,
      hevc420: true,
      hevc422: true,
      hevcMain10: true,
      hevc444TenBit: true, hevc444EightBit: true,
    });

    const canvas = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      focus: vi.fn(),
      setPointerCapture: vi.fn(),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
      getContext: () => null,
    } as unknown as HTMLCanvasElement;

    const client = new MirrorClient({
      canvas,
      wsUrl: "wss://127.0.0.1:8443/ws",
      isInputPaused: () => false,
    });
    client.connect();
    const ws = sockets[0];
    ws.open();
    await vi.advanceTimersByTimeAsync(0);

    ws.send.mockClear();
    rerenderSpy.mockClear();

    // Adjusting CAS sharpness re-renders locally with zero network keyframe requests.
    client.setRendererOptions({ casSharpness: 0.5 });
    client.setRendererOptions({ casSharpness: 0.75 });
    expect(rerenderSpy).toHaveBeenCalledTimes(2);
    const casSentTypes = ws.send.mock.calls.map(([arg]) =>
      arg instanceof ArrayBuffer ? new DataView(arg).getUint8(1) : -1,
    );
    expect(casSentTypes).not.toContain(MessageType.KeyFrameRequest);

    // Changing scalingMode on WebGPU requests a keyframe so Pass 1 re-runs on a still desktop.
    client.setRendererOptions({ scalingMode: "lanczos2" });
    const scaleSentTypes = ws.send.mock.calls.map(([arg]) =>
      arg instanceof ArrayBuffer ? new DataView(arg).getUint8(1) : -1,
    );
    expect(scaleSentTypes).toContain(MessageType.KeyFrameRequest);

    // Setting the same scalingMode again does not send another keyframe request.
    ws.send.mockClear();
    client.setRendererOptions({ scalingMode: "lanczos2" });
    const repeatSentTypes = ws.send.mock.calls.map(([arg]) =>
      arg instanceof ArrayBuffer ? new DataView(arg).getUint8(1) : -1,
    );
    expect(repeatSentTypes).not.toContain(MessageType.KeyFrameRequest);

    client.disconnect();
  });

  it("tracks rx/tx traffic bytes and resets window counters on auto-reconnect without false spikes", async () => {
    vi.useFakeTimers();

    const sockets: FakeSocket[] = [];
    class FakeSocket {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;
      readyState = FakeSocket.CONNECTING;
      binaryType = "blob";
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((event: { code: number; reason: string; wasClean: boolean }) => void) | null =
        null;
      send = vi.fn();
      close = vi.fn();
      constructor(public url: string) {
        sockets.push(this);
      }
      open(): void {
        this.readyState = FakeSocket.OPEN;
        this.onopen?.();
      }
      receive(buf: ArrayBuffer): void {
        this.onmessage?.({ data: buf });
      }
      drop(): void {
        this.readyState = FakeSocket.CLOSED;
        this.onclose?.({ code: 1006, reason: "network lost", wasClean: false });
      }
    }

    const fakeWindow = {
      location: { protocol: "https:", host: "127.0.0.1:8443" },
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const fakeDocument = {
      hidden: false,
      hasFocus: () => false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    vi.stubGlobal("window", fakeWindow);
    vi.stubGlobal("document", fakeDocument);
    vi.stubGlobal("WebSocket", FakeSocket);

    vi.spyOn(WebGpuVideoRenderer, "isSupported").mockReturnValue(false);
    vi.spyOn(MirrorVideoDecoder, "probeVideoCapabilities").mockResolvedValue({
      h264: true,
      hevc420: false,
      hevc422: false,
      hevcMain10: false,
      hevc444TenBit: false, hevc444EightBit: false,
    });

    const canvas = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      focus: vi.fn(),
      setPointerCapture: vi.fn(),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
      getContext: () => ({ drawImage: vi.fn() }),
    } as unknown as HTMLCanvasElement;

    const statsSnapshots: Array<{
      rxKbps: number;
      txKbps: number;
      totalRxBytes: number;
      totalTxBytes: number;
    }> = [];
    const client = new MirrorClient({
      canvas,
      wsUrl: "wss://127.0.0.1:8443/ws",
      isInputPaused: () => false,
      onStats: (s) => {
        statsSnapshots.push({
          rxKbps: s.rxKbps,
          txKbps: s.txKbps,
          totalRxBytes: s.totalRxBytes,
          totalTxBytes: s.totalTxBytes,
        });
      },
    });

    client.connect();
    const ws1 = sockets[0];
    ws1.open();
    await vi.advanceTimersByTimeAsync(0);

    // Receive a 10,000-byte binary frame before the first 500ms stats tick, then drop the socket mid-window.
    const preDropFrame = new ArrayBuffer(10_000);
    ws1.receive(preDropFrame);
    expect(statsSnapshots).toHaveLength(0);

    ws1.drop();
    // Advance past first auto-reconnect backoff.
    await vi.advanceTimersByTimeAsync(RECONNECT_BACKOFF_MS[0]);
    expect(sockets).toHaveLength(2);
    const ws2 = sockets[1];
    ws2.open();
    await vi.advanceTimersByTimeAsync(0);

    // Send an uplink control message and receive a 2,000-byte frame after reconnect, then let one 500ms window elapse.
    client.setQualityPreset("high");
    ws2.receive(new ArrayBuffer(2_000));
    await vi.advanceTimersByTimeAsync(500);

    expect(statsSnapshots.length).toBeGreaterThanOrEqual(1);
    const firstAfterReconnect = statsSnapshots[0];
    // Window rxKbps should reflect only the 2,000 bytes (32 Kbps), NOT the stale 10,000 pre-drop bytes (192 Kbps).
    expect(firstAfterReconnect.rxKbps).toBe(32);
    // Cumulative totalRxBytes preserves both pre-drop and post-reconnect bytes.
    expect(firstAfterReconnect.totalRxBytes).toBe(12_000);
    expect(firstAfterReconnect.totalTxBytes).toBeGreaterThan(0);

    client.disconnect();
  });
});
