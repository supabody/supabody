import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, Outlet, RouterProvider, createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import { useEffect } from "react";
import { api } from "./api.js";
import { INITIAL_SEARCH, isAssistantSignIn } from "./oauth.js";
import { ActivitiesPage } from "./pages/ActivitiesPage.js";
import { ActivityPage } from "./pages/ActivityPage.js";
import { AssistantPage } from "./pages/AssistantPage.js";
import { BodyPage } from "./pages/BodyPage.js";
import { CalendarPage } from "./pages/CalendarPage.js";
import { ConnectionsPage } from "./pages/ConnectionsPage.js";
import { ConsentPage } from "./pages/ConsentPage.js";
import { DashboardPage } from "./pages/DashboardPage.js";
import { HealthPage } from "./pages/HealthPage.js";
import { NutritionDayPage, NutritionHistoryPage } from "./pages/NutritionHistoryPage.js";
import { NutritionPage } from "./pages/NutritionPage.js";
import { PlanPage } from "./pages/PlanPage.js";
import { PlannedWorkoutPage } from "./pages/PlannedWorkoutPage.js";
import { PrivacyPage } from "./pages/PrivacyPage.js";
import { ProfilePage } from "./pages/ProfilePage.js";
import { SignInPage } from "./pages/SignInPage.js";
import { TrainingPage } from "./pages/TrainingPage.js";
import { SourceFooter } from "./SourceFooter.js";
import { clearSession } from "./session.js";

const NAV = [
  { to: "/", label: "Overview" },
  { to: "/activities", label: "Activities" },
  { to: "/training", label: "Training" },
  { to: "/calendar", label: "Calendar" },
  { to: "/plan", label: "Plan" },
  { to: "/health", label: "Health" },
  { to: "/body", label: "Body" },
  { to: "/nutrition", label: "Nutrition" },
  { to: "/connections", label: "Data sources" },
  { to: "/assistant", label: "Assistant" },
  { to: "/profile", label: "Profile" },
  { to: "/privacy", label: "Privacy and data" },
] as const;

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
  if (account.isError) return <main className="page">Dynadash is not reachable right now. Reload to try again.</main>;
  if (!account.data)
    return (
      <>
        <SignInPage />
        <SourceFooter />
      </>
    );
  if (path === "/login") return <ResumeLogin />;
  if (path === "/oauth/consent") return <ConsentPage />;

  return (
    <>
      <header className="topbar">
        <Link to="/" className="brand">
          Dynadash
        </Link>
        <span className="who">
          <span className="email">{account.data.email}</span>
          <button className="link" onClick={() => signOut.mutate()} disabled={signOut.isPending}>
            Sign out
          </button>
        </span>
        <nav aria-label="Main">
          {NAV.map((item) => (
            <Link key={item.to} to={item.to} className="tab" activeProps={{ className: "tab active" }} activeOptions={{ exact: item.to === "/" }}>
              {item.label}
            </Link>
          ))}
        </nav>
      </header>
      <main className="page">
        <Outlet />
      </main>
      <SourceFooter />
    </>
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
        <Link to="/">Go to the overview</Link>
      </p>
    </>
  );
}

const rootRoute = createRootRoute({ component: Shell, notFoundComponent: NotFound });
const getParentRoute = () => rootRoute;
// Rendered by the shell itself, which knows whether someone is signed in.
const Nothing = () => null;
const routeTree = rootRoute.addChildren([
  createRoute({ getParentRoute, path: "/", component: DashboardPage }),
  createRoute({ getParentRoute, path: "/activities", component: ActivitiesPage }),
  createRoute({ getParentRoute, path: "/activities/$id", component: ActivityPage }),
  createRoute({ getParentRoute, path: "/training", component: TrainingPage }),
  createRoute({ getParentRoute, path: "/calendar", component: CalendarPage }),
  createRoute({ getParentRoute, path: "/plan", component: PlanPage }),
  createRoute({ getParentRoute, path: "/plan/workouts/$id", component: PlannedWorkoutPage }),
  createRoute({ getParentRoute, path: "/health", component: HealthPage }),
  createRoute({ getParentRoute, path: "/body", component: BodyPage }),
  createRoute({ getParentRoute, path: "/nutrition", component: NutritionPage }),
  createRoute({ getParentRoute, path: "/nutrition/history", component: NutritionHistoryPage }),
  createRoute({ getParentRoute, path: "/nutrition/day/$date", component: NutritionDayPage }),
  createRoute({ getParentRoute, path: "/connections", component: ConnectionsPage }),
  createRoute({ getParentRoute, path: "/assistant", component: AssistantPage }),
  createRoute({ getParentRoute, path: "/profile", component: ProfilePage }),
  createRoute({ getParentRoute, path: "/privacy", component: PrivacyRoute }),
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
