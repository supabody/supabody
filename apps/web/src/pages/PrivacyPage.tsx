import type { ConsentCategory } from "@dynadash/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { type ConsentState, api } from "../api.js";
import { clearSession } from "../session.js";

const categories: Array<{ id: ConsentCategory; label: string; detail: string }> = [
  { id: "activity", label: "Activities", detail: "Workouts and their recorded heart rate, power, pace and location." },
  { id: "health_metrics", label: "Health metrics", detail: "Heart rate, heart-rate variability, stress and similar daily measurements." },
  { id: "sleep", label: "Sleep", detail: "Sleep times, stages and scores." },
  { id: "body", label: "Body measurements", detail: "Weight, body composition and circumferences." },
  { id: "nutrition", label: "Nutrition", detail: "Meals, calories, nutrients and water." },
  { id: "reproductive_health", label: "Cycle tracking", detail: "Menstrual cycle data from your devices." },
  { id: "clinical_readings", label: "Clinical readings", detail: "Blood pressure, glucose, blood oxygen and ECG." },
  {
    id: "assistant_access",
    label: "AI assistant access",
    detail: "Lets the assistant you connect read and change the data above. That data is then processed by your assistant's provider.",
  },
];

export function PrivacyPage({ email }: { email: string }) {
  const queryClient = useQueryClient();
  const consents = useQuery({ queryKey: ["consents"], queryFn: api.consents });
  const setConsent = useMutation({
    mutationFn: api.setConsent,
    // Show the new state at once; restore the previous one if saving fails.
    onMutate: (update) => {
      const previous = queryClient.getQueryData<ConsentState>(["consents"]);
      if (previous) {
        const others = previous.consents.filter((consent) => consent.category !== update.category);
        const changed = { ...update, policyVersion: previous.policyVersion, decidedAt: new Date().toISOString() };
        queryClient.setQueryData<ConsentState>(["consents"], { ...previous, consents: [...others, changed] });
      }
      return { previous };
    },
    onError: (_error, _update, context) => queryClient.setQueryData(["consents"], context?.previous),
    onSuccess: (state) => queryClient.setQueryData(["consents"], state),
  });
  const [confirmEmail, setConfirmEmail] = useState("");
  const remove = useMutation({
    mutationFn: api.deleteAccount,
    onSuccess: () => clearSession(queryClient),
  });

  const granted = new Map(consents.data?.consents.map((consent) => [consent.category, consent.granted]));

  return (
    <section className="narrow">
      <h1>Privacy and data</h1>

      <h2>What Dynadash may store</h2>
      <p className="hint">Health data is stored only for the categories you switch on. You can change these at any time.</p>
      {consents.isError && <p role="alert">Could not load your choices.</p>}
      <ul className="consents">
        {categories.map((category) => (
          <li key={category.id}>
            <label className="check">
              <input
                type="checkbox"
                checked={granted.get(category.id) ?? false}
                disabled={!consents.data || setConsent.isPending}
                onChange={(event) => setConsent.mutate({ category: category.id, granted: event.target.checked })}
              />
              <span>
                <strong>{category.label}</strong>
                <br />
                {category.detail}
              </span>
            </label>
          </li>
        ))}
      </ul>
      {setConsent.isError && <p role="alert">Could not save that choice. Try again.</p>}

      <h2>Download your data</h2>
      <p className="hint">Both downloads hold the same data. The CSV files open in a spreadsheet program and come with a README that explains every file and column; JSON is one file for programs.</p>
      <p className="row">
        <a className="button secondary" href="/api/account/export-csv" download>
          Download everything as CSV files (ZIP)
        </a>
        <a className="button secondary" href="/api/account/export" download>
          Download everything as JSON
        </a>
      </p>

      <h2>Delete your account</h2>
      <p className="hint">This permanently deletes your account and all data stored with it. It cannot be undone.</p>
      <form
        className="stack"
        onSubmit={(event) => {
          event.preventDefault();
          remove.mutate(confirmEmail);
        }}
      >
        <label>
          Type {email} to confirm
          <input value={confirmEmail} onChange={(event) => setConfirmEmail(event.target.value)} autoComplete="off" />
        </label>
        <button className="danger" type="submit" disabled={remove.isPending || confirmEmail.trim().toLowerCase() !== email.toLowerCase()}>
          Delete account
        </button>
        {remove.isError && <p role="alert">Could not delete the account. Try again.</p>}
      </form>
    </section>
  );
}
