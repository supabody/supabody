import { type SessionExercise, type SessionRating, type SessionSet, type SessionState, type StrengthSessionView, newKey, sessionCounts, sessionSetFrom } from "@supabody/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { ArrowDown, ArrowUp, Check, CloudOff, Link2, NotebookPen, Plus, Repeat, Timer, Trash2, X } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { ApiError } from "../../api.js";
import { type ExerciseHit, type LastTime, strengthApi } from "../../strength-api.js";
import { LoadError, Loading } from "../parts.js";
import { problem, useRefreshPlan } from "./StrengthDay.js";
import { dropLocal, startingPoint, writeLocal } from "./session-store.js";
import { ExerciseInfo, ExercisePicker, SupersetBadge, type Weight, fieldsOf, metres, muscleGroupName, seconds, setText, supersetLabels, useWeight } from "./strength-parts.js";

const SAVE_DELAY_MS = 700;
const RETRY_MS = 5000;

const clock = (s: number) => `${Math.floor(s / 3600) ? `${Math.floor(s / 3600)}:` : ""}${String(Math.floor((s % 3600) / 60)).padStart(Math.floor(s / 3600) ? 2 : 1, "0")}:${String(s % 60).padStart(2, "0")}`;

function useNow(every = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), every);
    return () => clearInterval(timer);
  }, [every]);
  return now;
}

/** "Last: 18 kg × 10 · 4 days ago": the best set of the last time, so the user knows what to aim for. */
function lastLine(last: LastTime | undefined, weight: Weight): string | null {
  if (!last || last.sets.length === 0) return null;
  const top = [...last.sets].sort((a, b) => (b.weightKg ?? 0) - (a.weightKg ?? 0) || (b.reps ?? 0) - (a.reps ?? 0) || (b.durationS ?? 0) - (a.durationS ?? 0))[0]!;
  const what = [weight.show(top.weightKg), top.reps !== null ? `${top.reps} reps` : null, top.durationS !== null ? seconds(top.durationS) : null, top.distanceM !== null ? metres(top.distanceM) : null].filter(Boolean);
  const days = Math.round((Date.now() - new Date(`${last.date}T12:00:00`).getTime()) / 86_400_000);
  const when = days <= 0 ? "today" : days === 1 ? "yesterday" : `${days} days ago`;
  return `Last: ${what.join(" × ").replace(" × reps", " reps")} · ${when}`;
}

/** A beep and a buzz when rest is over: the phone may be on the bench. */
function signalRestOver() {
  navigator.vibrate?.([200, 100, 200]);
  try {
    const AudioContextClass = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioContextClass) return;
    const audio = new AudioContextClass();
    const tone = audio.createOscillator();
    const gain = audio.createGain();
    tone.frequency.value = 880;
    gain.gain.setValueAtTime(0.15, audio.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.5);
    tone.connect(gain).connect(audio.destination);
    tone.start();
    tone.stop(audio.currentTime + 0.5);
    tone.onended = () => void audio.close();
  } catch {
    // Sound is a nicety.
  }
}

function RestTimer({ until, total, onChange, onDone }: { until: number; total: number; onChange: (until: number, total: number) => void; onDone: () => void }) {
  const now = useNow(250);
  const left = Math.max(0, Math.ceil((until - now) / 1000));
  const fired = useRef(false);
  useEffect(() => {
    if (left === 0 && !fired.current) {
      fired.current = true;
      signalRestOver();
    }
  }, [left]);
  return (
    <div role="timer" aria-label="Rest" className="fixed inset-x-0 bottom-16 z-20 mx-auto flex max-w-xl items-center gap-2 border-t bg-card px-4 py-2 shadow-sm md:bottom-0">
      <Timer aria-hidden className="size-5 shrink-0" />
      <div className="min-w-0 flex-1">
        <div className="font-display text-lg leading-tight">{left > 0 ? `Rest ${clock(left)}` : "Rest over: next set"}</div>
        <div className="mt-1 h-1 overflow-hidden rounded bg-muted">
          <div className="h-full bg-primary transition-[width]" style={{ width: `${total > 0 ? Math.min(100, (left / total) * 100) : 0}%` }} />
        </div>
      </div>
      <Button variant="outline" size="sm" onClick={() => onChange(Math.max(now, until) + 15_000, total + 15)}>
        +15 s
      </Button>
      <Button variant="ghost" size="sm" onClick={onDone}>
        {left > 0 ? "Skip" : "Close"}
      </Button>
    </div>
  );
}

