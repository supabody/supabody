import { type KeyboardEvent, useState } from "react";
import { DataTable } from "./ui.js";
import { common } from "./strings.js";

/**
 * Two charts, drawn with plain elements so they follow the theme and need no library.
 * Each has a text alternative: a spoken summary, single values by arrow key, and the
 * same data as a table behind a button. A missing value leaves a gap; it is never
 * drawn as zero.
 */

export interface ChartPoint {
  /** Short label under the axis and in the readout. */
  label: string;
  value: number | null;
  /** The readout text for this point, e.g. "Tue 1 Dec: 2,140 kcal". */
  text: string;
}

/** A round number at or above the largest value, so the top gridline has a clean label. */
export function niceCeil(value: number): number {
  if (value <= 0) return 1;
  const power = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (step * power >= value) return step * power;
  return 10 * power;
}

function useActive(count: number) {
  const [active, setActive] = useState<number | null>(null);
  const onKeyDown = (event: KeyboardEvent) => {
    if (count === 0) return;
    if (event.key === "ArrowRight") setActive(active === null ? 0 : Math.min(active + 1, count - 1));
    else if (event.key === "ArrowLeft") setActive(active === null ? count - 1 : Math.max(active - 1, 0));
    else if (event.key === "Escape") setActive(null);
    else return;
    event.preventDefault();
  };
  return { active, setActive, onKeyDown };
}

function TableToggle({ caption, head, rows }: { caption: string; head: string[]; rows: Array<Array<string | number>> }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="quiet small" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? common.hideTable : common.showTable}
      </button>
      {open ? <DataTable caption={caption} head={head} rows={rows} /> : null}
    </>
  );
}

/** Which axis labels to show so they do not run into each other: at most about six, always the first and the last. */
const labelled = (index: number, count: number): boolean => {
  if (count <= 7) return true;
  const step = Math.ceil((count - 1) / 5);
  return index === count - 1 || (index % step === 0 && count - 1 - index >= step);
};

export interface ColumnChartProps {
  /** What the chart shows, for the spoken summary and the table caption. */
  title: string;
  summary: string;
  points: ChartPoint[];
  /** Formats an axis value. */
  axis: (value: number) => string;
  /** A horizontal line across the plot, with its label (the goal in force). */
  goal?: { value: number; label: string } | null;
  tableHead: [string, string];
}

/** One column per day. */
export function ColumnChart({ title, summary, points, axis, goal, tableHead }: ColumnChartProps) {
  const { active, setActive, onKeyDown } = useActive(points.length);
  const values = points.flatMap((point) => (point.value === null ? [] : [point.value]));
  const top = niceCeil(Math.max(...values, goal?.value ?? 0, 0));
  const current = active === null ? null : points[active];
  return (
    <figure className="chart">
      <div className="plot-frame">
        <div className="y-axis" aria-hidden="true">
          <span>{axis(top)}</span>
          <span>{axis(top / 2)}</span>
          <span>{axis(0)}</span>
        </div>
        <div className="plot columns" role="img" tabIndex={0} aria-label={`${title}. ${summary} ${common.chartKeys}`} onKeyDown={onKeyDown} onPointerLeave={() => setActive(null)} onBlur={() => setActive(null)}>
          <div className="grid" style={{ top: 0 }} />
          <div className="grid" style={{ top: "50%" }} />
          {goal ? (
            <div className="goal-line" style={{ bottom: `${(goal.value / top) * 100}%` }}>
              <span>{goal.label}</span>
            </div>
          ) : null}
          {points.map((point, index) => (
            <div key={index} className={`slot${index === active ? " active" : ""}`} onPointerEnter={() => setActive(index)} onPointerDown={() => setActive(index)}>
              {point.value === null ? null : <div className="column" style={{ height: `${Math.max((point.value / top) * 100, 0.5)}%` }} />}
            </div>
          ))}
        </div>
        <div className="x-axis" aria-hidden="true">
          {points.map((point, index) => (
            <span key={index}>{labelled(index, points.length) ? point.label : ""}</span>
          ))}
        </div>
      </div>
      <p className="readout" aria-live="polite">
        {current ? current.text : " "}
      </p>
      <TableToggle caption={title} head={tableHead} rows={points.map((point) => [point.text.split(": ")[0] ?? point.label, point.text.split(": ")[1] ?? common.notRecorded])} />
    </figure>
  );
}

