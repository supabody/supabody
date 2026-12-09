import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { ApiError } from "../api.js";
import { Stat } from "../charts.js";
import { dateLabel, dateTime, distance, hoursMinutes, sourceName, sportName } from "../format.js";
import { useUnits } from "../hooks.js";
import { planApi } from "../plan-api.js";
import { LoadError, Loading } from "./parts.js";
import { IntensityProfile, StatusBadge, stepLength, targetText } from "./plan-parts.js";
import { StrengthDay } from "./train/StrengthDay.js";

const KIND = { warmup: "Warm-up", active: "", recovery: "Recovery", rest: "Rest", cooldown: "Cool-down" } as const;

export function PlannedWorkoutPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const units = useUnits();
  const query = useQuery({ queryKey: ["plan", "workout", id], queryFn: () => planApi.workout(id) });

  if (query.isPending) return <Loading />;
  if (query.isError) {
    if (query.error instanceof ApiError && query.error.status === 404) {
      return (
        <>
          <h1>Workout not found</h1>
          <p>
            It may have been removed from the plan. <Link to="/plan">Back to the plan</Link>
          </p>
        </>
      );
    }
    return <LoadError what="this workout" />;
  }
  const workout = query.data;
  const strength = workout.strength?.length ? workout.strength : null;
  const done = workout.completed;
  const load = (value: number | null) => (value === null ? "–" : String(Math.round(value)));
  // Once done, the headline is what was done (a dash when it was not measured) and the note is the plan.
  const measure = (planned: string, did: string | null) => did ?? planned;
  const note = (planned: string, pct: number | null | undefined) => (!done ? "planned" : planned === "–" ? "done, none planned" : `done, planned ${planned}${pct === null || pct === undefined ? "" : ` (${pct}%)`}`);

  return (
    <>
      <p className="crumb">
        <Link to="/plan">Plan</Link>
      </p>
      <h1>{workout.name}</h1>
      <p className="row">
        <StatusBadge status={workout.status} />
        <span>
          {dateLabel(workout.date)}
          {workout.timeOfDay && `, ${workout.timeOfDay}`} · {sportName(workout.sport, workout.subSport)}
          {workout.environment && ` · ${workout.environment}`}
        </span>
      </p>
      {workout.statusNote && <p className="hint">{workout.statusNote}</p>}
      {workout.description && <p>{workout.description}</p>}

      {strength ? (
        <StrengthDay workout={{ ...workout, strength }} />
      ) : (
      <section className="stats">
        <Stat label="Time" value={measure(hoursMinutes(workout.planned.durationS), done && hoursMinutes(done.durationS))} note={note(hoursMinutes(workout.planned.durationS), workout.compliance?.durationPct)} />
        <Stat label="Distance" value={measure(distance(workout.planned.distanceM, units, workout.sport), done && distance(done.distanceM, units, workout.sport))} note={note(distance(workout.planned.distanceM, units, workout.sport), workout.compliance?.distancePct)} />
        <Stat label="Load" value={measure(load(workout.planned.load), done && load(done.load))} note={note(load(workout.planned.load), workout.compliance?.loadPct)} />
      </section>
      )}

      {done && (
        <p className="notice">
          Done as <Link to="/activities/$id" params={{ id: done.activityId }}>{done.name ?? sportName(workout.sport)}</Link> on {dateLabel(done.date)}
          {done.matchedBy === "manual" ? (strength ? ", logged here." : ", linked by your assistant.") : ", matched by sport and day."}
        </p>
      )}

      {strength ? (
        workout.blocks?.length ? (
          <p className="hint small">
            <a href={`/api/plan/workouts/${workout.id}/fit`} download>
              Download as a FIT workout file
            </a>{" "}
            for a watch that takes workout files.
          </p>
        ) : null
      ) : workout.blocks?.length ? (
        <section className="card">
          <IntensityProfile blocks={workout.blocks} thresholds={workout.thresholds} />
          <h2>Steps</h2>
          <ol className="steps">
            {workout.blocks.map((block, index) => (
              <li key={index}>
                <strong>
                  {block.name ?? (block.steps.length === 1 ? (block.steps[0]!.name ?? "Step") : "Set")}
                  {(block.repeat ?? 1) > 1 && ` · ${block.repeat} times`}
                </strong>
                <ol>
                  {block.steps.map((step, stepIndex) => (
                    <li key={stepIndex}>
                      {[
                        step.strength?.exercise ?? (block.name || block.steps.length > 1 ? step.name : null) ?? KIND[step.intensity ?? "active"],
                        stepLength(step, units, workout.sport),
                        ...(step.targets ?? []).map(targetText),
                        step.strength?.weightKg !== undefined ? `${step.strength.weightKg} kg` : null,
                        step.swim?.stroke,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                      {step.notes && <div className="hint small">{step.notes}</div>}
                    </li>
                  ))}
                </ol>
              </li>
            ))}
          </ol>
          <p>
            <a className="button secondary" href={`/api/plan/workouts/${workout.id}/fit`} download>
              Download as a FIT workout file
            </a>
          </p>
          <p className="hint small">For watches and bike computers that take workout files. Copy it to the device’s workout folder; how depends on the device.</p>
        </section>
      ) : (
        <p className="hint">This workout has no steps: follow the description. Ask your assistant if you want it broken into steps.</p>
      )}

      {workout.push.length > 0 && (
        <section className="card">
          <h2>Sent to other services</h2>
          <ul>
            {workout.push.map((push) => (
              <li key={push.provider}>
                <strong>{sourceName(push.provider)}</strong>: {push.state === "pushed" ? `sent ${dateTime(push.pushedAt)}` : `not sent. ${push.error ?? ""}`}
                {push.warnings.length > 0 && (
                  <ul className="warnings hint">
                    {push.warnings.map((warning) => (
                      <li key={warning}>{warning}</li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
