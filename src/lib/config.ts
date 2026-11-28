// Runtime server and optional OTLP trace endpoints. Defaults come from
// build-time Vite env vars and can be overridden in localStorage (neither is a
// secret). Changing either reloads the page so CSP can narrow connect-src.
const KEY = "happy-web.serverUrl";
const OTLP_KEY = "happy-web.otlpEndpoint";

export function isAllowedServerUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.username || u.password || u.search || u.hash) return false;
  if (u.protocol === "https:") return true;
  // Plain http only for a local dev server in dev builds.
  return import.meta.env.DEV && u.protocol === "http:" && ["localhost", "127.0.0.1"].includes(u.hostname);
}

export function normalizeServerUrl(raw: string): string {
  const u = new URL(raw.trim());
  return u.origin + u.pathname.replace(/\/+$/, "");
}

/** Normalizes an OTLP traces endpoint, appending `/v1/traces` when given a base URL. */
export function normalizeOtlpEndpoint(raw: string, exact = false): string {
  const base = normalizeServerUrl(raw);
  if (exact || base.endsWith("/v1/traces")) return base;
  return `${base}/v1/traces`;
}

export function defaultServerUrl(): string {
  const v = (import.meta.env.VITE_HAPPY_SERVER_URL as string | undefined) ?? "";
  return v && isAllowedServerUrl(v) ? normalizeServerUrl(v) : "";
}

export function getServerUrl(): string {
  try {
    const stored = localStorage.getItem(KEY);
    if (stored && isAllowedServerUrl(stored)) return normalizeServerUrl(stored);
  } catch {
    /* storage disabled */
  }
  return defaultServerUrl();
}

export function setServerUrl(raw: string): void {
  if (!isAllowedServerUrl(raw)) throw new Error("server URL must be https://");
  localStorage.setItem(KEY, normalizeServerUrl(raw));
}

export function defaultOtlpEndpoint(): string {
  const traces = (import.meta.env.VITE_OTEL_EXPORTER_OTLP_TRACES_ENDPOINT as string | undefined) ?? "";
  if (traces && isAllowedServerUrl(traces)) return normalizeOtlpEndpoint(traces, true);
  const base = (import.meta.env.VITE_OTEL_EXPORTER_OTLP_ENDPOINT as string | undefined) ?? "";
  if (base && isAllowedServerUrl(base)) return normalizeOtlpEndpoint(base, false);
  return "";
}

/** OTLP/HTTP traces URL (`.../v1/traces`), or "" when remote export is disabled. */
export function getOtlpEndpoint(): string {
  try {
    const stored = localStorage.getItem(OTLP_KEY);
    if (stored === "") return "";
    if (stored && isAllowedServerUrl(stored)) return normalizeOtlpEndpoint(stored, false);
  } catch {
    /* storage disabled */
  }
  return defaultOtlpEndpoint();
}

export function setOtlpEndpoint(raw: string): void {
  const trimmed = raw.trim();
  if (!trimmed) {
    localStorage.removeItem(OTLP_KEY);
    return;
  }
  if (!isAllowedServerUrl(trimmed)) throw new Error("OTLP URL must be https://");
  localStorage.setItem(OTLP_KEY, normalizeOtlpEndpoint(trimmed, false));
}
