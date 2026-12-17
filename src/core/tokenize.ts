const STOP = new Set(`a an the and or of to in on is are was be it its this that these those with for from by as at not no if else then
do does did how what where when why which who whom can could should would will may might must we you i they he she them us our your
const let var function return import export default def class self this true false null none nil undefined new public private protected
static final void int string bool boolean float double long char byte any type interface struct enum impl fn func pub use mod package
namespace using extends implements async await yield try catch finally throw throws raise except pass break continue while switch case
get set use used uses using file code`.split(/\s+/));

export function splitIdent(s: string): string[] {
  return s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/).filter(Boolean).map((p) => p.toLowerCase());
}

export function stem(w: string): string {
  if (w.length > 5 && w.endsWith('ies')) return w.slice(0, -3) + 'y';
  if (w.length > 5 && w.endsWith('ing')) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith('ed')) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  return w;
}

/** Identifier-aware tokenizer shared by indexing and querying. */
export function tokenize(text: string, keepStop = false): string[] {
  const out: string[] = [];
  const re = /[A-Za-z_][A-Za-z0-9_]*/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const id = m[0];
    const parts = splitIdent(id);
    if (parts.length > 1) {
      const joined = parts.join('');
      if (joined.length >= 4) out.push(stem(joined));
    }
    for (const p of parts) {
      if (p.length < 2 || (!keepStop && STOP.has(p))) continue;
      out.push(stem(p));
    }
  }
  return out;
}

/** Compact "terms" blob stored per symbol: most frequent tokens, repeated up to 3x. */
export function termBlob(text: string, maxTokens = 60): string {
  const c = new Map<string, number>();
  for (const t of tokenize(text)) c.set(t, (c.get(t) || 0) + 1);
  return [...c.entries()].sort((a, b) => b[1] - a[1]).slice(0, maxTokens)
    .map(([t, n]) => Array(Math.min(n, 3)).fill(t).join(' ')).join(' ');
}

export function isStop(w: string): boolean { return STOP.has(w); }
