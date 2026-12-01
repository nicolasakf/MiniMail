import { reportError, reportWarning, type EventExtras } from "./events";
import { describeError } from "./providers/types";

/** What a connection that could not be made, or broke, is called by Node, undici and imapflow. */
const CONNECTION_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "ETIMEOUT",
  "EPIPE",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTUNREACH",
  "EADDRNOTAVAIL",
  "NoConnection",
  "CONNECT_TIMEOUT",
  "GREETING_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);
const CONNECTION_MESSAGES = /^(fetch failed|socket timeout|unexpected close|connection not available|the server took too long to answer\.)/i;
/** A server we cannot trust is something to look at, even though `fetch` reports it like a dropped line. */
const CERTIFICATE = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS/;

/** How servers say an account used up what it may download for now (Gmail: about 2.5 GB a day over IMAP). */
const DOWNLOAD_LIMIT = /overquota|bandwidth limit|download limit|command or bandwidth|daily [^.]{0,30}limit/i;

export function isDownloadLimit(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { message, responseText, reason } = error as Record<string, unknown>;
  return DOWNLOAD_LIMIT.test([responseText, reason, message].filter((said) => typeof said === "string").join(" "));
}

/** The server is busy or failing on its side. */
export const isServerTrouble = (status: number): boolean => status === 429 || status >= 500;

/**
 * Whether the server could not be reached, or was failing: it passes by itself. A refused sign-in,
 * a request the server rejects or a fault of ours is not.
 */
export function isConnectionError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { name, message, code, status, cause, authenticationFailed } = error as Record<string, unknown>;
  if (authenticationFailed) return false;
  const causeCode = String((cause as { code?: unknown } | undefined)?.code ?? "");
  if (CERTIFICATE.test(causeCode) || CERTIFICATE.test(String(code ?? ""))) return false;
  if (name === "GraphError") return typeof status === "number" && isServerTrouble(status);
  if (name === "TimeoutError") return true;
  if (typeof code === "string" && CONNECTION_CODES.has(code)) return true;
  return CONNECTION_MESSAGES.test(String(message ?? "")) || CONNECTION_CODES.has(causeCode);
}

/** The same, looking through the layers a library (the AI SDK) wraps a failure in. */
export function isWrappedConnectionError(error: unknown): boolean {
  let link = error;
  for (let depth = 0; link && depth < 5; depth += 1) {
    if (isConnectionError(link)) return true;
    const { lastError, cause } = link as { lastError?: unknown; cause?: unknown };
    link = lastError ?? cause;
  }
  return false;
}

/**
 * A connection that broke or could not be made at once, so asking again is cheap. A timeout is not
 * one: it already waited.
 */
export function isDroppedConnection(error: unknown): boolean {
  if (!isConnectionError(error)) return false;
  const { name, code, status, cause } = error as Record<string, unknown>;
  if (name === "TimeoutError" || status !== undefined) return false;
  const codes = [code, (cause as { code?: unknown } | undefined)?.code].join(" ");
  return !/TIMEOUT|TIMEDOUT/.test(codes);
}

/** A background read of mail failed: a warning when the connection is why, an error otherwise. */
export function reportSyncFailure(title: string, error: unknown, extras: EventExtras = {}, detail = describeError(error)): void {
  (isConnectionError(error) ? reportWarning : reportError)("sync", title, detail, extras);
}
