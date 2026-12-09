import type { StrengthPrescription } from "@supabody/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { CalendarClock, Pencil, Play, Star, Undo2, X } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiError } from "../../api.js";
import { dateLabel, hoursMinutes } from "../../format.js";
import type { PlannedWorkoutDetail } from "../../plan-api.js";
import { strengthApi } from "../../strength-api.js";
import { ExerciseInfo, SupersetBadge, muscleGroupName, setsLine, supersetLabels, useWeight } from "./strength-parts.js";

export const SOURCE: Record<PlannedWorkoutDetail["source"], string> = { assistant: "from your assistant", program: "from your program", web: "set up by you" };

/** What went wrong, in a sentence for the user. */
export const problem = (error: unknown) => (error instanceof ApiError && error.detail ? error.detail : "That did not work. Check the connection and try again.");

/** Refreshes everything that shows planned workouts. */
export function useRefreshPlan() {
  const queryClient = useQueryClient();
  return () => Promise.all([queryClient.invalidateQueries({ queryKey: ["plan"] }), queryClient.invalidateQueries({ queryKey: ["calendar"] })]);
}

/** The exercises of a strength workout, as a list to read before starting. */
export function ExerciseList({ exercises }: { exercises: StrengthPrescription }) {
  const weight = useWeight();
  const labels = supersetLabels(exercises);
  return (
    <ol className="m-0 flex list-none flex-col gap-2 p-0" aria-label="Exercises">
      {exercises.map((exercise, index) => (
        <li key={index} className="m-0 flex items-start gap-2 rounded-md border bg-card p-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <SupersetBadge label={labels[index] ?? null} />
              <strong className="break-words">{exercise.name}</strong>
            </div>
            <div className="hint small">{[setsLine(exercise, weight), muscleGroupName(exercise.muscleGroup)].filter(Boolean).join(" · ")}</div>
            {exercise.note && <div className="small mt-1">{exercise.note}</div>}
          </div>
          <ExerciseInfo exerciseId={exercise.exerciseId} name={exercise.name} />
        </li>
      ))}
    </ol>
  );
}

/** Moving a day: pick the new date. */
function MoveDialog({ workout, open, onOpenChange }: { workout: PlannedWorkoutDetail; open: boolean; onOpenChange: (open: boolean) => void }) {
  const [date, setDate] = useState(workout.date);
  const refresh = useRefreshPlan();
  const move = useMutation({ mutationFn: () => strengthApi.moveDay(workout.id, workout.version, date), onSuccess: async () => (await refresh(), onOpenChange(false)) });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Move {workout.name}</DialogTitle>
          <DialogDescription>Now on {dateLabel(workout.date)}.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2">
          <Label htmlFor="move-date">New date</Label>
          <Input id="move-date" type="date" value={date} onChange={(event) => setDate(event.target.value)} />
        </div>
        {move.isError && <p role="alert">{problem(move.error)}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={() => move.mutate()} disabled={move.isPending || !date || date === workout.date}>
            Move
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * A planned strength workout: what it holds, and what the user can do with it here: start it,
 * change it, skip it, move it or keep it for later.
 */
export function StrengthDay({ workout }: { workout: PlannedWorkoutDetail & { strength: StrengthPrescription } }) {
  const navigate = useNavigate();
  const refresh = useRefreshPlan();
  const queryClient = useQueryClient();
  const [moving, setMoving] = useState(false);
  const active = useQuery({ queryKey: ["strength-session"], queryFn: strengthApi.active }).data?.session;
  const start = useMutation({
    mutationFn: () => strengthApi.start({ plannedWorkoutId: workout.id }),
    onSuccess: ({ session }) => {
      queryClient.setQueryData(["strength-session"], { session });
      void navigate({ to: "/train/$sessionId", params: { sessionId: session.id } });
    },
  });
  const skip = useMutation({ mutationFn: (unskip: boolean) => strengthApi.skipDay(workout.id, workout.version, unskip), onSuccess: refresh });
  const save = useMutation({
    mutationFn: () => strengthApi.saveFavourite({ name: workout.name, description: workout.description, strength: workout.strength }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["favourites"] }),
  });
  const error = start.error ?? skip.error ?? save.error;
  const open = workout.status === "planned" || workout.status === "missed";
  const runningThis = active?.plannedWorkoutId === workout.id;

  return (
    <section className="flex flex-col gap-3" aria-label="Strength workout">
      <p className="hint m-0">
        {[workout.exerciseCount !== undefined ? `${workout.exerciseCount} exercises` : null, workout.setCount !== undefined ? `${workout.setCount} sets` : null, workout.planned.durationS ? `about ${hoursMinutes(workout.planned.durationS)}` : null, SOURCE[workout.source]]
          .filter(Boolean)
          .join(" · ")}
      </p>
      <div className="flex flex-wrap gap-2">
        {runningThis ? (
          <Button asChild size="lg">
            <Link to="/train/$sessionId" params={{ sessionId: active.id }}>
              <Play /> Back to the workout
            </Link>
          </Button>
        ) : (
          open && (
            <Button size="lg" onClick={() => start.mutate()} disabled={start.isPending || Boolean(active)}>
              <Play /> Start workout
            </Button>
          )
        )}
        {workout.status !== "completed" && (
          <Button asChild variant="outline">
            <Link to="/plan/workouts/$id/edit" params={{ id: workout.id }}>
              <Pencil /> Edit
            </Link>
          </Button>
        )}
        {open && (
          <Button variant="outline" onClick={() => skip.mutate(false)} disabled={skip.isPending}>
            <X /> Skip
          </Button>
        )}
        {workout.status === "skipped" && (
          <Button variant="outline" onClick={() => skip.mutate(true)} disabled={skip.isPending}>
            <Undo2 /> Don’t skip
          </Button>
        )}
        {workout.status !== "completed" && (
          <Button variant="outline" onClick={() => setMoving(true)}>
            <CalendarClock /> Move
          </Button>
        )}
        <Button variant="ghost" onClick={() => save.mutate()} disabled={save.isPending || save.isSuccess}>
          <Star /> {save.isSuccess ? "Saved for later" : "Save for later"}
        </Button>
      </div>
      {active && !runningThis && open && (
        <p className="hint small m-0">
          Another workout is in progress: <Link to="/train/$sessionId" params={{ sessionId: active.id }}>{active.name}</Link>. Finish or discard it to start this one.
        </p>
      )}
      {error && <p role="alert">{problem(error)}</p>}
      {workout.userModified && workout.source !== "web" && <p className="hint small m-0">You changed this workout here, so your assistant leaves it as it is unless you ask it to change it.</p>}
      <ExerciseList exercises={workout.strength} />
      <MoveDialog key={`${workout.id}-${workout.version}`} workout={workout} open={moving} onOpenChange={setMoving} />
    </section>
  );
}
