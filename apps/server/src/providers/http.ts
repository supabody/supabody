/** Why a call to a provider failed, in terms the sync runner can act on. */
export type ProviderFailure =
  /** The key or token no longer works; the user has to reconnect. */
  | "credentials"
  /** Too many requests; try again later. */
  | "rate_limited"
  /** The provider refused this one resource; other data may still work. */
  | "denied"
  | "not_found"
  /** Network trouble or a provider-side error; worth retrying. */
  | "unavailable";

export class ProviderError extends Error {
  constructor(
    readonly kind: ProviderFailure,
    message: string,
    readonly retryAfterSeconds?: number,
    /** The HTTP status, when the provider answered. */
    readonly status?: number,
  ) {
    super(message);
  }
}

export type Http = typeof fetch;

const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const TIMEOUT_MS = 30_000;

/**
 * One request to a provider with a timeout and failures sorted into ProviderError kinds.
 * Redirects are followed (file downloads go through storage hosts); fetch drops the
 * Authorization header when a redirect leaves the original host.
 */
export async function providerFetch(http: Http, url: string, init: RequestInit = {}): Promise<Response> {
  let response: Response;
  try {
    response = await http(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    throw new ProviderError("unavailable", `Request to ${new URL(url).host} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (response.ok) return response;
  const where = `${new URL(url).host} answered ${response.status}`;
  // Not awaited: the body is of no interest and cancelling can wait on the other side.
  void response.body?.cancel().catch(() => undefined);
  if (response.status === 401) throw new ProviderError("credentials", where, undefined, response.status);
  if (response.status === 403) throw new ProviderError("denied", where, undefined, response.status);
  if (response.status === 404 || response.status === 410) throw new ProviderError("not_found", where, undefined, response.status);
  if (response.status === 429) throw new ProviderError("rate_limited", where, Number(response.headers.get("retry-after")) || 900, response.status);
  throw new ProviderError(response.status >= 500 ? "unavailable" : "denied", where, undefined, response.status);
}

/** Reads a JSON body. An empty body or 204 means "no data" and returns null. */
export async function readJson<T>(response: Response): Promise<T | null> {
  if (response.status === 204) return null;
  const text = await response.text();
  if (text.trim() === "") return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ProviderError("unavailable", "The provider sent a response that is not JSON");
  }
}

export async function readBytes(response: Response): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > MAX_RESPONSE_BYTES) throw new ProviderError("denied", "The provider sent a file that is too large");
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_RESPONSE_BYTES) throw new ProviderError("denied", "The provider sent a file that is too large");
  return bytes;
}
