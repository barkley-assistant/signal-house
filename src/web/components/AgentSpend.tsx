/**
 * Agent Spend card — consolidated cost/tokens view (planning 03 §Card, decision #10).
 * A single panel: a 4-across overview (Total cost hero + Cache + Blended
 * $/1M + Cost / session unit rates, collapsing 2×2 then stacked), the
 * lifetime stat grid, then the by-model table. Unit rates are
 * client-side divisions of
 * the window totals), a
 * Lifetime to-date stat block, then the stacked daily chart and by-model
 * table. Per-source attribution lives in each by-model row's expandable
 * detail, not the overview. Unknown values render "—", never 0.
 */

import { useEffect, useRef, useState, Fragment } from "react";
import { motion } from "framer-motion";
import * as echarts from "echarts";
import { useDash, loadTrend, loadModelTrend, loadModelShare, type ModelTrendPoint, type ModelSharePoint } from "../state/store";
import type { WindowDays } from "../../shared/window";
import type { LifetimeStats } from "../../metrics/lifetime";
import type { UsageAggregate } from "../../orchestrator/aggregates";
import { formatNumber, formatCost, formatCostHero, formatCompact, formatPercent, formatEffPerM } from "../../shared/format";
import { niceCeil } from "../../shared/math";
import { touchAwareTooltip } from "./chart-tooltip";
import { readLegendSelection, persistLegendSelection } from "./charts/legend-storage";
import { fmtDayShort, fmtDayFull, fmtDayWithYear } from "./charts/chart-dates";
import { CHART_PALETTE, CHART_MUTED, CHART_AXIS_LABEL, CHART_BORDER, CHART_SPLIT_LINE, CHART_TOOLTIP_BG, COMMON_TOOLTIP } from "./charts/chart-theme";
import { costTokenSeries } from "./charts/cost-token-series";
import { modelShareSeries } from "./charts/model-share-series";
import { useEChart } from "./charts/use-echart";

/** Cost count-up on mount — the figure ticks 0 → value over ~900ms.
 *  Plain requestAnimationFrame loop (no framer motion-value indirection) so
 *  it's deterministic. prefers-reduced-motion is honoured by the global CSS
 *  kill in base.css. Uses formatCostHero so the running tick matches the
 *  final formatting (cents suppressed when the target is ≥ $1k). */
function useCountUp(target: number | null, duration = 900) {
  const [text, setText] = useState<string>(target === null ? "—" : formatCostHero(0));
  useEffect(() => {
    if (target === null) return;
    const start = performance.now();
    let raf = 0;
    const tick = (now: number) => {
      const p = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - p, 3); // easeOutCubic
      setText(formatCostHero(target * eased));
      if (p < 1) raf = requestAnimationFrame(tick);
      else setText(formatCostHero(target));
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [target, duration]);
  return text;
}

/** Window cost after the synthetic-zero guard. The estimator pins
 *  costSource:"unknown" rows to cost 0, so a window where some
 *  token-bearing model is unpriced can total exactly 0 — that is
 *  unknown spend, not free spend, and must read "—" like any other
 *  unknown. Gated on total===0 so mixed payloads (real known cost > 0)
 *  keep the hero's existing semantics: unknown rows contribute 0
 *  silently. */
function windowCost(usage: UsageAggregate): number | null {
  const total = usage.totalCost;
  if (total === null) return null;
  if (total === 0 && usage.byModel.some((m) => m.costSource === "unknown" && (m.tokens ?? 0) > 0)) {
    return null;
  }
  return total;
}

/** Blended $/1M — window cost per million tokens moved. Deliberately face
 *  value across all five token terms, unlike the by-model $/1M column's
 *  cache-discounted effective tokens; the cell caption states this so the
 *  two figures can't read as a contradiction. */
function blendedPerM(usage: UsageAggregate): number | null {
  const cost = windowCost(usage);
  const tokens = usage.totalTokens;
  if (cost === null || tokens === null || tokens <= 0) return null;
  return (cost / tokens) * 1_000_000;
}

/** Cost per session — the average price of one agent run in the window. */
function costPerSession(usage: UsageAggregate): number | null {
  const cost = windowCost(usage);
  if (cost === null || usage.totalSessions <= 0) return null;
  return cost / usage.totalSessions;
}

/** The "to date" stat lines under the overview tiles. Every number is
 *  bounded by retention (a rolling window at the configured daily-metrics
 *  retention), so the header states the actual first retained day — the
 *  block never claims "all time". Unknown stays "—", never 0.
 *
 *  Stat cells reuse the by-model detail primitives verbatim
 *  (model-row__detail-stat/-label/-value): the label-over-value shape,
 *  tabular-nums and mono values are exactly this card's design language,
 *  so no bespoke cell styling exists. */
function LifetimeBlock({ lifetime }: { lifetime: LifetimeStats | null }) {
  const topModel = lifetime?.topModel ?? null;
  const busiestDay = lifetime?.busiestDay ?? null;
  const stats: Array<{ label: string; value: string; sub?: string }> = [
    { label: "Commits", value: formatNumber(lifetime?.totalCommits ?? null) },
    { label: "Tokens", value: formatCompact(lifetime?.totalTokens ?? null) },
    { label: "Sessions", value: formatNumber(lifetime?.totalSessions ?? null) },
    {
      label: "Top model",
      value: topModel?.label ?? "—",
      // The session count self-proves the ranking next to the by-model table.
      sub: topModel !== null ? `${formatNumber(topModel.sessions)} sessions` : undefined,
    },
    {
      label: "Busiest day",
      // Date over magnitude, not "31 Aug · 505M" — two facts jammed behind a
      // middot had to be parsed horizontally while every peer cell stacks.
      // Sub slot mirrors Top model, so the band's second line reads as a
      // deliberate pattern rather than one row's accident.
      value: busiestDay !== null ? fmtDayShort(busiestDay.date) : "—",
      sub: busiestDay !== null ? `${formatCompact(busiestDay.tokens)} tokens` : undefined,
    },
  ];
  return (
    <motion.div
      className="spend-lifetime"
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4, delay: 0.25 }}
    >
      {/* Header row: label left, honest retention bound right. Splitting
          them makes the block read as a section heading — as one string it
          looked like a fifth headline stat. */}
      <div className="spend-lifetime__head">
        <span className="kpi-tile__label">Lifetime to date</span>
        {lifetime?.sinceDay ? (
          <span className="spend-lifetime__since">since {fmtDayWithYear(lifetime.sinceDay)}</span>
        ) : null}
      </div>
      <div className="spend-lifetime__grid">
        {stats.map((s) => (
          <div key={s.label} className="model-row__detail-stat">
            <span className="model-row__detail-label">{s.label}</span>
            <span className="model-row__detail-value">{s.value}</span>
            {s.sub !== undefined && <span className="spend-lifetime__sub">{s.sub}</span>}
          </div>
        ))}
      </div>
    </motion.div>
  );
}

