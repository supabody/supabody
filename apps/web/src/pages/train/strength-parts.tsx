import { KG_PER_LB, loadLabel, type PrescribedExercise, type PrescribedSet, type TrackingType } from "@supabody/shared";
import { useQuery } from "@tanstack/react-query";
import { Info, Search } from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { dateLabel } from "../../format.js";
import { useWeightUnits } from "../../hooks.js";
import { type ExerciseCredit, type ExerciseHit, strengthApi } from "../../strength-api.js";
import { ExerciseProgressChart } from "./progress-parts.js";

/** Weights as the user reads and types them: kilograms or pounds, stored as kilograms. */
export function useWeight() {
  const unit = useWeightUnits() === "imperial" ? ("lb" as const) : ("kg" as const);
  const fromKg = (kg: number) => (unit === "lb" ? kg / KG_PER_LB : kg);
  // Typed pounds are kept to the gram, so 45 lb reads back as 45 lb.
  const toKg = (value: number) => (unit === "lb" ? Math.round(value * KG_PER_LB * 1000) / 1000 : value);
  const round = (value: number) => Math.round(value * 10) / 10;
  const show = (kg: number | null | undefined) => (kg === null || kg === undefined ? null : `${round(fromKg(kg)).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${unit}`);
  return { unit, fromKg: (kg: number) => round(fromKg(kg)), toKg, show };
}
export type Weight = ReturnType<typeof useWeight>;

