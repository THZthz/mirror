const MAGIC = 0x4d;
const VERSION = 1;
const HEADER_LEN = 10;
export const MAX_CHUNK_PAYLOAD = 16 * 1024 - HEADER_LEN;
export const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

/** One binary DataChannel frame per chunk. An empty list signals an invalid message size. */
export function chunkMessage(id: number, payload: ArrayBuffer | Uint8Array): ArrayBuffer[] {
  if (!payload.byteLength || payload.byteLength > MAX_MESSAGE_BYTES) return [];
  const bytes = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  const count = Math.ceil(bytes.length / MAX_CHUNK_PAYLOAD);
  const frames: ArrayBuffer[] = [];
  for (let index = 0; index < count; index++) {
    const start = index * MAX_CHUNK_PAYLOAD;
    const part = bytes.subarray(start, start + MAX_CHUNK_PAYLOAD);
    const frame = new ArrayBuffer(HEADER_LEN + part.length);
    const header = new DataView(frame);
    header.setUint8(0, MAGIC);
    header.setUint8(1, VERSION);
    header.setUint32(2, id);
    header.setUint16(6, index);
    header.setUint16(8, count);
    new Uint8Array(frame, HEADER_LEN).set(part);
    frames.push(frame);
  }
  return frames;
}

/** One instance per ordered channel. A framing error is fatal to the channel. */
export class ChunkReassembler {
  private readonly limit: number;
  private expectedId: number | null = null;
  private count = 0;
  private readonly pending: Uint8Array[] = [];

  constructor(limit = MAX_MESSAGE_BYTES) {
    this.limit = limit > 0 ? Math.min(limit, MAX_MESSAGE_BYTES) : 0;
  }

  push(frame: ArrayBuffer | Uint8Array): ArrayBuffer | null {
    const bytes = frame instanceof Uint8Array ? frame : new Uint8Array(frame);
    if (bytes.length <= HEADER_LEN || bytes[0] !== MAGIC || bytes[1] !== VERSION) {
      throw new Error("invalid chunk header or payload length");
    }
    const header = new DataView(bytes.buffer, bytes.byteOffset, HEADER_LEN);
    const id = header.getUint32(2);
    const index = header.getUint16(6);
    const count = header.getUint16(8);
    const part = bytes.subarray(HEADER_LEN);
    const more = index + 1 < count;
    if (index >= count || part.length > MAX_CHUNK_PAYLOAD || (more && part.length !== MAX_CHUNK_PAYLOAD)) {
      throw new Error("invalid chunk header or payload length");
    }
    // Every pending part is full. Never allocate based on the advertised count.
    const received = this.pending.length * MAX_CHUNK_PAYLOAD;
    if (count > Math.ceil(this.limit / MAX_CHUNK_PAYLOAD) || received + part.length > this.limit) {
      throw new Error("chunked message exceeds channel limit");
    }
    if ((this.expectedId !== null && id !== this.expectedId) ||
        index !== this.pending.length || (index > 0 && count !== this.count)) {
      throw new Error("duplicate, skipped or interleaved chunk");
    }
    if (more) {
      this.expectedId = id;
      this.count = count;
      this.pending.push(part);
      return null;
    }

    this.expectedId = (id + 1) >>> 0;
    if (!index) return part.slice().buffer;
    const message = new Uint8Array(received + part.length);
    for (let i = 0; i < this.pending.length; i++) {
      message.set(this.pending[i], i * MAX_CHUNK_PAYLOAD);
    }
    this.pending.length = 0;
    message.set(part, received);
    return message.buffer;
  }
}