export function AgentSpend() {
  const { state } = useDash();
  const usage = state?.usage ?? null;
  const lifetime = state?.lifetime ?? null;
  const heroAmount = useCountUp(usage?.totalCost ?? null);
  const hasCacheActivity = (usage?.cacheReadTokens ?? 0) > 0;
  const savedAmount = useCountUp(hasCacheActivity && Number.isFinite(usage?.cacheSavings) ? usage?.cacheSavings ?? 0 : 0);
  const hitRateDisplay = hasCacheActivity ? formatPercent(usage?.cacheHitRate) : "—";
  // Green only for a real positive saving — a $0.00 must never read as a win.
  const savingsPositive = hasCacheActivity && (usage?.cacheSavings ?? 0) > 0;
  const blended = usage !== null ? blendedPerM(usage) : null;
  const perSession = usage !== null ? costPerSession(usage) : null;

  return (
    <section className="card" aria-label="Agent spend">
      <h2>Agent Spend</h2>
      {!usage || usage.totalSessions === 0 && !usage.totalTokens && !usage.totalCost ? (
        <p className="state-label">No usage telemetry yet — sources unavailable or no sessions collected</p>
      ) : (
        <>
          <div className="spend-overview">
            <div className="spend-overview__total">
              <div className="kpi-tile__label">Total cost</div>
              <div className="spend-hero__amount">{heroAmount}</div>
              <div className="spend-hero__meta">
                <span>{formatNumber(usage.totalSessions)} Sessions</span>
                <span className="spend-hero__dot" aria-hidden="true">·</span>
                <span>{formatCompact(usage.totalTokens)} Tokens</span>
              </div>
            </div>
            <motion.div
              className="spend-overview__cache"
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.4, delay: 0.15 }}
            >
              <span className="kpi-tile__label">Cache</span>
              <span className="spend-hero__amount">{hitRateDisplay}</span>
              {/* The saving is the point of the stat, so it leads in the
                  success colour rather than hiding inside a caption. The
                  qualifier rides the same line — splitting it pushed this
                  cell to four lines against its siblings' three. A saving
                  that isn't positive falls back to a muted caption. */}
              <span className={savingsPositive ? "spend-hero__saved" : "kpi-caption"}>
                saved <span className="money">{savedAmount}</span>
                <span className={savingsPositive ? "spend-hero__saved-note" : undefined}> at model input rates</span>
              </span>
            </motion.div>
            <motion.div
              className="spend-overview__stat"
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.4, delay: 0.2 }}
            >
              <span className="kpi-tile__label">Blended $/1M</span>
              <span className="spend-hero__amount">{formatEffPerM(blended)}</span>
              <span className="kpi-caption">all tokens at face value</span>
            </motion.div>
            <motion.div
              className="spend-overview__stat"
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.4, delay: 0.2 }}
            >
              <span className="kpi-tile__label">Cost / session</span>
              <span className="spend-hero__amount">{formatCost(perSession)}</span>
              <span className="kpi-caption">all sessions at face value</span>
            </motion.div>
          </div>
          <LifetimeBlock lifetime={lifetime} />
          <hr className="spend-divider" />
          <div className="spend-charts">
            <DailyUsageChart />
            <ModelShareChart />
          </div>
          <ModelTable />
        </>
      )}
    </section>
  );
}

/** Daily cost + token trend from /api/daily/spend, styled natively to the
 *  dashboard: card background, token palette, faint split lines matching the
 *  table borders. Dual y-axes — cost (left, blue) and tokens (right, yellow).
 *  X-axis shows day+date; the tooltip carries the full date and both metrics.
 */
