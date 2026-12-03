import type { ReactNode } from "react";
import { Area, Bar, BarChart, CartesianGrid, ComposedChart, Line, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

/** Chart colours live in styles.css (--series-*), chosen and checked for colour-blind safety in light and dark. */
export const SERIES = ["var(--series-1)", "var(--series-2)", "var(--series-3)"] as const;

export interface Series {
  key: string;
  label: string;
  color: string;
  unit?: string;
  /** line (default), area (a line over a light wash) or bar. */
  as?: "line" | "area" | "bar";
  digits?: number;
}

type Row = Record<string, number | string | null>;

const fmt = (value: number, digits = 0) => value.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
const compact = (value: number) => (Math.abs(value) >= 10_000 ? `${fmt(value / 1000, Math.abs(value) % 1000 === 0 ? 0 : 1)}K` : fmt(value, Number.isInteger(value) ? 0 : 1));

function TipBox({ active, payload, label, series, labelFormat }: { active?: boolean; payload?: ReadonlyArray<{ dataKey?: unknown; value?: unknown }>; label?: unknown; series: Series[]; labelFormat: (x: string | number) => string }) {
  if (!active || !payload?.length) return null;
  return (
    <div className="chart-tip">
      <div className="chart-tip-title">{labelFormat(label as string | number)}</div>
      {series.map((s) => {
        const value = payload.find((item) => item.dataKey === s.key)?.value;
        return (
          <div key={s.key} className="chart-tip-row">
            <span className="swatch" style={{ background: s.color }} />
            <span>{s.label}</span>
            <strong>{typeof value === "number" ? `${fmt(value, s.digits ?? 0)}${s.unit ? ` ${s.unit}` : ""}` : "no data"}</strong>
          </div>
        );
      })}
    </div>
  );
}

export function Legend({ series }: { series: Series[] }) {
  return (
    <ul className="chart-legend">
      {series.map((s) => (
        <li key={s.key}>
          <span className="swatch" style={{ background: s.color }} />
          {s.label}
        </li>
      ))}
    </ul>
  );
}

/**
 * A time-series chart: one shared axis, thin marks, a crosshair tooltip, and a
 * legend whenever there is more than one series. Gaps in the data stay gaps.
 */
export function TrendChart(props: {
  title: string;
  /** One line under the title: what the reader is looking at, including the unit. */
  subtitle?: string;
  data: Row[];
  xKey: string;
  series: Series[];
  xFormat?: (x: string | number) => string;
  /** number = continuous x (e.g. minutes); category = one slot per row (e.g. days). */
  xType?: "number" | "category";
  height?: number;
  zeroLine?: boolean;
  syncId?: string;
  /** Start the y axis at zero (always on for bars). */
  fromZero?: boolean;
  children?: ReactNode;
}) {
  const { data, series, xKey, xFormat = String, height = 220 } = props;
  const hasBars = series.some((s) => s.as === "bar");
  const Chart = hasBars ? BarChart : ComposedChart;
  return (
    <figure className="chart">
      <figcaption>
        <strong>{props.title}</strong>
        {props.subtitle && <span className="hint"> {props.subtitle}</span>}
      </figcaption>
      {series.length > 1 && <Legend series={series} />}
      <div style={{ height }} role="img" aria-label={`${props.title}. ${props.subtitle ?? ""}`}>
        <ResponsiveContainer width="100%" height="100%">
          <Chart data={data} margin={{ top: 8, right: 12, bottom: 0, left: 0 }} {...(props.syncId ? { syncId: props.syncId } : {})} barCategoryGap="20%">
            <CartesianGrid vertical={false} stroke="var(--grid)" />
            <XAxis
              dataKey={xKey}
              type={props.xType ?? "category"}
              {...(props.xType === "number" ? { domain: ["dataMin", "dataMax"] as const } : {})}
              tickFormatter={xFormat}
              tick={{ fill: "var(--muted)", fontSize: 12 }}
              tickLine={false}
              axisLine={{ stroke: "var(--grid)" }}
              minTickGap={40}
              interval="preserveStartEnd"
            />
            <YAxis
              width={44}
              tick={{ fill: "var(--muted)", fontSize: 12 }}
              tickLine={false}
              axisLine={false}
              tickFormatter={compact}
              domain={hasBars || props.fromZero ? [0, "auto"] : ["auto", "auto"]}
              allowDecimals={false}
            />
            {props.zeroLine && <ReferenceLine y={0} stroke="var(--muted)" strokeWidth={1} />}
            <Tooltip
              content={<TipBox series={series} labelFormat={xFormat} />}
              cursor={hasBars ? { fill: "var(--grid)", opacity: 0.5 } : { stroke: "var(--muted)", strokeWidth: 1 }}
              isAnimationActive={false}
            />
            {series.map((s) =>
              s.as === "bar" ? (
                <Bar key={s.key} dataKey={s.key} fill={s.color} radius={[4, 4, 0, 0]} maxBarSize={24} isAnimationActive={false} />
              ) : s.as === "area" ? (
                <Area key={s.key} dataKey={s.key} type="monotone" stroke={s.color} strokeWidth={2} fill={s.color} fillOpacity={0.1} dot={false} activeDot={{ r: 4, stroke: "var(--surface)", strokeWidth: 2 }} isAnimationActive={false} connectNulls={false} />
              ) : (
                <Line key={s.key} dataKey={s.key} type="monotone" stroke={s.color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" dot={data.length <= 2 ? { r: 4, fill: s.color, stroke: "var(--surface)", strokeWidth: 2 } : false} activeDot={{ r: 4, stroke: "var(--surface)", strokeWidth: 2 }} isAnimationActive={false} connectNulls={false} />
              ),
            )}
          </Chart>
        </ResponsiveContainer>
      </div>
      {props.children}
    </figure>
  );
}

/** A headline number with its label; no chart. */
export function Stat({ label, value, note }: { label: string; value: string; note?: string | undefined }) {
  return (
    <div className="stat">
      <span className="stat-label">{label}</span>
      <span className="stat-value">{value}</span>
      {note && <span className="stat-note">{note}</span>}
    </div>
  );
}

/** Time in each zone as labelled horizontal bars: one hue, the value at the end of each bar. */
export function ZoneBars({ title, seconds, format }: { title: string; seconds: number[]; format: (seconds: number) => string }) {
  const total = seconds.reduce((sum, value) => sum + value, 0);
  const longest = Math.max(...seconds, 1);
  return (
    <figure className="chart">
      <figcaption>
        <strong>{title}</strong>
      </figcaption>
      <table className="zones">
        <tbody>
          {seconds.map((value, index) => (
            <tr key={index}>
              <th scope="row">Zone {index + 1}</th>
              <td className="zone-track">
                <span className="zone-bar" style={{ width: `${(value / longest) * 100}%` }} />
              </td>
              <td className="num">{format(value)}</td>
              <td className="num hint">{total > 0 ? `${Math.round((value / total) * 100)}%` : ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}
