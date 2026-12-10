import { loadLabel, DEFAULT_REST_S, type PrescribedExercise, type PrescribedSet, type StrengthPrescription, strengthPrescriptionSchema } from "@supabody/shared";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { ArrowDown, ArrowUp, Link2, Plus, Repeat, Star, Trash2, X } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { ApiError } from "../../api.js";
import { dateLabel } from "../../format.js";
import { planApi } from "../../plan-api.js";
import { type ExerciseHit, type Favourite, strengthApi } from "../../strength-api.js";
import { LoadError, Loading } from "../parts.js";
import { CurrentProgramCard } from "./ProgramPages.js";
import { ExerciseList, problem, useRefreshPlan } from "./StrengthDay.js";
import { ExercisePicker, SupersetBadge, type Weight, fieldsOf, muscleGroupName, supersetLabels, useWeight } from "./strength-parts.js";

/** A number field that may be empty. */
function NumberField({ label, value, onChange, decimals, className }: { label: string; value: number | undefined; onChange: (value: number | undefined) => void; decimals?: boolean; className?: string }) {
  const [text, setText] = useState(value === undefined ? "" : String(value));
  return (
    <label className={`flex min-w-0 flex-1 flex-col gap-0.5 ${className ?? ""}`} data-slot="plan-field">
      <span className="text-[0.7rem] text-muted-foreground">{label}</span>
      <Input
        inputMode={decimals ? "decimal" : "numeric"}
        value={text}
        className="h-9 px-2 text-center"
        onChange={(event) => {
          const next = event.target.value.replace(/[^\d.,]/g, "");
          setText(next);
          const parsed = next === "" ? undefined : Number(next.replace(",", "."));
          if (parsed === undefined || Number.isFinite(parsed)) onChange(parsed === undefined ? undefined : decimals ? parsed : Math.round(parsed));
        }}
      />
    </label>
  );
}

const without = <T extends object, K extends keyof T>(object: T, key: K, value: T[K] | undefined): T => {
  const copy = { ...object };
  if (value === undefined) delete copy[key];
  else copy[key] = value;
  return copy;
};

function SetEditor({ exercise, set, index, weight, onChange, onRemove }: { exercise: PrescribedExercise; set: PrescribedSet; index: number; weight: Weight; onChange: (set: PrescribedSet) => void; onRemove: () => void }) {
  const fields = fieldsOf(exercise.trackingType ?? "weight_reps");
  const label = `${exercise.name}, set ${index + 1}`;
  return (
    <li className="m-0 flex items-end gap-2" aria-label={label}>
      <span className="w-6 shrink-0 pb-2 text-center font-mono text-sm text-muted-foreground">{set.setType === "warm_up" ? "W" : index + 1}</span>
      {fields.includes("reps") && <NumberField label="reps" value={set.reps} onChange={(reps) => onChange(without(set, "reps", reps))} />}
      {fields.includes("weight") && (
        <NumberField
          label={set.load ? `${weight.unit} · ${loadLabel(set.load)}` : weight.unit}
          decimals
          value={set.weightKg === undefined ? undefined : weight.fromKg(set.weightKg)}
          // A weight typed by hand replaces the percent of max it came from.
          onChange={(value) => onChange(without(without(set, "load", undefined), "weightKg", value === undefined ? undefined : weight.toKg(value)))}
        />
      )}
      {fields.includes("duration") && <NumberField label="sec" value={set.durationS} onChange={(durationS) => onChange(without(set, "durationS", durationS))} />}
      {fields.includes("distance") && <NumberField label="m" value={set.distanceM} onChange={(distanceM) => onChange(without(set, "distanceM", distanceM))} />}
      <label className="flex shrink-0 flex-col items-center gap-1 pb-2 text-[0.7rem] text-muted-foreground">
        warm-up
        <Checkbox checked={set.setType === "warm_up"} onCheckedChange={(checked) => onChange({ ...set, setType: checked === true ? "warm_up" : "normal" })} aria-label={`${label} is a warm-up`} />
      </label>
      <Button type="button" size="icon-sm" variant="ghost" aria-label={`Remove ${label}`} onClick={onRemove} className="mb-0.5">
        <X />
      </Button>
    </li>
  );
}