function DailyUsageChart() {
  const ref = useRef<HTMLDivElement>(null);
  const chartRef = useEChart(ref);
  const [loading, setLoading] = useState(true);
  const days = useDash((s) => s.days);
  // Persisted legend selection: which of Cost/Tokens/Cache read are on.
  const LEGEND_STORAGE_KEY = "signal-house:daily-usage-legend";
  // Axis peaks are computed once per window and frozen within it — they
  // define the chart's y-scale. A deliberate window change rescales to fit
  // the new data; the 30s poll within a window must not (recomputing on
  // every refresh would make the axes jump around).
  // Cache reads are included in the token-axis peak so the new series does
  // not overflow the existing tokens axis.
  const peaksRef = useRef<{ cost: number; tokens: number } | null>(null);
  // Latest requested window — lets a slow response for an older window be
  // discarded when the user switches 30 → 7 → 90 quickly.
  const requestedDaysRef = useRef(days);

  useEffect(() => {
    requestedDaysRef.current = days;
    peaksRef.current = null; // deliberate window change → rescale axes
    // No skeleton here: the previous window's data stays visible until the
    // new window's points arrive, which reads better than flashing.
  }, [days]);

  useEffect(() => {
    let disposed = false;
    void loadTrend(days).then((points) => {
      if (disposed || !chartRef.current || requestedDaysRef.current !== days) return;
      const dates = points.map((p) => p.date);
      // Anchor each y-axis to a fixed [0, peak] range from the FIRST dataset
      // observed — never recomputed on filter changes (the line shape should
      // adjust, but the scale shouldn't jump).
      if (peaksRef.current === null) {
        const costPeak = points.reduce((m, p) => Math.max(m, p.cost ?? 0), 0);
        const tokensPeak = points.reduce((m, p) => Math.max(m, p.tokens ?? 0, p.cacheRead ?? 0), 0);
        // 1.1× headroom keeps the lines off the very top edge of their
        // axes — pegged peaks made the two series hug the ceiling and
        // cross each other in the top band (operator: "adjust the side
        // metrics slightly").
        peaksRef.current = {
          cost: Math.max(1, niceCeil(costPeak * 1.1)),
          tokens: Math.max(1, niceCeil(tokensPeak * 1.1)),
        };
      }
      const yMaxCost = peaksRef.current.cost;
      const yMaxTokens = peaksRef.current.tokens;
      // On legend toggle, keep both axes visible and re-anchor their [min,max]
      // to the full-dataset peak so the surviving series has its full context
      // — no auto-rescale to the remaining (smaller) data.
      const onLegendToggle = () => {
        // Persist which series are on so the choice survives reloads
        // (issue: "sorting and filtering settings should remember").
        persistLegendSelection(chartRef.current, LEGEND_STORAGE_KEY);
        chartRef.current?.setOption(
          {
            yAxis: [
              { min: 0, max: yMaxCost },
              { min: 0, max: yMaxTokens },
            ],
          },
          { lazyUpdate: true }
        );
      };
      // One shared pane: cost on the left axis ($), tokens+cache on the
      // right axis (compact). Split panes shipped 2026-09-25 and were
      // rejected by the operator — the single pane with both scales is
      // the keeper. ECharts 6 needs explicit gridIndex on every axis
      // (without it, extra-grid series silently never paint).
      const series: echarts.EChartsOption = {
        animation: true,
        animationDuration: 700,
        animationEasing: "cubicOut",
        backgroundColor: "transparent",
        color: [...CHART_PALETTE],
        grid: { left: 8, right: 28, top: 40, bottom: 24, containLabel: true },
        tooltip: {
          ...COMMON_TOOLTIP,
          ...touchAwareTooltip(),
          axisPointer: { lineStyle: { color: "#2c3038" } },
          formatter: (params: unknown) => {
            const arr = params as Array<{ axisValue: string; seriesName: string; value: number | null; marker: string }>;
            if (!arr.length) return "";
            const full = fmtDayFull(arr[0].axisValue);
            const rows = arr
              .filter((p) => p.value !== null)
              .map((p) => {
                const isCost = p.seriesName.startsWith("Cost");
                return `${p.marker} ${p.seriesName}: <b${isCost ? ' class="money"' : ""} style="color:#e2e8f0">${isCost ? formatCost(p.value as number) : formatCompact(p.value as number)}</b>`;
              });
            return `<div style="margin-bottom:4px;color:#e2e8f0;font-weight:600">${full}</div>${rows.join("<br/>")}`;
          },
        },
        axisPointer: { link: [{ xAxisIndex: "all" }] },
        xAxis: [
          {
            type: "category",
            // ECharts 6 requires explicit gridIndex — without it the second
            // grid's axes associate incorrectly and its series never paint.
            gridIndex: 0,
            // boundaryGap defaults to true for category axes, which insets the
            // first and last points by half a band on each side. That half-band
            // slack is the trailing whitespace at the latest date — set it false
            // so the line's first/last points sit flush to both plot edges.
            boundaryGap: false,
            data: dates,
            axisLabel: { color: CHART_AXIS_LABEL, fontSize: 10, formatter: fmtDayShort },
            axisLine: { lineStyle: { color: CHART_BORDER } },
            axisTick: { show: false },
          },
        ],
        yAxis: [
          {
            type: "value",
            gridIndex: 0,
            min: 0,
            max: yMaxCost,
            axisLabel: { color: CHART_AXIS_LABEL, fontSize: 10, fontFamily: '"JetBrains Mono", monospace', formatter: (v: number) => `$${Math.round(v)}` },
            splitLine: { lineStyle: { color: CHART_SPLIT_LINE } },
          },
          {
            type: "value",
            gridIndex: 0,
            min: 0,
            max: yMaxTokens,
            axisLabel: {
              color: CHART_AXIS_LABEL,
              fontSize: 10,
              fontFamily: '"JetBrains Mono", monospace',
              formatter: (v: number) => new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(v),
            },
            splitLine: { lineStyle: { color: CHART_SPLIT_LINE } },
          },
        ],
        legend: {
          data: ["Cost ($)", "Tokens", "Cache read"],
          // Restore the operator's last legend toggles (persisted in
          // onLegendToggle). Unknown/absent keys default to visible.
          selected: readLegendSelection(LEGEND_STORAGE_KEY),
          orient: "horizontal",
          // Same centered 75% band as the model-share legend below — the
          // two stacked charts read as one column, their legends should
          // line up.
          left: "center",
          width: "75%",
          top: 0,
          right: 8,
          icon: "circle",
          itemWidth: 8,
          itemHeight: 8,
          itemGap: 18,
          textStyle: { color: CHART_MUTED, fontSize: 11 },
        },
        // Media queries: on narrow screens, shrink the label gutters so the
        // panes keep as much width as possible (ECharts responsive pattern
        // — see handbook "Responsive Mobile-End").
        media: [
          {
            query: { maxWidth: 480 },
            option: {
              grid: { left: 8, right: 28, top: 40, bottom: 24, containLabel: true },
              // Full-width legend on narrow screens: the 75% desktop band
              // would force the 13 model entries into extra wrap rows.
              legend: { textStyle: { fontSize: 10 }, left: 0, width: "100%" },
            },
          },
          {
            // ECharts 6.1.0 does NOT revert merged media-query legend keys
            // when the query stops matching (a 1280→390→1280 resize leaves
            // the legend pinned to the mobile override). Re-assert the
            // desktop position explicitly so the paired states are
            // deterministic.
            query: { minWidth: 481 },
            option: { legend: { left: "center", width: "75%" } },
          },
        ],
        // Cost on the left axis, tokens+cache on the right — one shared pane,
        // both series share the single xAxis.
        series: costTokenSeries(points, { costX: 0, costY: 0, tokensX: 0, tokensY: 1 }),
      };
      chartRef.current?.setOption(series, true);
      chartRef.current?.on("legendselectchanged", onLegendToggle);
      setLoading(false);
    });
    return () => {
      disposed = true;
    };
  }, [days]);

  return (
    <div className="spend-chart">
      <div className="kpi-tile__label" style={{ marginBottom: 8, paddingLeft: "1%", paddingRight: "1%" }}>Daily cost &amp; tokens</div>
      {loading && <div className="skeleton" style={{ height: 300 }} />}
      <div ref={ref} style={{ width: "98%", margin: "0 auto", height: 300 }} aria-label="Daily cost and token trend chart" />
    </div>
  );
}

