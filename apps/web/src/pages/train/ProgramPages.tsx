import { DEFAULT_TRAINING_MAX_PCT, DEFAULT_WEIGHT_STEP_KG, DEFAULT_WEIGHT_STEP_LB, KG_PER_LB } from "@supabody/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { CalendarDays, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { dateLabel } from "../../format.js";
import { type Enrollment, type ExerciseHit, type LiftMaxView, strengthApi } from "../../strength-api.js";
import { LoadError, Loading } from "../parts.js";
import { ExerciseList, problem, useRefreshPlan } from "./StrengthDay.js";
import { ExercisePicker, useWeight } from "./strength-parts.js";

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const LEVEL = { beginner: "Beginner", intermediate: "Intermediate" } as const;

const weekdayNames = (days: number[]) => days.map((day) => WEEKDAYS[day - 1]).join(", ");

/** The program the user follows: where they are in it, what is next, and Stop. */
export function CurrentProgramCard({ current }: { current: Enrollment }) {
  const queryClient = useQueryClient();
  const refresh = useRefreshPlan();
  const [confirm, setConfirm] = useState(false);
  const stop = useMutation({
    mutationFn: strengthApi.stopProgram,
    onSuccess: async () => {
      setConfirm(false);
      await Promise.all([refresh(), queryClient.invalidateQueries({ queryKey: ["programs"] })]);
    },
  });
  return (
    <section className="card border-l-4 border-l-[var(--accent)]" aria-label="Your program">
      <h2>{current.name}</h2>
      <p className="m-0">
        Week {current.week} of {current.weeks} · {weekdayNames(current.weekdays)} · until {dateLabel(current.endDate, "short")}
      </p>
      <p className="hint small">
        {current.completed} done{current.skipped ? ` · ${current.skipped} skipped` : ""}
        {current.missed ? ` · ${current.missed} missed` : ""} of {current.sessions} workouts.
      </p>
      <div className="flex flex-wrap gap-2">
        {current.next && (
          <Button asChild>
            <Link to="/plan/workouts/$id" params={{ id: current.next.id }}>
              Next: {current.next.name}, {dateLabel(current.next.date, "short")}
            </Link>
          </Button>
        )}
        <Button variant="ghost" onClick={() => setConfirm(true)}>
          Stop program
        </Button>
      </div>
      <Dialog open={confirm} onOpenChange={setConfirm}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Stop {current.name}?</DialogTitle>
            <DialogDescription>Its workouts still to come are taken off your plan. Workouts you did, skipped or changed yourself stay. Your assistant can undo this.</DialogDescription>
          </DialogHeader>
          {stop.isError && <p role="alert">{problem(stop.error)}</p>}
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirm(false)}>
              Keep it
            </Button>
            <Button variant="destructive" onClick={() => stop.mutate()} disabled={stop.isPending}>
              Stop program
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}

/** /train/programs: the program the user follows, and the ones to choose from. */
export function ProgramsPage() {
  const data = useQuery({ queryKey: ["programs"], queryFn: strengthApi.programs });
  if (data.isPending) return <Loading />;
  if (data.isError) return <LoadError what="the programs" />;
  return (
    <>
      <h1>Programs</h1>
      {data.data.current && <CurrentProgramCard current={data.data.current} />}
      <p className="hint">Ready-made plans that put strength workouts on your calendar, a few weeks ahead. The main lifts take their weights from your <Link to="/train/maxes">maxes</Link>. Your assistant can also design one just for you.</p>
      <ul className="m-0 flex list-none flex-col gap-3 p-0" aria-label="Programs">
        {data.data.programs.map((program) => (
          <li key={program.id} className="card m-0">
            <h2 className="mt-0">
              <Link to="/train/programs/$id" params={{ id: program.id }}>
                {program.name}
              </Link>
            </h2>
            <p className="m-0">{program.summary}</p>
            <p className="hint small m-0 mt-1">
              {program.daysPerWeek} days a week · {program.weeks} weeks · about {program.sessionMinutes} min · {LEVEL[program.level]}
            </p>
          </li>
        ))}
      </ul>
    </>
  );
}

