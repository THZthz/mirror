import type { ServerMessage } from "../protocol";

export const TRANSPORT_PREFERENCES = ["auto", "webrtc", "wss"] as const;
export type TransportPreference = (typeof TRANSPORT_PREFERENCES)[number];
export type WebSocketMode = "dual-ws" | "single-ws";
export type TransportMode = "webrtc" | WebSocketMode;
export type Channel = "control" | "video" | "single";
export type IpFamily = "IPv4" | "IPv6";

export interface Transport {
  readonly isOpen: boolean;
  readonly bufferedAmount: number;
  send(packet: ArrayBuffer): boolean;
  close(reason: string): void;
}

export interface TransportEvents {
  /** The session socket owns the viewer id even while its data channels are opening. */
  onRegistered(): void;
  onOpen(): void;
  /** Return only a validated packet from the expected channel. */
  onMessage(packet: ArrayBuffer, source: Channel): ServerMessage | undefined;
  onClose(code: number, reason: string): void;
}

export function shouldAutoReconnect(code: number, reason: string, userClosed: boolean): boolean {
  if (userClosed || code === 1000 || code === 1008 || code === 4001 || code === 4003) return false;
  return !/auth|forbidden|permission|declined|screen recording/i.test(reason);
}