/** Top models by window tokens — line chart of the top models plus an
 *  Others rollup, ranked by TOTAL tokens in the selected window. Same
 *  ECharts grammar as the cost/token chart (flush edges, same axes), one
 *  token axis, family-coloured lines via model-share-series. The chart
 *  container stays mounted across windows (the useEChart hook inits once);
 *  an empty window shows a centered caption over the blank canvas. */
function ModelShareChart() {
  const ref = useRef<HTMLDivElement>(null);
  const chartRef = useEChart(ref);
  const [loading, setLoading] = useState(true);
  const [points, setPoints] = useState<ModelSharePoint[] | null>(null);
  const days = useDash((s) => s.days);
  // Latest requested window — lets a slow response for an older window be
  // discarded when the user switches 30 → 7 → 90 quickly.
  const requestedDaysRef = useRef(days);
  // Axis peak frozen per window like the sibling chart: deliberate window
  // change rescales, the 30s poll within a window must not.
  const peakRef = useRef<number | null>(null);

  useEffect(() => {
    requestedDaysRef.current = days;
    peakRef.current = null;
  }, [days]);

  useEffect(() => {
    let disposed = false;
    void loadModelShare(days).then((pts) => {
      if (disposed || !chartRef.current || requestedDaysRef.current !== days) return;
      setPoints(pts);
      const built = modelShareSeries(pts);
      if (!built) {
        setLoading(false);
        return;
      }
      if (peakRef.current === null) {
        // Stacked areas: the y-axis must span the day's TOTAL (the stack
        // top), not the largest single model — otherwise the stack
        // overflows the plot.
        const peak = pts.reduce((m, p) => {
          const dayTotal = p.models.reduce((s, x) => s + x.tokens, 0);
          return Math.max(m, dayTotal);
        }, 0);
        peakRef.current = Math.max(1, niceCeil(peak));
      }
      const option: echarts.EChartsOption = {
        animation: true,
        animationDuration: 700,
        animationEasing: "cubicOut",
        backgroundColor: "transparent",
        // Legend swatches read the top-level palette by series order —
        // modelShareSeries returns it already aligned with its series.
        color: [...built.palette],
        // Wrapped legend needs ~2 rows (≈50px) of headroom on desktop —
        // the plot starts below the legend instead of colliding with it.
        grid: { left: 8, right: 28, top: 68, bottom: 28, containLabel: true },
        tooltip: {
          ...COMMON_TOOLTIP,
          ...touchAwareTooltip(),
          axisPointer: { lineStyle: { color: "#2c3038" } },
          formatter: (params: unknown) => {
            const arr = params as Array<{ axisValue: string; seriesName: string; value: number; marker: string }>;
            if (!arr.length) return "";
            const full = fmtDayFull(arr[0].axisValue);
            const total = arr.reduce((s, p) => s + ((p.value as number) || 0), 0);
            const rows = arr
              .filter((p) => (p.value as number) > 0)
              .sort((a, b) => (b.value as number) - (a.value as number))
              .map((p) => {
                const share = total > 0 ? (((p.value as number) / total) * 100).toFixed(1) : "0.0";
                return `${p.marker} ${p.seriesName}: <b style="color:#e2e8f0">${formatCompact(p.value as number)}</b> <span style="color:#94a3b8">(${share}%)</span>`;
              });
            const totalRow = `<div style="border-top:1px solid #232732;margin:5px 0 0;padding-top:5px;color:#e2e8f0">Total: <b>${formatCompact(total)}</b></div>`;
            return `<div style="margin-bottom:4px;color:#e2e8f0;font-weight:600">${full}</div>${rows.join("<br/>")}${totalRow}`;
          },
        },
        xAxis: {
          type: "category",
          boundaryGap: false,
          data: pts.map((p) => p.date),
          axisLabel: { color: CHART_AXIS_LABEL, fontSize: 10, formatter: fmtDayShort },
          axisLine: { lineStyle: { color: CHART_BORDER } },
          axisTick: { show: false },
        },
        yAxis: {
          type: "value",
          min: 0,
          max: peakRef.current,
          axisLabel: {
            color: CHART_AXIS_LABEL,
            fontSize: 10,
            fontFamily: '"JetBrains Mono", monospace',
            formatter: (v: number) => new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(v),
          },
          splitLine: { lineStyle: { color: CHART_SPLIT_LINE } },
        },
        legend: {
          // Plain (wrapping) legend: a scroll legend hides entries behind
          // pagination (13 series = 2 pages, half the models invisible).
          // Wrapping into rows keeps every model visible; grid.top below
          // reserves the wrapped height so the plot doesn't collide. The
          // old "half-width panels" justification is stale — the spend
          // charts are full-width and stacked. Width 75% + centered keeps
          // the legend from spanning the panel edge-to-edge.
          data: built.names,
          orient: "horizontal",
          left: "center",
          width: "75%",
          top: 0,
          right: 8,
          icon: "circle",
          itemWidth: 8,
          itemHeight: 8,
          itemGap: 12,
          textStyle: { color: CHART_MUTED, fontSize: 11 },
        },
        media: [
          {
            query: { maxWidth: 480 },
            option: {
              // Narrow screens wrap the 13-entry legend into ~4 rows
              // (10px text) — reserve that height above the plot. Full
              // legend width too, same reason as the cost chart above.
              grid: { left: 8, right: 28, top: 92, bottom: 28, containLabel: true },
              legend: { textStyle: { fontSize: 10 }, left: 0, width: "100%" },
            },
          },
          {
            // Same ECharts media-revert quirk as the cost chart above:
            // re-assert the desktop legend band when wide again.
            query: { minWidth: 481 },
            option: { legend: { left: "center", width: "75%" } },
          },
        ],
        series: built.series,
      };
      chartRef.current?.setOption(option, true);
      setLoading(false);
    });
    return () => {
      disposed = true;
    };
  }, [days]);

  // [] = loaded but no model rows in the window: keep the container mounted
  // (the useEChart hook inits once) and caption the blank canvas.
  const noData = points !== null && points.length === 0;

  return (
    <div className="spend-chart">
      <div className="kpi-tile__label" style={{ marginBottom: 8, paddingLeft: "1%", paddingRight: "1%" }}>Top models by tokens</div>
      {loading && !noData && <div className="skeleton" style={{ height: 300 }} />}
      {/* Same height as the cost chart — the two stacked charts should read as one column. */}
      <div style={{ position: "relative", width: "98%", margin: "0 auto", height: 300 }}>
        <div ref={ref} style={{ width: "100%", height: "100%" }} aria-label="Top models by token trend chart" />
        {noData && (
          <p className="state-label" style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center" }}>
            No model telemetry in this window
          </p>
        )}
      </div>
    </div>
  );
}

