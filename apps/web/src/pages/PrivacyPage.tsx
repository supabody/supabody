import type { ConsentCategory } from "@supabody/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { type ConsentState, api } from "../api.js";
import { clearSession } from "../session.js";

interface Category {
  id: ConsentCategory;
  label: string;
  detail: string;
  /** What switching it off deletes (or, for assistant access, ends). */
  off: string;
}

const categories: Category[] = [
  {
    id: "activity",
    label: "Activities",
    detail: "Workouts and their recorded heart rate, power, pace and location.",
    off: "This deletes every workout stored in Supabody, from every source, including uploaded activity files, strength sessions and training load. Your training plans and goals stay.",
  },
  {
    id: "health_metrics",
    label: "Health metrics",
    detail: "Heart rate, heart-rate variability, stress and similar daily measurements.",
    off: "This deletes your steps, heart rate, heart-rate variability, stress, Body Battery, VO2 max and the other daily measurements stored in Supabody.",
  },
  { id: "sleep", label: "Sleep", detail: "Sleep times, stages and scores.", off: "This deletes every night of sleep stored in Supabody, with its stages and scores." },
  { id: "body", label: "Body measurements", detail: "Weight, body composition and circumferences.", off: "This deletes your weight, body composition and tape measurements." },
  {
    id: "nutrition",
    label: "Nutrition",
    detail: "Meals, calories, nutrients and water.",
    off: "This deletes your logged meals and water, planned and saved meals, your own foods, food diary imports and nutrition goals.",
  },
  { id: "reproductive_health", label: "Cycle tracking", detail: "Menstrual cycle data from your devices.", off: "This deletes every menstrual cycle stored in Supabody." },
  { id: "clinical_readings", label: "Clinical readings", detail: "Blood pressure, glucose, blood oxygen and ECG.", off: "This deletes your blood pressure, glucose and other clinical readings." },
  {
    id: "assistant_access",
    label: "AI assistant access",
    detail: "Lets the assistant you connect read and change the data above. That data is then processed by your assistant's provider.",
    off: "Every connected assistant is disconnected at once and can no longer read or change your data. Your data itself stays.",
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
    // Data may be gone or assistants disconnected: every other view refetches.
    onSuccess: (state, update) => {
      queryClient.setQueryData(["consents"], state);
      if (!update.granted) void queryClient.invalidateQueries({ predicate: (query) => query.queryKey[0] !== "consents" });
    },
  });
  // Switching a category off deletes data, so it waits for the user to confirm.
  const [withdrawing, setWithdrawing] = useState<Category | null>(null);
  const [confirmEmail, setConfirmEmail] = useState("");
  const remove = useMutation({
    mutationFn: api.deleteAccount,
    onSuccess: () => clearSession(queryClient),
  });

  const granted = new Map(consents.data?.consents.map((consent) => [consent.category, consent.granted]));
  const confirmed = confirmEmail.trim().toLowerCase() === email.toLowerCase();

  return (
    <section className="flex max-w-2xl flex-col gap-6">
      <h1>Privacy and data</h1>

      <Card>
        <CardHeader>
          <CardTitle>
            <h2 className="m-0 text-lg">What Supabody may store</h2>
          </CardTitle>
          <CardDescription>
            Health data is stored only for the categories you switch on. You can change these at any time. Switching a category off deletes what Supabody holds in it.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {consents.isError && <p role="alert">Could not load your choices.</p>}
          <ul className="m-0 flex list-none flex-col gap-4 p-0">
            {categories.map((category) => (
              <li key={category.id} className="flex items-start gap-3">
                <Checkbox
                  id={`consent-${category.id}`}
                  className="mt-1"
                  checked={granted.get(category.id) ?? false}
                  disabled={!consents.data || setConsent.isPending}
                  onCheckedChange={(checked) => (checked === true ? setConsent.mutate({ category: category.id, granted: true }) : setWithdrawing(category))}
                />
                <Label htmlFor={`consent-${category.id}`} className="flex flex-col items-start gap-1 font-normal">
                  <span className="font-medium">{category.label}</span>
                  <span className="text-muted-foreground text-sm">{category.detail}</span>
                </Label>
              </li>
            ))}
          </ul>
          {setConsent.isError && <p role="alert">Could not save that choice. Try again.</p>}
        </CardContent>
      </Card>

      <Dialog open={withdrawing !== null} onOpenChange={(open) => !open && setWithdrawing(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Switch off {withdrawing?.label.toLowerCase()}?</DialogTitle>
            <DialogDescription>{withdrawing?.off}</DialogDescription>
          </DialogHeader>
          {withdrawing && withdrawing.id !== "assistant_access" && (
            <p className="m-0 text-sm">It cannot be undone. Download your data first if you want a copy. Supabody stops collecting this kind of data until you switch it on again.</p>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setWithdrawing(null)}>
              Keep it on
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                if (withdrawing) setConsent.mutate({ category: withdrawing.id, granted: false });
                setWithdrawing(null);
              }}
            >
              {withdrawing?.id === "assistant_access" ? "Switch off and disconnect" : "Switch off and delete"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Card>
        <CardHeader>
          <CardTitle>
            <h2 className="m-0 text-lg">Download your data</h2>
          </CardTitle>
          <CardDescription>
            Both downloads hold the same data. The CSV files open in a spreadsheet program and come with a README that explains every file and column; JSON is one file for programs.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap gap-3">
          <Button asChild variant="secondary" className="no-underline">
            <a href="/api/account/export-csv" download>
              Download everything as CSV files (ZIP)
            </a>
          </Button>
          <Button asChild variant="secondary" className="no-underline">
            <a href="/api/account/export" download>
              Download everything as JSON
            </a>
          </Button>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>
            <h2 className="m-0 text-lg">Delete your account</h2>
          </CardTitle>
          <CardDescription>
            This permanently deletes your account and all data stored with it, and tells Garmin and your other connected services to end Supabody's access. It cannot be undone.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="flex flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              remove.mutate(confirmEmail);
            }}
          >
            <div className="flex flex-col gap-2">
              <Label htmlFor="confirm-email">Type {email} to confirm</Label>
              <Input id="confirm-email" value={confirmEmail} onChange={(event) => setConfirmEmail(event.target.value)} autoComplete="off" />
            </div>
            <div>
              <Button variant="destructive" type="submit" disabled={remove.isPending || !confirmed}>
                Delete account
              </Button>
            </div>
            {remove.isError && <p role="alert">Could not delete the account. Try again.</p>}
          </form>
        </CardContent>
      </Card>
    </section>
  );
}
