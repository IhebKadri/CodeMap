/** Helpers nobody uses. */
export function neverUsed(x: number): number { return x * 2; }
export function usedInternally(x: number): number { return x + 1; }
export function wrapper(): number { return usedInternally(2); }
