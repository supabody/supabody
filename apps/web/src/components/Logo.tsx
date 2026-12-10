import logoOnDark from "../assets/brand/supabody-logo-on-dark.svg";
import logo from "../assets/brand/supabody-logo.svg";
import { cn } from "@/lib/utils";

/**
 * The Supabody logo (docs/design.md). The name is white in dark mode; the icon's lime tile stays
 * the same in both. `className` sets the height; the width follows.
 */
export function Logo({ className }: { className?: string }) {
  return (
    <>
      <img src={logo} alt="Supabody" className={cn("block w-auto dark:hidden", className)} />
      <img src={logoOnDark} alt="Supabody" className={cn("hidden w-auto dark:block", className)} />
    </>
  );
}
