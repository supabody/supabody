import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, Outlet, RouterProvider, createRootRoute, createRoute, createRouter, redirect } from "@tanstack/react-router";
import { useEffect } from "react";
import { api } from "./api.js";
import { INITIAL_SEARCH, isAssistantSignIn } from "./oauth.js";
import { ActivitiesPage } from "./pages/ActivitiesPage.js";
import { ActivityPage } from "./pages/ActivityPage.js";
import { AssistantPage } from "./pages/AssistantPage.js";
import { AppShell } from "./components/AppShell.js";
import { ConnectionsPage } from "./pages/ConnectionsPage.js";
import { ConsentPage } from "./pages/ConsentPage.js";
import { TodayPage } from "./pages/TodayPage.js";
import { FoodPlanPage } from "./pages/FoodPlanPage.js";
import { NutritionDayPage, NutritionHistoryPage } from "./pages/NutritionHistoryPage.js";
import { NutritionPage } from "./pages/NutritionPage.js";
import { PlanPage } from "./pages/PlanPage.js";
import { PlannedWorkoutPage } from "./pages/PlannedWorkoutPage.js";
import { CreditsPage } from "./pages/CreditsPage.js";
import { NewStrengthDayPage, PlanEditorPage, TrainHomePage } from "./pages/train/PlanEditorPage.js";
import { MaxesPage, ProgramPage, ProgramsPage } from "./pages/train/ProgramPages.js";
import { TrainPage } from "./pages/train/TrainPage.js";
import { PrivacyPage } from "./pages/PrivacyPage.js";
import { ProfilePage } from "./pages/ProfilePage.js";
import { ProgressPage } from "./pages/ProgressPage.js";
import { SettingsLayout } from "./pages/SettingsPage.js";
import { SignInLegal, SignInPage } from "./pages/SignInPage.js";
import { SourceFooter } from "./SourceFooter.js";
import { SignInBackdrop } from "./components/SignInBackdrop.js";
import { clearSession } from "./session.js";

/** After signing in as part of connecting an assistant: hand back to the sign-in request it started. */
function ResumeLogin() {
  useEffect(() => {
    window.location.replace(isAssistantSignIn ? `/api/auth/oauth2/authorize${INITIAL_SEARCH}` : "/");
  }, []);
  return <main className="page">One moment…</main>;
}

function Shell() {
  const queryClient = useQueryClient();
  const account = useQuery({ queryKey: ["account"], queryFn: api.account });
  const signOut = useMutation({ mutationFn: api.signOut, onSuccess: () => clearSession(queryClient) });
  const path = window.location.pathname;

  if (account.isPending) return <main className="page">Loading…</main>;
  if (account.isError) return <main className="page">Supabody is not reachable right now. Reload to try again.</main>;
  if (!account.data)
    return (
      <SignInBackdrop
        footer={
          <>
            <SignInLegal />
            <SourceFooter compact />
          </>
        }
      >
        <SignInPage />
      </SignInBackdrop>
    );
  if (path === "/login") return <ResumeLogin />;
  if (path === "/oauth/consent") return <ConsentPage />;

  return (
    <AppShell email={account.data.email} onSignOut={() => signOut.mutate()} signingOut={signOut.isPending}>
      <Outlet />
    </AppShell>
  );
}

function PrivacyRoute() {
  const account = useQuery({ queryKey: ["account"], queryFn: api.account });
  return account.data ? <PrivacyPage email={account.data.email} /> : null;
}

function NotFound() {
  return (
    <>
      <h1>Page not found</h1>
      <p>
        <Link to="/">Go to Today</Link>
      </p>
    </>
  );
}

const rootRoute = createRootRoute({ component: Shell, notFoundComponent: NotFound });
const getParentRoute = () => rootRoute;
// Rendered by the shell itself, which knows whether someone is signed in.
const Nothing = () => null;
const settingsRoute = createRoute({ getParentRoute, path: "/settings", component: SettingsLayout });
const inSettings = () => settingsRoute;

/** Screens that moved: old bookmarks, emails and links in assistants' answers still arrive. Query strings come along. */
const moved = (path: string, to: string, hash?: string) =>
  createRoute({
    getParentRoute,
    path,
    beforeLoad: () => {
      throw redirect({ to, search: (previous: Record<string, unknown>) => previous, ...(hash ? { hash } : {}), replace: true } as never);
    },
  });

const routeTree = rootRoute.addChildren([
  createRoute({ getParentRoute, path: "/", component: TodayPage }),
  createRoute({ getParentRoute, path: "/activities", component: ActivitiesPage }),
  createRoute({ getParentRoute, path: "/activities/$id", component: ActivityPage }),
  createRoute({ getParentRoute, path: "/plan", component: PlanPage }),
  createRoute({ getParentRoute, path: "/plan/workouts/$id", component: PlannedWorkoutPage }),
  createRoute({ getParentRoute, path: "/plan/workouts/$id/edit", component: PlanEditorPage }),
  createRoute({ getParentRoute, path: "/plan/new", component: NewStrengthDayPage, validateSearch: (search: Record<string, unknown>) => ({ date: typeof search.date === "string" ? search.date : undefined }) }),
  createRoute({ getParentRoute, path: "/train", component: TrainHomePage }),
  createRoute({ getParentRoute, path: "/train/programs", component: ProgramsPage }),
  createRoute({ getParentRoute, path: "/train/programs/$id", component: ProgramPage }),
  createRoute({ getParentRoute, path: "/train/maxes", component: MaxesPage }),
  createRoute({ getParentRoute, path: "/train/$sessionId", component: TrainPage }),
  createRoute({ getParentRoute, path: "/credits", component: CreditsPage }),
  createRoute({ getParentRoute, path: "/progress", component: ProgressPage }),
  createRoute({ getParentRoute, path: "/nutrition", component: NutritionPage }),
  createRoute({ getParentRoute, path: "/nutrition/history", component: NutritionHistoryPage }),
  createRoute({ getParentRoute, path: "/nutrition/plan", component: FoodPlanPage }),
  createRoute({ getParentRoute, path: "/nutrition/day/$date", component: NutritionDayPage }),
  settingsRoute.addChildren([
    createRoute({
      getParentRoute: inSettings,
      path: "/",
      beforeLoad: () => {
        throw redirect({ to: "/settings/profile", replace: true });
      },
    }),
    createRoute({ getParentRoute: inSettings, path: "/profile", component: ProfilePage }),
    createRoute({ getParentRoute: inSettings, path: "/data-sources", component: ConnectionsPage }),
    createRoute({ getParentRoute: inSettings, path: "/assistant", component: AssistantPage }),
    createRoute({ getParentRoute: inSettings, path: "/privacy", component: PrivacyRoute }),
  ]),
  moved("/training", "/progress", "bests"),
  moved("/health", "/progress", "recovery"),
  moved("/body", "/progress", "body"),
  moved("/calendar", "/plan"),
  moved("/connections", "/settings/data-sources"),
  moved("/assistant", "/settings/assistant"),
  moved("/profile", "/settings/profile"),
  moved("/privacy", "/settings/privacy"),
  createRoute({ getParentRoute, path: "/login", component: Nothing }),
  createRoute({ getParentRoute, path: "/oauth/consent", component: Nothing }),
]);

const router = createRouter({ routeTree, defaultPreload: false, scrollRestoration: true });
declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

export function App() {
  return <RouterProvider router={router} />;
}
