import { type Profile, type ProfileUpdate, profileUpdateSchema } from "@dynadash/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { api } from "../api.js";

const timeZones = Intl.supportedValuesOf("timeZone");
const blankToNull = (value: FormDataEntryValue | null) => (typeof value === "string" && value.trim() !== "" ? value.trim() : null);

export function ProfilePage() {
  const queryClient = useQueryClient();
  const profile = useQuery({ queryKey: ["profile"], queryFn: api.profile });
  const [problems, setProblems] = useState<string[]>([]);
  const save = useMutation({
    mutationFn: api.updateProfile,
    onSuccess: (saved) => queryClient.setQueryData(["profile"], saved),
  });

  if (profile.isPending) return <p>Loading…</p>;
  if (profile.isError) return <p role="alert">Could not load your profile.</p>;
  const p: Profile = profile.data;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const candidate = {
      displayName: blankToNull(form.get("displayName")),
      birthDate: blankToNull(form.get("birthDate")),
      sex: blankToNull(form.get("sex")),
      gender: blankToNull(form.get("gender")),
      city: blankToNull(form.get("city")),
      country: blankToNull(form.get("country"))?.toUpperCase() ?? null,
      timeZone: form.get("timeZone"),
      unitSystem: form.get("unitSystem"),
      weightUnit: blankToNull(form.get("weightUnit")),
      lengthUnit: blankToNull(form.get("lengthUnit")),
      alcoholTracking: form.get("alcoholTracking") === "on",
      alcoholUnit: form.get("alcoholUnit"),
      widgetsEnabled: form.get("widgetsEnabled") === "on",
      widgetsExpanded: form.get("widgetsExpanded") === "on",
    };
    const parsed = profileUpdateSchema.safeParse(candidate);
    if (!parsed.success) {
      setProblems(parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`));
      return;
    }
    setProblems([]);
    save.mutate(parsed.data as ProfileUpdate);
  }

  return (
    <section className="narrow">
      <h1>Profile</h1>
      <p className="hint">
        This is the only data you edit here. Activities, health metrics, meals and plans are changed through your AI assistant.
      </p>
      <form onSubmit={submit} className="stack" key={JSON.stringify(p)}>
        <label>
          Name
          <input name="displayName" defaultValue={p.displayName ?? ""} maxLength={100} autoComplete="name" />
        </label>
        <label>
          Date of birth
          <input name="birthDate" type="date" defaultValue={p.birthDate ?? ""} />
        </label>
        <label>
          Sex
          <select name="sex" defaultValue={p.sex ?? ""}>
            <option value="">Not set</option>
            <option value="female">Female</option>
            <option value="male">Male</option>
            <option value="intersex">Intersex</option>
          </select>
        </label>
        <label>
          Gender
          <input name="gender" defaultValue={p.gender ?? ""} maxLength={50} />
        </label>
        <label>
          City
          <input name="city" defaultValue={p.city ?? ""} maxLength={100} />
        </label>
        <label>
          Country (two-letter code)
          <input name="country" defaultValue={p.country ?? ""} maxLength={2} placeholder="DE" />
        </label>
        <label>
          Time zone
          <select name="timeZone" defaultValue={p.timeZone}>
            {!timeZones.includes(p.timeZone) && <option value={p.timeZone}>{p.timeZone}</option>}
            {timeZones.map((zone) => (
              <option key={zone} value={zone}>
                {zone}
              </option>
            ))}
          </select>
        </label>
        <label>
          Units
          <select name="unitSystem" defaultValue={p.unitSystem}>
            <option value="metric">Metric (km, kg)</option>
            <option value="imperial">Imperial (mi, lb)</option>
          </select>
        </label>
        <label>
          Body weight in
          <select name="weightUnit" defaultValue={p.weightUnit ?? ""}>
            <option value="">Same as above</option>
            <option value="kg">Kilograms (kg)</option>
            <option value="lb">Pounds (lb)</option>
          </select>
        </label>
        <label>
          Body measurements in
          <select name="lengthUnit" defaultValue={p.lengthUnit ?? ""}>
            <option value="">Same as above</option>
            <option value="cm">Centimetres (cm)</option>
            <option value="in">Inches (in)</option>
          </select>
        </label>
        <fieldset className="stack">
          <legend>Alcohol</legend>
          <label className="check">
            <input name="alcoholTracking" type="checkbox" defaultChecked={p.alcoholTracking} /> Show alcohol in my nutrition data
          </label>
          <p className="hint small">Off unless you switch it on. Switching it off hides alcohol figures everywhere; nothing is deleted.</p>
          {/* The select sits beside its label, not inside it, so the label's text is only these words. */}
          <label htmlFor="alcoholUnit">Count drinks as</label>
          <select id="alcoholUnit" name="alcoholUnit" defaultValue={p.alcoholUnit}>
            <option value="us">US standard drinks (14 g of alcohol)</option>
            <option value="uk">UK units (10 ml of alcohol)</option>
          </select>
        </fieldset>
        <fieldset className="stack">
          <legend>Widgets in your assistant</legend>
          <label className="check">
            <input name="widgetsEnabled" type="checkbox" defaultChecked={p.widgetsEnabled} /> Show cards and charts with nutrition and weight answers
          </label>
          <p className="hint small">Works in assistants that can show them, such as Claude and ChatGPT. Off means text only. A change shows in new conversations.</p>
          <label className="check">
            <input name="widgetsExpanded" type="checkbox" defaultChecked={p.widgetsExpanded} /> Open widgets with their details shown
          </label>
        </fieldset>
        <button type="submit" disabled={save.isPending}>
          Save profile
        </button>
        {problems.length > 0 && (
          <ul role="alert">
            {problems.map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        )}
        {save.isError && <p role="alert">Could not save your profile. Try again.</p>}
        {save.isSuccess && problems.length === 0 && <p role="status">Profile saved.</p>}
      </form>
    </section>
  );
}
