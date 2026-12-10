import { MUSCLES, type Muscle } from "@supabody/shared";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { SERIES, TrendChart } from "../../charts.js";
import { dateLabel } from "../../format.js";
import { strengthApi } from "../../strength-api.js";
import { useWeight } from "./strength-parts.js";

/** An exercise over the last year: estimated one-rep max and the best set's weight, per workout. */
export function ExerciseProgressChart({ exercise }: { exercise: string }) {
  const weight = useWeight();
  const progress = useQuery({ queryKey: ["exercise-progress", exercise], queryFn: () => strengthApi.progress(exercise) }).data;
  if (!progress) return null;
  const rows = progress.sessions
    .filter((session) => session.bestSet || session.estimatedOneRepMaxKg !== null)
    .map((session) => ({
      date: session.date,
      e1rm: session.estimatedOneRepMaxKg === null ? null : weight.fromKg(session.estimatedOneRepMaxKg),
      top: session.bestSet ? weight.fromKg(session.bestSet.weightKg) : null,
    }));
  if (rows.length === 0) return progress.sessions.length ? <p className="hint small m-0">Done {progress.sessions.length} times this year, without weights to chart.</p> : null;
  const best = progress.bestEstimatedOneRepMax;
  return (
    <TrendChart
      title="Your progress"
      subtitle={`last 12 months, ${weight.unit}`}
      data={rows as never}
      xKey="date"
      xType="category"
      xFormat={(date) => dateLabel(String(date), "short")}
      height={180}
      series={[
        { key: "e1rm", label: "Estimated 1RM", color: SERIES[0], unit: weight.unit, digits: 1 },
        { key: "top", label: "Heaviest set", color: SERIES[1], unit: weight.unit, digits: 1 },
      ]}
    >
      {best && (
        <p className="hint small m-0">
          Best estimate {weight.show(best.kg)} on{" "}
          <Link to="/activities/$id" params={{ id: best.activityId }}>
            {dateLabel(best.date, "short")}
          </Link>
          . Estimated from sets of 1 to 12 repetitions, not tested.
        </p>
      )}
    </TrendChart>
  );
}

// ------------------------------------------------------------------ muscle map

type Shape = { kind: "ellipse"; cx: number; cy: number; rx: number; ry: number } | { kind: "rect"; x: number; y: number; w: number; h: number; r: number } | { kind: "path"; d: string };
const e = (cx: number, cy: number, rx: number, ry: number): Shape => ({ kind: "ellipse", cx, cy, rx, ry });
const r = (x: number, y: number, w: number, h: number, radius = 4): Shape => ({ kind: "rect", x, y, w, h, r: radius });
const both = (make: (side: 1 | -1) => Shape): Shape[] => [make(-1), make(1)];
const mirror = (cx: number, cy: number, rx: number, ry: number) => both((side) => e(60 + side * (cx - 60), cy, rx, ry));

/** Our own simple figure: which shapes stand for each muscle, seen from the front and from the back. */
const FRONT: Partial<Record<Muscle, Shape[]>> = {
  neck: [r(54, 32, 12, 8, 3)],
  shoulders: mirror(36, 50, 10, 8),
  chest: mirror(50, 60, 10, 8),
  biceps: mirror(29, 74, 6, 12),
  forearms: mirror(26, 102, 5, 13),
  abdominals: [r(51, 70, 18, 36, 5)],
  abductors: mirror(41, 118, 4, 8),
  adductors: mirror(55, 138, 4, 14),
  quadriceps: mirror(47, 150, 8, 22),
  calves: mirror(47, 200, 5, 17),
};
const BACK: Partial<Record<Muscle, Shape[]>> = {
  traps: [{ kind: "path", d: "M60 34 L80 50 L60 66 L40 50 Z" }],
  shoulders: mirror(36, 50, 10, 8),
  lats: mirror(46, 80, 8, 16),
  "middle back": [r(53, 62, 14, 22, 3)],
  "lower back": [r(53, 86, 14, 16, 3)],
  triceps: mirror(29, 74, 6, 12),
  forearms: mirror(26, 102, 5, 13),
  glutes: mirror(52, 118, 9, 9),
  abductors: mirror(40, 116, 3.5, 7),
  hamstrings: mirror(48, 150, 7, 20),
  calves: mirror(48, 198, 7, 16),
};

/** The body underneath the muscles. */
const SILHOUETTE: Shape[] = [e(60, 18, 11, 13), r(38, 40, 44, 74, 14), r(19, 44, 15, 76, 7), r(86, 44, 15, 76, 7), r(39, 108, 20, 118, 9), r(61, 108, 20, 118, 9)];

