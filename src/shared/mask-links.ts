/** How the CLI hides the address behind a link: mail and drafts show `[link host]` in its place. */

export const LINK = /(?:https?:\/\/|www\.)[^\s<>"']+/gi;
const TRAILING = /[.,;:!?)\]}]+$/;

export function hostOf(link: string): string {
  try {
    return new URL(/^www\./i.test(link) ? `https://${link}` : link).hostname.toLowerCase() || "unknown";
  } catch {
    // expected: a link that is not a valid address still has to be hidden, so it is named by what it is.
    return "unknown";
  }
}

/** A matched address without the punctuation that ends the sentence around it. */
export function trimLink(match: string): string {
  const trailing = TRAILING.exec(match)?.[0] ?? "";
  return trailing ? match.slice(0, match.length - trailing.length) : match;
}

export const linkPlaceholder = (link: string): string => `[link ${hostOf(link)}]`;

/** Every web address becomes `[link host]`: the path and query carry reset and sign-in tokens. */
export function maskLinks(text: string): string {
  return text.replace(LINK, (match) => {
    const link = trimLink(match);
    return `${linkPlaceholder(link)}${match.slice(link.length)}`;
  });
}