/** A set as the user's own exercise needs it: something to count, never empty. */
const blankSet = (exercise: Pick<PrescribedExercise, "trackingType">, previous?: PrescribedSet): PrescribedSet => {
  if (previous) return { ...previous, setType: "normal" };
  const fields = fieldsOf(exercise.trackingType ?? "weight_reps");
  return fields.includes("reps") ? { setType: "normal", reps: 10 } : fields.includes("duration") ? { setType: "normal", durationS: 30 } : { setType: "normal", distanceM: 20 };
};

function fromHit(hit: ExerciseHit): PrescribedExercise {
  const exercise: PrescribedExercise = { name: hit.name, sets: [], ...(hit.exerciseId ? { exerciseId: hit.exerciseId } : {}) } as PrescribedExercise;
  if (hit.trackingType) exercise.trackingType = hit.trackingType as PrescribedExercise["trackingType"];
  if (hit.muscleGroup) exercise.muscleGroup = hit.muscleGroup as PrescribedExercise["muscleGroup"];
  if (hit.equipment) exercise.equipment = hit.equipment as PrescribedExercise["equipment"];
  return exercise;
}

/** Superset letters after a change: adjacent runs of two or more keep a letter (A, B, … in order); a lone one loses it. */
function tidy(exercises: StrengthPrescription): StrengthPrescription {
  let letter = 0;
  const out: StrengthPrescription = [];
  for (let i = 0; i < exercises.length; ) {
    const group = exercises[i]!.supersetGroup?.toUpperCase();
    let j = i + 1;
    while (group && j < exercises.length && exercises[j]!.supersetGroup?.toUpperCase() === group) j++;
    const run = exercises.slice(i, j);
    const next = run.length >= 2 && group ? String.fromCharCode(65 + (letter++ % 26)) : undefined;
    for (const exercise of run) out.push(without(exercise, "supersetGroup", next));
    i = j;
  }
  return out;
}