type SortKey = "model" | "sessions" | "tokens" | "cost" | "cachePct" | "eff" | null;
type SortState = { key: SortKey; asc: boolean };

/** Mini daily cost+tokens+cache-read chart for ONE model, shown inside the
 *  expanded by-model row. Deliberately the main DailyUsageChart's EXACT
 *  series grammar at reduced size: same three series, same palette
 *  (#38bdf8 cost / #facc15 tokens / #4ade80 cache read), same smooth
 *  flush-edge lines, same dual y-axes (cost left / tokens+cache right),
 *  same tooltip shell, same niceCeil peak-anchoring once per open.
 *
 *  No all-models comparison lines: three variants shipped and were
 *  rejected on 2026-08-26 — hidden-axis totals made heights lie, shared
 *  -axis totals rescaled the axes so the model's own lines flattened
 *  into the floor and the chart stopped showing its data. The expanded
 *  chart is FOR one model; the main chart above already shows the total
 *  picture for the same window. */
function ModelRowDetail({ modelKey, modelLabel }: { modelKey: string; modelLabel: string }) {
  const days = useDash((s) => s.days);
  const ref = useRef<HTMLDivElement>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);
  // Loading is derived, not stored: results for the CURRENT (days, key) pair.
  // A window switch renders the previous result as stale until the new one
  // lands (undefined for this pair = skeleton), so no setState-in-effect.
  const [loaded, setLoaded] = useState<Array<{ windowDays: WindowDays; key: string; points: ModelTrendPoint[] }>>([]);
  const entry = loaded.find((e) => e.windowDays === days && e.key === modelKey);
  const points = entry?.points;

  useEffect(() => {
    if (entry) return; // already have this window's data
    let disposed = false;
    void loadModelTrend(days, modelKey).then((pts) => {
      if (!disposed) setLoaded((prev) => [...prev, { windowDays: days, key: modelKey, points: pts }]);
    });
    return () => {
      disposed = true;
    };
  }, [days, modelKey, entry]);

  useEffect(() => {
    if (!ref.current || !points || points.length === 0) return;
    const pts = points;
    chartRef.current = echarts.init(ref.current, "dark");
    const ro = new ResizeObserver(() => chartRef.current?.resize());
    ro.observe(ref.current);
    const dates = pts.map((p) => p.date);
    // Same peak-anchor contract as the main chart: computed once per mount,
    // never rescaled by polls within the same open. Token axis peak includes
    // cache reads so the third series never overflows it (matches the main
    // chart's rule).
    const costPeak = Math.max(1, niceCeil(pts.reduce((m, p) => Math.max(m, p.cost ?? 0), 0)));
    const tokenPeak = Math.max(1, niceCeil(pts.reduce((m, p) => Math.max(m, p.tokens ?? 0, p.cacheRead ?? 0), 0)));
    const option: echarts.EChartsOption = {
      animationDuration: 400,
      animationEasing: "cubicOut",
      backgroundColor: "transparent",
      // Top-level palette indexes by series order — ECharts uses THESE for
      // the tooltip markers. Mirrors the main chart's CHART_PALETTE.
      color: [...CHART_PALETTE],
      grid: { left: 2, right: 2, top: 14, bottom: 22, containLabel: true },
      tooltip: {
        trigger: "axis",
        ...touchAwareTooltip(),
        confine: true,
        backgroundColor: CHART_TOOLTIP_BG,
        borderColor: CHART_BORDER,
        borderWidth: 1,
        padding: [8, 10],
        textStyle: { color: CHART_MUTED, fontSize: 11 },
        axisPointer: { lineStyle: { color: "#2c3038" } },
        formatter: (params: unknown) => {
          const arr = params as Array<{ axisValue: string; seriesName: string; value: number | null; marker: string }>;
          if (!arr.length) return "";
          const [y, m, day] = arr[0].axisValue.split("-").map(Number);
          const full = new Date(Date.UTC(y, m - 1, day)).toLocaleDateString("en-GB", {
            weekday: "short", day: "numeric", month: "long",
          });
          const rows = arr
            .filter((p) => p.value !== null)
            .map((p) => {
              const isCost = p.seriesName.startsWith("Cost");
              return `${p.marker} ${p.seriesName}: <b${isCost ? ' class="money"' : ""} style="color:#e2e8f0">${isCost ? formatCost(p.value as number) : formatCompact(p.value as number)}</b>`;
            });
          return `<div style="margin-bottom:4px;color:#e2e8f0;font-weight:600">${full}</div>${rows.join("<br/>")}`;
        },
      },
      xAxis: {
        type: "category",
        boundaryGap: false,
        data: dates,
        axisLabel: { color: CHART_AXIS_LABEL, fontSize: 9, formatter: fmtDayShort },
        axisLine: { lineStyle: { color: CHART_BORDER } },
        axisTick: { show: false },
      },
      yAxis: [
        {
          type: "value",
          min: 0,
          max: costPeak,
          axisLabel: { color: CHART_AXIS_LABEL, fontSize: 9, fontFamily: '"JetBrains Mono", monospace', formatter: (v: number) => `$${Math.round(v * 100) / 100}` },
          splitLine: { lineStyle: { color: CHART_SPLIT_LINE } },
        },
        {
          type: "value",
          min: 0,
          max: tokenPeak,
          axisLabel: {
            color: CHART_AXIS_LABEL,
            fontSize: 9,
            fontFamily: '"JetBrains Mono", monospace',
            formatter: (v: number) => new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(v),
          },
          splitLine: { show: false },
        },
      ],
      series: costTokenSeries(pts),
    };
    chartRef.current.setOption(option, true);
    return () => {
      ro.disconnect();
      chartRef.current?.dispose();
      chartRef.current = null;
    };
  }, [points]);

  return (
    <div className="model-row__detail-trend">
      <div className="model-row__detail-trend-head">
        <span className="model-row__detail-label">{modelLabel} · daily trend</span>
        <span className="model-row__detail-caption">
          <span className="model-row__legend-dot model-row__legend-dot--cost" aria-hidden="true" /> cost
          <span className="model-row__legend-dot model-row__legend-dot--tokens" aria-hidden="true" /> tokens
          <span className="model-row__legend-dot model-row__legend-dot--cache" aria-hidden="true" /> cache read
        </span>
      </div>
      {points === undefined ? (
        <div className="skeleton" style={{ height: 120 }} />
      ) : points.length === 0 ? (
        <p className="state-label">No daily history for this model in the selected window</p>
      ) : (
        <div ref={ref} style={{ width: "100%", height: 130 }} aria-label={`Daily spend trend for ${modelLabel}`} />
      )}
    </div>
  );
}


