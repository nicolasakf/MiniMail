import { z } from "zod";

import type { ComposeMode } from "./types";

const id = z.string().min(1).max(64);
const accountId = z.string().min(1).max(128);

const snippet = z.object({
  id,
  name: z.string().trim().min(1).max(80),
  html: z.string().min(1).max(100_000),
});

export const composeLibrarySchema = z.object({
  /** Any account can use any signature. */
  signatures: z.array(snippet).max(50),
  /** Per account, the signature a new message starts with. An account without an entry starts without one. */
  defaults: z.record(accountId, id),
  /** Whether the default signature also starts a reply, or a forward. A new message always has it. */
  addTo: z.object({ replies: z.boolean(), forwards: z.boolean() }),
});

export type ComposeLibrary = z.infer<typeof composeLibrarySchema>;
export type Signature = ComposeLibrary["signatures"][number];

export const EMPTY_COMPOSE_LIBRARY: ComposeLibrary = { signatures: [], defaults: {}, addTo: { replies: false, forwards: false } };

/** The signature a new message from this account starts with, or null. */
export function defaultSignature(library: ComposeLibrary, account: string): Signature | null {
  return library.signatures.find((item) => item.id === library.defaults[account]) ?? null;
}

/** The signature a message of this kind from this account starts with: the default, where the choices add it to this kind. */
export function signatureFor(library: ComposeLibrary, account: string, mode: ComposeMode): Signature | null {
  if ((mode === "reply" || mode === "replyAll") && !library.addTo.replies) return null;
  if (mode === "forward" && !library.addTo.forwards) return null;
  return defaultSignature(library, account);
}

export function withSignatureUse(library: ComposeLibrary, kind: keyof ComposeLibrary["addTo"], on: boolean): ComposeLibrary {
  return { ...library, addTo: { ...library.addTo, [kind]: on } };
}

export function withDefaultSignature(library: ComposeLibrary, account: string, signatureId: string | null): ComposeLibrary {
  const defaults = { ...library.defaults };
  if (signatureId === null) delete defaults[account];
  else defaults[account] = signatureId;
  return { ...library, defaults };
}

/** The library with this signature added, or the one of the same id replaced by it. */
export function withSignature(library: ComposeLibrary, signature: Signature): ComposeLibrary {
  const known = library.signatures.some((item) => item.id === signature.id);
  const signatures = known
    ? library.signatures.map((item) => (item.id === signature.id ? signature : item))
    : [...library.signatures, signature];
  return { ...library, signatures };
}

export function withoutSignature(library: ComposeLibrary, signatureId: string): ComposeLibrary {
  return {
    ...library,
    signatures: library.signatures.filter((item) => item.id !== signatureId),
    defaults: Object.fromEntries(Object.entries(library.defaults).filter(([, chosen]) => chosen !== signatureId)),
  };
}
