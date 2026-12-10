import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { GarminAttribution } from "../components/GarminAttribution.js";
import { type RampStatus, type Readiness, api } from "../api.js";
import { Stat } from "../charts.js";
import { dateLabel, distance, hoursMinutes } from "../format.js";
import { addDays, useUnits } from "../hooks.js";
import { LABELS } from "../labels.js";
import { type PlannedWorkout, planApi } from "../plan-api.js";
import { strengthApi } from "../strength-api.js";
import { FirstSteps } from "./FirstSteps.js";
import { ActivityTable, GetStarted, LoadError, Loading } from "./parts.js";
import { StatusBadge, totalsText } from "./plan-parts.js";
import { ActiveWorkoutCard, ProgramsLine, StrengthTodayCard, WeekStrip, isStrength } from "./train/TodayStrength.js";

const READINESS: Record<Readiness["status"], { title: string; tone: string }> = {
  ready: { title: "Ready to train", tone: "border-l-[var(--good)]" },
  normal: { title: "A normal day", tone: "border-l-[var(--link)]" },
  take_it_easy: { title: "Take it easy today", tone: "border-l-[var(--series-2)]" },
  not_enough_data: { title: "Not enough data yet", tone: "border-l-[var(--border)]" },
};

const RAMP: Record<RampStatus, string | null> = {
  easing: "Your training is easing off.",
  steady: "Your training is holding steady.",
  building: "Your training is building steadily.",
  too_fast: "Your training is rising faster than is usually wise. An easier day or two helps the body catch up.",
  not_enough_data: null,
};

/** Monday of the week a day falls in: weeks run Monday to Sunday, as in the plan. */
const mondayOf = (date: string) => addDays(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7));

