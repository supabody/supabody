import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Link } from "@tanstack/react-router";
import { type StrengthExercise, type StrengthSet, api } from "../api.js";
import { type Units, dateLabel, duration, weightUnit, weightValue } from "../format.js";
import { useWeightUnits } from "../hooks.js";
import { ExerciseProgressChart } from "./train/progress-parts.js";

const SET_TYPE: Record<StrengthSet["setType"], string> = { warm_up: "Warm-up", normal: "", drop: "Drop set", failure: "To failure" };

function load(set: StrengthSet, units: Units): string {
  const weight = set.weightKg === null ? null : `${weightValue(set.weightKg, units).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${weightUnit(units)}`;
  if (set.loadType === "bodyweight") return "Bodyweight";
  if (set.loadType === "weighted_bodyweight") return weight ? `Bodyweight + ${weight}` : "Bodyweight";
  if (set.loadType === "assisted") return weight ? `Assisted, ${weight}` : "Assisted";
  return weight ?? "–";
}

function effort(set: StrengthSet): string {
  const parts = [set.rpe === null ? null : `RPE ${set.rpe}`, set.rir === null ? null : `${set.rir} in reserve`].filter(Boolean);
  return parts.join(", ");
}

/** Exercises and sets of a strength workout. Read-only, like everything else on the page. */
export function StrengthSection({ exercises }: { exercises: StrengthExercise[] }) {
  // Lifted weight in the unit the user weighs themselves in, which may differ from their distance units.
  const units = useWeightUnits();
  const anyEffort = exercises.some((exercise) => exercise.sets.some((set) => set.rpe !== null || set.rir !== null));
  const anyNote = exercises.some((exercise) => exercise.sets.some((set) => set.setType !== "normal"));
  return (
    <section className="card">
      <h2>Exercises</h2>
      {exercises.map((exercise, index) => (
        <div key={index} className="exercise">
          <h3>
            {exercise.name}
            {exercise.supersetGroup && <span className="hint small"> · superset {exercise.supersetGroup}</span>}
          </h3>
          {exercise.notes && <p className="hint small">{exercise.notes}</p>}
          {exercise.sets.length > 0 && (
            <div className="table-wrap">
              <table className="data">
                <thead>
                  <tr>
                    <th className="num">Set</th>
                    <th className="num">Reps</th>
                    <th className="num">Weight</th>
                    <th className="num">Time</th>
                    {anyEffort && <th>Effort</th>}
                    {anyNote && <th>Type</th>}
                  </tr>
                </thead>
                <tbody>
                  {exercise.sets.map((set, setIndex) => (
                    <tr key={setIndex}>
                      <td className="num">{setIndex + 1}</td>
                      <td className="num">{set.reps ?? "–"}</td>
                      <td className="num">{load(set, units)}</td>
                      <td className="num">{set.durationS === null ? "–" : duration(set.durationS)}</td>
                      {anyEffort && <td>{effort(set)}</td>}
                      {anyNote && <td>{SET_TYPE[set.setType]}</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ))}
      <p className="hint small">To correct an exercise or a set, ask your AI assistant.</p>
    </section>
  );
}

/**
 * Progress → Strength: the exercises done most often in the last 6 months, with the
 * estimated one-rep max at the start of the period, now and at its best. Nothing at
 * all for someone who has not logged sets.
 */
export function StrengthProgressSection() {
  const units = useWeightUnits();
  const [open, setOpen] = useState<{ key: string; name: string } | null>(null);
  const data = useQuery({ queryKey: ["strength-progress"], queryFn: api.strength }).data;
  if (!data || data.exercises.length === 0) return null;
  const kg = (value: number) => `${weightValue(value, units).toLocaleString(undefined, { maximumFractionDigits: 0 })} ${weightUnit(units)}`;
  return (
    <section id="strength" data-progress-section="Strength" aria-label="Strength" className="card">
      <h2>Strength</h2>
      <p className="hint">Your most frequent exercises since {dateLabel(data.from, "short")}, with an estimated one-rep max worked out from your heaviest sets. It is an estimate, not a test.</p>
      <div className="table-wrap">
        <table className="data">
          <thead>
            <tr>
              <th>Exercise</th>
              <th className="num">Sessions</th>
              <th className="num">Then</th>
              <th className="num">Now</th>
              <th className="num wide-only">Best</th>
            </tr>
          </thead>
          <tbody>
            {data.exercises.map((exercise) => (
              <tr key={exercise.name}>
                <td>
                  <button type="button" className="link text-left" onClick={() => setOpen(exercise)}>
                    {exercise.name}
                  </button>
                  <div className="hint small">last {dateLabel(exercise.lastDate, "short")}</div>
                </td>
                <td className="num">{exercise.sessions}</td>
                <td className="num">{exercise.firstEstimate ? kg(exercise.firstEstimate.kg) : "–"}</td>
                <td className="num">{exercise.latestEstimate ? kg(exercise.latestEstimate.kg) : "–"}</td>
                <td className="num wide-only">
                  {exercise.best ? (
                    <Link to="/activities/$id" params={{ id: exercise.best.activityId }}>
                      {kg(exercise.best.kg)}
                    </Link>
                  ) : (
                    "–"
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Sheet open={Boolean(open)} onOpenChange={(value) => !value && setOpen(null)}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>{open?.name}</SheetTitle>
            <SheetDescription>Each workout's estimated one-rep max and heaviest set over the last year.</SheetDescription>
          </SheetHeader>
          <div className="px-4 pb-6">{open && <ExerciseProgressChart exercise={open.key} />}</div>
        </SheetContent>
      </Sheet>
    </section>
  );
}