function draw(shape: Shape, key: string, props: Record<string, unknown>) {
  if (shape.kind === "ellipse") return <ellipse key={key} cx={shape.cx} cy={shape.cy} rx={shape.rx} ry={shape.ry} {...props} />;
  if (shape.kind === "rect") return <rect key={key} x={shape.x} y={shape.y} width={shape.w} height={shape.h} rx={shape.r} {...props} />;
  return <path key={key} d={shape.d} {...props} />;
}

const words = (muscle: string) => muscle.replace(/^./, (c) => c.toUpperCase());
/** Weekly sets at which a muscle shows in full colour. */
const FULL = 12;

function Figure({ title, shapes, sets }: { title: string; shapes: Partial<Record<Muscle, Shape[]>>; sets: Partial<Record<string, number>> }) {
  return (
    <figure className="m-0 flex flex-col items-center gap-1">
      <svg viewBox="0 0 120 230" className="h-64 w-auto" role="img" aria-label={`Muscles worked, ${title.toLowerCase()}`}>
        {SILHOUETTE.map((shape, index) => draw(shape, `s${index}`, { fill: "var(--border)", opacity: 0.6 }))}
        {(Object.entries(shapes) as Array<[Muscle, Shape[]]>).map(([muscle, parts]) => {
          const value = sets[muscle] ?? 0;
          const share = Math.min(1, value / FULL);
          const fill = value > 0 ? `color-mix(in oklab, var(--series-1) ${Math.round(25 + share * 75)}%, transparent)` : "transparent";
          return (
            <g key={muscle} data-muscle={muscle} data-sets={value}>
              <title>{`${words(muscle)}: ${value} ${value === 1 ? "set" : "sets"}`}</title>
              {parts.map((shape, index) => draw(shape, `${muscle}${index}`, { fill, stroke: "var(--border)", strokeWidth: 0.8 }))}
            </g>
          );
        })}
      </svg>
      <figcaption className="hint small">{title}</figcaption>
    </figure>
  );
}

/**
 * Progress → Muscles: work sets per muscle this week or on average over four weeks, on a front
 * and back figure and as a list. A set counts fully for the main muscles and half for helpers.
 */
export function MuscleSection() {
  const [weeks, setWeeks] = useState<1 | 4>(1);
  const four = useQuery({ queryKey: ["strength-summary", 4], queryFn: () => strengthApi.summary(4) });
  const one = useQuery({ queryKey: ["strength-summary", 1], queryFn: () => strengthApi.summary(1), enabled: Boolean(four.data?.totals.workSets) });
  if (!four.data || four.data.totals.workSets === 0) return null;
  const data = weeks === 1 ? one.data : four.data;
  const per = (value: number | undefined) => (value === undefined ? 0 : Math.round((value / weeks) * 10) / 10);
  const sets: Partial<Record<string, number>> = Object.fromEntries(MUSCLES.map((muscle) => [muscle, per(data?.totals.setsByMuscle[muscle])]));
  const listed = MUSCLES.filter((muscle) => (sets[muscle] ?? 0) > 0).sort((a, b) => sets[b]! - sets[a]!);
  const untouched = MUSCLES.filter((muscle) => !sets[muscle] && muscle !== "neck");
  return (
    <section id="muscles" data-progress-section="Muscles" aria-label="Muscles" className="card">
      <h2>Muscles worked</h2>
      <div className="seg mb-2" role="group" aria-label="Period">
        <button aria-pressed={weeks === 1} onClick={() => setWeeks(1)}>
          This week
        </button>
        <button aria-pressed={weeks === 4} onClick={() => setWeeks(4)}>
          4-week average
        </button>
      </div>
      <p className="hint">
        Work sets per muscle {weeks === 1 ? "since Monday" : "per week, over the last four weeks"}. A set counts once for the muscles an exercise mainly works and half for those that help. Darker means more sets; full colour is {FULL} or more.
      </p>
      {data && (
        <>
          <div className="flex flex-wrap justify-center gap-6">
            <Figure title="Front" shapes={FRONT} sets={sets} />
            <Figure title="Back" shapes={BACK} sets={sets} />
          </div>
          {listed.length ? (
            <ul className="m-0 grid list-none grid-cols-2 gap-x-6 gap-y-1 p-0 sm:grid-cols-3" aria-label="Sets per muscle">
              {listed.map((muscle) => (
                <li key={muscle} className="m-0 flex justify-between gap-2">
                  <span>{words(muscle)}</span>
                  <span className="num">{sets[muscle]}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="hint">No strength sets this week yet.</p>
          )}
          {listed.length > 0 && untouched.length > 0 && <p className="hint small">Not worked: {untouched.join(", ")}.</p>}
          {data.exercisesWithoutMuscles.length > 0 && <p className="hint small">Not counted, as the library does not know them: {data.exercisesWithoutMuscles.map((exercise) => exercise.name).join(", ")}.</p>}
        </>
      )}
    </section>
  );
}
