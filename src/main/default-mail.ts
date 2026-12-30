/**
 * MiniMail as the default mail app: asking the system for it or giving it back, and holding the `mailto:` links other
 * apps hand over until the page can open a composer for each.
 */

import { parseMailto, type DefaultMailState, type MailLink } from "@shared/mailto";

/** The part of Electron's `app` this needs. */
export interface ProtocolApp {
  isPackaged: boolean;
  isDefaultProtocolClient(protocol: string): boolean;
  setAsDefaultProtocolClient(protocol: string): boolean;
  removeAsDefaultProtocolClient(protocol: string): boolean;
  getApplicationNameForProtocol(url: string): string;
}

/** Links waiting for the page; a page that fires many at once does not open that many composers. */
const MAX_WAITING = 10;

export class DefaultMail {
  private waiting: MailLink[] = [];

  constructor(
    private readonly app: ProtocolApp,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  /**
   * A development run is not offered: macOS would record Electron's own bundle, which cannot open
   * anything here. `scripts/install-mac-dev.cjs` builds are not packaged either.
   */
  state(): DefaultMailState {
    const available = this.platform === "darwin" && this.app.isPackaged;
    return {
      available,
      isDefault: available && this.app.isDefaultProtocolClient("mailto"),
      appName: this.app.getApplicationNameForProtocol("mailto://").replace(/\.app$/i, ""),
    };
  }

  /**
   * Turning it off hands the links to another mail app, the first one macOS lists; with none, to no app.
   * macOS may ask the person to confirm before it changes anything, and answers this call without
   * waiting for them, so the state returned here can still be the old one.
   */
  set(isDefault: boolean): DefaultMailState {
    if (!this.state().available) throw new Error("Only the installed app can be the default mail app.");
    const changed = isDefault ? this.app.setAsDefaultProtocolClient("mailto") : this.app.removeAsDefaultProtocolClient("mailto");
    if (!changed) throw new Error("macOS did not change the default mail app.");
    return this.state();
  }

  /** Keeps a link until the page takes it; false for anything that is not a `mailto:` link. */
  receive(url: string): boolean {
    const link = parseMailto(url);
    if (!link) return false;
    this.waiting = [...this.waiting, link].slice(-MAX_WAITING);
    return true;
  }

  /** Hands over every waiting link, once. */
  take(): MailLink[] {
    const links = this.waiting;
    this.waiting = [];
    return links;
  }
}
