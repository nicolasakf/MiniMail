import variant from "@jitl/quickjs-singlefile-cjs-release-sync";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import type { ExchangeRates } from "./exchange-rates";
import { sdk } from "./sdk";

export interface Invocation {
  source: string;
  input: {
    fx?: ExchangeRates;
    messages?: unknown[];
    state: Record<string, unknown>;
    event?: string | null;
    values?: Record<string, string | boolean>;
    today?: string;
    coverage: unknown;
    limits: unknown;
  };
  arrival: boolean;
  /** Optional execution mode; defaults to `"arrival"` when `arrival` is true, else `"render"`. */
  mode?: "render" | "arrival" | "schedule";
}

function normalizeGuestError(cause: unknown): Error {
  if (cause instanceof Error) return cause;
  if (cause && typeof cause === "object") {
    const obj = cause as { name?: unknown; message?: unknown; stack?: unknown };
    const name = typeof obj.name === "string" && obj.name ? obj.name : "Error";
    const message = typeof obj.message === "string" && obj.message ? obj.message : "";
    const stack = typeof obj.stack === "string" && obj.stack ? obj.stack.trim() : "";
    if (message || stack) {
      const text = message ? `${name}: ${message}` : name;
      return new Error(stack ? `${text}\n${stack}` : text);
    }
  }
  return new Error(typeof cause === "string" ? cause : "The tab script threw an error.");
}

/** A fresh WASM interpreter, no host functions, module loader or Node globals. Only JSON crosses the boundary. */
export async function evaluate({ source, input, arrival, mode }: Invocation): Promise<unknown> {
  const engine = await newQuickJSWASMModuleFromVariant(variant);
  const kind = mode ?? (arrival ? "arrival" : "render");
  const call =
    kind === "arrival"
      ? '(typeof onArrival === "function" ? onArrival(input) : {})'
      : kind === "schedule"
        ? '(typeof onSchedule === "function" ? onSchedule(input) : {})'
        : "render(input)";
  const program = `"use strict";
${sdk}
const input = JSON.parse(${JSON.stringify(JSON.stringify(input))});
${source}
;JSON.stringify({ result: ${call}, state: input.state });`;
  let output: unknown;
  try {
    output = engine.evalCode(program);
  } catch (cause) {
    throw normalizeGuestError(cause);
  }
  if (typeof output !== "string") throw new Error("The tab did not return a view.");
  return JSON.parse(output);
}
