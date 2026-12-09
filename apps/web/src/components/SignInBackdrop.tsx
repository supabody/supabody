import type { ReactNode } from "react";
import avif1024 from "../assets/sign-in/runners-1024.avif";
import avif2048 from "../assets/sign-in/runners-2048.avif";
import jpg1024 from "../assets/sign-in/runners-1024.jpg";
import jpg2048 from "../assets/sign-in/runners-2048.jpg";

/**
 * The signed-out screen: a full-bleed photo of people running, with the sign-in card and
 * footer centred on top. The photo is decorative; the shade under it keeps text readable
 * in light and dark themes alike.
 */
export function SignInBackdrop({ children }: { children: ReactNode }) {
  return (
    <div className="relative isolate flex min-h-svh flex-col items-center justify-center px-4 py-8">
      <picture className="absolute inset-0 -z-20">
        <source type="image/avif" srcSet={`${avif1024} 1024w, ${avif2048} 2048w`} sizes="100vw" />
        <img
          src={jpg1024}
          srcSet={`${jpg1024} 1024w, ${jpg2048} 2048w`}
          sizes="100vw"
          alt=""
          fetchPriority="high"
          decoding="async"
          className="h-full w-full object-cover object-[65%_center]"
        />
      </picture>
      <div aria-hidden className="absolute inset-0 -z-10 bg-gradient-to-b from-black/30 via-black/15 to-black/60" />
      <p className="mb-6 max-w-lg text-center text-3xl font-semibold leading-tight text-white drop-shadow-md sm:text-4xl">
        Your training, health and food, in one place your assistant understands.
      </p>
      {children}
    </div>
  );
}
