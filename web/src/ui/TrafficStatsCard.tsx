import { type MouseEvent, useId, useMemo, useState } from "react";
import { Activity, ArrowDown, ArrowUp, RotateCcw } from "lucide-react";
import { type TrafficSample, useMirrorStore } from "../store/useMirrorStore";
import {
  computeNiceAxisMaxKbps,
  computeTrafficSummary,
  formatBitrate,
  formatBitrateCompact,
  formatBytes,
  formatDurationShort,
} from "./trafficFormat";

type TrafficViewMode = "all" | "rx" | "tx";

const VIEW_MODES: { value: TrafficViewMode; label: string }[] = [
  { value: "all", label: "All" },
  { value: "rx", label: "Downlink" },
  { value: "tx", label: "Uplink" },
];

const DEFAULT_WINDOW_SEC = 60;
const CHART_W = 460;
const CHART_H = 124;
const PAD_LEFT = 36;
const PAD_RIGHT = 6;
const PAD_TOP = 10;
const PAD_BOTTOM = 18;
const PLOT_W = CHART_W - PAD_LEFT - PAD_RIGHT;
const PLOT_H = CHART_H - PAD_TOP - PAD_BOTTOM;

function buildSeriesPath(
  samples: readonly TrafficSample[],
  pick: (s: TrafficSample) => number,
  axisMaxKbps: number,
  windowSpanSec: number,
): { linePath: string; areaPath: string; points: { x: number; y: number }[] } {
  if (samples.length === 0) {
    return { linePath: "", areaPath: "", points: [] };
  }
  const latestTs = samples[samples.length - 1].timestampMs;
  const windowSpanMs = Math.max(1000, windowSpanSec * 1000);
  const baselineY = PAD_TOP + PLOT_H;
  const points = samples.map((sample) => {
    const ageMs = Math.max(0, latestTs - sample.timestampMs);
    const xRatio = Math.max(0, Math.min(1, 1 - ageMs / windowSpanMs));
    const x = PAD_LEFT + xRatio * PLOT_W;
    const val = Math.max(0, pick(sample));
    const ratio = Math.min(1, val / axisMaxKbps);
    const y = baselineY - ratio * PLOT_H;
    return { x, y };
  });

  const linePath = points
    .map((pt, i) => `${i === 0 ? "M" : "L"}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`)
    .join(" ");

  const first = points[0];
  const last = points[points.length - 1];
  const areaPath =
    points.length >= 2
      ? `${linePath} L${last.x.toFixed(1)},${baselineY.toFixed(1)} L${first.x.toFixed(1)},${baselineY.toFixed(1)} Z`
      : "";

  return { linePath, areaPath, points };
}

