export type LayoutMode = 'layers' | 'tree' | 'groups';
export interface FilterState {
  relations: { imports: boolean; calls: boolean; extends: boolean; contains: boolean };
  hideLowConf: boolean; minWeight: number;
  symbolKinds: Record<string, boolean>; exportedOnly: boolean;
  hiddenLangs: string[]; hiddenModules: string[];
  include: string; exclude: string; hideTests: boolean;
  minLoc: number; topPercent: number; hideIsolated: boolean;
  focus: { id: string; depth: number; dir: 'both' | 'in' | 'out' } | null;
}
export interface StyleState {
  layout: LayoutMode; colorBy: 'module' | 'language' | 'importance' | 'folder'; sizeBy: 'lines' | 'importance' | 'uniform';
  labels: 'auto' | 'always' | 'never'; edgeStyle: 'curved' | 'straight' | 'taxi'; edgeOpacity: number;
  arrows: boolean; edgeLabels: boolean; direction: 'down' | 'right'; autoCollapse: boolean;
}
export const SYMBOL_KINDS = ['class', 'interface', 'struct', 'trait', 'enum', 'type', 'function', 'method', 'module'];
export const defaultFilters = (): FilterState => ({
  relations: { imports: true, calls: true, extends: true, contains: true }, hideLowConf: false, minWeight: 1,
  symbolKinds: Object.fromEntries(SYMBOL_KINDS.map((k) => [k, true])), exportedOnly: false,
  hiddenLangs: [], hiddenModules: [], include: '', exclude: '', hideTests: false, minLoc: 0, topPercent: 100, hideIsolated: false, focus: null,
});
export const defaultStyle = (): StyleState => ({
  layout: 'layers', colorBy: 'module', sizeBy: 'lines', labels: 'auto', edgeStyle: 'curved', edgeOpacity: 0.55,
  arrows: true, edgeLabels: false, direction: 'down', autoCollapse: true,
});

/** Comma-separated terms; `*` is a wildcard; case-insensitive substring otherwise. */
export function compileText(s: string): ((p: string) => boolean) | null {
  const terms = s.split(',').map((t) => t.trim().toLowerCase()).filter(Boolean); if (!terms.length) return null;
  const res = terms.map((t) => (t.includes('*') ? new RegExp(t.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')) : null));
  return (p) => { const l = p.toLowerCase(); return terms.some((t, i) => (res[i] ? res[i]!.test(l) : l.includes(t))); };
}
export function activeFilterCount(f: FilterState): number {
  const d = defaultFilters(); let n = 0;
  for (const k of Object.keys(d.relations) as (keyof FilterState['relations'])[]) if (f.relations[k] !== d.relations[k]) n++;
  n += Object.keys(d.symbolKinds).filter((k) => f.symbolKinds[k] === false).length ? 1 : 0;
  n += (f.hideLowConf ? 1 : 0) + (f.minWeight > 1 ? 1 : 0) + (f.exportedOnly ? 1 : 0) + (f.hiddenLangs.length ? 1 : 0) + (f.hiddenModules.length ? 1 : 0)
    + (f.include ? 1 : 0) + (f.exclude ? 1 : 0) + (f.hideTests ? 1 : 0) + (f.minLoc > 0 ? 1 : 0) + (f.topPercent < 100 ? 1 : 0) + (f.hideIsolated ? 1 : 0) + (f.focus ? 1 : 0);
  return n;
}
export const TEST_PATH = /(^|\/)(tests?|__tests__|specs?|e2e)\/|\.(test|spec)\.\w+$|_test\.(go|py)$|(^|\/)test_[^/]+\.py$|Tests?\.(java|cs)$/i;
