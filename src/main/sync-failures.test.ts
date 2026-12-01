import { describe, expect, it } from "vitest";

import { describeError } from "./providers/types";
import { isConnectionError, isDownloadLimit, isDroppedConnection, isWrappedConnectionError } from "./sync-failures";

const dropped = new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });

describe("isDownloadLimit", () => {
  it("knows a used-up download limit from other failures", () => {
    expect(isDownloadLimit(Object.assign(new Error("Command failed"), { responseText: "Account exceeded command or bandwidth limits. (Failure)" }))).toBe(true);
    expect(isDownloadLimit(Object.assign(new Error("Connection not available"), { reason: "[OVERQUOTA] Try again later" }))).toBe(true);
    expect(isDownloadLimit(new Error("Daily download limit reached"))).toBe(true);
    expect(isDownloadLimit(Object.assign(new Error("Connection not available"), { reason: "Too many simultaneous connections" }))).toBe(false);
    expect(isDownloadLimit(new Error("socket timeout"))).toBe(false);
  });
});

describe("connection failures", () => {
  it("are the ones where the server could not be reached or was failing", () => {
    expect(isConnectionError(dropped)).toBe(true);
    expect(isConnectionError(new DOMException("The operation was aborted due to timeout", "TimeoutError"))).toBe(true);
    expect(isConnectionError(Object.assign(new Error("Socket timeout"), { code: "ETIMEOUT" }))).toBe(true);
    expect(isConnectionError(new Error("The server took too long to answer."))).toBe(true);
    expect(isConnectionError(Object.assign(new Error("Error (HTTP 503)"), { name: "GraphError", status: 503 }))).toBe(true);
  });

  it("are not a refused sign-in, a rejected request, a bad certificate or a fault of ours", () => {
    expect(isConnectionError(Object.assign(new Error("Command failed"), { authenticationFailed: true }))).toBe(false);
    expect(isConnectionError(Object.assign(new Error("ErrorAccessDenied"), { name: "GraphError", status: 403 }))).toBe(false);
    expect(isConnectionError(new TypeError("fetch failed", { cause: { code: "CERT_HAS_EXPIRED" } }))).toBe(false);
    expect(isConnectionError(new TypeError("Cannot read properties of undefined"))).toBe(false);
  });

  it("are worth asking again at once only when nothing was waited for", () => {
    expect(isDroppedConnection(dropped)).toBe(true);
    expect(isDroppedConnection(new DOMException("The operation was aborted due to timeout", "TimeoutError"))).toBe(false);
    expect(isDroppedConnection(new TypeError("fetch failed", { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } }))).toBe(false);
    expect(isDroppedConnection(Object.assign(new Error("Error (HTTP 503)"), { name: "GraphError", status: 503 }))).toBe(false);
    expect(isDroppedConnection(new TypeError("Cannot read properties of undefined"))).toBe(false);
  });

  it("are seen through the layers the AI SDK wraps them in", () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    const wrapped = Object.assign(new Error("Failed after 2 attempts."), {
      lastError: new Error("Gateway request failed", { cause: new Error("Cannot connect to API", { cause: refused }) }),
    });
    expect(isWrappedConnectionError(wrapped)).toBe(true);
    const rejected = new Error("Invalid API key", { cause: Object.assign(new Error("Unauthorized"), { statusCode: 401 }) });
    expect(isWrappedConnectionError(rejected)).toBe(false);
  });

  it("say what happened to the connection", () => {
    expect(describeError(dropped)).toBe("fetch failed (UND_ERR_SOCKET: other side closed)");
    expect(describeError(new TypeError("fetch failed", { cause: { code: "ENOTFOUND", message: "getaddrinfo ENOTFOUND host" } }))).toBe(
      "fetch failed (getaddrinfo ENOTFOUND host)",
    );
    expect(describeError(new Error("plain"))).toBe("plain");
  });
});
