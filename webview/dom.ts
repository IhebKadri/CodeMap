export type Child = Node | string | null | undefined;
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...kids: Child[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  for (const c of kids) if (c != null) e.append(c);
  return e;
}
export const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
export const debounce = <A extends unknown[]>(fn: (...a: A) => void, ms: number) => { let t: number | undefined; return (...a: A) => { clearTimeout(t); t = window.setTimeout(() => fn(...a), ms); }; };