/** One number field of a set: weight, reps, seconds or metres. */
function SetField({ label, unit, value, onChange, decimals }: { label: string; unit: string; value: number | null; onChange: (value: number | null) => void; decimals?: boolean }) {
  const [text, setText] = useState(value === null ? "" : String(value));
  useEffect(() => {
    // Follow changes from outside (a reload, a value copied from the set before) unless the field means the same.
    if ((text === "" ? null : Number(text.replace(",", "."))) !== value) setText(value === null ? "" : String(value));
  }, [value]);
  return (
    <label className="flex min-w-0 flex-1 flex-col gap-0.5" data-slot="set-field">
      <span className="text-[0.7rem] text-muted-foreground">{unit}</span>
      <Input
        inputMode={decimals ? "decimal" : "numeric"}
        aria-label={label}
        value={text}
        className="h-10 px-2 text-center text-base"
        onChange={(event) => {
          const next = event.target.value.replace(/[^\d.,]/g, "");
          setText(next);
          const parsed = next === "" ? null : Number(next.replace(",", "."));
          if (parsed === null || Number.isFinite(parsed)) onChange(parsed === null ? null : decimals ? parsed : Math.round(parsed));
        }}
      />
    </label>
  );
}

function SetRow({ exercise, set, workIndex, weight, onChange, onRemove, onToggle }: { exercise: SessionExercise; set: SessionSet; workIndex: number; weight: Weight; onChange: (set: SessionSet) => void; onRemove: () => void; onToggle: () => void }) {
  const fields = fieldsOf(exercise.trackingType);
  const name = set.setType === "warm_up" ? "W" : String(workIndex);
  const label = `${exercise.name}, ${set.setType === "warm_up" ? "warm-up set" : `set ${workIndex}`}`;
  const target = set.planned?.target || set.planned?.amrap || set.planned?.repsMax ? setText(set.planned, weight) : null;
  return (
    <li className={cn("m-0 flex items-end gap-2 rounded-md px-1 py-1.5", set.done && "bg-primary/15")} data-done={set.done || undefined} aria-label={label}>
      <span className="w-6 shrink-0 pb-2.5 text-center font-mono text-sm text-muted-foreground">{name}</span>
      {fields.map((field) =>
        field === "weight" ? (
          <SetField key={field} label={`${label}, weight in ${weight.unit}`} unit={exercise.trackingType === "bodyweight_reps" ? `+${weight.unit}` : weight.unit} decimals value={set.weightKg === null ? null : weight.fromKg(set.weightKg)} onChange={(value) => onChange({ ...set, weightKg: value === null ? null : weight.toKg(value) })} />
        ) : field === "reps" ? (
          <SetField key={field} label={`${label}, repetitions`} unit="reps" value={set.reps} onChange={(value) => onChange({ ...set, reps: value })} />
        ) : field === "duration" ? (
          <SetField key={field} label={`${label}, seconds`} unit="sec" value={set.durationS} onChange={(value) => onChange({ ...set, durationS: value })} />
        ) : (
          <SetField key={field} label={`${label}, metres`} unit="m" value={set.distanceM} onChange={(value) => onChange({ ...set, distanceM: value })} />
        ),
      )}
      <Button type="button" size="icon-lg" variant={set.done ? "default" : "outline"} aria-label={set.done ? `Undo ${label}` : `Log ${label}`} aria-pressed={set.done} onClick={onToggle}>
        <Check />
      </Button>
      <Button type="button" size="icon-sm" variant="ghost" aria-label={`Remove ${label}`} onClick={onRemove} className="mb-1">
        <X />
      </Button>
      {target && <span className="sr-only">Target {target}</span>}
    </li>
  );
}

type ExerciseAction = "up" | "down" | "remove" | "swap" | "superset" | "unsuperset";