export interface LinePoint {
  label: string;
  /** The reading; null where only the trend has a value. */
  value: number | null;
  trend: number | null;
  text: string;
}

export interface LineChartProps {
  title: string;
  summary: string;
  points: LinePoint[];
  axis: (value: number) => string;
  /** Names of the two series, for the legend and the table. */
  series: { value: string; trend: string };
  target?: { value: number; label: string } | null;
  tableHead: [string, string, string];
  tableRows: Array<[string, string, string]>;
}

/** Readings as dots and the trend as a line, on a scale fitted to the data (a weight chart does not start at zero). */
export function LineChart({ title, summary, points, axis, series, target, tableHead, tableRows }: LineChartProps) {
  const { active, setActive, onKeyDown } = useActive(points.length);
  const all = points.flatMap((point) => [point.value, point.trend]).filter((value): value is number => value !== null);
  if (all.length === 0) return null;
  let low = Math.min(...all);
  let high = Math.max(...all);
  // The target is drawn only when it lies near the data; far away it would flatten the line.
  const span = Math.max(high - low, 0.5);
  const showTarget = target && target.value >= low - span && target.value <= high + span ? target : null;
  if (showTarget) {
    low = Math.min(low, showTarget.value);
    high = Math.max(high, showTarget.value);
  }
  const pad = Math.max((high - low) * 0.12, 0.2);
  low -= pad;
  high += pad;
  const x = (index: number) => (points.length === 1 ? 50 : (index / (points.length - 1)) * 100);
  const y = (value: number) => ((high - value) / (high - low)) * 100;
  const path = points
    .flatMap((point, index) => (point.trend === null ? [] : [`${x(index).toFixed(2)},${y(point.trend).toFixed(2)}`]))
    .map((pair, index) => `${index === 0 ? "M" : "L"}${pair}`)
    .join(" ");
  const current = active === null ? null : points[active];
  return (
    <figure className="chart">
      <ul className="legend">
        <li>
          <span className="key dot" aria-hidden="true" /> {series.value}
        </li>
        <li>
          <span className="key line" aria-hidden="true" /> {series.trend}
        </li>
      </ul>
      <div className="plot-frame">
        <div className="y-axis" aria-hidden="true">
          <span>{axis(high)}</span>
          <span>{axis((high + low) / 2)}</span>
          <span>{axis(low)}</span>
        </div>
        <div
          className="plot lines"
          role="img"
          tabIndex={0}
          aria-label={`${title}. ${summary} ${common.chartKeys}`}
          onKeyDown={onKeyDown}
          onPointerLeave={() => setActive(null)}
          onBlur={() => setActive(null)}
          onPointerMove={(event) => {
            const box = event.currentTarget.getBoundingClientRect();
            if (box.width > 0) setActive(Math.max(0, Math.min(points.length - 1, Math.round(((event.clientX - box.left) / box.width) * (points.length - 1)))));
          }}
        >
          <div className="grid" style={{ top: 0 }} />
          <div className="grid" style={{ top: "50%" }} />
          {showTarget ? (
            <div className="goal-line" style={{ top: `${y(showTarget.value)}%`, bottom: "auto" }}>
              <span>{showTarget.label}</span>
            </div>
          ) : null}
          <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
            <path d={path} className="trend" vectorEffect="non-scaling-stroke" />
          </svg>
          {points.map((point, index) => (point.value === null ? null : <span key={index} className={`dot${index === active ? " active" : ""}`} style={{ left: `${x(index)}%`, top: `${y(point.value)}%` }} />))}
          {active === null ? null : <div className="cursor" style={{ left: `${x(active)}%` }} />}
        </div>
        <div className="x-axis ends" aria-hidden="true">
          <span>{points[0]?.label}</span>
          <span>{points.length > 2 ? points[Math.floor((points.length - 1) / 2)]?.label : ""}</span>
          <span>{points.length > 1 ? points[points.length - 1]?.label : ""}</span>
        </div>
      </div>
      <p className="readout" aria-live="polite">
        {current ? current.text : " "}
      </p>
      <TableToggle caption={title} head={tableHead} rows={tableRows} />
    </figure>
  );
}
