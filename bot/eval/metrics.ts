/** Retrieval-quality metrics for the catalog eval harness. Pure functions. */

/** Share of expected tables present in the first K returned. */
export function recallAtK(returned: string[], expected: string[], k: number): number {
  if (expected.length === 0) return 1;
  const top = new Set(returned.slice(0, k).map((t) => t.toLowerCase()));
  const hit = expected.filter((t) => top.has(t.toLowerCase())).length;
  return hit / expected.length;
}

/** Reciprocal rank of the first expected table (0 when none returned). */
export function reciprocalRank(returned: string[], expected: string[]): number {
  const exp = new Set(expected.map((t) => t.toLowerCase()));
  for (let i = 0; i < returned.length; i++) {
    if (exp.has(returned[i]!.toLowerCase())) return 1 / (i + 1);
  }
  return 0;
}

export function mean(xs: number[]): number {
  return xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
}

/** Nearest-rank percentile (p in 0..100). */
export function percentile(xs: number[], p: number): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[idx]!;
}

export interface CaseOutcome {
  returned: string[];
  expected: string[];
  ms: number;
}

export interface ConfigReport {
  recall3: number;
  recall5: number;
  recall8: number;
  mrr: number;
  avgTables: number;
  p50: number;
  p95: number;
}

/** Macro-averaged report over all golden cases. */
export function summarise(cases: CaseOutcome[]): ConfigReport {
  return {
    recall3: mean(cases.map((c) => recallAtK(c.returned, c.expected, 3))),
    recall5: mean(cases.map((c) => recallAtK(c.returned, c.expected, 5))),
    recall8: mean(cases.map((c) => recallAtK(c.returned, c.expected, 8))),
    mrr: mean(cases.map((c) => reciprocalRank(c.returned, c.expected))),
    avgTables: mean(cases.map((c) => c.returned.length)),
    p50: percentile(cases.map((c) => c.ms), 50),
    p95: percentile(cases.map((c) => c.ms), 95),
  };
}
