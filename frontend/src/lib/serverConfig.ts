const STORAGE_KEY = "inpulse_server_url";

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}

/**
 * Returns the configured backend base URL (e.g. "http://192.168.1.50:8000" or
 * "https://api.example.com"), or "" for same-origin web deployments.
 */
export function getServerBaseUrl(): string {
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved && saved.trim().length > 0) {
      return normalizeBaseUrl(saved);
    }
  } catch {
    // Ignore storage access errors in restricted contexts.
  }

  const envBase = import.meta.env.VITE_API_BASE_URL;
  if (typeof envBase === "string" && envBase.trim().length > 0) {
    return normalizeBaseUrl(envBase);
  }
  return "";
}

export function setServerBaseUrl(raw: string): string {
  const normalized = normalizeBaseUrl(raw);
  try {
    if (normalized) {
      window.localStorage.setItem(STORAGE_KEY, normalized);
    } else {
      window.localStorage.removeItem(STORAGE_KEY);
    }
  } catch {
    // Ignore storage access errors.
  }
  return normalized;
}

export function resolveApiUrl(path: string): string {
  const base = getServerBaseUrl();
  if (!base) return path;
  return `${base}${path.startsWith("/") ? path : `/${path}`}`;
}

export function resolveWsUrl(path = "/ws/stream"): string {
  const base = getServerBaseUrl();
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  if (base) {
    try {
      const parsed = new URL(base);
      const protocol = parsed.protocol === "https:" ? "wss:" : "ws:";
      const prefix = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
      return `${protocol}//${parsed.host}${prefix}${normalizedPath}`;
    } catch {
      // Fall back to current origin below if saved URL is invalid.
    }
  }
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}${normalizedPath}`;
}

export function isCapacitorNative(): boolean {
  const win = window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } };
  return Boolean(win.Capacitor?.isNativePlatform?.());
}

const STANDALONE_KEY = "inpulse_standalone_mode";

export function setStandaloneOverride(enabled: boolean | null): void {
  try {
    if (enabled === null) window.localStorage.removeItem(STANDALONE_KEY);
    else window.localStorage.setItem(STANDALONE_KEY, enabled ? "true" : "false");
  } catch {
    // Ignore storage errors.
  }
}

/**
 * Use the on-device standalone engine automatically on Android APK when no
 * custom remote backend server URL has been configured, or when explicitly enabled.
 */
export function shouldUseLocalEngine(): boolean {
  if (getServerBaseUrl().length > 0) return false;
  try {
    const flag = window.localStorage.getItem(STANDALONE_KEY);
    if (flag === "true") return true;
    if (flag === "false") return false;
  } catch {
    // Ignore storage errors.
  }
  return isCapacitorNative();
}
