/**
 * Drops halves of characters. An emoji is two UTF-16 units, so cutting a text by length can leave one
 * of them, which a model's API refuses ("Request contains invalid Unicode text").
 */
export function wellFormed(text: string): string {
  // With the `u` flag a whole pair is one character, so only a half left alone matches.
  return text.replace(/\p{Surrogate}/gu, "");
}
