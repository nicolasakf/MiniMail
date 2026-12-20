import { existsSync, readFileSync } from "node:fs";

import { EMPTY_COMPOSE_LIBRARY, composeLibrarySchema, type ComposeLibrary } from "@shared/compose-library";

import { writePrivateFile, type Cipher } from "./category-store";

const VERSION = 4;

type Stored = Record<string, unknown>;

/** `STEPS[n]` upgrades a file of version n + 1. A file of version 1 has no `version` field. */
const STEPS: readonly ((stored: Stored) => Stored)[] = [
  // 1 to 2: each account can have a default signature; none had been chosen.
  (stored) => ({ ...stored, defaults: {} }),
  // 2 to 3: signatures belong to no account; every account can choose any of them as its default.
  (stored) => ({
    ...stored,
    signatures: Array.isArray(stored.signatures)
      ? stored.signatures.map(({ accountId: _account, ...signature }: Record<string, unknown>) => signature)
      : stored.signatures,
  }),
  // 3 to 4: replies and forwards can start with the default signature too; until chosen, they do not.
  (stored) => ({ ...stored, addTo: { replies: false, forwards: false } }),
];

/** Account signatures stay encrypted on the same machine as local drafts. */
export class ComposeLibraryStore {
  constructor(private readonly path: string, private readonly cipher: Cipher) {}

  get(): ComposeLibrary {
    if (!existsSync(this.path)) return structuredClone(EMPTY_COMPOSE_LIBRARY);
    let { stored, version } = this.read();
    for (; version < VERSION; version += 1) stored = STEPS[version - 1]!(stored);
    return composeLibrarySchema.parse(stored);
  }

  set(value: ComposeLibrary): ComposeLibrary {
    if (!this.cipher.isEncryptionAvailable()) throw new Error("Secure storage is unavailable.");
    if (existsSync(this.path) && this.read().version > VERSION) {
      throw new Error("The signatures were saved by a newer version of MiniMail, so this change was not saved.");
    }
    writePrivateFile(this.path, this.cipher.encryptString(JSON.stringify({ version: VERSION, ...value })).toString("base64"));
    return value;
  }

  private read(): { stored: Stored; version: number } {
    if (!this.cipher.isEncryptionAvailable()) throw new Error("Secure storage is unavailable.");
    const data = readFileSync(this.path, "utf8");
    const stored = JSON.parse(this.cipher.decryptString(Buffer.from(data, "base64"))) as Stored;
    return { stored, version: typeof stored.version === "number" ? stored.version : 1 };
  }
}