/** /train/programs/$id: what a program is, its first week, and Start with a start date and weekdays. */
export function ProgramPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const refresh = useRefreshPlan();
  const data = useQuery({ queryKey: ["programs", id], queryFn: () => strengthApi.program(id) });
  const [chosenDate, setStartDate] = useState<string | null>(null);
  const [days, setDays] = useState<number[] | null>(null);
  const start = useMutation({
    mutationFn: ({ startDate, weekdays }: { startDate: string; weekdays: number[] }) => strengthApi.startProgram(id, { startDate, weekdays }),
    onSuccess: async () => {
      await Promise.all([refresh(), queryClient.invalidateQueries({ queryKey: ["programs"] })]);
      void navigate({ to: "/train/programs" });
    },
  });
  if (data.isPending) return <Loading />;
  if (data.isError) return <LoadError what="this program" />;
  const { program, missingMaxes, current, today } = data.data;
  const startDate = chosenDate ?? today;
  const weekdays = days ?? program.defaultWeekdays;
  const toggle = (day: number) => setDays(weekdays.includes(day) ? weekdays.filter((d) => d !== day) : [...weekdays, day].sort());
  const ready = weekdays.length === program.daysPerWeek;
  return (
    <>
      <p className="m-0">
        <Link to="/train/programs">← Programs</Link>
      </p>
      <h1>{program.name}</h1>
      <p className="hint">
        {program.daysPerWeek} days a week · {program.weeks} weeks · about {program.sessionMinutes} min a session · {LEVEL[program.level]} · needs {program.equipment.join(", ")}
      </p>
      {program.about.map((text, index) => (
        <p key={index}>{text}</p>
      ))}

      <section className="card" aria-label="Main lifts">
        <h2>Main lifts</h2>
        <p className="hint small">Their weights are a percent of your training max.</p>
        <ul className="m-0">
          {program.mainLifts.map((lift) => (
            <li key={lift.exerciseId}>
              {lift.name}
              {missingMaxes.some((missing) => missing.exerciseId === lift.exerciseId) && <span className="hint"> · no max yet</span>}
            </li>
          ))}
        </ul>
        {missingMaxes.length > 0 && (
          <p className="small">
            Without a max, those sets are planned with no weight. <Link to="/train/maxes">Set your maxes</Link> first, or later: the weights then fill in.
          </p>
        )}
      </section>

      <section className="card" aria-label="Start">
        <h2>Start</h2>
        {current ? (
          <p>
            You follow {current.name} now. Stop it on the <Link to="/train/programs">Programs</Link> page to start this one.
          </p>
        ) : (
          <form
            className="flex flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (ready) start.mutate({ startDate, weekdays });
            }}
          >
            <div className="flex flex-col gap-1">
              <Label htmlFor="program-start">First day</Label>
              <Input id="program-start" type="date" value={startDate} min={today} onChange={(event) => setStartDate(event.target.value)} className="w-auto" />
            </div>
            <fieldset className="m-0 flex flex-col gap-1 border-0 p-0">
              <legend className="text-sm font-medium">
                Training days ({weekdays.length} of {program.daysPerWeek})
              </legend>
              <div className="flex flex-wrap gap-1">
                {WEEKDAYS.map((name, index) => (
                  <Button key={name} type="button" size="sm" variant={weekdays.includes(index + 1) ? "default" : "outline"} aria-pressed={weekdays.includes(index + 1)} onClick={() => toggle(index + 1)}>
                    {name}
                  </Button>
                ))}
              </div>
              {!ready && <p className="hint small m-0">Pick {program.daysPerWeek} days.</p>}
            </fieldset>
            <p className="hint small m-0">Days that already have a strength workout keep it. Workouts are planned six weeks ahead, and more are added as the weeks go by.</p>
            {start.isError && <p role="alert">{problem(start.error)}</p>}
            <div>
              <Button type="submit" size="lg" disabled={!ready || start.isPending}>
                <CalendarDays /> Start program
              </Button>
            </div>
          </form>
        )}
      </section>

      <h2>Week 1</h2>
      {program.firstWeek?.map((workout) => (
        <section key={workout.day} className="card" aria-label={`Day ${workout.day}: ${workout.name}`}>
          <h3 className="mt-0">
            Day {workout.day}: {workout.name}
          </h3>
          <p className="hint small">
            {workout.exercises} exercises · {workout.sets} sets
          </p>
          <ExerciseList exercises={workout.prescription} />
        </section>
      ))}
    </>
  );
}

