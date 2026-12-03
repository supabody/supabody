import type { StrengthExercise, StrengthSet } from "../api.js";
import { type Units, duration, weightUnit, weightValue } from "../format.js";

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
export function StrengthSection({ exercises, units }: { exercises: StrengthExercise[]; units: Units }) {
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
