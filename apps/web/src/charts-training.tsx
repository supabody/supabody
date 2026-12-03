import type { ReactNode } from "react";
import { Area, Bar, BarChart, CartesianGrid, ComposedChart, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { SERIES } from "./charts.js";

/**
 * Charts for computed training metrics. They follow charts.tsx: the same grid,
 * axes, tooltip box and legend classes, and colours only from styles.css tokens.
 */
const AXIS_TICK = { fill: "var(--muted)", fontSize: 12 };
const ACTIVE_DOT = { r: 4, stroke: "var(--surface)", strokeWidth: 2 };
const MARGIN = { top: 8, right: 12, bottom: 0, left: 0 };

function Frame({ title, subtitle, legend, height, children, after }: { title: string; subtitle?: string | undefined; legend?: ReactNode; height: number; children: ReactNode; after?: ReactNode }) {
  return (
    <figure className="chart">
      <figcaption>
        <strong>{title}</strong>
        {subtitle && <span className="hint"> {subtitle}</span>}
      </figcaption>
      {legend}
      <div style={{ height }} role="img" aria-label={`${title}. ${subtitle ?? ""}`}>
        <ResponsiveContainer width="100%" height="100%">
          {children}
        </ResponsiveContainer>
      </div>
      {after}
    </figure>
  );
}

type TipProps<Row> = { active?: boolean; payload?: ReadonlyArray<{ payload?: Row }> };

export interface CurvePoint {
  /** Position on the axis: seconds or metres. */
  x: number;
  /** Height on the axis: watts, or seconds per unit distance. */
  y: number;
  /** "5 min", "10 km". */
  xLabel: string;
  /** "312 W", "4:17 /km". */
  yLabel: string;
  /** Second tooltip line, e.g. the total time and the date of the effort. */
  note: string;
}

function CurveTip({ active, payload }: TipProps<CurvePoint>) {
  const point = payload?.[0]?.payload;
  if (!active || !point) return null;
  return (
    <div className="chart-tip">
      <div className="chart-tip-title">{point.xLabel}</div>
      <div className="chart-tip-row">
        <span className="swatch" style={{ background: SERIES[0] }} />
        <strong style={{ marginLeft: 0, paddingLeft: 0 }}>{point.yLabel}</strong>
      </div>
      <div className="hint small">{point.note}</div>
    </div>
  );
}

/**
 * A best-effort curve: one point per standard duration or distance, spaced on a
 * logarithmic axis so that five seconds and two hours both get room.
 */
export function CurveChart(props: { title: string; subtitle?: string; points: CurvePoint[]; yFormat: (y: number) => string; reversed?: boolean; fromZero?: boolean; children?: ReactNode }) {
  const { points } = props;
  return (
    <Frame title={props.title} subtitle={props.subtitle} height={240} after={props.children}>
      <ComposedChart data={points} margin={MARGIN}>
        <CartesianGrid vertical={false} stroke="var(--grid)" />
        <XAxis
          dataKey="x"
          type="number"
          scale="log"
          domain={["dataMin", "dataMax"]}
          ticks={points.map((point) => point.x)}
          tickFormatter={(x: number) => points.find((point) => point.x === x)?.xLabel ?? ""}
          tick={AXIS_TICK}
          tickLine={false}
          axisLine={{ stroke: "var(--grid)" }}
          interval="preserveStartEnd"
          minTickGap={12}
          padding={{ left: 8, right: 8 }}
        />
        <YAxis width={44} tick={AXIS_TICK} tickLine={false} axisLine={false} tickFormatter={props.yFormat} domain={props.fromZero ? [0, "auto"] : ["auto", "auto"]} reversed={props.reversed ?? false} allowDecimals={false} />
        <Tooltip content={<CurveTip />} cursor={{ stroke: "var(--muted)", strokeWidth: 1 }} isAnimationActive={false} />
        <Line dataKey="y" type="monotone" stroke={SERIES[0]} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" dot={{ r: 4, fill: SERIES[0], stroke: "var(--surface)", strokeWidth: 2 }} activeDot={ACTIVE_DOT} isAnimationActive={false} />
      </ComposedChart>
    </Frame>
  );
}

export interface BandRow {
  date: string;
  value: number | null;
  average: number | null;
  /** [low, high] of the usual range on that day. */
  usual: [number, number] | null;
}

const BAND_FILL = "var(--muted)";

function BandTip({ active, payload, valueText: format, valueLabel, dateFormat }: TipProps<BandRow> & { valueText: (value: number) => string; valueLabel: string; dateFormat: (date: string) => string }) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  return (
    <div className="chart-tip">
      <div className="chart-tip-title">{dateFormat(row.date)}</div>
      <div className="chart-tip-row">
        <span className="swatch" style={{ background: SERIES[0] }} />
        <span>{valueLabel}</span>
        <strong>{row.value === null ? "no data" : format(row.value)}</strong>
      </div>
      <div className="chart-tip-row">
        <span className="swatch" style={{ background: SERIES[1] }} />
        <span>7-day average</span>
        <strong>{row.average === null ? "no data" : format(row.average)}</strong>
      </div>
      <div className="chart-tip-row">
        <span className="swatch band" style={{ background: BAND_FILL }} />
        <span>Usual range</span>
        <strong>{row.usual === null ? "not enough data" : `${format(row.usual[0])} – ${format(row.usual[1])}`}</strong>
      </div>
    </div>
  );
}

/**
 * A daily metric with its 7-day average and, behind both, the band of the
 * user's usual range. Days without a value stay gaps.
 */
