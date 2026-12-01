import { useEffect, useState } from "react";

import type { SortEstimate } from "@shared/sort-estimate";
import type { SortEstimateRequest } from "@shared/types";

import { api } from "@/lib/api";

/** How long a choice rests before its cost is asked for, so typing a number asks once. */
const PAUSE_MS = 350;

/**
 * What a sort with these choices costs at most; null `request` asks nothing. It is worked out again
 * when the choices change, or `changed` does (something else the cost depends on).
 */
export function useSortEstimate(request: SortEstimateRequest | null, changed = "") {
  const [result, setResult] = useState<{ key: string; estimate: SortEstimate | null; failed: boolean }>({ key: "", estimate: null, failed: false });
  const key = request ? JSON.stringify([request, changed]) : "";
  useEffect(() => {
    if (!request) return undefined;
    let cancelled = false;
    const timer = setTimeout(() => {
      api.categories
        .sortEstimate(request)
        .then((estimate) => !cancelled && setResult({ key, estimate, failed: false }))
        // expected: recorded by the main process; the card says there is no estimate.
        .catch(() => !cancelled && setResult({ key, estimate: null, failed: true }));
    }, PAUSE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // `key` stands for the request and for what else changes the cost.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  // The cost of an earlier choice is never shown beside this one.
  const current = result.key === key;
  return { estimate: current ? result.estimate : null, failed: current && result.failed };
}
