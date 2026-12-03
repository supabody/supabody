import { type DateOrder, type DiaryField, type DiaryPreview, type EnergyUnit, IMPORT_APPS, IMPORT_APP_NAMES, type ImportApp, type ImportMeal, readDate } from "@dynadash/shared/diary";
import type { MealImportSetup } from "@dynadash/shared/widgets";
import { type ChangeEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { ToolRefusedError } from "../../lib/bridge.js";
import { dateSpan, isRecord, labelOf, longDate, unitOf, withUnit } from "../../lib/format.js";
import type { HostAccess, ViewProps } from "../../lib/host.js";
import { common, fill } from "../../lib/strings.js";
import { Card, Segmented, type Stat, Stats } from "../../lib/ui.js";
import {
  type Choices, DEFAULT_SETUP, EMPTY_CHECK, EMPTY_IMPORT, LISTED, type LineNote, MAX_FILE_BYTES, NO_CHOICES, type Run, type ServerPreview, addCheck, addImport, alcoholLeftOut, briefMeal, differingDate, fieldGroups, fromToolInput, modelNote,
  needsDateOrder, notUsableReason, planParts, readFile, readServerPreview, readSetup, userNotes, withColumn,
} from "./model.js";
import { strings } from "./strings.js";

/**
 * The food-diary importer. Unlike the other widgets it acts: it reads a file the user
 * picks, asks Dynadash (through the host) which meals are new, and, only when the user
 * presses the import button, sends the meals part by part.
 *
 * `Screen` draws one state and knows nothing of the host; `View` holds the state and
 * does the work.
 */

type ImportData = Record<string, unknown>;
/** The result of start_meal_import, or of preview_meal_import. */
const accepts = (value: unknown): value is ImportData => isRecord(value) && (typeof value.importer === "string" || (typeof value.usable === "boolean" && typeof value.wouldImport === "number"));

export interface SourceFile {
  name: string | null;
  origin: "device" | "assistant";
}

export interface ScreenState {
  setup: MealImportSetup;
  /** False when the host relays no tool calls: nothing can be checked or saved from here. */
  canCallTools: boolean;
  file: SourceFile | null;
  reading: boolean;
  fileError: string | null;
  choices: Choices;
  preview: DiaryPreview | null;
  /** The assistant's own preview, shown when the text of its file did not reach the view. */
  serverPreview: ServerPreview | null;
  run: Run | null;
}

export interface ScreenActions {
  chooseFile(file: File): void;
  changeChoices(choices: Choices): void;
  check(): void;
  cancelCheck(): void;
  /** Starts the import. Called from the import button and from nothing else. */
  confirmImport(): void;
  stop(): void;
  resume(): void;
  backToReview(): void;
  startOver(): void;
}

const megabytes = (bytes: number) => (bytes / (1024 * 1024)).toLocaleString("en-GB", { maximumFractionDigits: 1 });
const whole = (value: number) => value.toLocaleString("en-GB");

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="part">
      <h2 tabIndex={-1}>{title}</h2>
      {children}
    </section>
  );
}

function FilePicker({ onFile, label, disabled }: { onFile: (file: File) => void; label: string; disabled?: boolean }) {
  const change = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    // The same file can be chosen again after a correction on disk.
    event.target.value = "";
    if (file) onFile(file);
  };
  return (
    <label className="file">
      <span>{label}</span>
      <input type="file" accept=".csv,.tsv,.txt,text/csv,text/plain,text/tab-separated-values" disabled={disabled} onChange={change} />
      <span className="note">{fill(strings.chooseHint, { max: megabytes(MAX_FILE_BYTES) })}</span>
    </label>
  );
}

function LineList({ title, notes, total }: { title: string; notes: LineNote[]; total: number }) {
  if (total === 0) return null;
  return (
    <details className="fold" open={total <= 8}>
      <summary>{fill(title, { n: whole(total) })}</summary>
      <ul className="lines">
        {notes.map((note, index) => (
          <li key={`${note.line}-${index}`}>
            <span className="line-no">{fill(strings.line, { n: note.line })}</span>
            <span>{note.text}</span>
          </li>
        ))}
      </ul>
      {total > notes.length ? <p className="note">{fill(strings.problemsMore, { n: whole(total - notes.length) })}</p> : null}
    </details>
  );
}