export function TrafficStatsCard() {
  const stats = useMirrorStore((s) => s.stats);
  const trafficHistory = useMirrorStore((s) => s.trafficHistory);
  const trafficBytesOffset = useMirrorStore((s) => s.trafficBytesOffset);
  const resetTrafficHistory = useMirrorStore((s) => s.resetTrafficHistory);

  const gradIdPrefix = useId();
  const rxGradId = `${gradIdPrefix}-rx-fill`;
  const txGradId = `${gradIdPrefix}-tx-fill`;

  const [viewMode, setViewMode] = useState<TrafficViewMode>("all");
  const [hoverRatio, setHoverRatio] = useState<number | null>(null);

  const summary = useMemo(() => computeTrafficSummary(trafficHistory), [trafficHistory]);

  const sessionRxBytes = Math.max(0, stats.totalRxBytes - trafficBytesOffset.rx);
  const sessionTxBytes = Math.max(0, stats.totalTxBytes - trafficBytesOffset.tx);
  const sessionTotalBytes = sessionRxBytes + sessionTxBytes;

  const windowSpanSec = useMemo(() => {
    if (trafficHistory.length < 2) {
      return DEFAULT_WINDOW_SEC;
    }
    const oldest = trafficHistory[0];
    const latest = trafficHistory[trafficHistory.length - 1];
    const observedSec = Math.max(0, (latest.timestampMs - oldest.timestampMs) / 1000);
    return Math.max(DEFAULT_WINDOW_SEC, Math.ceil(observedSec));
  }, [trafficHistory]);

  const axisMaxKbps = useMemo(() => {
    let maxVal = 0;
    for (const s of trafficHistory) {
      if (viewMode === "tx") {
        if (s.txKbps > maxVal) maxVal = s.txKbps;
      } else if (viewMode === "rx") {
        if (s.rxKbps > maxVal) maxVal = s.rxKbps;
      } else {
        if (s.rxKbps > maxVal) maxVal = s.rxKbps;
        if (s.txKbps > maxVal) maxVal = s.txKbps;
      }
    }
    if (viewMode !== "tx" && stats.targetBitrateKbps > 0) {
      maxVal = Math.max(maxVal, stats.targetBitrateKbps);
    }
    const floor = viewMode === "tx" ? 100 : 1000;
    return computeNiceAxisMaxKbps(maxVal, floor);
  }, [trafficHistory, viewMode, stats.targetBitrateKbps]);

  const rxSeries = useMemo(
    () => buildSeriesPath(trafficHistory, (s) => s.rxKbps, axisMaxKbps, windowSpanSec),
    [trafficHistory, axisMaxKbps, windowSpanSec],
  );
  const txSeries = useMemo(
    () => buildSeriesPath(trafficHistory, (s) => s.txKbps, axisMaxKbps, windowSpanSec),
    [trafficHistory, axisMaxKbps, windowSpanSec],
  );

  const targetLineY = useMemo(() => {
    if (viewMode === "tx" || stats.targetBitrateKbps <= 0) {
      return null;
    }
    const ratio = Math.min(1, stats.targetBitrateKbps / axisMaxKbps);
    return PAD_TOP + PLOT_H - ratio * PLOT_H;
  }, [viewMode, stats.targetBitrateKbps, axisMaxKbps]);

  const hoverIndex = useMemo(() => {
    if (hoverRatio === null || rxSeries.points.length === 0) {
      return null;
    }
    const targetX = PAD_LEFT + hoverRatio * PLOT_W;
    const firstX = rxSeries.points[0].x;
    if (targetX < firstX - 8) {
      return null;
    }
    let bestIdx = 0;
    let bestDist = Math.abs(rxSeries.points[0].x - targetX);
    for (let i = 1; i < rxSeries.points.length; i += 1) {
      const dist = Math.abs(rxSeries.points[i].x - targetX);
      if (dist <= bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    return bestIdx;
  }, [hoverRatio, rxSeries.points]);

  const hoveredSample =
    hoverIndex !== null && hoverIndex >= 0 && hoverIndex < trafficHistory.length
      ? trafficHistory[hoverIndex]
      : null;

  const hoveredAgeSec = useMemo(() => {
    if (!hoveredSample || trafficHistory.length === 0) return null;
    const latest = trafficHistory[trafficHistory.length - 1];
    return Math.max(0, Math.round((latest.timestampMs - hoveredSample.timestampMs) / 1000));
  }, [hoveredSample, trafficHistory]);

  function handleChartMouseMove(e: MouseEvent<SVGSVGElement>) {
    if (trafficHistory.length === 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const svgX = ((e.clientX - rect.left) / rect.width) * CHART_W;
    if (svgX < PAD_LEFT || svgX > PAD_LEFT + PLOT_W) {
      setHoverRatio(null);
      return;
    }
    setHoverRatio((svgX - PAD_LEFT) / PLOT_W);
  }

  function handleChartMouseLeave() {
    setHoverRatio(null);
  }

  function handleReset() {
    setHoverRatio(null);
    resetTrafficHistory();
  }

  const activeRxKbps = hoveredSample ? hoveredSample.rxKbps : stats.rxKbps;
  const activeTxKbps = hoveredSample ? hoveredSample.txKbps : stats.txKbps;
  const showRx = viewMode === "all" || viewMode === "rx";
  const showTx = viewMode === "all" || viewMode === "tx";
  const hoveredPoint =
    hoverIndex !== null
      ? showRx
        ? rxSeries.points[hoverIndex]
        : txSeries.points[hoverIndex]
      : null;
  const hoveredTxPoint = hoverIndex !== null && showTx ? txSeries.points[hoverIndex] : null;
  const xAxisY = PAD_TOP + PLOT_H + 13;

  return (
    <section
      data-testid="traffic-stats-card"
      className="space-y-3 rounded-2xl bg-[#282A2C] p-4"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Activity className="h-3.5 w-3.5 text-[#A8C7FA]" strokeWidth={2} aria-hidden="true" />
          <h3 className="text-xs font-medium tracking-[0.01em] text-[#E3E3E3]">
            Traffic Statistics
          </h3>
        </div>
        <div className="flex items-center gap-1.5">
          <div className="inline-flex divide-x divide-[#444746] overflow-hidden rounded-full border border-[#444746] bg-[#1E1F20]">
            {VIEW_MODES.map((item) => {
              const active = viewMode === item.value;
              return (
                <button
                  key={item.value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setViewMode(item.value)}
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
            onClick={handleReset}
            disabled={trafficHistory.length === 0 && sessionTotalBytes === 0}
            title="Reset traffic chart and session counters"
            aria-label="Reset traffic statistics"
            className="inline-flex h-6 w-6 items-center justify-center rounded-full border border-[#444746] bg-[#1E1F20] text-[#C4C7C5] transition-colors hover:bg-[#333537] hover:text-[#E3E3E3] disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#A8C7FA]"
          >
            <RotateCcw className="h-3 w-3" strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* KPI Summary Tiles */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <div className="rounded-xl border border-[#333537] bg-[#1E1F20] px-2.5 py-2">
          <div className="flex items-center gap-1 text-[10px] text-[#C4C7C5]">
            <ArrowDown className="h-3 w-3 text-[#A8C7FA]" strokeWidth={2.25} aria-hidden="true" />
            <span>Downlink</span>
          </div>
          <div
            data-testid="traffic-rx-rate"
            className="mt-0.5 font-mono text-xs font-medium text-[#E3E3E3] tabular-nums"
          >
            {formatBitrate(activeRxKbps)}
          </div>
        </div>

        <div className="rounded-xl border border-[#333537] bg-[#1E1F20] px-2.5 py-2">
          <div className="flex items-center gap-1 text-[10px] text-[#C4C7C5]">
            <ArrowUp className="h-3 w-3 text-[#81C995]" strokeWidth={2.25} aria-hidden="true" />
            <span>Uplink</span>
          </div>
          <div
            data-testid="traffic-tx-rate"
            className="mt-0.5 font-mono text-xs font-medium text-[#E3E3E3] tabular-nums"
          >
            {formatBitrate(activeTxKbps)}
          </div>
        </div>

        <div className="rounded-xl border border-[#333537] bg-[#1E1F20] px-2.5 py-2">
          <div className="text-[10px] text-[#C4C7C5]">
            {viewMode === "tx" ? "Avg / Peak TX" : "Avg / Peak RX"}
          </div>
          <div className="mt-0.5 font-mono text-xs font-medium text-[#E3E3E3] tabular-nums">
            {viewMode === "tx"
              ? `${formatBitrateCompact(summary.avgTxKbps)} / ${formatBitrateCompact(summary.peakTxKbps)}`
              : `${formatBitrateCompact(summary.avgRxKbps)} / ${formatBitrateCompact(summary.peakRxKbps)}`}
          </div>
        </div>

        <div
          className="rounded-xl border border-[#333537] bg-[#1E1F20] px-2.5 py-2"
          title={`Downlink: ${formatBytes(sessionRxBytes)} · Uplink: ${formatBytes(sessionTxBytes)}`}
        >
          <div className="text-[10px] text-[#C4C7C5]">Session Total</div>
          <div
            data-testid="traffic-session-total"
            className="mt-0.5 font-mono text-xs font-medium text-[#E3E3E3] tabular-nums"
          >
            {formatBytes(sessionTotalBytes)}
          </div>
        </div>
      </div>

      {/* Real-time SVG Chart */}
      <div className="rounded-xl border border-[#333537] bg-[#131314] px-2.5 pt-2 pb-2">
        <div className="mb-1 flex items-center justify-between gap-2 text-[10px] text-[#C4C7C5]">
          <div className="flex flex-wrap items-center gap-3">
            {showRx && (
              <span className="inline-flex items-center gap-1">
                <span className="h-1.5 w-1.5 rounded-full bg-[#A8C7FA]" aria-hidden="true" />
                RX
              </span>
            )}
            {showTx && (
              <span className="inline-flex items-center gap-1">
                <span className="h-1.5 w-1.5 rounded-full bg-[#81C995]" aria-hidden="true" />
                TX
              </span>
            )}
            {targetLineY !== null && (
              <span className="inline-flex items-center gap-1">
                <span
                  className="inline-block w-2.5 border-t border-dashed border-[#FDD663]/80"
                  aria-hidden="true"
                />
                Target ({formatBitrateCompact(stats.targetBitrateKbps)})
              </span>
            )}
          </div>
          <span className="font-mono tabular-nums text-[#8E918F]">
            {hoveredSample
              ? `-${formatDurationShort(hoveredAgeSec ?? 0)} · ${hoveredSample.fps}fps · ${hoveredSample.rttMs}ms`
              : `Last ${formatDurationShort(windowSpanSec)}`}
          </span>
        </div>

        <svg
          viewBox={`0 0 ${CHART_W} ${CHART_H}`}
          role="img"
          aria-label="Real-time network traffic chart"
          onMouseMove={handleChartMouseMove}
          onMouseLeave={handleChartMouseLeave}
          className="block h-[124px] w-full select-none"
        >
          <defs>
            <linearGradient id={rxGradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#A8C7FA" stopOpacity="0.30" />
              <stop offset="100%" stopColor="#A8C7FA" stopOpacity="0.02" />
            </linearGradient>
            <linearGradient id={txGradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#81C995" stopOpacity="0.28" />
              <stop offset="100%" stopColor="#81C995" stopOpacity="0.02" />
            </linearGradient>
          </defs>

          {/* Horizontal grid lines & Y-axis labels */}
          {[0, 0.5, 1].map((frac) => {
            const y = PAD_TOP + (1 - frac) * PLOT_H;
            const label = formatBitrateCompact(axisMaxKbps * frac);
            return (
              <g key={frac}>
                <line
                  x1={PAD_LEFT}
                  y1={y}
                  x2={PAD_LEFT + PLOT_W}
                  y2={y}
                  stroke="#282A2C"
                  strokeWidth="1"
                  strokeDasharray={frac === 0 ? undefined : "2 3"}
                />
                <text
                  x={PAD_LEFT - 5}
                  y={y + 3}
                  textAnchor="end"
                  fill="#8E918F"
                  fontSize="9"
                  fontFamily="var(--md-font-mono)"
                >
                  {frac === 0 ? "0" : label}
                </text>
              </g>
            );
          })}

          {/* X-axis time labels aligned with plot left / mid / right */}
          <text
            x={PAD_LEFT}
            y={xAxisY}
            textAnchor="start"
            fill="#8E918F"
            fontSize="9"
            fontFamily="var(--md-font-mono)"
          >
            -{formatDurationShort(windowSpanSec)}
          </text>
          <text
            x={PAD_LEFT + PLOT_W / 2}
            y={xAxisY}
            textAnchor="middle"
            fill="#8E918F"
            fontSize="9"
            fontFamily="var(--md-font-mono)"
          >
            -{formatDurationShort(windowSpanSec / 2)}
          </text>
          <text
            x={PAD_LEFT + PLOT_W}
            y={xAxisY}
            textAnchor="end"
            fill="#8E918F"
            fontSize="9"
            fontFamily="var(--md-font-mono)"
          >
            Now
          </text>

          {/* Target bitrate reference line */}
          {targetLineY !== null && (
            <line
              x1={PAD_LEFT}
              y1={targetLineY}
              x2={PAD_LEFT + PLOT_W}
              y2={targetLineY}
              stroke="#FDD663"
              strokeOpacity="0.55"
              strokeWidth="1"
              strokeDasharray="4 3"
            />
          )}

          {/* RX area & line */}
          {showRx && rxSeries.areaPath && (
            <path d={rxSeries.areaPath} fill={`url(#${rxGradId})`} />
          )}
          {showRx && rxSeries.linePath && (
            <path
              d={rxSeries.linePath}
              fill="none"
              stroke="#A8C7FA"
              strokeWidth="1.75"
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          )}

          {/* TX area (only in TX-only view) & line */}
          {viewMode === "tx" && txSeries.areaPath && (
            <path d={txSeries.areaPath} fill={`url(#${txGradId})`} />
          )}
          {showTx && txSeries.linePath && (
            <path
              d={txSeries.linePath}
              fill="none"
              stroke="#81C995"
              strokeWidth={viewMode === "tx" ? "1.75" : "1.25"}
              strokeOpacity={viewMode === "tx" ? "1" : "0.85"}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          )}

          {/* Hover crosshair & active dots */}
          {hoveredPoint && (
            <g>
              <line
                x1={hoveredPoint.x}
                y1={PAD_TOP}
                x2={hoveredPoint.x}
                y2={PAD_TOP + PLOT_H}
                stroke="#8E918F"
                strokeOpacity="0.5"
                strokeWidth="1"
                strokeDasharray="2 2"
              />
              {showRx && (
                <circle
                  cx={hoveredPoint.x}
                  cy={hoveredPoint.y}
                  r="3"
                  fill="#A8C7FA"
                  stroke="#131314"
                  strokeWidth="1.5"
                />
              )}
              {hoveredTxPoint && (
                <circle
                  cx={hoveredTxPoint.x}
                  cy={hoveredTxPoint.y}
                  r="2.75"
                  fill="#81C995"
                  stroke="#131314"
                  strokeWidth="1.5"
                />
              )}
            </g>
          )}

          {/* Empty state */}
          {trafficHistory.length < 2 && (
            <text
              x={PAD_LEFT + PLOT_W / 2}
              y={PAD_TOP + PLOT_H / 2 + 3}
              textAnchor="middle"
              fill="#8E918F"
              fontSize="10"
              fontFamily="var(--md-font-sans)"
            >
              Collecting traffic samples…
            </text>
          )}
        </svg>

        {/* Bottom RX/TX session breakdown */}
        <div className="mt-1 flex items-center justify-between font-mono text-[10px] text-[#8E918F] tabular-nums">
          <span>
            ↓ {formatBytes(sessionRxBytes)} · ↑ {formatBytes(sessionTxBytes)}
          </span>
          {windowSpanSec > DEFAULT_WINDOW_SEC && (
            <span title="Browser throttled background timers; X-axis scaled to actual elapsed span">
              Throttled · {formatDurationShort(windowSpanSec)}
            </span>
          )}
        </div>
      </div>
    </section>
  );
}
