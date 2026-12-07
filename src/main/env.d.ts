/**
 * Build-time variables for the main process. electron-vite inlines every
 * `MAIN_VITE_*` variable from `.env.local` (see `.env.example`).
 */
interface ImportMetaEnv {
  readonly MAIN_VITE_GOOGLE_CLIENT_ID?: string;
  readonly MAIN_VITE_GOOGLE_CLIENT_SECRET?: string;
  readonly MAIN_VITE_MICROSOFT_CLIENT_ID?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

/** Files imported with `?raw` come in as their text (the CLI's client script is written out by the app). */
declare module "*?raw" {
  const content: string;
  export default content;
}

/** imapflow's table of the names mail folders go by, in many languages (it ships no types for it). */
declare module "imapflow/lib/special-use.js" {
  const names: {
    specialUse(hasExtension: boolean, folder: { flags: Set<string>; name: string }): { flag?: string | null } | undefined;
  };
  export default names;
}
