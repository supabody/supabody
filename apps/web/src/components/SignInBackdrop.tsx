import { type ReactNode, useEffect } from "react";
import avif1024 from "../assets/sign-in/runners-1024.avif";
import avif2048 from "../assets/sign-in/runners-2048.avif";
import jpg1024 from "../assets/sign-in/runners-1024.jpg";
import jpg2048 from "../assets/sign-in/runners-2048.jpg";

/**
 * The signed-out screen: a full-bleed photo of people running, with the sign-in card and
 * footer centred on top. The photo is decorative; the shade under it keeps text readable
 * on the photo. This page is always light, whatever the device prefers: the colours come from
 * light-dark() in styles.css and from Tailwind's dark variant, and both follow
 * data-color-scheme="light" on the document (index.css).
 */
export function SignInBackdrop({ children, footer }: { children: ReactNode; footer: ReactNode }) {
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.colorScheme = "light";
    return () => {
      delete root.dataset.colorScheme;
    };
  }, []);
  // Two equal rows around the card keep it at the very centre of the screen; the line above and
  // the footer below hug its edges. On a short screen the rows grow and the page scrolls instead.
  return (
    <div className="relative isolate grid min-h-svh grid-rows-[1fr_auto_1fr] justify-items-center overflow-hidden px-4 py-8">
      <picture className="absolute inset-0 -z-20">
        <source type="image/avif" srcSet={`${avif1024} 1024w, ${avif2048} 2048w`} sizes="100vw" />
        <img
          src={jpg1024}
          srcSet={`${jpg1024} 1024w, ${jpg2048} 2048w`}
          sizes="100vw"
          alt=""
          fetchPriority="high"
          decoding="async"
          className="block h-full w-full object-cover object-[65%_center]"
        />
      </picture>
      <div aria-hidden className="absolute inset-0 -z-10 bg-gradient-to-b from-black/30 via-black/15 to-black/60" />
      <p className="mb-6 max-w-lg self-end text-center text-3xl font-semibold leading-tight text-white drop-shadow-md sm:text-4xl">
        Your training, health and food, in one place your assistant understands.
      </p>
      {children}
      <div className="self-start">{footer}</div>
    </div>
  );
}
