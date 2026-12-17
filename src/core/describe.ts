import { FileNode, ProjectGraph, SymNode } from './types';

const TEST_RE = /(^|\/)(tests?|__tests__|specs?|e2e)\/|\.(test|spec)\.\w+$|_test\.(go|py)$|(^|\/)test_[^/]+\.py$|Tests?\.(java|cs)$/i;
const CONFIG_RE = /(^|\/)(config|settings|constants?|env|defaults?)[^/]*\.\w+$/i;
export const isTestPath = (p: string) => TEST_RE.test(p);

export function firstSentence(s: string, max = 160): string {
  const t = s.replace(/\s+/g, ' ').trim(); if (!t) return '';
  const m = t.match(/^.{12,}?[.!?](?=\s|$)/); const out = m ? m[0] : t;
  return out.length > max ? out.slice(0, max - 1) + '…' : out;
}

export interface Thresholds { hub: number }
export function thresholds(g: ProjectGraph): Thresholds {
  const arr = [...g.files.values()].map((f) => f.importedBy.length).sort((a, b) => a - b);
  return { hub: Math.max(5, arr[Math.floor(arr.length * 0.9)] ?? 5) };
}

/** Human-meaningful roles a file plays in the architecture. */
export function fileRoles(f: FileNode, g: ProjectGraph, t = thresholds(g)): string[] {
  const r: string[] = [];
  if (g.entryPoints.includes(f.id)) r.push('entry point');
  if (TEST_RE.test(f.id)) r.push('test');
  if (CONFIG_RE.test(f.id)) r.push('config');
  if (f.importedBy.length >= t.hub) r.push('hub');
  else if (f.importedBy.length >= 3 && f.imports.length <= 1) r.push('foundation');
  if (f.imports.length >= 8) r.push('orchestrator');
  if (f.symbols.length > 0 && f.symbols.every((s) => ['interface', 'type', 'enum', 'struct', 'trait'].includes(s.kind))) r.push('types only');
  if (!f.imports.length && !f.importedBy.length) r.push('isolated');
  return r;
}

const ROLE_TEXT: Record<string, string> = {
  'entry point': 'Entry point: where execution or the public API starts.',
  hub: 'Hub: many other files depend on this one, so changes here ripple widely.',
  foundation: 'Foundation: small building block reused across the codebase.',
  orchestrator: 'Orchestrator: coordinates many other modules.',
  test: 'Test code.', config: 'Configuration or constants.', 'types only': 'Declares types/interfaces only (no runtime logic).',
  isolated: 'Not connected to other files by imports (may be loaded dynamically or be a standalone script).',
};
export const roleText = (r: string) => ROLE_TEXT[r] ?? r;

export function fileDescription(f: FileNode, g: ProjectGraph, t = thresholds(g)): string {
  if (f.summary) return firstSentence(f.summary, 200);
  const hd = firstSentence(f.headerDoc, 200); if (hd) return hd;
  const roles = fileRoles(f, g, t); const exp = f.symbols.filter((s) => s.exported && s.kind !== 'method').slice(0, 4).map((s) => s.name);
  const bits: string[] = [];
  if (roles.includes('entry point')) bits.push('Entry point');
  else if (roles.includes('test')) bits.push('Test file');
  else if (roles.includes('hub')) bits.push(`Hub used by ${f.importedBy.length} files`);
  else if (roles.includes('foundation')) bits.push(`Foundation used by ${f.importedBy.length} files`);
  else if (roles.includes('orchestrator')) bits.push(`Coordinates ${f.imports.length} modules`);
  else bits.push(`${f.lang} source file`);
  if (exp.length) bits.push(`defines ${exp.join(', ')}`);
  return bits.join(' · ');
}

export function symDescription(s: SymNode, g: ProjectGraph): string {
  const d = firstSentence(s.doc, 200); if (d) return d;
  const callers = (g.symIn.get(s.id) ?? []).filter((e) => e.type === 'calls').length;
  const params = s.signature.match(/\(([^)]*)\)/)?.[1]?.trim();
  return `${s.kind[0].toUpperCase()}${s.kind.slice(1)}${params !== undefined && ['function', 'method'].includes(s.kind) ? ` taking (${params.length > 70 ? params.slice(0, 69) + '…' : params})` : ''}${callers ? ` · called from ${callers} place${callers > 1 ? 's' : ''}` : ''} · no doc comment`;
}