function ExerciseCard({
  exercise, label, last, weight, open, onOpen, onChange, onAction, onSetDone, isFirst, isLast, canSuperset,
}: {
  exercise: SessionExercise; label: string | null; last: LastTime | undefined; weight: Weight; open: boolean; onOpen: () => void; onChange: (exercise: SessionExercise) => void; onAction: (action: ExerciseAction) => void; onSetDone: (set: SessionSet) => void; isFirst: boolean; isLast: boolean; canSuperset: boolean;
}) {
  const [noting, setNoting] = useState(Boolean(exercise.userNote));
  const done = exercise.sets.filter((set) => set.done).length;
  const previous = lastLine(last, weight);
  let work = 0;
  const firstTarget = exercise.sets.find((set) => set.planned?.target)?.planned?.target;
  return (
    <article className={cn("rounded-lg border bg-card shadow-xs", open && "ring-1 ring-ring/40")} aria-label={exercise.name}>
      <div className="flex items-start gap-2 p-3">
        <button type="button" data-slot="exercise-toggle" className="flex min-w-0 flex-1 cursor-pointer flex-col items-start gap-0.5 text-left" aria-expanded={open} onClick={onOpen}>
          <span className="flex flex-wrap items-center gap-2">
            <SupersetBadge label={label} />
            <strong className="break-words">{exercise.name}</strong>
          </span>
          <span className="hint small">{[muscleGroupName(exercise.muscleGroup), `${done} of ${exercise.sets.length} sets`, exercise.perSide ? "each side" : null, firstTarget ? `${firstTarget.scale.toUpperCase()} ${firstTarget.value}` : null].filter(Boolean).join(" · ")}</span>
          {previous && <span className="small">{previous}</span>}
          <span className="mt-1 flex gap-1" aria-hidden>
            {exercise.sets.map((set) => (
              <span key={set.key} className={cn("size-2 rounded-full border", set.done ? "border-primary bg-primary" : "border-muted-foreground/50")} />
            ))}
          </span>
        </button>
        <ExerciseInfo exerciseId={exercise.exerciseId} name={exercise.name} />
      </div>
      {exercise.note && <p className="small m-0 px-3 pb-2">{exercise.note}</p>}
      {open && (
        <div className="flex flex-col gap-2 border-t px-2 pt-2 pb-3">
          <ol className="m-0 flex list-none flex-col gap-0.5 p-0">
            {exercise.sets.map((set) => {
              if (set.setType !== "warm_up") work += 1;
              return (
                <SetRow
                  key={set.key}
                  exercise={exercise}
                  set={set}
                  workIndex={work}
                  weight={weight}
                  onChange={(next) => onChange({ ...exercise, sets: exercise.sets.map((other) => (other.key === set.key ? next : other)) })}
                  onRemove={() => onChange({ ...exercise, sets: exercise.sets.filter((other) => other.key !== set.key) })}
                  onToggle={() => {
                    const next = { ...set, done: !set.done };
                    onChange({ ...exercise, sets: exercise.sets.map((other) => (other.key === set.key ? next : other)) });
                    if (next.done) onSetDone(next);
                  }}
                />
              );
            })}
          </ol>
          {noting && (
            <label className="flex flex-col gap-1 px-1">
              <span className="small">Your note</span>
              <Textarea value={exercise.userNote ?? ""} maxLength={500} onChange={(event) => onChange({ ...exercise, userNote: event.target.value || null })} placeholder="Seat height 4, felt it in the left shoulder…" />
            </label>
          )}
          <div className="flex flex-wrap gap-1 px-1">
            <Button type="button" size="sm" variant="outline" onClick={() => onChange({ ...exercise, sets: [...exercise.sets, { ...sessionSetFrom(null, exercise.sets.at(-1)), setType: "normal" }] })}>
              <Plus /> Add set
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => onAction("swap")}>
              <Repeat /> Swap
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setNoting(!noting)} aria-pressed={noting}>
              <NotebookPen /> Note
            </Button>
            {exercise.supersetGroup ? (
              <Button type="button" size="sm" variant="ghost" onClick={() => onAction("unsuperset")}>
                <Link2 /> End superset
              </Button>
            ) : (
              canSuperset && (
                <Button type="button" size="sm" variant="ghost" onClick={() => onAction("superset")}>
                  <Link2 /> Superset with next
                </Button>
              )
            )}
            <Button type="button" size="icon-sm" variant="ghost" aria-label={`Move ${exercise.name} up`} disabled={isFirst} onClick={() => onAction("up")}>
              <ArrowUp />
            </Button>
            <Button type="button" size="icon-sm" variant="ghost" aria-label={`Move ${exercise.name} down`} disabled={isLast} onClick={() => onAction("down")}>
              <ArrowDown />
            </Button>
            <Button type="button" size="icon-sm" variant="ghost" aria-label={`Remove ${exercise.name}`} onClick={() => onAction("remove")}>
              <Trash2 />
            </Button>
          </div>
        </div>
      )}
    </article>
  );
}

