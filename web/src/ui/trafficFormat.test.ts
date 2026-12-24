import { describe, expect, it } from "vitest";
import type { TrafficSample } from "../store/useMirrorStore";
import {
  computeNiceAxisMaxKbps,
  computeTrafficSummary,
  formatBitrate,
  formatBitrateCompact,
  formatBytes,
  formatDurationShort,
} from "./trafficFormat";

describe("trafficFormat helpers", () => {
  it("formats bitrates across Kbps and Mbps ranges without rounding glitches", () => {
    expect(formatBitrate(0)).toBe("0 Kbps");
    expect(formatBitrate(-10)).toBe("0 Kbps");
    expect(formatBitrate(420)).toBe("420 Kbps");
    expect(formatBitrate(999.6)).toBe("1.00 Mbps");
    expect(formatBitrate(1500)).toBe("1.50 Mbps");
    expect(formatBitrate(9999)).toBe("10.0 Mbps");
    expect(formatBitrate(14250)).toBe("14.3 Mbps");

    expect(formatBitrateCompact(0)).toBe("0K");
    expect(formatBitrateCompact(750)).toBe("750K");
    expect(formatBitrateCompact(999.6)).toBe("1.0M");
    expect(formatBitrateCompact(4200)).toBe("4.2M");
    expect(formatBitrateCompact(9960)).toBe("10M");
    expect(formatBitrateCompact(15000)).toBe("15M");
  });

  it("formats byte totals cleanly including 1023.6 carryover boundaries", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1023.6)).toBe("1.00 KB");
    expect(formatBytes(1536)).toBe("1.50 KB");
    expect(formatBytes(1023.6 * 1024)).toBe("1.00 MB");
    expect(formatBytes(25 * 1024 * 1024)).toBe("25.0 MB");
    expect(formatBytes(1.5 * 1024 * 1024 * 1024)).toBe("1.50 GB");
  });

  it("formats short durations for dynamic chart spans", () => {
    expect(formatDurationShort(0)).toBe("0s");
    expect(formatDurationShort(30)).toBe("30s");
    expect(formatDurationShort(60)).toBe("60s");
    expect(formatDurationShort(90)).toBe("1m 30s");
    expect(formatDurationShort(120)).toBe("2m");
  });

  it("computes rolling averages and peaks", () => {
    expect(computeTrafficSummary([])).toEqual({
      avgRxKbps: 0,
      peakRxKbps: 0,
      avgTxKbps: 0,
      peakTxKbps: 0,
    });

    const samples: TrafficSample[] = [
      {
        timestampMs: 1000,
        rxKbps: 2000,
        txKbps: 20,
        videoBitrateKbps: 1900,
        audioBitrateKbps: 96,
        targetBitrateKbps: 9000,
        rttMs: 12,
        fps: 60,
      },
      {
        timestampMs: 1500,
        rxKbps: 6000,
        txKbps: 60,
        videoBitrateKbps: 5800,
        audioBitrateKbps: 96,
        targetBitrateKbps: 9000,
        rttMs: 14,
        fps: 60,
      },
    ];
    expect(computeTrafficSummary(samples)).toEqual({
      avgRxKbps: 4000,
      peakRxKbps: 6000,
      avgTxKbps: 40,
      peakTxKbps: 60,
    });
  });

  it("picks nice Y-axis ceilings with headroom", () => {
    expect(computeNiceAxisMaxKbps(0, 1000)).toBe(1000);
    expect(computeNiceAxisMaxKbps(80, 100)).toBe(100);
    expect(computeNiceAxisMaxKbps(9000, 1000)).toBe(15000);
    expect(computeNiceAxisMaxKbps(18000, 1000)).toBe(25000);
  });
});
