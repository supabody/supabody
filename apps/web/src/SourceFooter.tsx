import { useQuery } from "@tanstack/react-query";
import { api } from "./api.js";

/**
 * Links to the source code of the version this server runs. The AGPL (section 13) asks every
 * server to offer its users the source; a modified copy points SOURCE_URL at its own.
 */
export function SourceFooter({ compact = false }: { compact?: boolean }) {
  const config = useQuery({ queryKey: ["config"], queryFn: api.config });
  const source = config.data?.source;
  if (!source) return null;
  const href = source.commit && source.url.startsWith("https://github.com/") ? `${source.url}/tree/${source.commit}` : source.url;
  if (compact)
    return (
      <footer className="mt-4 text-center text-sm text-white/85 drop-shadow [&_a]:text-white">
        Supabody is free forever and{" "}
        <a href={href} rel="noopener" title={source.commit ? `Source code (${source.commit.slice(0, 7)})` : "Source code"}>
          open source
        </a>{" "}
        under AGPL-3.0.
      </footer>
    );
  return (
    <footer className="site-footer">
      <a href={href} rel="noopener">
        Source code
      </a>{" "}
      {source.commit ? <span>({source.commit.slice(0, 7)})</span> : null} · Supabody is free software under the AGPL-3.0.
    </footer>
  );
}