/** Superset letters stay valid after exercises move: a group of one is no group, and groups get A, B, C in order. */
function tidySupersets(exercises: SessionExercise[]): SessionExercise[] {
  const runs: SessionExercise[][] = [];
  for (const exercise of exercises) {
    const run = runs.at(-1);
    if (run && exercise.supersetGroup && run[0]!.supersetGroup === exercise.supersetGroup) run.push(exercise);
    else runs.push([exercise]);
  }
  let letter = 0;
  return runs.flatMap((run) => {
    if (run.length < 2 || !run[0]!.supersetGroup) return run.map((exercise): SessionExercise => ({ ...exercise, supersetGroup: null }));
    const group = String.fromCharCode(65 + (letter++ % 26));
    return run.map((exercise): SessionExercise => ({ ...exercise, supersetGroup: group }));
  });
}

function fromHit(hit: ExerciseHit): Omit<SessionExercise, "key" | "sets" | "note" | "userNote" | "supersetGroup" | "restSeconds" | "perSide"> {
  return {
    exerciseId: hit.exerciseId || null,
    name: hit.name,
    trackingType: (hit.trackingType as SessionExercise["trackingType"] | undefined) ?? "weight_reps",
    muscleGroup: (hit.muscleGroup as SessionExercise["muscleGroup"] | undefined) ?? null,
    equipment: (hit.equipment as SessionExercise["equipment"] | undefined) ?? null,
  };
}

