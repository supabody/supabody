import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Outlet } from "@tanstack/react-router";
import { api } from "../api.js";
import { SubNav } from "../components/AppShell.js";
import { clearSession } from "../session.js";

/** Profile, data sources, assistants and privacy: things set up once, kept out of the main menu. */
export function SettingsLayout() {
  const queryClient = useQueryClient();
  const account = useQuery({ queryKey: ["account"], queryFn: api.account });
  const signOut = useMutation({ mutationFn: api.signOut, onSuccess: () => clearSession(queryClient) });
  return (
    <>
      <SubNav
        label="Settings"
        items={[
          { to: "/settings/profile", label: "Profile" },
          { to: "/settings/data-sources", label: "Data sources" },
          { to: "/settings/assistant", label: "Assistant" },
          { to: "/settings/privacy", label: "Privacy and data" },
        ]}
      />
      {/* On wide screens the account and sign-out sit at the bottom of the left menu. */}
      <p className="mb-4 flex flex-wrap items-center gap-x-3 text-sm text-muted-foreground md:hidden">
        <span className="break-all">Signed in as {account.data?.email}</span>
        <button className="link" onClick={() => signOut.mutate()} disabled={signOut.isPending}>
          Sign out
        </button>
      </p>
      <Outlet />
    </>
  );
}