/** The editor itself: exercises with their sets, rest, cue and supersets. */
function Editor({ initial, initialName, initialNote, saving, error, onSave, saveLabel }: { initial: StrengthPrescription; initialName: string; initialNote: string; saving: boolean; error: unknown; onSave: (input: { name: string; description: string | null; strength: StrengthPrescription }) => void; saveLabel: string }) {
  const weight = useWeight();
  const [name, setName] = useState(initialName);
  const [note, setNote] = useState(initialNote);
  const [exercises, setExercises] = useState<StrengthPrescription>(initial);
  const [picker, setPicker] = useState<{ mode: "add" } | { mode: "swap"; index: number } | null>(null);
  const labels = supersetLabels(exercises);
  const set = (index: number, exercise: PrescribedExercise) => setExercises(exercises.map((other, i) => (i === index ? exercise : other)));
  const move = (index: number, to: number) => {
    const list = [...exercises];
    [list[index], list[to]] = [list[to]!, list[index]!];
    setExercises(tidy(list));
  };
  const checked = strengthPrescriptionSchema.safeParse(exercises);
  const issue = exercises.length === 0 ? "Add at least one exercise." : checked.success ? null : "Every set needs repetitions, seconds or metres.";
  const pick = (hit: ExerciseHit) => {
    if (picker?.mode === "swap") {
      const old = exercises[picker.index]!;
      const swapped = fromHit(hit);
      set(picker.index, { ...without(without(without(without(old, "exerciseId", undefined), "trackingType", undefined), "muscleGroup", undefined), "equipment", undefined), ...swapped, sets: old.sets, ...(old.note ? { note: old.note } : {}) });
      return;
    }
    const added = fromHit(hit);
    setExercises([...exercises, { ...added, sets: [1, 2, 3].map(() => blankSet(added)) }]);
  };

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (checked.success && name.trim()) onSave({ name: name.trim(), description: note.trim() || null, strength: checked.data });
      }}
    >
      <div className="flex flex-col gap-2">
        <Label htmlFor="workout-name">Name</Label>
        <Input id="workout-name" value={name} maxLength={120} onChange={(event) => setName(event.target.value)} required />
      </div>
      <div className="flex flex-col gap-2">
        <Label htmlFor="workout-note">Note</Label>
        <Textarea id="workout-note" value={note} maxLength={2000} onChange={(event) => setNote(event.target.value)} placeholder="What this workout is for" />
      </div>
      <ol className="m-0 flex list-none flex-col gap-3 p-0" aria-label="Exercises">
        {exercises.map((exercise, index) => (
          <li key={index} className="m-0 flex flex-col gap-2 rounded-lg border bg-card p-3" aria-label={exercise.name}>
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <SupersetBadge label={labels[index] ?? null} />
                  <strong className="break-words">{exercise.name}</strong>
                </div>
                <div className="hint small">{muscleGroupName(exercise.muscleGroup) ?? "Your own exercise"}</div>
              </div>
              <Button type="button" size="icon-sm" variant="ghost" aria-label={`Move ${exercise.name} up`} disabled={index === 0} onClick={() => move(index, index - 1)}>
                <ArrowUp />
              </Button>
              <Button type="button" size="icon-sm" variant="ghost" aria-label={`Move ${exercise.name} down`} disabled={index === exercises.length - 1} onClick={() => move(index, index + 1)}>
                <ArrowDown />
              </Button>
              <Button type="button" size="icon-sm" variant="ghost" aria-label={`Remove ${exercise.name}`} onClick={() => setExercises(tidy(exercises.filter((_, i) => i !== index)))}>
                <Trash2 />
              </Button>
            </div>
            <ol className="m-0 flex list-none flex-col gap-1 p-0">
              {exercise.sets.map((one, setIndex) => (
                <SetEditor
                  key={setIndex}
                  exercise={exercise}
                  set={one}
                  index={setIndex}
                  weight={weight}
                  onChange={(next) => set(index, { ...exercise, sets: exercise.sets.map((other, i) => (i === setIndex ? next : other)) })}
                  onRemove={() => set(index, { ...exercise, sets: exercise.sets.filter((_, i) => i !== setIndex) })}
                />
              ))}
            </ol>
            <div className="flex flex-wrap items-end gap-2">
              <Button type="button" size="sm" variant="outline" disabled={exercise.sets.length >= 20} onClick={() => set(index, { ...exercise, sets: [...exercise.sets, blankSet(exercise, exercise.sets.at(-1))] })}>
                <Plus /> Add set
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setPicker({ mode: "swap", index })}>
                <Repeat /> Swap
              </Button>
              {exercise.supersetGroup ? (
                <Button type="button" size="sm" variant="ghost" onClick={() => setExercises(tidy(exercises.map((other, i) => (i === index ? without(other, "supersetGroup", undefined) : other))))}>
                  <Link2 /> End superset
                </Button>
              ) : (
                index < exercises.length - 1 && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      const group = exercises[index + 1]!.supersetGroup ?? "Z";
                      setExercises(tidy(exercises.map((other, i) => (i === index || i === index + 1 ? { ...other, supersetGroup: group } : other))));
                    }}
                  >
                    <Link2 /> Superset with next
                  </Button>
                )
              )}
            </div>
            <div className="flex flex-wrap items-end gap-3">
              <NumberField className="max-w-24" label="rest, sec" value={exercise.restSeconds ?? DEFAULT_REST_S} onChange={(rest) => set(index, without(exercise, "restSeconds", rest))} />
              <label className="flex items-center gap-2 pb-2 text-sm">
                <Checkbox checked={exercise.perSide ?? false} onCheckedChange={(on) => set(index, without(exercise, "perSide", on === true ? true : undefined))} />
                Each side
              </label>
            </div>
            <label className="flex flex-col gap-1">
              <span className="text-[0.7rem] text-muted-foreground">Cue</span>
              <Input value={exercise.note ?? ""} maxLength={300} onChange={(event) => set(index, without(exercise, "note", event.target.value || undefined))} placeholder="e.g. Snap the hips" />
            </label>
          </li>
        ))}
      </ol>
      <Button type="button" variant="outline" onClick={() => setPicker({ mode: "add" })} disabled={exercises.length >= 30}>
        <Plus /> Add exercise
      </Button>
      {issue && <p className="hint small m-0">{issue}</p>}
      {error ? <p role="alert">{problem(error)}</p> : null}
      <div className="flex gap-2">
        <Button type="submit" size="lg" disabled={saving || Boolean(issue) || !name.trim()}>
          {saveLabel}
        </Button>
      </div>
      <ExercisePicker open={picker !== null} onOpenChange={(open) => !open && setPicker(null)} onPick={pick} title={picker?.mode === "swap" ? "Swap exercise" : "Add exercise"} />
    </form>
  );
}