function FinishDialog({ session, state, name, open, onOpenChange, beforeFinish }: { session: StrengthSessionView; state: SessionState; name: string; open: boolean; onOpenChange: (open: boolean) => void; beforeFinish: () => Promise<number | null> }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const refresh = useRefreshPlan();
  const [title, setTitle] = useState(name);
  const [rating, setRating] = useState<SessionRating | null>(null);
  const [notes, setNotes] = useState("");
  const [discarding, setDiscarding] = useState(false);
  const counts = sessionCounts(state);
  const exercisesDone = state.exercises.filter((exercise) => exercise.sets.some((set) => set.done)).length;
  const minutes = Math.max(1, Math.round((Date.now() - new Date(session.startedAt).getTime()) / 60_000));
  const after = async () => {
    dropLocal(session.id);
    queryClient.setQueryData(["strength-session"], { session: null });
    await Promise.all([refresh(), queryClient.invalidateQueries({ queryKey: ["activities"] })]);
  };
  const finish = useMutation({
    mutationFn: async () => {
      const version = await beforeFinish();
      return strengthApi.finish(session.id, { ...(version ? { version } : {}), name: title.trim() || name, ...(rating ? { rating } : {}), ...(notes.trim() ? { notes: notes.trim() } : {}) });
    },
    onSuccess: async ({ activityId }) => {
      await after();
      void navigate({ to: "/activities/$id", params: { id: activityId } });
    },
  });
  const discard = useMutation({
    mutationFn: () => strengthApi.discard(session.id),
    onSuccess: async () => {
      await after();
      void navigate({ to: "/" });
    },
  });
  const RATINGS: Array<[SessionRating, string]> = [
    ["bad", "Bad"],
    ["ok", "OK"],
    ["good", "Good"],
    ["great", "Great"],
  ];
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Finish workout</DialogTitle>
          <DialogDescription>
            {exercisesDone} {exercisesDone === 1 ? "exercise" : "exercises"} · {counts.done} of {counts.sets} sets · {minutes} min
          </DialogDescription>
        </DialogHeader>
        {discarding ? (
          <>
            <p className="m-0">Throw this workout away? Nothing of it is kept.</p>
            {discard.isError && <p role="alert">{problem(discard.error)}</p>}
            <DialogFooter>
              <Button variant="outline" onClick={() => setDiscarding(false)}>
                Keep it
              </Button>
              <Button variant="destructive" onClick={() => discard.mutate()} disabled={discard.isPending}>
                Discard workout
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <div className="flex flex-col gap-2">
              <Label htmlFor="finish-name">Name</Label>
              <Input id="finish-name" value={title} maxLength={120} onChange={(event) => setTitle(event.target.value)} />
            </div>
            <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
              <legend className="mb-2 text-sm font-medium">How did it go?</legend>
              <div className="grid grid-cols-4 gap-2">
                {RATINGS.map(([value, text]) => (
                  <Button key={value} type="button" variant={rating === value ? "default" : "outline"} aria-pressed={rating === value} onClick={() => setRating(rating === value ? null : value)}>
                    {text}
                  </Button>
                ))}
              </div>
            </fieldset>
            <div className="flex flex-col gap-2">
              <Label htmlFor="finish-notes">Notes</Label>
              <Textarea id="finish-notes" value={notes} maxLength={2000} onChange={(event) => setNotes(event.target.value)} placeholder="Anything to remember next time" />
            </div>
            {counts.done === 0 && <p className="hint small m-0">No set is ticked off yet. Tick the sets you did, or discard the workout.</p>}
            {finish.isError && <p role="alert">{problem(finish.error)}</p>}
            <DialogFooter>
              <Button variant="ghost" onClick={() => setDiscarding(true)}>
                Don’t save
              </Button>
              <Button onClick={() => finish.mutate()} disabled={finish.isPending || counts.done === 0}>
                Save &amp; finish
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** The workout in progress, as the server last confirmed it and as it is on this device. */
function Workout({ server }: { server: StrengthSessionView }) {
  const weight = useWeight();
  const queryClient = useQueryClient();
  const begin = startingPoint(server);
  const [state, setState] = useState<SessionState>(begin.state);
  const [name] = useState(begin.name);
  const [version, setVersion] = useState(server.version);
  const [sync, setSync] = useState<"saved" | "saving" | "offline">(begin.dirty ? "saving" : "saved");
  const [notice, setNotice] = useState<string | null>(null);
  const [openKey, setOpenKey] = useState<string | null>(() => begin.state.exercises.find((exercise) => exercise.sets.some((set) => !set.done))?.key ?? null);
  const [picker, setPicker] = useState<{ mode: "add" } | { mode: "swap"; key: string } | null>(null);
  const [rest, setRest] = useState<{ until: number; total: number } | null>(null);
  const [finishing, setFinishing] = useState(false);
  const now = useNow(1000);

  // What the server holds and what is waiting to go, kept in refs so the save loop sees the latest.
  const pending = useRef<SessionState | null>(begin.dirty ? begin.state : null);
  const versionRef = useRef(server.version);
  const inFlight = useRef<Promise<void> | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const push = useCallback(async (keepalive = false): Promise<void> => {
    if (inFlight.current) return inFlight.current;
    const next = pending.current;
    if (!next) return;
    const run = (async () => {
      setSync("saving");
      try {
        const { session } = await strengthApi.save(server.id, versionRef.current, next, { keepalive });
        versionRef.current = session.version;
        setVersion(session.version);
        if (pending.current === next) pending.current = null;
        writeLocal({ id: server.id, baseVersion: session.version, name, state: pending.current ?? next, dirty: Boolean(pending.current), savedAt: Date.now() });
        setSync(pending.current ? "saving" : "saved");
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) {
          // Changed on another device, or already finished there: show what the server has.
          pending.current = null;
          dropLocal(server.id);
          const fresh = await strengthApi.session(server.id).catch(() => null);
          if (fresh) {
            queryClient.setQueryData(["strength-session", server.id], fresh);
            if (fresh.session.status === "in_progress") {
              setState(fresh.session.state);
              versionRef.current = fresh.session.version;
              setVersion(fresh.session.version);
            }
          }
          setNotice(error.detail ?? "This workout was changed somewhere else. Showing the latest.");
          setSync("saved");
        } else {
          setSync("offline");
          timer.current = setTimeout(() => void push(), RETRY_MS);
        }
      }
    })();
    inFlight.current = run;
    await run.finally(() => {
      inFlight.current = null;
    });
    if (pending.current && !timer.current) await push();
  }, [server.id, name, queryClient]);

  useEffect(() => {
    if (pending.current) void push();
    const online = () => void push();
    // A phone locked or a tab closed right after a set: send it now, not after the usual short wait,
    // so the server (and the assistant) is not left behind until the app is opened again.
    const hidden = (event: Event) => {
      if ((event.type !== "pagehide" && document.visibilityState !== "hidden") || !pending.current) return;
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
      void push(true);
    };
    window.addEventListener("online", online);
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("pagehide", hidden);
    return () => {
      window.removeEventListener("online", online);
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("pagehide", hidden);
      if (timer.current) clearTimeout(timer.current);
    };
  }, [push]);

  const update = (next: SessionState) => {
    setState(next);
    pending.current = next;
    writeLocal({ id: server.id, baseVersion: versionRef.current, name, state: next, dirty: true, savedAt: Date.now() });
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      void push();
    }, SAVE_DELAY_MS);
  };
  /** Sends what is waiting now; the version to finish on, or null when it could not be sent. */
  const flush = async (): Promise<number | null> => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    await push();
    return pending.current ? null : versionRef.current;
  };

  const keys = state.exercises.map((exercise) => exercise.exerciseId ?? exercise.name);
  const last = useQuery({ queryKey: ["strength-last", keys], queryFn: () => strengthApi.last(keys), enabled: keys.length > 0, staleTime: 5 * 60_000 }).data?.last ?? {};
  const labels = supersetLabels(state.exercises);
  const counts = sessionCounts(state);
  const elapsed = Math.max(0, Math.floor((now - new Date(server.startedAt).getTime()) / 1000));

  const setExercise = (index: number, exercise: SessionExercise) => update({ exercises: state.exercises.map((other, i) => (i === index ? exercise : other)) });
  const act = (index: number, action: ExerciseAction) => {
    const list = [...state.exercises];
    const exercise = list[index]!;
    if (action === "swap") return setPicker({ mode: "swap", key: exercise.key });
    if (action === "remove") list.splice(index, 1);
    if (action === "up" || action === "down") {
      const to = action === "up" ? index - 1 : index + 1;
      [list[index], list[to]] = [list[to]!, list[index]!];
    }
    if (action === "superset") {
      const next = list[index + 1];
      if (!next) return;
      const group = next.supersetGroup ?? "Z";
      list[index] = { ...exercise, supersetGroup: group };
      list[index + 1] = { ...next, supersetGroup: group };
    }
    if (action === "unsuperset") list[index] = { ...exercise, supersetGroup: null };
    update({ exercises: tidySupersets(list) });
  };
  /** After a set: rest, unless the next exercise of a superset comes first; then move on to that one. */
  const afterSet = (index: number) => {
    const exercise = state.exercises[index]!;
    const next = state.exercises[index + 1];
    const inMiddleOfSuperset = exercise.supersetGroup && next?.supersetGroup === exercise.supersetGroup;
    if (inMiddleOfSuperset) {
      setOpenKey(next.key);
      return;
    }
    if (exercise.supersetGroup) {
      // Back to the first member for the next round.
      const first = state.exercises.findIndex((other) => other.supersetGroup === exercise.supersetGroup);
      if (first >= 0) setOpenKey(state.exercises[first]!.key);
    }
    if (exercise.restSeconds > 0) setRest({ until: Date.now() + exercise.restSeconds * 1000, total: exercise.restSeconds });
  };
  const pick = (hit: ExerciseHit) => {
    if (picker?.mode === "swap") {
      update({ exercises: state.exercises.map((exercise) => (exercise.key === picker.key ? { ...exercise, ...fromHit(hit), note: null } : exercise)) });
      return;
    }
    const added: SessionExercise = { key: newKey("e"), ...fromHit(hit), note: null, userNote: null, supersetGroup: null, restSeconds: 90, perSide: false, sets: [0, 1, 2].map(() => sessionSetFrom(null)) };
    update({ exercises: [...state.exercises, added] });
    setOpenKey(added.key);
  };

  // Rounds of a superset: "round 2 of 3" from the sets of its first member.
  const groupNote = (index: number): ReactNode => {
    const exercise = state.exercises[index]!;
    if (!exercise.supersetGroup || state.exercises[index - 1]?.supersetGroup === exercise.supersetGroup) return null;
    const members = state.exercises.filter((other) => other.supersetGroup === exercise.supersetGroup);
    const rounds = Math.max(...members.map((member) => member.sets.length));
    const done = Math.min(...members.map((member) => member.sets.filter((set) => set.done).length));
    return (
      <p className="hint small m-0 mt-2" key={`g-${exercise.key}`}>
        Superset {exercise.supersetGroup}: {members.length} exercises back to back · round {Math.min(done + 1, rounds)} of {rounds}
      </p>
    );
  };

  return (
    <div className="flex flex-col gap-3 pb-24">
      <header className="sticky top-12 z-10 -mx-4 flex items-center gap-3 border-b bg-background/95 px-4 py-2 backdrop-blur md:top-0">
        <div className="min-w-0 flex-1">
          <h1 className="m-0 truncate text-xl">{name}</h1>
          <p className="hint small m-0">
            <span aria-label="Sets logged">
              {counts.done}/{counts.sets} sets
            </span>{" "}
            · <span role="timer" aria-label="Time so far">{clock(elapsed)}</span>
            {sync === "offline" && (
              <span className="ml-1 inline-flex items-center gap-1">
                · <CloudOff aria-hidden className="size-3" /> saved on this device, sending when back online
              </span>
            )}
          </p>
        </div>
        <Button onClick={() => setFinishing(true)}>Finish</Button>
      </header>
      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}
      {state.exercises.length === 0 && <p className="hint">No exercises yet. Add the first one.</p>}
      {state.exercises.map((exercise, index) => (
        <div key={exercise.key} className="flex flex-col gap-1">
          {groupNote(index)}
          <ExerciseCard
            exercise={exercise}
            label={labels[index] ?? null}
            last={last[exercise.exerciseId ?? exercise.name]}
            weight={weight}
            open={openKey === exercise.key}
            onOpen={() => setOpenKey(openKey === exercise.key ? null : exercise.key)}
            onChange={(next) => setExercise(index, next)}
            onAction={(action) => act(index, action)}
            onSetDone={() => afterSet(index)}
            isFirst={index === 0}
            isLast={index === state.exercises.length - 1}
            canSuperset={index < state.exercises.length - 1}
          />
        </div>
      ))}
      <Button variant="outline" onClick={() => setPicker({ mode: "add" })}>
        <Plus /> Add exercise
      </Button>
      <p className="hint small">
        Version {version}. Everything is kept as you go; <Link to="/plan">the plan</Link> shows the workout done once you finish.
      </p>
      <ExercisePicker open={picker !== null} onOpenChange={(open) => !open && setPicker(null)} onPick={pick} title={picker?.mode === "swap" ? "Swap exercise" : "Add exercise"} />
      {rest && <RestTimer until={rest.until} total={rest.total} onChange={(until, total) => setRest({ until, total })} onDone={() => setRest(null)} />}
      {finishing && <FinishDialog session={server} state={state} name={name} open={finishing} onOpenChange={setFinishing} beforeFinish={flush} />}
    </div>
  );
}

export function TrainPage() {
  const { sessionId } = useParams({ strict: false }) as { sessionId: string };
  const query = useQuery({ queryKey: ["strength-session", sessionId], queryFn: () => strengthApi.session(sessionId), staleTime: Infinity, refetchOnWindowFocus: false });
  if (query.isPending) return <Loading />;
  if (query.isError) {
    if (query.error instanceof ApiError && query.error.status === 404) {
      return (
        <>
          <h1>Workout not found</h1>
          <p>
            It may have been discarded. <Link to="/">Back to Today</Link>
          </p>
        </>
      );
    }
    return <LoadError what="this workout" />;
  }
  const session = query.data.session;
  if (session.status !== "in_progress") {
    return (
      <>
        <h1>{session.name}</h1>
        {session.status === "finished" && session.activityId ? (
          <p>
            This workout is finished. <Link to="/activities/$id" params={{ id: session.activityId }}>See it in your activities</Link>.
          </p>
        ) : (
          <p>
            This workout was discarded. <Link to="/">Back to Today</Link>
          </p>
        )}
      </>
    );
  }
  return <Workout server={session} />;
}
