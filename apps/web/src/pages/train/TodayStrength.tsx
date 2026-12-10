import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Copy, Dumbbell, Eye, Play, X } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { addDays } from "../../hooks.js";
import { type PlannedWorkout, planApi } from "../../plan-api.js";
import { strengthApi } from "../../strength-api.js";
import { SOURCE, problem, useRefreshPlan } from "./StrengthDay.js";
import { useDayDrag } from "./day-drag.js";
import { setsLine, supersetLabels, useWeight } from "./strength-parts.js";

export const isStrength = (workout: Pick<PlannedWorkout, "subSport">) => workout.subSport === "strength_training";

/** A workout in progress, wherever the user is: one tap back to it. */
export function ActiveWorkoutCard() {
  const session = useQuery({ queryKey: ["strength-session"], queryFn: strengthApi.active }).data?.session;
  if (!session) return null;
  const counts = session.state.exercises.flatMap((exercise) => exercise.sets);
  return (
    <section className="card border-l-4 border-l-[var(--accent)]" aria-label="Workout in progress">
      <h2>{session.name}</h2>
      <p className="hint">
        In progress · {counts.filter((set) => set.done).length} of {counts.length} sets logged
      </p>
      <Button asChild size="lg">
        <Link to="/train/$sessionId" params={{ sessionId: session.id }}>
          <Play /> Back to the workout
        </Link>
      </Button>
    </section>
  );
}

/** Today's strength workout: what it holds, with Preview, Start and Skip. */
export function StrengthTodayCard({ workout }: { workout: PlannedWorkout }) {
  const weight = useWeight();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const refresh = useRefreshPlan();
  const [copied, setCopied] = useState(false);
  const detail = useQuery({ queryKey: ["plan", "workout", workout.id], queryFn: () => planApi.workout(workout.id) }).data;
  const active = useQuery({ queryKey: ["strength-session"], queryFn: strengthApi.active }).data?.session;
  const start = useMutation({
    mutationFn: () => strengthApi.start({ plannedWorkoutId: workout.id }),
    onSuccess: ({ session }) => {
      queryClient.setQueryData(["strength-session"], { session });
      void navigate({ to: "/train/$sessionId", params: { sessionId: session.id } });
    },
  });
  const skip = useMutation({ mutationFn: () => strengthApi.skipDay(workout.id, workout.version), onSuccess: refresh });
  const strength = detail?.strength ?? [];
  const labels = supersetLabels(strength);
  const prompt = `Please change today's strength workout "${workout.name}" in Supabody: `;
  const open = workout.status === "planned";
  return (
    <div className="flex flex-col gap-2" aria-label={workout.name}>
      <div>
        <Link to="/plan/workouts/$id" params={{ id: workout.id }} className="font-display text-lg font-semibold">
          {workout.name}
        </Link>
        <p className="hint small m-0">
          {[workout.exerciseCount !== undefined ? `${workout.exerciseCount} exercises` : null, workout.setCount !== undefined ? `${workout.setCount} sets` : null, SOURCE[workout.source], workout.status !== "planned" ? workout.status : null].filter(Boolean).join(" · ")}
        </p>
      </div>
      {strength.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
          {strength.slice(0, 3).map((exercise, index) => (
            <li key={index} className="m-0">
              {labels[index] && <span className="font-mono text-xs text-muted-foreground">{labels[index]} </span>}
              {exercise.name} <span className="hint small">{setsLine(exercise, weight)}</span>
            </li>
          ))}
          {strength.length > 3 && <li className="hint small m-0">and {strength.length - 3} more</li>}
        </ul>
      )}
      {detail?.description && (
        <details>
          <summary className="cursor-pointer text-sm">Form cue</summary>
          <p className="small m-0 mt-1">{detail.description}</p>
        </details>
      )}
      <div className="flex flex-wrap gap-2">
        {open && !active && (
          <Button onClick={() => start.mutate()} disabled={start.isPending}>
            <Play /> Start
          </Button>
        )}
        <Button asChild variant="outline">
          <Link to="/plan/workouts/$id" params={{ id: workout.id }}>
            <Eye /> Preview
          </Link>
        </Button>
        {open && (
          <Button variant="ghost" onClick={() => skip.mutate()} disabled={skip.isPending}>
            <X /> Skip today
          </Button>
        )}
      </div>
      {(start.error ?? skip.error) ? <p role="alert">{problem(start.error ?? skip.error)}</p> : null}
      <p className="hint small m-0">
        Want something different?{" "}
        <button
          type="button"
          className="link inline-flex items-center gap-1"
          onClick={() => {
            void navigator.clipboard?.writeText(prompt).then(() => setCopied(true));
          }}
        >
          <Copy aria-hidden className="size-3" /> {copied ? "Copied: paste it to your assistant" : "Change it with your assistant"}
        </button>
      </p>
    </div>
  );
}

const DAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const mondayOf = (date: string) => addDays(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7));

/** Monday to Sunday: what is planned, done or skipped each day; an empty day offers to plan a strength workout. */
export function WeekStrip({ today }: { today: string }) {
  const monday = mondayOf(today);
  const sunday = addDays(monday, 6);
  const calendar = useQuery({ queryKey: ["calendar", monday, sunday], queryFn: () => planApi.calendar(monday, sunday) }).data;
  const drag = useDayDrag((date) => date >= today);
  if (!calendar) return null;
  const days = Array.from({ length: 7 }, (_, i) => addDays(monday, i));
  const count = (status: PlannedWorkout["status"]) => calendar.planned.filter((workout) => workout.status === status).length;
  const summary = [count("completed") ? `${count("completed")} done` : null, count("skipped") ? `${count("skipped")} skipped` : null, count("planned") ? `${count("planned")} planned` : null].filter(Boolean).join(" · ");
  return (
    <div aria-label="This week's workouts" role="group">
      {/* Not a list: the day boxes would count as items of the "Today's plan" list. */}
      <div className="grid grid-cols-7 gap-1">
        {days.map((date, index) => {
          const planned = calendar.planned.filter((workout) => workout.date === date);
          const first = planned[0];
          const tone = !first ? "border-dashed" : first.status === "completed" ? "bg-primary/25 border-primary" : first.status === "skipped" ? "opacity-60 line-through" : first.status === "missed" ? "border-destructive" : "bg-accent";
          const label = `${DAY_NAMES[index]} ${date.slice(8)}: ${first ? planned.map((workout) => `${workout.name} (${workout.status})`).join(", ") : "nothing planned"}`;
          const content = (
            <>
              <span className="text-[0.7rem] text-muted-foreground">{DAY_NAMES[index]}</span>
              <span className={cn("font-medium", date === today && "underline")}>{Number(date.slice(8))}</span>
              {first && isStrength(first) ? <Dumbbell aria-hidden className="size-3" /> : <span className="h-3" />}
            </>
          );
          const movable = first && isStrength(first) && first.status === "planned" && date >= today;
          const cls = cn(
            "m-0 flex flex-col items-center gap-0.5 rounded-md border px-0.5 py-1 text-center text-sm no-underline text-foreground",
            tone,
            movable && "cursor-grab",
            drag.dragging?.id === first?.id && "opacity-40",
            drag.over === date && drag.dragging?.date !== date && "ring-2 ring-[var(--accent)]",
          );
          return (
            <div key={date} {...(date >= today ? drag.target(date) : {})}>
              {first ? (
                <Link to="/plan/workouts/$id" params={{ id: first.id }} className={cls} aria-label={movable ? `${label}. Drag to another day to move it` : label} {...(movable ? drag.handle({ id: first.id, version: first.version, date, name: first.name }) : {})}>
                  {content}
                </Link>
              ) : date >= today ? (
                <Link to="/plan/new" search={{ date }} className={cls} aria-label={`${label}. Plan a strength workout`}>
                  {content}
                </Link>
              ) : (
                <span className={cls} aria-label={label}>
                  {content}
                </span>
              )}
            </div>
          );
        })}
      </div>
      {summary && <p className="hint small m-0 mt-1">This week: {summary}</p>}
      {drag.status && (
        <p className="hint small m-0 mt-1" role={drag.error ? "alert" : "status"}>
          {drag.status}
        </p>
      )}
      {drag.ghost}
    </div>
  );
}

/**
 * Today's line about strength programs: the one the user follows, or the ready-made ones to
 * choose from. Links only, not a list: list items here would count as items of "Today's plan".
 */
export function ProgramsLine() {
  const data = useQuery({ queryKey: ["programs"], queryFn: strengthApi.programs }).data;
  if (!data) return null;
  if (data.current)
    return (
      <p className="hint small m-0" aria-label="Your program">
        Program: <Link to="/train/programs">{data.current.name}</Link>, week {data.current.week} of {data.current.weeks}
        {data.current.next ? <> · next {data.current.next.name}</> : null}.
      </p>
    );
  return (
    <p className="hint small m-0" aria-label="Strength programs">
      Follow a strength program:{" "}
      {data.programs.map((program, index) => (
        <span key={program.id}>
          {index > 0 && " · "}
          <Link to="/train/programs/$id" params={{ id: program.id }}>
            {program.name}
          </Link>
        </span>
      ))}
      .
    </p>
  );
}
