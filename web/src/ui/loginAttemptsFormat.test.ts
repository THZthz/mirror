import { describe, expect, it } from "vitest";
import {
  filterLoginAttempts,
  formatAbsoluteTimestamp,
  formatRelativeTime,
  outcomeBadgeMeta,
  summarizeUserAgent,
  type LoginAttemptRecord,
} from "./loginAttemptsFormat";

const SAMPLE_ATTEMPTS: LoginAttemptRecord[] = [
  { timestamp_ms: 4000, client_ip: "127.0.0.1", outcome: "succeeded", user_agent: "Chrome/135" },
  { timestamp_ms: 3000, client_ip: "10.0.0.2", outcome: "rate_limited", user_agent: "curl/8.7.1" },
  { timestamp_ms: 2000, client_ip: "10.0.0.2", outcome: "invalid_credentials", user_agent: null },
  { timestamp_ms: 1000, client_ip: "10.0.0.3", outcome: "concurrency_limited" },
];

describe("loginAttemptsFormat helpers", () => {
  it("filters login attempts by all, succeeded, and failed/blocked", () => {
    expect(filterLoginAttempts(SAMPLE_ATTEMPTS, "all")).toHaveLength(4);
    expect(filterLoginAttempts(SAMPLE_ATTEMPTS, "succeeded").map((a) => a.timestamp_ms)).toEqual([
      4000,
    ]);
    expect(filterLoginAttempts(SAMPLE_ATTEMPTS, "failed").map((a) => a.timestamp_ms)).toEqual([
      3000, 2000, 1000,
    ]);
  });

  it("formats relative timestamps across seconds, minutes, hours, and days", () => {
    const now = 1_700_000_000_000;
    expect(formatRelativeTime(0, now)).toBe("—");
    expect(formatRelativeTime(now - 2_000, now)).toBe("just now");
    expect(formatRelativeTime(now - 42_000, now)).toBe("42s ago");
    expect(formatRelativeTime(now - 5 * 60_000, now)).toBe("5m ago");
    expect(formatRelativeTime(now - 3 * 3600_000, now)).toBe("3h ago");
    expect(formatRelativeTime(now - 2 * 86400_000, now)).toBe("2d ago");
  });

  it("formats absolute timestamps cleanly and handles invalid values", () => {
    expect(formatAbsoluteTimestamp(0)).toBe("—");
    expect(formatAbsoluteTimestamp(Number.NaN)).toBe("—");
    expect(formatAbsoluteTimestamp(1_700_000_000_000)).toMatch(
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/,
    );
  });

  it("summarizes common browser user agents and preserves short CLI agents", () => {
    expect(summarizeUserAgent(null)).toBe("");
    expect(
      summarizeUserAgent(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36",
      ),
    ).toBe("Chrome · macOS");
    expect(
      summarizeUserAgent(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/135.0.0.0 Safari/537.36 Edg/135.0.0.0",
      ),
    ).toBe("Edge · Windows");
    expect(
      summarizeUserAgent(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1",
      ),
    ).toBe("Safari · iOS");
    expect(summarizeUserAgent("curl/8.7.1")).toBe("curl/8.7.1");
  });

  it("maps each outcome to a badge label and tone", () => {
    expect(outcomeBadgeMeta("succeeded")).toEqual({ label: "Success", tone: "success" });
    expect(outcomeBadgeMeta("invalid_credentials")).toEqual({ label: "Failed", tone: "danger" });
    expect(outcomeBadgeMeta("rate_limited")).toEqual({ label: "Rate limited", tone: "warning" });
    expect(outcomeBadgeMeta("concurrency_limited")).toEqual({ label: "Busy", tone: "warning" });
  });
});
