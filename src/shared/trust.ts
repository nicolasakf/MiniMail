/** Upper bound on remembered senders, so the file cannot grow without limit. */
export const MAX_TRUSTED_SENDERS = 2000;

/** The form a sender address is stored and compared in. */
export function trustKey(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Whether a message's remote images load without asking. Both must hold: the user chose to
 * trust this exact address, and the receiving server verified the message really came from it.
 * Trust alone is not enough, because a From address is trivial to forge and a forged message
 * would otherwise turn the user's own choice into a tracking pixel.
 */
export function autoLoadsImages(
  trusted: ReadonlySet<string>,
  from: { email: string },
  authenticated: boolean | undefined,
): boolean {
  return authenticated === true && trusted.has(trustKey(from.email));
}

/**
 * Counts the copies of the user's own mail in Sent and Drafts as verified. No server received them,
 * so they carry no verification results, but only the account itself writes there. The From address
 * must be one of the user's: the same address in any other folder may be forged.
 */
export function verifyOwnCopy<T extends { folder: string; from: { email: string }; authenticated?: boolean }>(
  message: T,
  ownEmails: readonly string[],
): T {
  if (message.folder !== "sent" && message.folder !== "drafts") return message;
  const from = trustKey(message.from.email);
  if (!ownEmails.some((email) => trustKey(email) === from)) return message;
  return { ...message, authenticated: true };
}

/**
 * Whether the user wrote this message: it is from one of their accounts and verified. Its images
 * load with nothing to ask or to say.
 */
export function isOwnMail(own: ReadonlySet<string>, from: { email: string }, authenticated: boolean | undefined): boolean {
  return authenticated === true && own.has(trustKey(from.email));
}
