import { useCallback, useEffect, useMemo, useState } from "react";
import { RefreshCw, ShieldCheck } from "lucide-react";
import {
  filterLoginAttempts,
  formatAbsoluteTimestamp,
  formatRelativeTime,
  outcomeBadgeMeta,
  summarizeUserAgent,
  type LoginAttemptFilter,
  type LoginAttemptSnapshot,
  type OutcomeBadgeMeta,
} from "./loginAttemptsFormat";

const FILTER_MODES: { value: LoginAttemptFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "failed", label: "Failed" },
  { value: "succeeded", label: "Success" },
];

function badgeClassName(tone: OutcomeBadgeMeta["tone"]): string {
  switch (tone) {
    case "success":
      return "border-[#81C995]/30 bg-[#133322] text-[#81C995]";
    case "danger":
      return "border-[#F28B82]/30 bg-[#3B1B1B] text-[#F28B82]";
    case "warning":
      return "border-[#FDD663]/30 bg-[#3A2E14] text-[#FDD663]";
  }
}

interface LoginAttemptsCardProps {
  open: boolean;
}

export function LoginAttemptsCard({ open }: LoginAttemptsCardProps) {
  const [snapshot, setSnapshot] = useState<LoginAttemptSnapshot | null>(null);
  const [filter, setFilter] = useState<LoginAttemptFilter>("all");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadAttempts = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const resp = await fetch("/api/login-attempts", {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        signal,
      });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const data = (await resp.json()) as LoginAttemptSnapshot;
      setSnapshot(data);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return;
      }
      setError("Failed to load login history");
    } finally {
      if (!signal?.aborted) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!open) {
      return;
    }
    const controller = new AbortController();
    void loadAttempts(controller.signal);
    return () => controller.abort();
  }, [open, loadAttempts]);

  const visibleAttempts = useMemo(
    () => filterLoginAttempts(snapshot?.attempts ?? [], filter),
    [snapshot, filter],
  );

  const counts = snapshot?.counts ?? { total: 0, succeeded: 0, failed: 0, blocked: 0 };

  return (
    <section
      data-testid="login-attempts-card"
      className="space-y-3 rounded-2xl bg-[#282A2C] p-4"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <ShieldCheck className="h-3.5 w-3.5 text-[#A8C7FA]" strokeWidth={2} aria-hidden="true" />
          <h3 className="text-xs font-medium tracking-[0.01em] text-[#E3E3E3]">
            Login Attempts
          </h3>
        </div>
        <div className="flex items-center gap-1.5">
          <div className="inline-flex divide-x divide-[#444746] overflow-hidden rounded-full border border-[#444746] bg-[#1E1F20]">
            {FILTER_MODES.map((item) => {
              const active = filter === item.value;
              return (
                <button
                  key={item.value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setFilter(item.value)}
                  className={`px-2.5 py-0.5 text-[11px] font-medium transition-colors focus-visible:z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#A8C7FA] ${
                    active
                      ? "bg-[#004A77] text-[#C2E7FF]"
                      : "text-[#C4C7C5] hover:bg-[#333537] hover:text-[#E3E3E3]"
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </div>
          <button
            type="button"
            onClick={() => void loadAttempts()}
            disabled={loading}
            title="Refresh login attempts"
            aria-label="Refresh login attempts"
            className="inline-flex h-6 w-6 items-center justify-center rounded-full border border-[#444746] bg-[#1E1F20] text-[#C4C7C5] transition-colors hover:bg-[#333537] hover:text-[#E3E3E3] disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#A8C7FA]"
          >
            <RefreshCw
              className={`h-3 w-3 ${loading ? "animate-spin" : ""}`}
              strokeWidth={2}
              aria-hidden="true"
            />
          </button>
        </div>
      </div>

      {/* KPI Summary Tiles */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <div className="rounded-xl border border-[#333537] bg-[#1E1F20] px-2.5 py-2">
          <div className="text-[10px] text-[#C4C7C5]">Total</div>
          <div
            data-testid="login-attempts-total"
            className="mt-0.5 font-mono text-xs font-medium text-[#E3E3E3] tabular-nums"
          >
            {counts.total}
          </div>
        </div>

        <div className="rounded-xl border border-[#333537] bg-[#1E1F20] px-2.5 py-2">
          <div className="text-[10px] text-[#C4C7C5]">Succeeded</div>
          <div
            data-testid="login-attempts-succeeded"
            className="mt-0.5 font-mono text-xs font-medium text-[#81C995] tabular-nums"
          >
            {counts.succeeded}
          </div>
        </div>

        <div className="rounded-xl border border-[#333537] bg-[#1E1F20] px-2.5 py-2">
          <div className="text-[10px] text-[#C4C7C5]">Failed</div>
          <div
            data-testid="login-attempts-failed"
            className="mt-0.5 font-mono text-xs font-medium text-[#F28B82] tabular-nums"
          >
            {counts.failed}
          </div>
        </div>

        <div className="rounded-xl border border-[#333537] bg-[#1E1F20] px-2.5 py-2">
          <div className="text-[10px] text-[#C4C7C5]">Blocked</div>
          <div
            data-testid="login-attempts-blocked"
            className="mt-0.5 font-mono text-xs font-medium text-[#FDD663] tabular-nums"
          >
            {counts.blocked}
          </div>
        </div>
      </div>

      {/* Attempt History List */}
      <div className="rounded-xl border border-[#333537] bg-[#131314] p-2">
        {error ? (
          <div className="py-5 text-center text-[11px] text-[#F28B82]">{error}</div>
        ) : loading && !snapshot ? (
          <div className="py-5 text-center text-[11px] text-[#8E918F]">
            Loading login history…
          </div>
        ) : visibleAttempts.length === 0 ? (
          <div className="py-5 text-center text-[11px] text-[#8E918F]">
            {counts.total === 0
              ? "No login attempts recorded since install."
              : "No login attempts match this filter."}
          </div>
        ) : (
          <ul
            data-testid="login-attempts-list"
            className="md-scroll max-h-[210px] divide-y divide-[#282A2C] overflow-y-auto pr-1"
          >
            {visibleAttempts.map((entry, idx) => {
              const badge = outcomeBadgeMeta(entry.outcome);
              const uaSummary = summarizeUserAgent(entry.user_agent);
              const absoluteTime = formatAbsoluteTimestamp(entry.timestamp_ms);
              const relativeTime = formatRelativeTime(entry.timestamp_ms);
              return (
                <li
                  key={`${entry.timestamp_ms}-${entry.client_ip}-${entry.outcome}-${idx}`}
                  className="flex items-center justify-between gap-2 py-1.5 first:pt-0.5 last:pb-0.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span
                        className={`inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[10px] font-medium ${badgeClassName(
                          badge.tone,
                        )}`}
                      >
                        {badge.label}
                      </span>
                      <span className="truncate font-mono text-[11px] text-[#E3E3E3]">
                        {entry.client_ip}
                      </span>
                    </div>
                    {uaSummary && (
                      <div
                        title={entry.user_agent ?? undefined}
                        className="mt-0.5 truncate text-[10px] text-[#8E918F]"
                      >
                        {uaSummary}
                      </div>
                    )}
                  </div>
                  <time
                    dateTime={new Date(entry.timestamp_ms).toISOString()}
                    title={absoluteTime}
                    className="shrink-0 font-mono text-[10px] text-[#C4C7C5] tabular-nums"
                  >
                    {relativeTime}
                  </time>
                </li>
              );
            })}
          </ul>
        )}

        {/* Footer metadata */}
        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 border-t border-[#282A2C] pt-1.5 font-mono text-[10px] text-[#8E918F] tabular-nums">
          <span>
            {snapshot
              ? `Since ${formatAbsoluteTimestamp(snapshot.started_at_ms)}`
              : "Since agent install"}
          </span>
          {snapshot && counts.total > snapshot.attempts.length && (
            <span>
              Showing latest {snapshot.attempts.length} of {counts.total}
            </span>
          )}
        </div>
      </div>
    </section>
  );
}
