import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import { extensionManifest, grantsSchema } from "@shared/extensions";
import type { Cipher } from "../category-store";
import { reportError } from "../events";
import { migrate } from "../migrate";
import { examples, guide, starter, starterScript } from "./starter";

const bundle = z.object({ manifest: extensionManifest, source: z.string().min(1) });
export type Bundle = z.infer<typeof bundle>;
const saved = z.object({
  version: z.literal(4), bundle, enabled: z.boolean(), grants: grantsSchema,
  since: z.number(), handled: z.array(z.string()), state: z.record(z.string(), z.unknown()),
  /** Local YYYY-MM-DD when `onSchedule` last ran, so restarts never replay the same day. */
  lastScheduled: z.string().optional(),
});
export type SavedTab = z.infer<typeof saved>;

export function revision(value: Bundle): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function decodeTab(value: unknown): SavedTab {
  const { version } = z.object({ version: z.number().int() }).parse(value);
  return saved.parse(migrate(value, version, 4, {
    1: (old) => {
      const tab = saved.extend({ version: z.literal(1) }).parse(old);
      // An older approval never included text or downloads.
      return { ...tab, version: 2, grants: { ...tab.grants, readBody: false, downloadBody: false } };
    },
    2: (old) => {
      const tab = saved.extend({ version: z.literal(2) }).parse(old);
      return { ...tab, version: 3, grants: { ...tab.grants, ai: [] } };
    },
    3: (old) => {
      const tab = saved.extend({ version: z.literal(3) }).parse(old);
      return { ...tab, version: 4, grants: { ...tab.grants, readAttachments: false, schedule: false } };
    },
  }));
}

async function directory(path: string): Promise<boolean> {
  try {
    if (!(await lstat(path)).isDirectory()) throw new Error("The tab folder must be a local directory.");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function regularFile(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("The tab needs ordinary local files.");
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

/** Drafts are editable. Only an explicitly approved, encrypted snapshot can ever see mail. */
export class TabStore {
  constructor(private readonly root: string, private readonly cipher: Cipher) {}

  private path(id: string) {
    return join(this.root, z.string().uuid().parse(id) + ".json");
  }

  private draft(id: string) {
    return join(this.root, "drafts", z.string().uuid().parse(id));
  }

  private async prepare() {
    for (const path of [this.root, join(this.root, "drafts")]) {
      if (!(await directory(path))) await mkdir(path, { mode: 0o700, recursive: true });
    }
  }

  async load() {
    const tabs = new Map<string, SavedTab>();
    const drafts = new Set<string>();
    if (!(await directory(this.root))) return { tabs, drafts };
    const unreadable = new Set<string>();
    for (const name of await readdir(this.root)) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -5);
      if (!z.string().uuid().safeParse(id).success) continue;
      try {
        const file = z.object({ version: z.literal(1), encrypted: z.string() }).parse(JSON.parse(await regularFile(this.path(id))));
        tabs.set(id, decodeTab(JSON.parse(this.cipher.decryptString(Buffer.from(file.encrypted, "base64")))));
      } catch (error) {
        unreadable.add(id);
        reportError("extensions", "A saved tab could not be opened", "The original was kept.", { context: String(error) });
      }
    }
    const work = join(this.root, "drafts");
    if (await directory(work)) {
      for (const name of await readdir(work)) {
        if (!unreadable.has(name) && z.string().uuid().safeParse(name).success) drafts.add(name);
      }
    }
    return { tabs, drafts };
  }

  async create(id: string, current?: Bundle) {
    await this.prepare();
    const folder = this.draft(id);
    if (await directory(folder)) {
      // Refresh only MiniMail's original, unedited documentation and examples on Edit with…
      for (const [name, digest, contents] of [
        ["SDK.md", "a0a34bcb812e5e53a5c521c3867a0638f76db9a6cd64cfc6ebb38ad731961613", guide],
        ["SDK.md", "90be699438078ea3c9596ed2c93f455735a6f05fc5176a828a28d843e0fcfcb9", guide],
        ["SDK.md", "c3eebcbe8b26cf950570b354e99ff0ed0c462242183f17b3a31ec946de69380a", guide],
        ["SDK.md", "2da6363235c7d97d6271a7f4adf4522c9f0fce12900f05f0a687592bea6fa895", guide],
        ["sample.json", "cc233a28be0c00442ddaf0b1a17476a2fe780195b05eada1189be109e688d944", JSON.stringify(examples, null, 2)],
      ]) {
        const path = join(folder, name);
        if (createHash("sha256").update(await regularFile(path)).digest("hex") !== digest) continue;
        const temp = path + "." + randomUUID();
        await writeFile(temp, contents, { mode: 0o600, flag: "wx" });
        await rename(temp, path);
      }
      return folder;
    }
    await mkdir(folder, { mode: 0o700 });
    const files = {
      "manifest.json": JSON.stringify(current?.manifest ?? starter, null, 2),
      "tab.js": current?.source ?? starterScript,
      "SDK.md": guide,
      "sample.json": JSON.stringify(examples, null, 2),
    };
    for (const [name, text] of Object.entries(files)) {
      await writeFile(join(folder, name), text, { mode: 0o600, flag: "wx" });
    }
    return folder;
  }

  async readDraft(id: string): Promise<Bundle> {
    const folder = this.draft(id);
    if (!(await directory(this.root)) || !(await directory(join(this.root, "drafts"))) || !(await directory(folder))) throw new Error("The draft folder is missing.");
    const manifest = JSON.parse(await regularFile(join(folder, "manifest.json")));
    const source = await regularFile(join(folder, "tab.js"));
    return bundle.parse({ manifest, source });
  }

  async save(id: string, tab: SavedTab) {
    if (!this.cipher.isEncryptionAvailable()) throw new Error("Unlock the keychain to save this tab.");
    if (!(await directory(this.root))) throw new Error("The tab folder is missing.");
    const file = this.path(id);
    const encrypted = this.cipher.encryptString(JSON.stringify(tab)).toString("base64");
    const temp = file + "." + randomUUID();
    await writeFile(temp, JSON.stringify({ version: 1, encrypted }), { mode: 0o600, flag: "wx" });
    await rename(temp, file);
  }

  async discard(id: string) {
    // Only remove a draft created for this id. Never follow a replaced drafts directory.
    if (!(await directory(this.root))) throw new Error("The tab folder is missing.");
    if (await directory(join(this.root, "drafts"))) await rm(this.draft(id), { recursive: true, force: true });
  }

  async remove(id: string) {
    await this.discard(id);
    await rm(this.path(id), { force: true });
  }
}