export function BandChart(props: { title: string; subtitle?: string; rows: BandRow[]; valueLabel: string; format: (value: number) => string; dateFormat: (date: string) => string; height?: number; children?: ReactNode }) {
  const { rows } = props;
  const legend = (
    <ul className="chart-legend">
      <li>
        <span className="swatch" style={{ background: SERIES[0] }} />
        {props.valueLabel}
      </li>
      <li>
        <span className="swatch" style={{ background: SERIES[1] }} />
        7-day average
      </li>
      <li>
        <span className="swatch band" style={{ background: BAND_FILL }} />
        Usual range
      </li>
    </ul>
  );
  const single = rows.filter((row) => row.value !== null).length <= 2;
  return (
    <Frame title={props.title} subtitle={props.subtitle} legend={legend} height={props.height ?? 200} after={props.children}>
      <ComposedChart data={rows} margin={MARGIN}>
        <CartesianGrid vertical={false} stroke="var(--grid)" />
        <XAxis dataKey="date" tickFormatter={props.dateFormat} tick={AXIS_TICK} tickLine={false} axisLine={{ stroke: "var(--grid)" }} minTickGap={40} interval="preserveStartEnd" />
        <YAxis width={44} tick={AXIS_TICK} tickLine={false} axisLine={false} domain={["auto", "auto"]} allowDecimals={false} />
        <Tooltip content={<BandTip valueText={props.format} valueLabel={props.valueLabel} dateFormat={props.dateFormat} />} cursor={{ stroke: "var(--muted)", strokeWidth: 1 }} isAnimationActive={false} />
        <Area dataKey="usual" type="monotone" stroke="none" fill={BAND_FILL} fillOpacity={0.16} activeDot={false} isAnimationActive={false} connectNulls={false} />
        <Line dataKey="value" type="monotone" stroke={SERIES[0]} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" dot={single ? { r: 4, fill: SERIES[0], stroke: "var(--surface)", strokeWidth: 2 } : false} activeDot={ACTIVE_DOT} isAnimationActive={false} connectNulls={false} />
        <Line dataKey="average" type="monotone" stroke={SERIES[1]} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" dot={false} activeDot={ACTIVE_DOT} isAnimationActive={false} connectNulls={false} />
      </ComposedChart>
    </Frame>
  );
}

export interface ZoneRow {
  /** First day of the week or month. */
  start: string;
  /** Seconds per zone, lowest first; null when the period has no zone data. */
  seconds: number[] | null;
}

/** Zones are ordered, so they share one hue that deepens with intensity (--zone-1 … --zone-7 in styles.css). */
export const zoneColor = (index: number) => `var(--zone-${Math.min(index, 6) + 1})`;

// Recharts passes its own `label` and `formatter` props to tooltip content, so ours carry other names.
function ZoneTip({ active, payload, duration, periodLabel }: TipProps<ZoneRow> & { duration: (seconds: number) => string; periodLabel: (start: string) => string }) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  const total = row.seconds?.reduce((sum, value) => sum + value, 0) ?? 0;
  return (
    <div className="chart-tip">
      <div className="chart-tip-title">{periodLabel(row.start)}</div>
      {row.seconds === null || total === 0 ? (
        <div>No zone data</div>
      ) : (
        // Highest zone first, the order of the segments in the bar.
        row.seconds
          .map((seconds, index) => ({ seconds, index }))
          .reverse()
          .map(({ seconds, index }) => (
            <div key={index} className="chart-tip-row">
              <span className="swatch block" style={{ background: zoneColor(index) }} />
              <span>Zone {index + 1}</span>
              <strong>
                {duration(seconds)} · {Math.round((seconds / total) * 100)}%
              </strong>
            </div>
          ))
      )}
    </div>
  );
}

/** Time in each zone per period as stacked bars: the height is the total time, the shades its split by zone. */
export function ZoneStackChart(props: { title: string; subtitle?: string; rows: ZoneRow[]; label: (start: string) => string; format: (seconds: number) => string; children?: ReactNode }) {
  const zones = Math.max(0, ...props.rows.map((row) => row.seconds?.length ?? 0));
  const data = props.rows.map((row) => ({ ...row, ...Object.fromEntries((row.seconds ?? []).map((seconds, index) => [`z${index}`, seconds / 3600])) }));
  const legend = (
    <ul className="chart-legend">
      {Array.from({ length: zones }, (_, index) => (
        <li key={index}>
          <span className="swatch block" style={{ background: zoneColor(index) }} />
          Zone {index + 1}
        </li>
      ))}
    </ul>
  );
  return (
    <Frame title={props.title} subtitle={props.subtitle} legend={legend} height={220} after={props.children}>
      <BarChart data={data} margin={MARGIN} barCategoryGap="20%">
        <CartesianGrid vertical={false} stroke="var(--grid)" />
        <XAxis dataKey="start" tickFormatter={props.label} tick={AXIS_TICK} tickLine={false} axisLine={{ stroke: "var(--grid)" }} minTickGap={24} interval="preserveStartEnd" />
        <YAxis width={44} tick={AXIS_TICK} tickLine={false} axisLine={false} domain={[0, "auto"]} tickFormatter={(hours: number) => `${hours} h`} />
        <Tooltip content={<ZoneTip duration={props.format} periodLabel={props.label} />} cursor={{ fill: "var(--grid)", opacity: 0.5 }} isAnimationActive={false} />
        {Array.from({ length: zones }, (_, index) => (
          // The surface-coloured outline leaves a thin gap between neighbouring segments.
          <Bar key={index} dataKey={`z${index}`} stackId="zones" fill={zoneColor(index)} stroke="var(--surface)" strokeWidth={1} maxBarSize={24} isAnimationActive={false} />
        ))}
      </BarChart>
    </Frame>
  );
}
