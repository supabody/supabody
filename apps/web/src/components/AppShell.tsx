import { Link } from "@tanstack/react-router";
import { Apple, CalendarDays, List, LogOut, Settings, Sun, TrendingUp } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { SourceFooter } from "../SourceFooter.js";
import { Logo } from "./Logo.js";

/** The five things people come for, in the order they usually ask about them. Settings sits apart. */
export const MAIN_NAV = [
  { to: "/", label: "Today", icon: Sun },
  { to: "/activities", label: "Activities", icon: List },
  { to: "/plan", label: "Plan", icon: CalendarDays },
  { to: "/progress", label: "Progress", icon: TrendingUp },
  { to: "/nutrition", label: "Nutrition", icon: Apple },
] as const;

// Active links carry data-status="active" (TanStack Router); styling that avoids two competing colour classes.
const itemBase =
  "flex items-center gap-3 rounded-md px-3 py-2 text-sm font-medium no-underline text-muted-foreground hover:bg-accent hover:text-foreground data-[status=active]:bg-accent data-[status=active]:text-foreground";

/**
 * Left menu on wide screens; on phones a slim header with a settings button and
 * a tab bar along the bottom. Both list the same items.
 */
export function AppShell({ email, onSignOut, signingOut, children }: { email: string; onSignOut: () => void; signingOut: boolean; children: ReactNode }) {
  return (
    <div className="min-h-dvh md:flex">
      <aside className="hidden md:flex md:sticky md:top-0 md:h-dvh md:w-56 md:shrink-0 md:flex-col md:border-r md:bg-card md:px-3 md:py-4">
        <Link to="/" className="brand px-3 pb-5 pt-1">
          <Logo className="h-7" />
        </Link>
        <nav aria-label="Main" className="flex flex-col gap-1">
          {MAIN_NAV.map((item) => (
            <Link key={item.to} to={item.to} className={itemBase} activeOptions={{ exact: item.to === "/" }}>
              <item.icon aria-hidden className="size-4" />
              {item.label}
            </Link>
          ))}
        </nav>
        <div className="mt-auto flex flex-col gap-1 border-t pt-3">
          <Link to="/settings" className={itemBase}>
            <Settings aria-hidden className="size-4" />
            Settings
          </Link>
          <p className="px-3 pt-2 text-xs text-muted-foreground break-all">{email}</p>
          <button type="button" data-slot="sign-out" className={cn(itemBase, "w-full cursor-pointer text-left")} onClick={onSignOut} disabled={signingOut}>
            <LogOut aria-hidden className="size-4" />
            Sign out
          </button>
        </div>
      </aside>

      <header className="sticky top-0 z-10 flex items-center justify-between border-b bg-card px-4 py-2 md:hidden">
        <Link to="/" className="brand py-1">
          <Logo className="h-6" />
        </Link>
        <Link to="/settings" aria-label="Settings" className="rounded-md p-2 text-muted-foreground hover:bg-accent data-[status=active]:bg-accent data-[status=active]:text-foreground">
          <Settings aria-hidden className="size-5" />
        </Link>
      </header>

      <div className="min-w-0 flex-1 pb-20 md:pb-0">
        <main className="page">{children}</main>
        <SourceFooter />
      </div>

      <nav aria-label="Main" className="fixed inset-x-0 bottom-0 z-10 grid grid-cols-5 border-t bg-card pb-[env(safe-area-inset-bottom)] md:hidden">
        {MAIN_NAV.map((item) => (
          <Link
            key={item.to}
            to={item.to}
            className="flex flex-col items-center gap-0.5 py-2 text-[0.7rem] font-medium no-underline text-muted-foreground data-[status=active]:text-foreground"
            activeOptions={{ exact: item.to === "/" }}
          >
            <item.icon aria-hidden className="size-5" />
            {item.label}
          </Link>
        ))}
      </nav>
    </div>
  );
}

/** A row of links between the screens of one section (Settings, Nutrition). */
export function SubNav({ label, items }: { label: string; items: ReadonlyArray<{ to: string; label: string; exact?: boolean }> }) {
  return (
    <nav aria-label={label} className="mb-4 flex flex-wrap gap-1 border-b">
      {items.map((item) => (
        <Link
          key={item.to}
          to={item.to}
          className="-mb-px border-b-2 border-transparent px-3 py-2 text-sm font-medium no-underline text-muted-foreground hover:text-foreground data-[status=active]:border-[var(--link)] data-[status=active]:text-foreground"
          activeOptions={{ exact: item.exact ?? true }}
        >
          {item.label}
        </Link>
      ))}
    </nav>
  );
}
