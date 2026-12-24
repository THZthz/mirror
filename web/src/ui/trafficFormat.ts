import type { TrafficSample } from "../store/useMirrorStore";

export interface TrafficSummary {
  avgRxKbps: number;
  peakRxKbps: number;
  avgTxKbps: number;
  peakTxKbps: number;
}

export function formatBitrate(kbps: number): string {
  const safe = Number.isFinite(kbps) && kbps > 0 ? kbps : 0;
  if (Math.round(safe) >= 1000) {
    const mbps = safe / 1000;
    return `${mbps >= 9.995 ? mbps.toFixed(1) : mbps.toFixed(2)} Mbps`;
  }
  return `${Math.round(safe)} Kbps`;
}

export function formatBitrateCompact(kbps: number): string {
  const safe = Number.isFinite(kbps) && kbps > 0 ? kbps : 0;
  if (Math.round(safe) >= 1000) {
    const mbps = safe / 1000;
    return `${mbps >= 9.95 ? mbps.toFixed(0) : mbps.toFixed(1)}M`;
  }
  return `${Math.round(safe)}K`;
}

export function formatBytes(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (Math.round(safe) < 1024) {
    return `${Math.round(safe)} B`;
  }
  const units = ["KB", "MB", "GB", "TB"];
  let value = safe / 1024;
  let unitIdx = 0;
  while (
    unitIdx < units.length - 1 &&
    (value >= 1024 || (value >= 100 && Math.round(value) >= 1024))
  ) {
    value /= 1024;
    unitIdx += 1;
  }
  const formatted =
    value >= 99.95
      ? value.toFixed(0)
      : value >= 9.995
        ? value.toFixed(1)
        : value.toFixed(2);
  return `${formatted} ${units[unitIdx]}`;
}

export function formatDurationShort(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : 0;
  if (safe <= 60) {
    return `${safe}s`;
  }
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return secs === 0 ? `${mins}m` : `${mins}m ${secs}s`;
}

export function computeTrafficSummary(samples: readonly TrafficSample[]): TrafficSummary {
  if (samples.length === 0) {
    return { avgRxKbps: 0, peakRxKbps: 0, avgTxKbps: 0, peakTxKbps: 0 };
  }
  let sumRx = 0;
  let peakRx = 0;
  let sumTx = 0;
  let peakTx = 0;
  for (const s of samples) {
    const rx = Number.isFinite(s.rxKbps) && s.rxKbps > 0 ? s.rxKbps : 0;
    const tx = Number.isFinite(s.txKbps) && s.txKbps > 0 ? s.txKbps : 0;
    sumRx += rx;
    if (rx > peakRx) peakRx = rx;
    sumTx += tx;
    if (tx > peakTx) peakTx = tx;
  }
  return {
    avgRxKbps: Math.round(sumRx / samples.length),
    peakRxKbps: Math.round(peakRx),
    avgTxKbps: Math.round(sumTx / samples.length),
    peakTxKbps: Math.round(peakTx),
  };
}

const NICE_STEPS_KBPS = [
  50,
  100,
  250,
  500,
  1000,
  2000,
  4000,
  6000,
  10000,
  15000,
  20000,
  25000,
  30000,
  40000,
  50000,
  75000,
  100000,
];

export function computeNiceAxisMaxKbps(maxKbps: number, minFloorKbps = 500): number {
  const target = Math.max(minFloorKbps, Number.isFinite(maxKbps) ? maxKbps * 1.15 : minFloorKbps);
  for (const step of NICE_STEPS_KBPS) {
    if (step >= target) {
      return step;
    }
  }
  return Math.ceil(target / 25000) * 25000;
}
