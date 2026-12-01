import type { AiProvider } from "@shared/ai-providers";
import { buildSortEstimate, type SortCount, type SortEstimate } from "@shared/sort-estimate";
import type { SortRange } from "@shared/sort-range";
import type { Category, SortFolder } from "@shared/types";

import { buildClassificationRequest } from "./jev";

/** The longest preview a list row holds (`makeSnippet`). */
const PREVIEW_CHARS = 500;

/** The characters of a long sorting request with these categories: sender, subject and a full preview. */
export function longestRequestChars(categories: readonly Category[]): number {
  const { state, questions } = buildClassificationRequest(
    {
      from: { name: "n".repeat(30), email: `${"a".repeat(28)}@example.com` },
      subject: "s".repeat(90),
      preview: "word ".repeat(PREVIEW_CHARS / 5),
      signal: "newsletter",
    },
    categories,
  );
  return JSON.stringify({ state, questions }).length;
}

export function sortEstimate(input: {
  count: SortCount;
  folders: readonly SortFolder[];
  range: SortRange;
  categories: readonly Category[];
  provider: AiProvider;
  model: string;
  pricePerMillion: number | null;
}): SortEstimate {
  const { categories, ...rest } = input;
  return buildSortEstimate({ ...rest, categories: categories.length, requestChars: longestRequestChars(categories) });
}
