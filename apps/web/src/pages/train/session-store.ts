import type { SessionState, StrengthSessionView } from "@supabody/shared";

/**
 * A copy of the workout in progress on this device, so nothing logged at the gym is lost to a
 * dropped connection or a closed tab. `dirty` means it holds changes the server has not taken yet;
 * `baseVersion` is the server's version those changes were made on.
 */
export interface LocalCopy {
  id: string;
  baseVersion: number;
  name: string;
  state: SessionState;
  dirty: boolean;
  savedAt: number;
}

const key = (id: string) => `supabody:strength-session:${id}`;

export function readLocal(id: string): LocalCopy | null {
  try {
    const raw = localStorage.getItem(key(id));
    return raw ? (JSON.parse(raw) as LocalCopy) : null;
  } catch {
    return null;
  }
}

export function writeLocal(copy: LocalCopy): void {
  try {
    localStorage.setItem(key(copy.id), JSON.stringify(copy));
  } catch {
    // Storage full or blocked (private mode): the server copy is still kept up to date.
  }
}

export function dropLocal(id: string): void {
  try {
    localStorage.removeItem(key(id));
  } catch {
    // Nothing to do.
  }
}

/** What to show when the page opens: unsent changes made on this device win over the server's copy they were based on. */
export function startingPoint(server: StrengthSessionView): { state: SessionState; name: string; dirty: boolean } {
  const local = readLocal(server.id);
  if (local?.dirty && local.baseVersion === server.version) return { state: local.state, name: local.name, dirty: true };
  return { state: server.state, name: server.name, dirty: false };
}