/** The file as it was understood, with the controls to correct that. */
function Review({ state, actions }: { state: ScreenState; actions: ScreenActions }) {
  const preview = state.preview!;
  const { setup, choices } = state;
  const busy = state.reading;
  const change = (patch: Partial<Choices>) => actions.changeChoices({ ...choices, ...patch });
  const openDate = needsDateOrder(preview);
  const reason = notUsableReason(preview);
  const dateColumn = preview.columns.find((column) => column.field === "date");
  const differing = openDate ? differingDate(preview) : null;
  const firstDate = readDate(dateColumn?.example ?? undefined, preview.settings.dateOrder);
  const alcohol = alcoholLeftOut(preview, setup);
  const groups = fieldGroups(setup);
  const read = preview.columns.filter((column) => column.field !== null).length;
  const { counts, skipped } = preview;
  const leftOut = (["blank", "totals", "deleted"] as const).flatMap((key) => (skipped[key] ? [fill(strings.leftOut[key], { n: whole(skipped[key]) })] : []));
  const orders: DateOrder[] = ["ymd", "dmy", "mdy"];
  const { splitDates } = planParts(preview.meals);

  const found: Stat[] = [
    { label: strings.meals, value: whole(counts.meals) },
    // A file of meal totals has no food lines to count.
    ...(counts.items ? [{ label: strings.items, value: whole(counts.items) }] : []),
    { label: strings.days, value: whole(counts.days) },
    ...(counts.from && counts.to ? [{ label: strings.span, value: dateSpan(counts.from, counts.to) }] : []),
    ...(preview.columns.some((column) => column.field === "energyKcal") ? [{ label: strings.energyTotal, value: withUnit(counts.energyKcal, "kcal") }] : []),
    ...(leftOut.length ? [{ label: strings.linesLeftOut, value: leftOut.join(", ") }] : []),
  ];

  return (
    <>
      <Section title={strings.fileHeading}>
        <Stats
          items={[
            { label: strings.app, value: preview.appName ?? strings.appUnknown },
            { label: strings.dataLines, value: whole(preview.file.dataLines) },
            { label: strings.separator, value: strings.separators[preview.file.delimiter] ?? preview.file.delimiter },
            { label: strings.numbers, value: preview.file.decimalComma ? "12,5" : "12.5" },
            { label: strings.timeZone, value: setup.timeZone },
          ]}
        />
        {setup.timeZone === "UTC" && preview.meals.some((meal) => meal.time !== undefined && meal.timeZone === undefined && meal.utcOffsetMinutes === undefined) ? <p className="say">{strings.timeZoneUtc}</p> : null}
        <label className="field stacked">
          <span>{strings.appChoice}</span>
          <select value={choices.app ?? ""} disabled={busy} onChange={(event) => change({ app: (event.target.value || undefined) as ImportApp | undefined })}>
            <option value="">{strings.appAuto}</option>
            {IMPORT_APPS.map((app) => (
              <option key={app} value={app}>
                {IMPORT_APP_NAMES[app]}
              </option>
            ))}
          </select>
          <span className="note">{strings.appChoiceHint}</span>
        </label>
      </Section>

      <Section title={strings.readHeading}>
        <div className="setting">
          <span className="setting-name">{strings.dateOrder}</span>
          <Segmented
            label={strings.dateOrder}
            choices={orders.map((value) => ({ value, label: strings.dateOrders[value]! }))}
            value={openDate ? null : preview.settings.dateOrder}
            disabled={busy}
            onChange={(dateOrder) => change({ dateOrder })}
          />
          {openDate ? (
            <p className="say" role="alert">
              {strings.dateAmbiguous}
            </p>
          ) : null}
          {differing ? <p className="note">{fill(strings.dateDiffers, { dmy: longDate(differing.dmy), mdy: longDate(differing.mdy) })}</p> : null}
          {dateColumn?.example && !openDate ? (
            <p className="note">
              {fill(strings.dateExample, { raw: dateColumn.example })} · {fill(strings.dateReads, { label: strings.dateOrders[preview.settings.dateOrder]!, date: firstDate ? longDate(firstDate.date) : strings.dateNotReal })}
            </p>
          ) : null}
        </div>
        {preview.columns.some((column) => column.field === "energyKcal") ? (
          <div className="setting">
            <span className="setting-name">{strings.energyUnit}</span>
            <Segmented<EnergyUnit> label={strings.energyUnit} choices={[{ value: "kcal", label: "kcal" }, { value: "kJ", label: "kJ" }]} value={preview.settings.energyUnit} disabled={busy} onChange={(energyUnit) => change({ energyUnit })} />
            <p className="note">{strings.energyFrom[preview.settings.energyUnitFrom]}</p>
          </div>
        ) : null}
        <div className="setting">
          <span className="setting-name">{strings.grouping}</span>
          <Segmented
            label={strings.grouping}
            choices={(["meals", "lines"] as const).map((value) => ({ value, label: strings.groupings[value]! }))}
            value={preview.settings.grouping}
            disabled={busy}
            onChange={(grouping) => change({ grouping })}
          />
          <p className="note">{strings.groupingHint}</p>
        </div>
      </Section>

      <details className="fold" open={preview.columns.length <= 24 || reason !== null}>
        <summary>
          {strings.columnsHeading} <span className="note">· {fill(strings.columnsSummary, { read, total: preview.columns.length })}</span>
        </summary>
        {alcohol !== null ? <p className="say">{fill(strings.alcoholOff, { header: `"${alcohol}"` })}</p> : null}
        <ul className="columns">
          {preview.columns.map((column) => {
            const name = column.header || fill(strings.columnUnnamed, { n: column.index + 1 });
            return (
              <li key={column.index}>
                <span className="column-name">
                  <b>{name}</b>
                  <span className="note">{column.example === null ? strings.columnEmpty : fill(strings.columnExample, { example: column.example.slice(0, 40) })}</span>
                </span>
                <select
                  aria-label={fill(strings.columnReadAs, { header: name })}
                  value={column.field ?? ""}
                  disabled={busy}
                  onChange={(event) => actions.changeChoices(withColumn(choices, preview, column.index, (event.target.value || null) as DiaryField | null))}
                >
                  <option value="">{strings.notImported}</option>
                  {groups.map((group) => (
                    <optgroup key={group.group} label={strings.fieldGroups[group.group]}>
                      {group.fields.map((field) => (
                        <option key={field.value} value={field.value}>
                          {field.label}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              </li>
            );
          })}
        </ul>
      </details>

      {openDate ? null : (
        <>
          <Section title={strings.foundHeading}>
            {reason !== null ? (
              <p className="say" role="alert">
                {strings.notUsable[reason]}
              </p>
            ) : (
              <Stats items={found} />
            )}
            <ul className="plain notes" aria-label={strings.notesHeading}>
              {counts.withoutTime ? <li>{fill(strings.withoutTime, { n: whole(counts.withoutTime), total: whole(counts.meals) })}</li> : null}
              {counts.withoutEnergy && preview.columns.some((column) => column.field === "energyKcal") ? <li>{fill(strings.withoutEnergy, { n: whole(counts.withoutEnergy) })}</li> : null}
              {preview.repeatsInFile ? <li>{fill(strings.repeats, { n: whole(preview.repeatsInFile) })}</li> : null}
              {splitDates.length ? <li>{fill(strings.splitDates, { dates: splitDates.slice(0, 5).join(", ") })}</li> : null}
              {userNotes(preview).map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          </Section>

          <LineList title={strings.problemsHeading} total={preview.problems.length} notes={preview.problems.slice(0, LISTED).map((problem) => ({ line: problem.line, text: problem.message }))} />

          {preview.meals.length ? (
            <details className="fold" open>
              <summary>{strings.sampleHeading}</summary>
              <ul className="sample">
                {preview.meals.slice(0, 5).map((meal) => (
                  <SampleMeal key={meal.line} meal={meal} setup={setup} />
                ))}
              </ul>
            </details>
          ) : null}
        </>
      )}

      <div className="actions">
        <button type="button" className="primary" disabled={busy || openDate || reason !== null} onClick={actions.check}>
          {strings.check}
        </button>
        <span className="note">{busy ? strings.reading : strings.checkHint}</span>
      </div>
      <FilePicker onFile={actions.chooseFile} label={strings.chooseAnother} disabled={busy} />
    </>
  );
}

function SampleMeal({ meal, setup }: { meal: ImportMeal; setup: MealImportSetup }) {
  const brief = briefMeal(meal, setup);
  const type = brief.mealType ? (common.mealTypes[brief.mealType] ?? brief.mealType) : strings.sampleNoType;
  return (
    <li>
      <p>
        <b>{longDate(brief.date)}</b> · {brief.time ?? strings.sampleNoTime} · {type}
        {brief.name ? ` · ${brief.name}` : ""} <span className="note">({fill(strings.line, { n: brief.line }).toLowerCase()})</span>
      </p>
      <p className="note">
        {brief.totalsOnly ? strings.sampleTotalsOnly : brief.items.join(", ")}
        {brief.moreItems ? ` ${fill(strings.sampleMoreItems, { n: brief.moreItems })}` : ""}
      </p>
      <p className="figures">
        {brief.figures
          .map((figure) => `${labelOf(figure.key)} ${figure.value === null ? common.notRecorded : `${figure.partial ? `${common.atLeast} ` : ""}${withUnit(figure.value, unitOf(figure.key))}`}`)
          .join(" · ")}
      </p>
    </li>
  );
}

function importStats(run: Run): Stat[] {
  const { result } = run;
  return [
    { label: strings.imported, value: whole(result.imported) },
    { label: strings.already, value: whole(result.already) },
    ...(result.deletedEarlier ? [{ label: strings.deletedEarlier, value: whole(result.deletedEarlier) }] : []),
    { label: strings.notSaved, value: whole(result.notSaved) },
    ...(result.from && result.to ? [{ label: strings.spanSaved, value: dateSpan(result.from, result.to) }] : []),
    ...(result.changeIds.length === 1 ? [{ label: strings.change, value: String(result.changeIds[0]) }] : []),
  ];
}

/** What was saved, which meals were not, and how to take it back. */
function Outcome({ run }: { run: Run }) {
  const { result } = run;
  const rows = result.rows.map((row) => ({ line: row.line, text: `${strings.rowStatus[row.status] ?? row.status}${row.text ? `: ${row.text}` : ""}` }));
  return (
    <>
      <Stats items={importStats(run)} />
      {result.deletedEarlier ? <p className="note">{strings.deletedEarlierNote}</p> : null}
      <LineList title={strings.rowsHeading} total={result.already + result.deletedEarlier + result.notSaved} notes={rows.slice(0, LISTED)} />
      {result.changeIds.length === 1 ? <p className="say">{fill(strings.undo, { id: result.changeIds[0]! })}</p> : null}
      {result.changeIds.length > 1 ? <p className="say">{fill(strings.undoMany, { ids: result.changeIds.join(", ") })}</p> : null}
      <Told run={run} />
    </>
  );
}

/** The words the model was given about the outcome; where the host takes none, they are for the user to pass on. */
function Told({ run }: { run: Run }) {
  if (!run.note) return null;
  return (
    <div className="told">
      <p className="note">{run.note.sent ? strings.toldModel : strings.notToldModel}</p>
      <blockquote>{run.note.text}</blockquote>
    </div>
  );
}

function RunScreen({ state, actions }: { state: ScreenState; actions: ScreenActions }) {
  const run = state.run!;
  const part = Math.min(run.partsDone + 1, run.parts);
  switch (run.phase) {
    case "checking":
      return (
        <Section title={strings.check}>
          <p role="status">{fill(strings.checking, { done: part, parts: run.parts })}</p>
          <progress aria-label={strings.check} max={run.parts} value={run.partsDone} />
          <div className="actions">
            <button type="button" className="quiet" onClick={actions.cancelCheck}>
              {strings.cancelCheck}
            </button>
          </div>
        </Section>
      );
    case "check_interrupted":
      return (
        <Section title={strings.check}>
          <p className="say" role="alert">
            {fill(strings.checkInterrupted, { message: run.message ?? "" })}
          </p>
          <div className="actions">
            <button type="button" className="primary" onClick={actions.check}>
              {strings.retryCheck}
            </button>
            <button type="button" className="quiet" onClick={actions.backToReview}>
              {strings.back}
            </button>
          </div>
        </Section>
      );
    case "checked": {
      const { check } = run;
      return (
        <Section title={strings.checkedHeading}>
          <Stats
            items={[
              { label: strings.fresh, value: whole(check.fresh) },
              { label: strings.already, value: whole(check.already) },
              ...(check.deletedEarlier ? [{ label: strings.deletedEarlier, value: whole(check.deletedEarlier) }] : []),
              { label: strings.cannotImport, value: whole(check.problemCount + (state.preview?.problems.length ?? 0)) },
            ]}
          />
          {check.deletedEarlier ? <p className="note">{strings.deletedEarlierNote}</p> : null}
          <LineList title={strings.mealProblemsHeading} total={check.problemCount} notes={check.problems} />
          <p className="say">{check.fresh > 0 ? strings.nothingSaved : strings.nothingNew}</p>
          <div className="actions">
            {check.fresh > 0 ? (
              <button type="button" className="primary" onClick={actions.confirmImport}>
                {check.fresh === 1 ? strings.confirmOne : fill(strings.confirm, { n: whole(check.fresh) })}
              </button>
            ) : null}
            <button type="button" className="quiet" onClick={actions.backToReview}>
              {strings.back}
            </button>
          </div>
          {check.fresh > 0 ? <p className="note">{strings.confirmHint}</p> : null}
        </Section>
      );
    }
    case "importing":
      return (
        <Section title={strings.importingHeading}>
          <p role="status">{fill(strings.importing, { done: run.partsDone, parts: run.parts })}</p>
          <progress aria-label={strings.progressLabel} max={run.parts} value={run.partsDone} />
          <Stats items={importStats(run)} />
          <div className="actions">
            <button type="button" className="quiet" disabled={run.stopAsked || run.partsDone + 1 >= run.parts} onClick={actions.stop}>
              {run.stopAsked ? strings.stopping : strings.stop}
            </button>
          </div>
        </Section>
      );
    case "stopped":
      return (
        <Section title={strings.stoppedHeading}>
          <p className="say">{fill(strings.stoppedLead, { done: run.partsDone, parts: run.parts })}</p>
          <Outcome run={run} />
          <div className="actions">
            <button type="button" className="primary" onClick={actions.resume}>
              {fill(strings.resume, { n: part, parts: run.parts })}
            </button>
          </div>
        </Section>
      );
    case "interrupted":
      return (
        <Section title={fill(strings.interruptedHeading, { n: part })}>
          <p className="say" role="alert">
            {fill(strings.interruptedLead, { message: run.message ?? "" })}
          </p>
          <Outcome run={run} />
          <div className="actions">
            <button type="button" className="primary" onClick={actions.resume}>
              {fill(strings.retry, { n: part })}
            </button>
          </div>
        </Section>
      );
    case "refused":
      // The tool said no: its own words, what was saved before, and nothing to press.
      return (
        <Section title={strings.refusedHeading}>
          <p className="say" role="alert">
            {run.message}
          </p>
          {run.wrote && run.partsDone > 0 ? (
            <>
              <p className="note">{strings.refusedAfter}</p>
              <Outcome run={run} />
            </>
          ) : (
            <>
              <p className="note">{strings.refusedBefore}</p>
              <Told run={run} />
            </>
          )}
        </Section>
      );
    case "done":
      return (
        <Section title={strings.doneHeading}>
          <Outcome run={run} />
          <div className="actions">
            <button type="button" className="quiet" onClick={actions.startOver}>
              {strings.another}
            </button>
          </div>
        </Section>
      );
  }
}

export function Screen({ state, actions }: { state: ScreenState; actions: ScreenActions }) {
  const { setup, file, preview } = state;
  const subtitle = file ? `${file.origin === "assistant" ? strings.fromAssistant : strings.fromDevice}${file.name ? ` · ${file.name}` : ""}` : undefined;
  let body: ReactNode;
  if (setup.blocked !== null) {
    body = (
      <Section title={strings.blockedHeading}>
        <p className="say" role="alert">
          {setup.blocked}
        </p>
      </Section>
    );
  } else if (!state.canCallTools) {
    body = <p className="say">{strings.noRelay}</p>;
  } else if (state.run) {
    body = <RunScreen state={state} actions={actions} />;
  } else if (preview) {
    body = <Review state={state} actions={actions} />;
  } else {
    const server = state.serverPreview;
    body = (
      <>
        {server ? (
          <Section title={strings.assistantSummary}>
            <p className="say">{strings.assistantTextMissing}</p>
            <Stats
              items={[
                { label: strings.app, value: server.appName ?? strings.appUnknown },
                ...(server.meals === null ? [] : [{ label: strings.meals, value: whole(server.meals) }]),
                ...(server.from && server.to ? [{ label: strings.span, value: dateSpan(server.from, server.to) }] : []),
                { label: strings.fresh, value: whole(server.wouldImport) },
                { label: strings.already, value: whole(server.alreadyImported) },
              ]}
            />
          </Section>
        ) : (
          <p className="lead">{strings.chooseLead}</p>
        )}
        {state.fileError ? (
          <p className="say" role="alert">
            {state.fileError}
          </p>
        ) : null}
        {state.reading ? <p role="status">{strings.reading}</p> : <FilePicker onFile={actions.chooseFile} label={strings.chooseLabel} />}
      </>
    );
  }
  return (
    <Card title={strings.title} subtitle={subtitle}>
      <div className="import">{body}</div>
    </Card>
  );
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function View({ data, prefs, host }: ViewProps<ImportData>) {
  const setup = readSetup(data.setup) ?? readSetup(prefs.extra.setup) ?? DEFAULT_SETUP;
  const [file, setFile] = useState<SourceFile | null>(null);
  const [reading, setReading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [choices, setChoices] = useState<Choices>(NO_CHOICES);
  const [preview, setPreview] = useState<DiaryPreview | null>(null);
  const [run, setRun] = useState<Run | null>(null);

  // What the passes work on. Kept beside the state so a pass that is under way sees the latest.
  const input = useRef<string | Uint8Array | null>(null);
  const live = useRef<{ run: Run | null; chunks: ImportMeal[][]; app: ImportApp; pass: number }>({ run: null, chunks: [], app: "other", pass: 0 });
  const hostRef = useRef<HostAccess | undefined>(host);
  hostRef.current = host;
  const setupRef = useRef(setup);
  setupRef.current = setup;
  const update = useCallback((patch: Partial<Run>) => {
    if (!live.current.run) return;
    live.current.run = { ...live.current.run, ...patch };
    setRun(live.current.run);
  }, []);
  // A pass that is still waiting for an answer when the view goes away, or the file changes, is dropped.
  useEffect(() => () => void (live.current.pass += 1), []);

  const load = useCallback((source: string | Uint8Array, next: Choices, from?: SourceFile) => {
    const size = typeof source === "string" ? source.length : source.byteLength;
    const apply = () => {
      const outcome = readFile(source, next, setupRef.current);
      setReading(false);
      if ("error" in outcome) {
        // A file that cannot be read replaces nothing that was shown.
        if (from) setFileError(outcome.error);
        return;
      }
      input.current = source;
      setFileError(null);
      setChoices(next);
      setPreview(outcome.preview);
      if (from) setFile(from);
    };
    // A long file takes a moment: say so first, then read.
    if (size > 150_000) {
      setReading(true);
      window.setTimeout(apply, 30);
    } else apply();
  }, []);

  const chooseFile = useCallback(
    (chosen: File) => {
      live.current.pass += 1;
      live.current.run = null;
      setRun(null);
      if (chosen.size > MAX_FILE_BYTES) return setFileError(fill(strings.tooLarge, { size: megabytes(chosen.size), max: megabytes(MAX_FILE_BYTES) }));
      if (chosen.size === 0) return setFileError(strings.emptyFile);
      setFileError(null);
      setReading(true);
      chosen.arrayBuffer().then(
        (buffer) => load(new Uint8Array(buffer), NO_CHOICES, { name: chosen.name, origin: "device" }),
        () => {
          setReading(false);
          setFileError(strings.unreadable);
        },
      );
    },
    [load],
  );

  // The file the assistant passed to preview_meal_import is shown as soon as its text arrives. Showing is all that happens by itself.
  const passed = typeof data.importer === "string" ? null : fromToolInput(host?.toolInput ?? null);
  const adopted = useRef(false);
  useEffect(() => {
    if (!passed || adopted.current || input.current !== null) return;
    adopted.current = true;
    if (passed.csv.length > MAX_FILE_BYTES) return;
    load(passed.csv, passed.choices, { name: null, origin: "assistant" });
  }, [passed, load]);

  const finish = useCallback(
    (patch: Partial<Run>) => {
      update(patch);
      const ended = live.current.run;
      if (!ended) return;
      const pass = live.current.pass;
      const text = modelNote(ended, IMPORT_APP_NAMES[live.current.app]);
      const access = hostRef.current;
      const record = (sent: boolean) => live.current.pass === pass && update({ note: { text, sent } });
      if (access?.canTellModel) access.tellModel(text).then(() => record(true), () => record(false));
      else record(false);
    },
    [update],
  );

  const check = useCallback(async () => {
    const access = hostRef.current;
    if (!preview || !access) return;
    const { chunks, splitDates } = planParts(preview.meals);
    const pass = (live.current.pass += 1);
    const app = choices.app ?? preview.app ?? "other";
    live.current = { ...live.current, chunks, app, run: { phase: "checking", parts: chunks.length, partsDone: 0, splitDates, check: EMPTY_CHECK, result: EMPTY_IMPORT, message: null, wrote: false, stopAsked: false, note: null } };
    setRun(live.current.run);
    let tally = EMPTY_CHECK;
    for (const [index, chunk] of chunks.entries()) {
      try {
        const answer = await access.callTool("preview_meal_import", { meals: chunk, app }, 60_000);
        if (live.current.pass !== pass) return;
        tally = addCheck(tally, answer.structuredContent);
        update({ check: tally, partsDone: index + 1 });
      } catch (error) {
        if (live.current.pass !== pass) return;
        return update(error instanceof ToolRefusedError ? { phase: "refused", message: message(error) } : { phase: "check_interrupted", message: message(error) });
      }
    }
    update({ phase: "checked", partsDone: 0 });
  }, [preview, choices.app, update]);

  /** Sends the parts from `first` on. Reached only from the import button and the buttons that continue an import the user started. */
  const send = useCallback(
    async (first: number) => {
      const access = hostRef.current;
      const { chunks, app, pass } = live.current;
      if (!access || !live.current.run) return;
      update({ phase: "importing", partsDone: first, message: null, wrote: true, stopAsked: false, note: null });
      for (let index = first; index < chunks.length; index += 1) {
        const importId = live.current.run.result.importId;
        try {
          const answer = await access.callTool("import_meals", { meals: chunks[index], app, expectedCount: chunks[index]!.length, ...(importId ? { importId } : {}) }, 120_000);
          if (live.current.pass !== pass) return;
          update({ result: addImport(live.current.run.result, answer.structuredContent), partsDone: index + 1 });
        } catch (error) {
          if (live.current.pass !== pass) return;
          return finish(error instanceof ToolRefusedError ? { phase: "refused", message: message(error) } : { phase: "interrupted", message: message(error) });
        }
        if (live.current.run.stopAsked && index + 1 < chunks.length) return finish({ phase: "stopped" });
      }
      finish({ phase: "done" });
    },
    [update, finish],
  );

  // Each step of a pass replaces what was on screen; a keyboard or screen-reader user is taken to its heading.
  const phase = run?.phase ?? null;
  const lastPhase = useRef(phase);
  useEffect(() => {
    if (lastPhase.current === phase) return;
    lastPhase.current = phase;
    if (phase !== "checking" && phase !== "importing") document.querySelector<HTMLElement>(".import h2")?.focus();
  }, [phase]);

  const backToReview = useCallback(() => {
    live.current.pass += 1;
    live.current.run = null;
    setRun(null);
  }, []);

  const actions: ScreenActions = {
    chooseFile,
    changeChoices: (next) => input.current !== null && load(input.current, next),
    check: () => void check(),
    cancelCheck: backToReview,
    confirmImport: () => {
      const current = live.current.run;
      if (current?.phase === "checked" && current.check.fresh > 0) void send(0);
    },
    stop: () => update({ stopAsked: true }),
    resume: () => {
      const current = live.current.run;
      if (current?.phase === "stopped" || current?.phase === "interrupted") void send(current.partsDone);
    },
    backToReview,
    startOver: () => {
      backToReview();
      input.current = null;
      setPreview(null);
      setFile(null);
      setChoices(NO_CHOICES);
    },
  };

  const textMissing = typeof data.importer !== "string" && passed === null && preview === null;
  return (
    <Screen
      state={{ setup, canCallTools: host?.canCallTools ?? false, file, reading, fileError, choices, preview, serverPreview: textMissing ? readServerPreview(data) : null, run }}
      actions={actions}
    />
  );
}

export const widget = { name: "dynadash-meal-import", accepts, View };