/** /plan/workouts/$id/edit: change a planned strength day. It becomes the user's own. */
export function PlanEditorPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const navigate = useNavigate();
  const refresh = useRefreshPlan();
  const query = useQuery({ queryKey: ["plan", "workout", id], queryFn: () => planApi.workout(id) });
  const save = useMutation({
    mutationFn: (input: { name: string; description: string | null; strength: StrengthPrescription }) => strengthApi.editDay(id, { expectedVersion: query.data!.version, ...input }),
    onSuccess: async () => {
      await refresh();
      void navigate({ to: "/plan/workouts/$id", params: { id } });
    },
  });
  if (query.isPending) return <Loading />;
  if (query.isError) return query.error instanceof ApiError && query.error.status === 404 ? <p>This workout is not there any more. <Link to="/plan">Back to the plan</Link></p> : <LoadError what="this workout" />;
  const workout = query.data;
  if (workout.subSport !== "strength_training") {
    return (
      <>
        <h1>{workout.name}</h1>
        <p>Only strength workouts can be changed here. Ask your assistant to change this one.</p>
      </>
    );
  }
  return (
    <>
      <p className="crumb">
        <Link to="/plan/workouts/$id" params={{ id }}>
          {workout.name}
        </Link>
      </p>
      <h1>Edit workout</h1>
      <p className="hint">
        {dateLabel(workout.date)}. Once you change it, your assistant leaves it as you set it, unless you ask it to change it.
      </p>
      <Editor initial={workout.strength ?? []} initialName={workout.name} initialNote={workout.description ?? ""} saving={save.isPending} error={save.error} onSave={(input) => save.mutate(input)} saveLabel="Save changes" />
    </>
  );
}

