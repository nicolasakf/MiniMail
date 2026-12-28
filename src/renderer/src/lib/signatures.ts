import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { signatureFor, type ComposeLibrary } from "@shared/compose-library";
import type { ComposeMode } from "@shared/types";

import { api } from "@/lib/api";
import { noteShownError } from "@/lib/events";
import { cleanEditorHtml, plainBody, plainEditorHtml } from "@/lib/rich-compose";

/** The signatures and each account's default, shared by the composers and the Settings page. */
let library: ComposeLibrary | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function publish(next: ComposeLibrary): ComposeLibrary {
  library = next;
  for (const listener of listeners) listener();
  return next;
}

let writes: Promise<unknown> = Promise.resolve();

/** Applies a change to what is saved now (another window may have written since) and saves it. */
function change(edit: (current: ComposeLibrary) => ComposeLibrary): Promise<ComposeLibrary> {
  const run = writes.then(async () => publish(await api.composeLibrary.set(edit(await api.composeLibrary.get()))));
  // expected: the caller of this change gets the failure; the next change must still run.
  writes = run.catch(() => undefined);
  return run;
}

/** `onError` gets what to show in place, and an empty string once a change has been saved. */
export function useComposeLibrary(onError: (message: string) => void) {
  const current = useSyncExternalStore(subscribe, () => library);
  const [busy, setBusy] = useState(false);
  const report = useRef(onError);
  useEffect(() => {
    report.current = onError;
  });

  useEffect(() => {
    let live = true;
    api.composeLibrary.get().then(publish, (reason: unknown) => {
      if (live) report.current(`Could not load signatures: ${String(reason)}`);
    });
    return () => {
      live = false;
    };
  }, []);

  const write = useCallback(async (edit: (now: ComposeLibrary) => ComposeLibrary): Promise<boolean> => {
    setBusy(true);
    try {
      await change(edit);
      report.current("");
      return true;
    } catch (reason) {
      report.current(reason instanceof Error ? reason.message : String(reason));
      noteShownError("Could not save signatures and templates", reason);
      return false;
    } finally {
      setBusy(false);
    }
  }, []);

  return { library: current, busy, write };
}

/**
 * A plain-text message of the CLI with the account's default signature under it, as the composer starts a
 * message of that kind (`below` is the original text of a plain-text forward, which stays under the signature).
 * `keepFrom` is the body being replaced: the signature is then kept only if that body still held it.
 * With `html`, what was written is the editor's HTML, and no signature goes in when it already holds it.
 * Null when no signature goes in.
 */
export async function signedBody(
  accountId: string,
  mode: ComposeMode,
  written: string,
  options: { below?: string; keepFrom?: string; html?: boolean } = {},
): Promise<{ body: string; bodyHtml: string } | null> {
  let saved: ComposeLibrary;
  try {
    saved = await api.composeLibrary.get();
  } catch {
    // expected: the main process recorded it; the draft is written without a signature.
    return null;
  }
  const signature = signatureFor(saved, accountId, mode);
  if (!signature) return null;
  const html = cleanEditorHtml(signature.html, true);
  const text = plainBody(html).trim();
  const { keepFrom, below = "" } = options;
  if (keepFrom !== undefined && !(text && keepFrom.includes(text))) return null;
  let above = written.trimEnd();
  if (options.html) {
    if (text && plainBody(above).includes(text)) return null;
  } else {
    // Text read back from the draft already ends with the signature; it goes under it once.
    if (text && above.endsWith(text)) above = above.slice(0, -text.length).trimEnd();
    above = plainEditorHtml(above);
  }
  const original = below.replace(/^\n+/, "");
  const bodyHtml = `${above}<p></p>${html}${original ? `<p></p>${plainEditorHtml(original)}` : ""}`;
  return { body: plainBody(bodyHtml), bodyHtml };
}