// ------------------------------------------------------------------ maxes

function MaxDialog({ target, onClose }: { target: { exerciseId: string; name: string; max?: LiftMaxView } | null; onClose: () => void }) {
  const weight = useWeight();
  const queryClient = useQueryClient();
  const refresh = useRefreshPlan();
  // Opened afresh for each exercise (see its key), so these start from that exercise's max.
  const [oneRm, setOneRm] = useState(() => (target?.max ? String(weight.fromKg(target.max.oneRepMaxKg)) : ""));
  const [pct, setPct] = useState(() => String(target?.max?.trainingMaxPct ?? DEFAULT_TRAINING_MAX_PCT));
  const estimate = useQuery({ queryKey: ["max-estimate", target?.exerciseId], queryFn: () => strengthApi.estimate(target!.exerciseId), enabled: Boolean(target) });
  const save = useMutation({
    mutationFn: (input: { exerciseId: string; oneRepMaxKg: number; trainingMaxPct?: number }) => strengthApi.setMax(input),
    onSuccess: async () => {
      await Promise.all([queryClient.invalidateQueries({ queryKey: ["maxes"] }), queryClient.invalidateQueries({ queryKey: ["programs"] }), refresh()]);
      close();
    },
  });
  const close = () => {
    save.reset();
    onClose();
  };
  const parsed = Number(oneRm.replace(",", "."));
  const percent = Number(pct.replace(",", "."));
  const valid = parsed > 0 && percent >= 50 && percent <= 100;
  const guess = estimate.data?.estimate;
  return (
    <Dialog open={Boolean(target)} onOpenChange={(open) => !open && close()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{target?.name}</DialogTitle>
          <DialogDescription>The heaviest weight you can lift once with good form, and the share of it your planned sets work from.</DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (valid && target) save.mutate({ exerciseId: target.exerciseId, oneRepMaxKg: weight.toKg(parsed), trainingMaxPct: percent });
          }}
        >
          <div className="flex flex-col gap-1">
            <Label htmlFor="max-1rm">One-rep max ({weight.unit})</Label>
            <Input id="max-1rm" inputMode="decimal" value={oneRm} onChange={(event) => setOneRm(event.target.value.replace(/[^\d.,]/g, ""))} />
            {guess && (
              <p className="hint small m-0">
                Your sets suggest about {weight.show(guess.kg)} (from {dateLabel(guess.date, "short")}).{" "}
                <button type="button" className="link" onClick={() => setOneRm(String(weight.fromKg(guess.kg)))}>
                  Use it
                </button>
              </p>
            )}
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="max-tm">Training max (% of one-rep max)</Label>
            <Input id="max-tm" inputMode="decimal" value={pct} onChange={(event) => setPct(event.target.value.replace(/[^\d.,]/g, ""))} className="w-24" />
            {valid && <p className="hint small m-0">Training max: {weight.show(weight.toKg((parsed * percent) / 100))}</p>}
          </div>
          {save.isError && <p role="alert">{problem(save.error)}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close}>
              Cancel
            </Button>
            <Button type="submit" disabled={!valid || save.isPending}>
              Save max
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function WeightStep({ stepKg, custom }: { stepKg: number; custom: boolean }) {
  const weight = useWeight();
  const queryClient = useQueryClient();
  const refresh = useRefreshPlan();
  const set = useMutation({
    mutationFn: (value: number | null) => strengthApi.setWeightStep(value),
    onSuccess: () => Promise.all([queryClient.invalidateQueries({ queryKey: ["maxes"] }), refresh()]),
  });
  const options = weight.unit === "lb" ? [1, 2.5, 5, 10].map((lb) => ({ label: `${lb} lb`, kg: Math.round(lb * KG_PER_LB * 1000) / 1000 })) : [0.5, 1, 1.25, 2.5, 5].map((kg) => ({ label: `${kg} kg`, kg }));
  const standard = weight.unit === "lb" ? DEFAULT_WEIGHT_STEP_LB * KG_PER_LB : DEFAULT_WEIGHT_STEP_KG;
  const close = (a: number, b: number) => Math.abs(a - b) < 0.01;
  return (
    <section className="card" aria-label="Weight step">
      <h2>Weight step</h2>
      <p className="hint small">Planned weights worked out from a max are rounded to this step: the smallest change your plates allow.</p>
      <div className="flex flex-wrap gap-1" role="group" aria-label="Round planned weights to">
        {options.map((option) => {
          const chosen = custom ? close(option.kg, stepKg) : close(option.kg, standard);
          return (
            <Button key={option.label} size="sm" variant={chosen ? "default" : "outline"} aria-pressed={chosen} disabled={set.isPending} onClick={() => set.mutate(close(option.kg, standard) ? null : option.kg)}>
              {option.label}
            </Button>
          );
        })}
      </div>
      {set.isError && <p role="alert">{problem(set.error)}</p>}
    </section>
  );
}

/** /train/maxes: one-rep maxes per exercise, the training max share, and the weight step. */
export function MaxesPage() {
  const weight = useWeight();
  const queryClient = useQueryClient();
  const refresh = useRefreshPlan();
  const data = useQuery({ queryKey: ["maxes"], queryFn: strengthApi.maxes });
  const [picking, setPicking] = useState(false);
  const [target, setTarget] = useState<{ exerciseId: string; name: string; max?: LiftMaxView } | null>(null);
  const remove = useMutation({
    mutationFn: (exerciseId: string) => strengthApi.removeMax(exerciseId),
    onSuccess: () => Promise.all([queryClient.invalidateQueries({ queryKey: ["maxes"] }), refresh()]),
  });
  if (data.isPending) return <Loading />;
  if (data.isError) return <LoadError what="your maxes" />;
  const pick = (hit: ExerciseHit) => {
    const existing = data.data.maxes.find((max) => max.exerciseId === hit.exerciseId);
    setTarget({ exerciseId: hit.exerciseId || hit.name, name: hit.name, ...(existing ? { max: existing } : {}) });
  };
  return (
    <>
      <h1>Maxes</h1>
      <p className="hint">Planned sets given as a percent of your max (for example “75% TM”) take their weight from here. When a max changes, the workouts still to come follow it.</p>
      {data.data.maxes.length ? (
        <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label="Your maxes">
          {data.data.maxes.map((max) => (
            <li key={max.exerciseId} className="card m-0 flex flex-col gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <strong className="min-w-0 flex-1">{max.name}</strong>
                <Button size="sm" variant="outline" onClick={() => setTarget({ exerciseId: max.exerciseId, name: max.name, max })}>
                  Change
                </Button>
                <Button size="sm" variant="ghost" aria-label={`Remove the max for ${max.name}`} onClick={() => remove.mutate(max.exerciseId)} disabled={remove.isPending}>
                  <Trash2 />
                </Button>
              </div>
              <p className="m-0">
                1RM {weight.show(max.oneRepMaxKg)} · training max {weight.show(max.trainingMaxKg)} ({max.trainingMaxPct}%)
              </p>
              <p className="hint small m-0">
                Since {dateLabel(max.effectiveFrom, "short")}
                {max.source === "assistant" ? ", set by your assistant" : ""}
                {max.estimatedFromHistory ? ` · your sets suggest about ${weight.show(max.estimatedFromHistory.kg)}` : ""}
              </p>
            </li>
          ))}
        </ul>
      ) : (
        <p>No maxes yet. Add the lifts you plan by percent, such as squat, bench press, deadlift and overhead press.</p>
      )}
      <p>
        <Button onClick={() => setPicking(true)}>
          <Plus /> Add a max
        </Button>
      </p>
      {remove.isError && <p role="alert">{problem(remove.error)}</p>}
      <WeightStep stepKg={data.data.weightStepKg} custom={data.data.customWeightStep} />
      <ExercisePicker open={picking} onOpenChange={setPicking} onPick={pick} title="Max for which exercise?" />
      <MaxDialog key={target?.exerciseId ?? "closed"} target={target} onClose={() => setTarget(null)} />
    </>
  );
}