/** /plan/new?date=…: a strength workout on a day of the user's choosing, from a saved workout or built here. */
export function NewStrengthDayPage() {
  const search = useSearch({ strict: false }) as { date?: string };
  const navigate = useNavigate();
  const refresh = useRefreshPlan();
  const today = new Date().toISOString().slice(0, 10);
  const [date, setDate] = useState(search.date && /^\d{4}-\d{2}-\d{2}$/.test(search.date) ? search.date : today);
  const [building, setBuilding] = useState(false);
  const favourites = useQuery({ queryKey: ["favourites"], queryFn: strengthApi.favourites });
  const add = useMutation({
    mutationFn: (input: { name?: string; description?: string; strength?: StrengthPrescription; templateId?: string }) => strengthApi.addDay({ date, ...input }),
    onSuccess: async ({ id }) => {
      await refresh();
      void navigate({ to: "/plan/workouts/$id", params: { id } });
    },
  });
  return (
    <>
      <p className="crumb">
        <Link to="/plan">Plan</Link>
      </p>
      <h1>Plan a strength workout</h1>
      <div className="flex max-w-56 flex-col gap-2">
        <Label htmlFor="new-date">Date</Label>
        <Input id="new-date" type="date" value={date} onChange={(event) => setDate(event.target.value)} />
      </div>
      {!building && (
        <section className="card" aria-label="Saved workouts">
          <h2>From a saved workout</h2>
          {favourites.isPending ? (
            <p className="hint">Loading…</p>
          ) : favourites.data?.favourites.length ? (
            <ul className="m-0 flex list-none flex-col gap-2 p-0">
              {favourites.data.favourites.map((favourite: Favourite) => (
                <li key={favourite.id} className="m-0 flex flex-wrap items-center gap-2">
                  <Star aria-hidden className="size-4 text-muted-foreground" />
                  <span className="min-w-0 flex-1">
                    <strong>{favourite.name}</strong> <span className="hint small">{favourite.exerciseCount} exercises · {favourite.setCount} sets</span>
                  </span>
                  <Button size="sm" onClick={() => add.mutate({ templateId: favourite.id })} disabled={add.isPending}>
                    Plan on {dateLabel(date, "short")}
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="hint">No saved workouts yet. Save one with “Save for later” on a planned workout.</p>
          )}
          <p>
            <Button variant="outline" onClick={() => setBuilding(true)}>
              <Plus /> Build one here
            </Button>
          </p>
          {add.isError && <p role="alert">{problem(add.error)}</p>}
        </section>
      )}
      {building && <Editor initial={[]} initialName="Strength workout" initialNote="" saving={add.isPending} error={add.error} onSave={(input) => add.mutate({ name: input.name, ...(input.description ? { description: input.description } : {}), strength: input.strength })} saveLabel={`Plan on ${dateLabel(date, "short")}`} />}
    </>
  );
}

/** /train: start a workout without a plan, from a saved one or empty, and manage saved workouts. */
export function TrainHomePage() {
  const navigate = useNavigate();
  const active = useQuery({ queryKey: ["strength-session"], queryFn: strengthApi.active });
  const programs = useQuery({ queryKey: ["programs"], queryFn: strengthApi.programs });
  const favourites = useQuery({ queryKey: ["favourites"], queryFn: strengthApi.favourites });
  const start = useMutation({
    mutationFn: (from: { templateId?: string; name?: string }) => strengthApi.start(from),
    onSuccess: ({ session }) => void navigate({ to: "/train/$sessionId", params: { sessionId: session.id } }),
  });
  const remove = useMutation({ mutationFn: (id: string) => strengthApi.removeFavourite(id), onSuccess: () => favourites.refetch() });
  const session = active.data?.session;
  return (
    <>
      <h1>Strength</h1>
      {session ? (
        <section className="card" aria-label="Workout in progress">
          <h2>{session.name}</h2>
          <p className="hint">In progress since {new Date(session.startedAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}.</p>
          <Button asChild size="lg">
            <Link to="/train/$sessionId" params={{ sessionId: session.id }}>
              Back to the workout
            </Link>
          </Button>
        </section>
      ) : (
        <p>
          <Button size="lg" onClick={() => start.mutate({ name: "Strength workout" })} disabled={start.isPending}>
            Start an empty workout
          </Button>
        </p>
      )}
      {start.isError && <p role="alert">{problem(start.error)}</p>}
      {programs.data?.current ? (
        <CurrentProgramCard current={programs.data.current} />
      ) : (
        <section className="card" aria-label="Programs">
          <h2>Follow a program</h2>
          <p className="hint">Ready-made plans for three or four days a week, with weights from your maxes.</p>
          <Button asChild variant="outline">
            <Link to="/train/programs">See programs</Link>
          </Button>
        </section>
      )}
      <nav aria-label="More" className="flex flex-wrap gap-x-4 gap-y-1">
        <Link to="/train/programs">Programs</Link>
        <Link to="/train/maxes">Maxes</Link>
        <Link to="/progress" hash="muscles">
          Muscles worked
        </Link>
      </nav>
      <section className="card" aria-label="Saved workouts">
        <h2>Saved workouts</h2>
        {favourites.data?.favourites.length ? (
          <ul className="m-0 flex list-none flex-col gap-4 p-0">
            {favourites.data.favourites.map((favourite) => (
              <li key={favourite.id} className="m-0 flex flex-col gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <strong className="min-w-0 flex-1">{favourite.name}</strong>
                  <Button size="sm" onClick={() => start.mutate({ templateId: favourite.id })} disabled={start.isPending || Boolean(session)}>
                    Start
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => remove.mutate(favourite.id)} disabled={remove.isPending} aria-label={`Remove ${favourite.name} from saved workouts`}>
                    <Trash2 />
                  </Button>
                </div>
                <ExerciseList exercises={favourite.strength} />
              </li>
            ))}
          </ul>
        ) : (
          <p className="hint">Nothing saved yet. “Save for later” on a planned workout keeps it here; your assistant can save workouts too.</p>
        )}
      </section>
      <p className="hint small">
        Exercise descriptions and pictures come from open sources. <Link to="/credits">Credits</Link>
      </p>
    </>
  );
}
