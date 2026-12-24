export type LoginAttemptOutcome =
  | "succeeded"
  | "invalid_credentials"
  | "rate_limited"
  | "concurrency_limited";

export interface LoginAttemptRecord {
  timestamp_ms: number;
  client_ip: string;
  outcome: LoginAttemptOutcome;
  user_agent?: string | null;
}

export interface LoginAttemptCounts {
  total: number;
  succeeded: number;
  failed: number;
  blocked: number;
}

export interface LoginAttemptSnapshot {
  started_at_ms: number;
  counts: LoginAttemptCounts;
  max_retained: number;
  attempts: LoginAttemptRecord[];
}

export type LoginAttemptFilter = "all" | "failed" | "succeeded";

export function filterLoginAttempts(
  attempts: readonly LoginAttemptRecord[],
  filter: LoginAttemptFilter,
): LoginAttemptRecord[] {
  if (filter === "all") {
    return [...attempts];
  }
  if (filter === "succeeded") {
    return attempts.filter((a) => a.outcome === "succeeded");
  }
  return attempts.filter((a) => a.outcome !== "succeeded");
}

export function formatRelativeTime(timestampMs: number, nowMs: number = Date.now()): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) {
    return "—";
  }
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 5) {
    return "just now";
  }
  if (diffSec < 60) {
    return `${diffSec}s ago`;
  }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return `${diffMin}m ago`;
  }
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) {
    return `${diffHr}h ago`;
  }
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

export function formatAbsoluteTimestamp(timestampMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) {
    return "—";
  }
  const d = new Date(timestampMs);
  if (Number.isNaN(d.getTime())) {
    return "—";
  }
  const year = d.getFullYear();
  const month = pad2(d.getMonth() + 1);
  const day = pad2(d.getDate());
  const hour = pad2(d.getHours());
  const min = pad2(d.getMinutes());
  const sec = pad2(d.getSeconds());
  return `${year}-${month}-${day} ${hour}:${min}:${sec}`;
}

export function summarizeUserAgent(ua: string | null | undefined): string {
  if (!ua) {
    return "";
  }
  const trimmed = ua.trim();
  if (!trimmed) {
    return "";
  }

  let browser: string | null = null;
  if (/Edg\//i.test(trimmed)) {
    browser = "Edge";
  } else if (/OPR\//i.test(trimmed)) {
    browser = "Opera";
  } else if (/Chrome\//i.test(trimmed) || /CriOS\//i.test(trimmed)) {
    browser = "Chrome";
  } else if (/Firefox\//i.test(trimmed) || /FxiOS\//i.test(trimmed)) {
    browser = "Firefox";
  } else if (/Safari\//i.test(trimmed)) {
    browser = "Safari";
  }

  let os: string | null = null;
  if (/iPhone|iPad|iPod/i.test(trimmed)) {
    os = "iOS";
  } else if (/Android/i.test(trimmed)) {
    os = "Android";
  } else if (/Mac OS X|Macintosh/i.test(trimmed)) {
    os = "macOS";
  } else if (/Windows/i.test(trimmed)) {
    os = "Windows";
  } else if (/Linux/i.test(trimmed)) {
    os = "Linux";
  }

  if (browser && os) {
    return `${browser} · ${os}`;
  }
  if (browser) {
    return browser;
  }
  return trimmed.length > 36 ? `${trimmed.slice(0, 35)}…` : trimmed;
}

export interface OutcomeBadgeMeta {
  label: string;
  tone: "success" | "danger" | "warning";
}

export function outcomeBadgeMeta(outcome: LoginAttemptOutcome): OutcomeBadgeMeta {
  switch (outcome) {
    case "succeeded":
      return { label: "Success", tone: "success" };
    case "invalid_credentials":
      return { label: "Failed", tone: "danger" };
    case "rate_limited":
      return { label: "Rate limited", tone: "warning" };
    case "concurrency_limited":
      return { label: "Busy", tone: "warning" };
  }
}