/**
 * Default by-model order: sessions descending (2026-08-24 operator
 * preference — readable at-a-glance and the most direct "which model
 * is being used" signal; tokens/cost can be sorted via the pill strip).
 * The storage key is versioned per default — bumping it makes a new
 * default apply ONCE to browsers that already stored the old one,
 * without stomping an explicitly chosen sort afterwards.
 */
const DEFAULT_SORT: SortState = { key: "sessions", asc: false };
const SORT_STORAGE_KEY = "signal-house:agent-spend-sort:cachePct:v3-sessions-desc";

function readSortState(): SortState {
  try {
    const raw = localStorage.getItem(SORT_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as SortState;
      if (parsed && (parsed.key === null || ["model", "sessions", "tokens", "cost", "cachePct", "eff"].includes(parsed.key)) && typeof parsed.asc === "boolean") {
        return { key: parsed.key, asc: parsed.asc };
      }
    }
  } catch {
    /* storage unavailable or corrupt — fall through to default */
  }
  return DEFAULT_SORT;
}

/** By-model table spanning all sources; unknown cost renders "—".
 *  Default order: tokens descending. Click a column header to sort:
 *  sessions/tokens/cost sort descending, model sorts alphabetically.
 *  Clicking the active column again cycles (desc → asc → back to the
 *  tokens-descending default). Sort state persists across page loads
 *  via localStorage. When more than 15 models exist, the table shows
 *  the top 15 and a "show more" link expands it to the full set. */
