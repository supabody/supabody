import { useIsFetching, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { GarminAttribution } from "../components/GarminAttribution.js";
import { api } from "../api.js";
import { SERIES, TrendChart } from "../charts.js";
import { dateLabel } from "../format.js";
import { LABELS } from "../labels.js";
import { BodySections } from "./BodyPage.js";
import { RecoverySection } from "./HealthPage.js";
import { StrengthProgressSection } from "./StrengthSection.js";
import { TrainingSections } from "./TrainingPage.js";
import { MuscleSection } from "./train/progress-parts.js";
import { GetStarted } from "./parts.js";

const LOAD_SERIES = [
  { key: "fitness", label: LABELS.fitness.label, color: SERIES[0], digits: 1 },
  { key: "fatigue", label: LABELS.fatigue.label, color: SERIES[1], digits: 1 },
  { key: "form", label: LABELS.form.label, color: SERIES[2], digits: 1 },
];

/** Fitness, fatigue and form over the last months. Nothing at all before the first scored workout. */
function FitnessSection() {
  const load = useQuery({ queryKey: ["training-load"], queryFn: () => api.trainingLoad() });
  if (!load.data) return null;
  const days = load.data.days;
  if (!days.some((day) => day.fitness > 0 || day.trainingStress > 0)) return null;
  return (
    <section id="fitness" data-progress-section="Fitness" aria-label="Fitness" className="card">
      <TrendChart
        title="Training load"
        subtitle={`${dateLabel(days[0]!.date, "short")} to ${dateLabel(load.data.to, "short")}, training load per day`}
        data={days as never}
        xKey="date"
        xFormat={(date) => dateLabel(String(date), "short")}
        series={LOAD_SERIES}
        height={260}
        zeroLine
      >
        <p className="hint small">
          Fitness and tiredness are running averages of your daily training load, over 6 weeks and over 1 week. Freshness is fitness minus tiredness: below zero means you are carrying fatigue. {LABELS.load.hint}.
        </p>
      </TrendChart>
    </section>
  );
}

/**
 * Am I getting better? Each section shows only when it has something to show, so a runner
 * never sees power and a lifter never sees pace. Jump links list the sections present.
 */
export function ProgressPage() {
  const container = useRef<HTMLDivElement>(null);
  const [present, setPresent] = useState<Array<{ id: string; label: string }>>([]);
  const fetching = useIsFetching();

  // Sections load on their own; the links follow what is on the page.
  useEffect(() => {
    const node = container.current;
    if (!node) return;
    const read = () => {
      const found = [...node.querySelectorAll<HTMLElement>("[data-progress-section]")].map((element) => ({ id: element.id, label: element.dataset.progressSection! }));
      setPresent((current) => (current.map((item) => item.id).join() === found.map((item) => item.id).join() ? current : found));
    };
    read();
    const observer = new MutationObserver(read);
    observer.observe(node, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, []);

  // A link from elsewhere (an old bookmark, an assistant's answer) may point at a section by its hash.
  useEffect(() => {
    const hash = window.location.hash.slice(1);
    if (hash && present.some((item) => item.id === hash)) document.getElementById(hash)?.scrollIntoView();
  }, [present]);

  return (
    <>
      <h1>Progress</h1>
      <GarminAttribution derived />
      {present.length > 1 && (
        <nav aria-label="Sections" className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-sm">
          {present.map((item) => (
            <a key={item.id} href={`#${item.id}`}>
              {item.label}
            </a>
          ))}
        </nav>
      )}
      <div ref={container}>
        <FitnessSection />
        <TrainingSections />
        <StrengthProgressSection />
        <MuscleSection />
        <RecoverySection />
        <BodySections />
      </div>
      {fetching === 0 && present.length === 0 && (
        <GetStarted title="Nothing to show yet">
          <p>Your fitness, personal bests, time in zones, recovery and body measurements show up here once a connected device or your assistant records them.</p>
        </GetStarted>
      )}
    </>
  );
}