/** How am I today: the readiness verdict in words, with its reasons. */
function HowYouAre({ readiness }: { readiness: Readiness | null }) {
  const status = readiness?.status ?? "not_enough_data";
  const { title, tone } = READINESS[status];
  return (
    <section className={`card border-l-4 ${tone}`} aria-label="How you are today">
      <h2>{title}</h2>
      {readiness && readiness.reasons.length > 0 ? (
        <ul className="m-0 pl-5">
          {readiness.reasons.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
      ) : (
        <p className="hint">
          This needs about two weeks of sleep, resting heart rate or heart-rate variability from a watch or ring, or a few check-ins with your assistant about how you feel.
        </p>
      )}
    </section>
  );
}

/** What is planned for today, or what comes next. */
function TodaysPlan({ today }: { today: string }) {
  const units = useUnits();
  const calendar = useQuery({ queryKey: ["calendar", today, addDays(today, 13)], queryFn: () => planApi.calendar(today, addDays(today, 13)) });
  if (!calendar.data) return null;
  const todays = calendar.data.planned.filter((workout) => workout.date === today);
  const next = calendar.data.planned.find((workout) => workout.date > today && workout.status === "planned");
  const line = (workout: PlannedWorkout) => (
    <li key={workout.id} className="flex flex-wrap items-baseline gap-x-2">
      <Link to="/plan/workouts/$id" params={{ id: workout.id }}>
        {workout.name}
      </Link>
      <StatusBadge status={workout.status} />
      <span className="hint small">{[workout.timeOfDay, totalsText(workout.planned, units, workout.sport)].filter(Boolean).join(" · ")}</span>
    </li>
  );
  const strength = todays.filter(isStrength);
  const others = todays.filter((workout) => !isStrength(workout));
  return (
    <section className="card" aria-label="Today's plan">
      <h2>Today's plan</h2>
      {strength.map((workout) => (
        <StrengthTodayCard key={workout.id} workout={workout} />
      ))}
      {todays.length > 0 ? (
        others.length > 0 && <ul className="m-0 list-none p-0">{others.map(line)}</ul>
      ) : next ? (
        <p>Nothing planned today.</p>
      ) : (
        <p className="hint">Nothing planned. Ask your assistant for a plan, for example “plan my next two weeks of running, three runs a week”.</p>
      )}
      {next && (
        <p className="hint">
          Next: <Link to="/plan/workouts/$id" params={{ id: next.id }}>{next.name}</Link> on {dateLabel(next.date)}.
        </p>
      )}
      <WeekStrip today={today} />
      <ProgramsLine />
      <p className="hint small mb-0">
        <Link to="/train">Strength workouts</Link>: start one without a plan, or from a saved workout.
      </p>
    </section>
  );
}

/** This week so far, against what the plan has for it, and whether training is building or easing. */
function ThisWeek({ today, ramp }: { today: string; ramp: RampStatus }) {
  const units = useUnits();
  const monday = mondayOf(today);
  const week = useQuery({ queryKey: ["training-load", "week", monday, today], queryFn: () => api.trainingLoad({ from: monday, to: today }) });
  const plan = useQuery({ queryKey: ["plan", "overview", undefined], queryFn: () => planApi.overview() });
  if (!week.data) return null;
  const sports = week.data.bySport;
  const count = sports.reduce((sum, sport) => sum + sport.count, 0);
  const time = sports.reduce((sum, sport) => sum + sport.movingTimeS, 0);
  const metres = sports.reduce((sum, sport) => sum + sport.distanceM, 0);
  const planned = plan.data?.weeks.find((entry) => entry.weekStart === monday);
  const rampText = RAMP[ramp];
  return (
    <section className="card" aria-label="This week">
      <h2>This week</h2>
      <div className="stats">
        <Stat label="Time" value={hoursMinutes(time)} note={planned?.plannedDurationS ? `of about ${hoursMinutes(planned.plannedDurationS)} planned` : "since Monday"} />
        <Stat label="Sessions" value={String(count)} note={planned ? `of ${planned.workouts} planned` : undefined} />
        {metres > 0 && <Stat label="Distance" value={distance(metres, units)} />}
      </div>
      {rampText && <p className="hint">{rampText}</p>}
    </section>
  );
}

/** Fitness, tiredness and freshness today, each with what it means. The chart is under Progress. */
function FitnessNumbers() {
  const load = useQuery({ queryKey: ["training-load"], queryFn: () => api.trainingLoad() });
  const latest = load.data?.days.at(-1);
  if (!load.data) return null;
  if (!latest || !load.data.days.some((day) => day.fitness > 0 || day.trainingStress > 0)) {
    return (
      <section className="card" aria-label="Fitness">
        <h2>Fitness</h2>
        <p className="hint">
          No training load yet. A workout is scored when it has heart rate and your threshold heart rate is known, power and your FTP, or pace and your threshold pace, or when you tell your assistant how hard it felt. Ask your assistant to set your thresholds; earlier workouts are then scored too.
        </p>
      </section>
    );
  }
  return (
    <section className="card" aria-label="Fitness">
      <h2>Fitness</h2>
      <div className="stats">
        <Stat label={LABELS.fitness.label} value={latest.fitness.toFixed(0)} note={LABELS.fitness.hint} />
        <Stat label={LABELS.fatigue.label} value={latest.fatigue.toFixed(0)} note={LABELS.fatigue.hint} />
        <Stat label={LABELS.form.label} value={`${latest.form > 0 ? "+" : ""}${latest.form.toFixed(0)}`} note={LABELS.form.hint} />
      </div>
      <p>
        <Link to="/progress" hash="fitness">
          See how it changed
        </Link>
      </p>
    </section>
  );
}

/** How am I today, what is next, how is the week going, and what did I do lately. */
export function TodayPage() {
  const units = useUnits();
  const readiness = useQuery({ queryKey: ["readiness"], queryFn: api.readiness });
  const recent = useQuery({ queryKey: ["activities", "recent"], queryFn: () => api.activities({ limit: 5, offset: 0 }) });
  const today = readiness.data?.today;
  // Someone who only follows planned strength workouts has no activities yet, but has a day to show.
  const upcoming = useQuery({ queryKey: ["calendar", today, today && addDays(today, 13)], queryFn: () => planApi.calendar(today!, addDays(today!, 13)), enabled: Boolean(today) });
  const active = useQuery({ queryKey: ["strength-session"], queryFn: strengthApi.active });

  if (readiness.isPending || recent.isPending || (today && upcoming.isPending) || active.isPending) return <Loading />;
  if (readiness.isError || recent.isError) return <LoadError what="today" />;
  const hasActivities = recent.data.total > 0;
  const hasPlan = (upcoming.data?.planned.length ?? 0) > 0 || Boolean(active.data?.session);
  if (!hasActivities && !hasPlan)
    return (
      <>
        <FirstSteps title="Welcome to Supabody" fallback={<GetStarted title="Welcome to Supabody" />} />
        <section className="card" aria-label="Strength training">
          <h2>Lifting weights?</h2>
          <p className="m-0">
            You need no device for it: <Link to="/train">start a workout</Link>, let your assistant plan one, or follow a ready-made program.
          </p>
          <ProgramsLine />
        </section>
      </>
    );

  return (
    <>
      <h1>Today</h1>
      <p className="hint -mt-2">{dateLabel(readiness.data.today)}</p>
      <GarminAttribution derived />
      <FirstSteps title="Finish setting up" hasData={hasActivities} />
      <ActiveWorkoutCard />
      <HowYouAre readiness={readiness.data.readiness} />
      <TodaysPlan today={readiness.data.today} />
      <ThisWeek today={readiness.data.today} ramp={readiness.data.ramp.status} />
      <FitnessNumbers />
      {hasActivities && (
        <section className="card" aria-label="Recent activities">
          <h2>Recent activities</h2>
          <GarminAttribution sources={recent.data.activities.map((activity) => activity.source)} />
          <ActivityTable activities={recent.data.activities} units={units} />
          <p>
            <Link to="/activities">{recent.data.total === 1 ? "See it in the activity list" : `All ${recent.data.total} activities`}</Link>
          </p>
        </section>
      )}
    </>
  );
}