const DEFAULT_VISIBLE_MODELS = 15;

function ModelTable() {
  const { state } = useDash();
  const usage = state?.usage ?? null;
  const models = usage?.byModel ?? [];
  const [sort, setSort] = useState<SortState>(readSortState);
  const { key: sortKey, asc } = sort;
  // Show-more cap: first N rows by current sort, one click expands all.
  const [visibleCount, setVisibleCount] = useState(DEFAULT_VISIBLE_MODELS);
  // Mobile-only expand state: clicking a row toggles a detail panel below
  // it showing the full breakdown (Cache %, $/1M + the cost-efficiency
  // breakdown). Single-expand: tapping a different row collapses the
  // previous one. Desktop hides the chevron + detail via @media <640px.
  const [expandedKey, setExpandedKey] = useState<string | null>(null);

  // Persist every change; survives reloads (and the default is a no-op).
  useEffect(() => {
    try {
      localStorage.setItem(SORT_STORAGE_KEY, JSON.stringify(sort));
    } catch {
      /* storage unavailable — sorting still works for this session */
    }
  }, [sort]);

  const sorted = [...models];
  if (sortKey) {
    sorted.sort((a, b) => {
      if (sortKey === "model") {
        return asc ? b.model.localeCompare(a.model) : a.model.localeCompare(b.model);
      }
      if (sortKey === "cachePct") {
        const av = a.cacheHitRate ?? 0;
        const bv = b.cacheHitRate ?? 0;
        return asc ? av - bv : bv - av;
      }
      if (sortKey === "eff") {
        // Cheapest-first ascending; null ratios (no telemetry / free / tiny
        // sample) always sink to the bottom regardless of direction.
        const av = a.effPerM ?? null;
        const bv = b.effPerM ?? null;
        if (av === null && bv === null) return 0;
        if (av === null) return 1;
        if (bv === null) return -1;
        return asc ? av - bv : bv - av;
      }
      const genericKey = (["sessions", "tokens", "cost"].includes(sortKey) ? sortKey : "cost") as "sessions" | "tokens" | "cost";
      const av = a[genericKey] ?? -1;
      const bv = b[genericKey] ?? -1;
      return asc ? av - bv : bv - av;
    });
  }
  const shown = sorted.slice(0, visibleCount);

  const cycle = (key: Exclude<SortKey, null>) => {
    if (sortKey !== key) {
      // Efficiency reads best cheapest-first: $0.02 Flash before $1.58 GLM.
      // Other columns default to $/count descending; eff flips the default.
      setSort({ key, asc: key === "eff" });
    } else if (sortKey === key && asc === (key === "eff")) {
      // Clicking the active column on its DEFAULT direction flips it:
      // eff asc→desc, other columns desc→asc. The third click resets.
      setSort({ key, asc: !asc });
    } else {
      setSort({ ...DEFAULT_SORT }); // back to the default tokens-descending order
    }
  };

  const arrow = (key: Exclude<SortKey, null>) =>
    sortKey === key ? <span className="sort-arrow">{asc ? "↑" : "↓"}</span> : null;

  const sortBtnClass = (key: Exclude<SortKey, null>) =>
    `sort-btn${sortKey === key ? " is-active" : ""}`;

  return (
    <div className="model-table" style={{ marginTop: 16 }}>
      <div className="kpi-tile__label" style={{ marginBottom: 8 }}>By model</div>
      {models.length === 0 ? (
        <p className="state-label">No model-level data available</p>
      ) : (
        <>
        <table className="data">
          <thead>
            <tr>
              <th><button type="button" className={sortBtnClass("model")} onClick={() => cycle("model")}>Model{arrow("model")}</button></th>
              <th className="num"><button type="button" className={sortBtnClass("sessions")} onClick={() => cycle("sessions")}>Sessions{arrow("sessions")}</button></th>
              <th className="num"><button type="button" className={sortBtnClass("tokens")} onClick={() => cycle("tokens")}>Tokens{arrow("tokens")}</button></th>
              <th className="num"><button type="button" className={sortBtnClass("cost")} onClick={() => cycle("cost")}>Cost{arrow("cost")}</button></th>
              <th className="num"><button type="button" className={sortBtnClass("cachePct")} onClick={() => cycle("cachePct")}>Cache %{arrow("cachePct")}</button></th>
              <th className="num"><button type="button" className={sortBtnClass("eff")} onClick={() => cycle("eff")}>$/1M{arrow("eff")}</button></th>
              {/* Chevron column header — empty cell on desktop (hidden by css); mobile shows the chevron col header carrying aria-sort="none" semantically. We don't render a visible <th> at desktop because the column is collapsed — but at mobile the chevron is the affordance hint, no header is needed. Hidden via css. */}
              <th className="model-row__chevron-cell" aria-hidden="true" />
            </tr>
          </thead>
          <tbody>
            {shown.map((m) => {
              const rowKey = m.model;
              const isExpanded = expandedKey === rowKey;
              return (
              <Fragment key={rowKey}>
                <tr
                  className={`model-row${isExpanded ? " model-row--expanded" : ""}`}
                  role="button"
                  tabIndex={0}
                  aria-expanded={isExpanded}
                  aria-controls={`model-row-detail-${rowKey}`}
                  onClick={() => setExpandedKey(isExpanded ? null : rowKey)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setExpandedKey(isExpanded ? null : rowKey);
                    }
                  }}
                >
                  <td className="model-name-cell">
                    <span className="model-name">{m.model}</span>
                    {m.family && m.family !== m.model && (
                      <span className="model-family">{m.family}</span>
                    )}
                  </td>
                  <td className={`num${sortKey === "sessions" || sortKey === "model" || sortKey === null ? " model-row__stat-primary" : ""}`} data-label="Sessions">{formatNumber(m.sessions)}</td>
                  <td className={`num${sortKey === "tokens" ? " model-row__stat-primary" : ""}`} data-label="Tokens">{formatCompact(m.tokens ?? 0)}</td>
                  <td className={`num${sortKey === "cost" ? " model-row__stat-primary" : ""}`} data-label="Cost">{m.costSource === "unknown" ? "—" : formatCost(m.cost)}</td>
                  <td className={`num model-row__cache${sortKey === "cachePct" ? " model-row__stat-primary" : ""}`} data-label="Cache %">{formatPercent(m.cacheHitRate ?? 0)}</td>
                  <td className={`num eff-cell model-row__eff${sortKey === "eff" ? " model-row__stat-primary" : ""}`} data-label="$/1M">{m.costSource === "unknown" ? "—" : m.effPerM != null ? formatEffPerM(m.effPerM) : "—"}</td>
                  {/* Chevron column — desktop hides it via css; mobile shows it as the affordance hint. */}
                  <td className="model-row__chevron-cell" aria-hidden="true">
                    <span className="model-row__chevron">▾</span>
                  </td>
                </tr>
                {isExpanded && (
                  <tr
                    id={`model-row-detail-${rowKey}`}
                    className="model-row__detail"
                    role="region"
                    aria-label={`Details for ${m.model}`}
                  >
                    <td colSpan={7}>
                      {typeof m.machineKey === "string" && m.machineKey !== "" ? (
                        <ModelRowDetail modelKey={m.machineKey} modelLabel={m.model} />
                      ) : null}
                      <div className="model-row__detail-grid">
                        <div className="model-row__detail-stat">
                          <span className="model-row__detail-label">Sessions</span>
                          <span className="model-row__detail-value">{formatNumber(m.sessions)}</span>
                        </div>
                        <div className="model-row__detail-stat">
                          <span className="model-row__detail-label">Tokens</span>
                          <span className="model-row__detail-value">{formatCompact(m.tokens ?? 0)}</span>
                        </div>
                        <div className="model-row__detail-stat">
                          <span className="model-row__detail-label">Input</span>
                          <span className="model-row__detail-value">{formatCompact(m.inputTokens ?? 0)}</span>
                        </div>
                        <div className="model-row__detail-stat">
                          <span className="model-row__detail-label">Output</span>
                          <span className="model-row__detail-value">{formatCompact(m.outputTokens ?? 0)}</span>
                        </div>
                        <div className="model-row__detail-stat">
                          <span className="model-row__detail-label">Cache read</span>
                          <span className="model-row__detail-value">{formatCompact(m.cacheReadTokens ?? 0)}</span>
                        </div>
                        <div className="model-row__detail-stat">
                          <span className="model-row__detail-label">Cache %</span>
                          <span className="model-row__detail-value">{formatPercent(m.cacheHitRate ?? 0)}</span>
                        </div>
                        <div className="model-row__detail-stat">
                          <span className="model-row__detail-label">Cache saved</span>
                          <span className="model-row__detail-value">{(m.cacheReadTokens ?? 0) > 0 ? formatCost(m.cacheSavings ?? 0) : "—"}</span>
                        </div>
                        <div className="model-row__detail-stat">
                          <span className="model-row__detail-label">Cost</span>
                          <span className="model-row__detail-value">{m.costSource === "unknown" ? "—" : formatCost(m.cost)}</span>
                        </div>
                        <div className="model-row__detail-stat model-row__detail-stat--eff">
                          <span className="model-row__detail-label">$/1M</span>
                          <span className="model-row__detail-value eff-cell">{m.costSource === "unknown" ? "—" : m.effPerM != null ? formatEffPerM(m.effPerM) : "—"}</span>
                        </div>
                        <div className="model-row__detail-stat">
                          <span className="model-row__detail-label">Tokens/session</span>
                          <span className="model-row__detail-value">{(m.sessions ?? 0) > 0 && (m.tokens ?? 0) > 0 ? formatCompact(Math.round((m.tokens ?? 0) / m.sessions)) : "—"}</span>
                        </div>
                      </div>
                      {m.bySource && Object.keys(m.bySource).length > 0 && (
                        <div className="model-row__detail-sources">
                          <span className="model-row__detail-label">By source</span>
                          <div className="model-row__detail-sources-list">
                            {Object.entries(m.bySource).map(([src, s]) => (
                              <span key={src} className="model-row__source">
                                <span className="model-row__source-name">{src}</span>
                                <span>{formatCompact(s.inputTokens ?? 0)} in</span>
                                <span>{formatCompact(s.outputTokens ?? 0)} out</span>
                                <span>{formatCompact(s.cacheReadTokens ?? 0)} cached</span>
                                <span>{m.costSource === "unknown" ? "—" : formatCost(s.cost ?? 0)}</span>
                              </span>
                            ))}
                          </div>
                        </div>
                      )}
                    </td>
                  </tr>
                )}
              </Fragment>
              );
            })}
          </tbody>
        </table>
        {sorted.length > DEFAULT_VISIBLE_MODELS && (
          <div className="model-table__show-more">
            {visibleCount < sorted.length ? (
              <button type="button" onClick={() => setVisibleCount(sorted.length)}>
                Show more ({sorted.length - visibleCount} more)
              </button>
            ) : (
              <button type="button" onClick={() => setVisibleCount(DEFAULT_VISIBLE_MODELS)}>
                Show less
              </button>
            )}
          </div>
        )}
      </>
      )}
    </div>
  );
}