export const seconds = (s: number) => (s >= 60 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")} min` : `${s} s`);
export const metres = (m: number) => (m >= 1000 ? `${(m / 1000).toLocaleString(undefined, { maximumFractionDigits: 2 })} km` : `${m} m`);

/** One planned set in words: "10 × 16 kg", "8–10 reps", "40 s", "AMRAP · RIR 2". */
export function setText(set: PrescribedSet, weight: Weight): string {
  const reps = set.amrap ? "AMRAP" : set.reps !== undefined ? (set.repsMax ? `${set.reps}–${set.repsMax}` : String(set.reps)) : null;
  const load = weight.show(set.weightKg);
  const main = reps && load ? `${reps} × ${load}` : reps ? `${reps} reps` : null;
  const parts = [
    main ?? load,
    set.durationS !== undefined ? seconds(set.durationS) : null,
    set.distanceM !== undefined ? metres(set.distanceM) : null,
    set.target ? `${set.target.scale.toUpperCase()} ${set.target.value}${set.target.max ? `–${set.target.max}` : ""}` : null,
    set.load ? loadLabel(set.load) : null,
  ].filter(Boolean);
  return `${set.setType === "warm_up" ? "Warm-up: " : ""}${parts.join(" · ")}`;
}

/** An exercise's sets in one line: "3 × 10 · 16 kg" when they are all alike, else each set. */
export function setsLine(exercise: PrescribedExercise, weight: Weight): string {
  const work = exercise.sets.filter((set) => set.setType !== "warm_up");
  const warm = exercise.sets.length - work.length;
  const texts = work.map((set) => setText(set, weight));
  const same = texts.length > 0 && texts.every((text) => text === texts[0]);
  const first = work[0];
  let line: string;
  if (same && first) {
    const reps = first.amrap ? "AMRAP" : first.reps !== undefined ? (first.repsMax ? `${first.reps}–${first.repsMax}` : String(first.reps)) : null;
    const rest = [reps === null ? null : `${work.length} × ${reps}`, weight.show(first.weightKg), first.load ? loadLabel(first.load) : null, first.durationS !== undefined ? `${work.length} × ${seconds(first.durationS)}` : null, first.distanceM !== undefined ? `${work.length} × ${metres(first.distanceM)}` : null]
      .filter(Boolean)
      .join(" · ");
    line = rest || `${work.length} sets`;
  } else line = texts.join(", ");
  return [warm ? `${warm} warm-up` : null, line, exercise.perSide ? "each side" : null].filter(Boolean).join(" · ");
}

/** Labels like A1, A2 for supersets, by position; null for exercises done on their own. */
export function supersetLabels(exercises: ReadonlyArray<{ supersetGroup?: string | null | undefined }>): Array<string | null> {
  const counts = new Map<string, number>();
  return exercises.map((exercise) => {
    const group = exercise.supersetGroup?.toUpperCase();
    if (!group) return null;
    const n = (counts.get(group) ?? 0) + 1;
    counts.set(group, n);
    return `${group}${n}`;
  });
}

const MUSCLE_GROUP: Record<string, string> = { chest: "Chest", back: "Back", shoulders: "Shoulders", arms: "Arms", legs: "Legs", core: "Core", full_body: "Full body" };
export const muscleGroupName = (group: string | null | undefined) => (group ? (MUSCLE_GROUP[group] ?? group) : null);
const words = (value: string) => value.replace(/_/g, " ");

/** What is entered for each set of an exercise. */
export function fieldsOf(tracking: TrackingType): Array<"weight" | "reps" | "duration" | "distance"> {
  switch (tracking) {
    case "weight_reps":
      return ["weight", "reps"];
    case "bodyweight_reps":
      return ["reps", "weight"];
    case "duration":
      return ["duration"];
    case "weight_duration":
      return ["weight", "duration"];
    case "distance":
      return ["distance"];
    case "weight_distance":
      return ["weight", "distance"];
    case "distance_duration":
      return ["distance", "duration"];
  }
}

/** "Title by author, CC BY-SA 4.0, via wger.de": the credit under a picture or text from the library. */
export function CreditLine({ credit, what }: { credit: ExerciseCredit; what?: string }) {
  const authors = credit.authors.length ? credit.authors.slice(0, 3).join(", ") + (credit.authors.length > 3 ? " and others" : "") : null;
  const via = credit.sourceUrl?.includes("wger.de") ? "wger.de" : null;
  return (
    <p className="hint small m-0" data-credit>
      {what && `${what} `}
      {authors && <>by {authors}, </>}
      {credit.licenceUrl ? (
        <a href={credit.licenceUrl} target="_blank" rel="noreferrer">
          {credit.licence}
        </a>
      ) : (
        credit.licence
      )}
      {credit.sourceUrl && (
        <>
          {", "}
          <a href={credit.sourceUrl} target="_blank" rel="noreferrer">
            {via ? `via ${via}` : "source"}
          </a>
        </>
      )}
      {credit.changes && ` (${credit.changes})`}.
    </p>
  );
}

/** The ⓘ button and the sheet it opens: what the exercise is and how to do it, with credits. */
export function ExerciseInfo({ exerciseId, name }: { exerciseId: string | null | undefined; name: string }) {
  const [open, setOpen] = useState(false);
  const detail = useQuery({ queryKey: ["exercise", exerciseId], queryFn: () => strengthApi.exercise(exerciseId!), enabled: open && Boolean(exerciseId), retry: false });
  const data = detail.data;
  return (
    <>
      <Button type="button" variant="ghost" size="icon-sm" aria-label={`About ${name}`} onClick={() => setOpen(true)}>
        <Info />
      </Button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>{data?.name ?? name}</SheetTitle>
            <SheetDescription>
              {data ? [muscleGroupName(data.muscleGroup), data.equipment ? words(data.equipment) : null, data.level].filter(Boolean).join(" · ") : exerciseId ? "Loading…" : "Your own exercise."}
            </SheetDescription>
          </SheetHeader>
          <div className="flex flex-col gap-3 px-4 pb-6">
            {!exerciseId || detail.isError ? <p className="hint">This exercise is not in the library, so there is no description. It is kept under the name you gave it.</p> : null}
            {data?.media?.filter((media) => media.kind === "image").slice(0, 2).map((media) => (
              <figure key={media.url} className="m-0 flex flex-col gap-1">
                <img src={media.url} alt={`${data.name}, demonstration`} loading="lazy" className="max-h-64 w-full rounded-md border bg-white object-contain" />
                <figcaption>
                  <CreditLine credit={media.credit} what="Picture" />
                </figcaption>
              </figure>
            ))}
            {data?.media?.filter((media) => media.kind === "video").slice(0, 1).map((media) => (
              <p key={media.url} className="m-0">
                <a href={media.url} target="_blank" rel="noreferrer">
                  Watch a video of it
                </a>
                <CreditLine credit={media.credit} what="Video" />
              </p>
            ))}
            {data?.primaryMuscles?.length ? (
              <p className="m-0">
                <strong>Works:</strong> {data.primaryMuscles.map(words).join(", ")}
                {data.secondaryMuscles?.length ? <span className="hint"> (also {data.secondaryMuscles.map(words).join(", ")})</span> : null}
              </p>
            ) : null}
            {data?.instructions?.length ? (
              <ol className="m-0">
                {data.instructions.map((step, index) => (
                  <li key={index}>{step}</li>
                ))}
              </ol>
            ) : null}
            {data?.credit && <CreditLine credit={data.credit} what="Description" />}
            {data?.yourHistory && (
              <>
                <p className="hint m-0">
                  You did it in {data.yourHistory.sessions} {data.yourHistory.sessions === 1 ? "workout" : "workouts"} this year, last on {dateLabel(data.yourHistory.lastDate)}.
                </p>
                <ExerciseProgressChart exercise={data.exerciseId} />
              </>
            )}
          </div>
        </SheetContent>
      </Sheet>
    </>
  );
}

/** Search the library, with the user's recent exercises shown before anything is typed. */
export function ExercisePicker({ open, onOpenChange, onPick, title = "Add exercise" }: { open: boolean; onOpenChange: (open: boolean) => void; onPick: (hit: ExerciseHit) => void; title?: string }) {
  const [query, setQuery] = useState("");
  const trimmed = query.trim();
  const results = useQuery({ queryKey: ["exercise-search", trimmed], queryFn: () => strengthApi.search(trimmed), enabled: open, placeholderData: (previous) => previous });
  const pick = (hit: ExerciseHit) => {
    onPick(hit);
    setQuery("");
    onOpenChange(false);
  };
  const custom = trimmed.length >= 2 && !results.data?.results.some((hit) => hit.name.toLowerCase() === trimmed.toLowerCase());
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="h-[85dvh]">
        <SheetHeader>
          <SheetTitle>{title}</SheetTitle>
          <SheetDescription>Search about 1,700 exercises, or add your own by name.</SheetDescription>
        </SheetHeader>
        <div className="flex flex-col gap-2 px-4 pb-6">
          <label className="relative block">
            <span className="sr-only">Search exercises</span>
            <Search aria-hidden className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input autoFocus value={query} onChange={(event) => setQuery(event.target.value)} placeholder="e.g. dumbbell row" className="pl-8" />
          </label>
          {results.data?.recent && results.data.results.length > 0 && <p className="hint small m-0">Recent</p>}
          <ul className="m-0 flex list-none flex-col p-0" aria-label="Exercises found">
            {results.data?.results.map((hit) => (
              <li key={hit.exerciseId} className="m-0">
                <button type="button" data-slot="exercise-hit" className="flex w-full cursor-pointer flex-col items-start rounded-md px-2 py-2 text-left hover:bg-accent" onClick={() => pick(hit)}>
                  <span className="font-medium">{hit.name}</span>
                  <span className="hint small">
                    {[hit.source === "recent" ? (hit.lastDate ? `Last ${dateLabel(hit.lastDate, "short")}` : "Recent") : null, muscleGroupName(hit.muscleGroup), hit.equipment ? words(hit.equipment) : null].filter(Boolean).join(" · ")}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {results.data?.hint && <p className="hint small">{results.data.hint}</p>}
          {custom && (
            <Button type="button" variant="outline" onClick={() => pick({ exerciseId: "", name: trimmed, source: "library" })}>
              Add “{trimmed}” as your own exercise
            </Button>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

/** "A1" and the like, for supersets. */
export function SupersetBadge({ label }: { label: string | null }) {
  return label ? (
    <Badge variant="secondary" className="font-mono" aria-label={`Superset ${label}`}>
      {label}
    </Badge>
  ) : null;
}
