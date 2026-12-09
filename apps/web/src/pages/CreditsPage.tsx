import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api } from "../api.js";

/** Where the exercise library comes from, and under which licences. */
export function CreditsPage() {
  const source = useQuery({ queryKey: ["config"], queryFn: api.config }).data?.source;
  const notices = source?.url.startsWith("https://github.com/") ? `${source.url}/blob/${source.commit ?? "main"}/THIRD_PARTY_NOTICES.md` : source?.url;
  return (
    <>
      <h1>Credits</h1>
      <p>Supabody’s exercise library is built from two open collections. Each keeps its own licence; neither is covered by Supabody’s own licence.</p>
      <section className="card" aria-label="free-exercise-db">
        <h2>Exercise list</h2>
        <p>
          About 880 exercises, with their muscles, equipment and instructions, come from{" "}
          <a href="https://github.com/yuhonas/free-exercise-db" target="_blank" rel="noreferrer">
            free-exercise-db
          </a>
          , released into the public domain (
          <a href="https://unlicense.org" target="_blank" rel="noreferrer">
            Unlicense
          </a>
          ). Its pictures are not used.
        </p>
      </section>
      <section className="card" aria-label="wger">
        <h2>wger</h2>
        <p>
          More exercises, and the pictures and videos, come from{" "}
          <a href="https://wger.de" target="_blank" rel="noreferrer">
            wger.de
          </a>
          , the free fitness project. Each is shared by its authors under a Creative Commons licence (
          <a href="https://creativecommons.org/licenses/by-sa/4.0/" target="_blank" rel="noreferrer">
            CC BY-SA
          </a>
          ,{" "}
          <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noreferrer">
            CC BY
          </a>{" "}
          or{" "}
          <a href="https://creativecommons.org/publicdomain/zero/1.0/" target="_blank" rel="noreferrer">
            CC0
          </a>
          ). The authors and licence of each are shown wherever it appears: open an exercise’s ⓘ.
        </p>
        <p>Changes made here: descriptions without their formatting, pictures resized to 400 pixels. These changes are shared under the same licence. Pictures marked as made by AI are left out, and videos are linked, not copied.</p>
      </section>
      <p className="hint small">
        The full notices are in THIRD_PARTY_NOTICES.md{notices ? (
          <>
            {" "}in the{" "}
            <a href={notices} target="_blank" rel="noreferrer">
              source code
            </a>
          </>
        ) : null}
        . <Link to="/train">Back to Strength</Link>
      </p>
    </>
  );
}
