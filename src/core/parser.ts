import Parser from 'web-tree-sitter';
import * as path from 'path';
import { LangSpec, langForFile, langFamily } from './languages';
import { RawFile, RawSymbol, SymKind } from './types';
import { termBlob } from './tokenize';

type Node = Parser.SyntaxNode;
interface Ctx { name: string; isType: boolean; sym?: RawSymbol }
const TYPE_KINDS = new Set<SymKind>(['class', 'interface', 'struct', 'trait', 'enum', 'module']);
const FN_VALUE = /^(arrow_function|function_expression|function|generator_function)$/;

export class CodeParser {
  private parser!: Parser;
  private langs = new Map<string, Parser.Language>();
  constructor(private wasmDir: string) {}

  async init(): Promise<void> {
    await Parser.init({ locateFile: (n: string) => path.join(this.wasmDir, n) });
    this.parser = new Parser();
  }
  private async lang(spec: LangSpec): Promise<Parser.Language> {
    let l = this.langs.get(spec.id);
    if (!l) { l = await Parser.Language.load(path.join(this.wasmDir, spec.wasm)); this.langs.set(spec.id, l); }
    return l;
  }
  async parse(rel: string, src: string): Promise<RawFile | null> {
    const spec = langForFile(rel);
    if (!spec) return null;
    this.parser.setLanguage(await this.lang(spec));
    const tree = this.parser.parse(src);
    try { return extract(tree.rootNode, src, spec); } finally { tree.delete(); }
  }
  dispose(): void { try { this.parser?.delete(); } catch { /* ignore */ } }
}

const strip = (s: string) => s.replace(/^\s*['"`]|['"`]\s*$/g, '');
const clean = (s: string, max = 300) => s
  .replace(/^\s*(\/\*\*?|\/\/\/?|#+|"""|'''|--)\s?/gm, '').replace(/\*\/\s*$/gm, '').replace(/^\s*\*\s?/gm, '')
  .replace(/"""|'''/g, '').replace(/@\w+\s+\{[^}]*\}/g, '').replace(/\s+/g, ' ').trim().slice(0, max);

function lastIdent(n: Node | null | undefined, d = 0): string | undefined {
  if (!n || d > 6) return undefined;
  if (n.type === 'call_expression' || n.type === 'call' || n.type === 'parenthesized_expression') return undefined;
  if (n.namedChildCount === 0) return /identifier|name$|^import$|constant/.test(n.type) ? n.text : undefined;
  for (const f of ['property', 'attribute', 'field', 'name', 'function', 'method']) {
    const c = n.childForFieldName(f);
    if (c) return lastIdent(c, d + 1);
  }
  return lastIdent(n.namedChild(n.namedChildCount - 1), d + 1);
}
const GLOBAL_RECV = new Set(`console Math JSON Object Array Promise process window document Number String Date Reflect Symbol Buffer Intl URL Map Set
fs path os assert crypto child_process
sys re json logging time random subprocess str list dict tuple itertools functools collections shutil pathlib datetime
fmt strings strconv errors sync log bytes bufio sort filepath ioutil
System Arrays Collections Objects Optional Files Paths Integer Long Double Boolean Character StringBuilder LocalDate Instant Thread
std Vec Option Result Box Rc Arc String`.split(/\s+/));
function rootReceiver(n: Node | null | undefined): string | undefined {
  let c = n; let g = 0;
  while (c && g++ < 8) {
    if (c.type === 'identifier' || c.type === 'type_identifier') return c.text;
    c = c.childForFieldName('object') ?? c.childForFieldName('operand') ?? c.childForFieldName('expression') ?? c.childForFieldName('value') ?? null;
  }
  return undefined;
}
function calleeName(node: Node): string | undefined {
  const fn = node.childForFieldName('function');
  const recv = node.childForFieldName('object') ?? node.childForFieldName('receiver')
    ?? fn?.childForFieldName('object') ?? fn?.childForFieldName('operand') ?? fn?.childForFieldName('expression') ?? fn?.childForFieldName('argument');
  const rr = rootReceiver(recv);
  if (rr && GLOBAL_RECV.has(rr)) return undefined;
  const f = node.childForFieldName('function') ?? node.childForFieldName('method') ?? node.childForFieldName('constructor')
    ?? node.childForFieldName('name') ?? node.childForFieldName('type');
  return lastIdent(f);
}
function firstStringArg(node: Node): string | undefined {
  const args = node.childForFieldName('arguments') ?? node.namedChildren.find((c) => c.type === 'argument_list' || c.type === 'arguments');
  const first = args?.namedChild(0);
  if (first && /string/.test(first.type)) { const s = strip(first.text); return s.includes('${') ? undefined : s; }
  return undefined;
}
function declName(node: Node): string | undefined {
  let d = node.childForFieldName('declarator'); let g = 0;
  while (d && g++ < 8) {
    if (/^(identifier|field_identifier|qualified_identifier|destructor_name|operator_name)$/.test(d.type)) return d.text;
    d = d.childForFieldName('declarator') ?? d.namedChild(0);
  }
  return undefined;
}
function parseInherits(header: string, fam: string): string[] {
  let raw: string[] = [];
  const m = (re: RegExp) => header.match(re)?.[1];
  if (fam === 'js' || fam === 'java') {
    const e = m(/\bextends\s+([^{]+?)(?:\bimplements\b|$)/); const i = m(/\bimplements\s+([^{]+)/);
    raw = [...(e ? e.split(',') : []), ...(i ? i.split(',') : [])];
  } else if (fam === 'py') { raw = (m(/\(([^)]*)\)/) ?? '').split(',').filter((x) => !x.includes('=')); }
  else if (fam === 'cs' || fam === 'c') { raw = (m(/:\s*([^{]+?)(?:\bwhere\b|$)/) ?? '').replace(/\b(public|private|protected|virtual)\b/g, '').split(','); }
  else if (fam === 'rb') { const r = m(/<\s*([\w:]+)/); if (r) raw = [r]; }
  return raw.map((x) => x.replace(/<.*$/, '').trim().split(/[.:]+/).pop() ?? '').filter((x) => /^[A-Za-z_]\w*$/.test(x)).slice(0, 6);
}

function extract(root: Node, src: string, spec: LangSpec): RawFile {
  const fam = langFamily(spec.id);
  const symbols: RawSymbol[] = [];
  const imports: string[] = [];
  const members = new Map<RawSymbol, string[]>();
  let pkg: string | undefined;
  let ns: string | undefined;
  const callSet = new Set(spec.calls);
  const impSet = new Set(spec.imports);
  const contSet = new Set(spec.containers ?? []);
  const text = (n: Node) => src.slice(n.startIndex, n.endIndex);

  const leadingDoc = (node: Node): string => {
    if (fam === 'py') {
      const first = node.childForFieldName('body')?.namedChild(0);
      if (first?.type === 'expression_statement' && first.namedChild(0)?.type === 'string') return clean(first.namedChild(0)!.text);
      return '';
    }
    let a = node; let g = 0;
    while (a.parent && g++ < 3 && /^(lexical_declaration|variable_declaration|export_statement|decorated_definition)$/.test(a.parent.type)) a = a.parent;
    const parts: string[] = []; let p = a.previousNamedSibling; let row = a.startPosition.row;
    while (p && /comment/.test(p.type) && p.endPosition.row >= row - 1 && parts.length < 8) { parts.unshift(p.text); row = p.startPosition.row; p = p.previousNamedSibling; }
    return clean(parts.join('\n'));
  };

  const exportedOf = (node: Node, name: string, header: string): boolean => {
    switch (fam) {
      case 'js': {
        if (node.type === 'method_definition' || node.type === 'public_field_definition' || node.type === 'field_definition')
          return !/^(private|protected)\b/.test(header) && !name.startsWith('#') && !name.startsWith('_');
        let n: Node | null = node;
        if (n.type === 'variable_declarator') n = n.parent?.parent ?? n; // declarator -> declaration -> export_statement
        for (let i = 0; n && i < 4; i++) {
          if (n.type === 'export_statement') return true;
          // CommonJS: module.exports.foo = ... / exports.foo = ...
          n = n.parent;
        }
        // CommonJS named export: exports.foo = ... or module.exports.foo = ...
        if (node.type === 'variable_declarator' && /^(module\.)?exports\b/.test(header)) return true;
        return false;
      }
      case 'py': return !name.startsWith('_');
      case 'go': return /^[A-Z]/.test(name);
      case 'java': case 'cs': return /\bpublic\b/.test(header);
      case 'rust': return /^pub\b/.test(header);
      case 'c': return !/^static\b/.test(header);
      default: return true;
    }
  };

  const makeSymbol = (node: Node, kindIn: SymKind, ctx: Ctx | undefined): RawSymbol | undefined => {
    const t = node.type; let kind = kindIn; let name: string | undefined; let bodyNode: Node | null = node.childForFieldName('body');
    if (t === 'function_definition' && fam === 'c') name = declName(node);
    else if (t === 'variable_declarator') {
      const v = node.childForFieldName('value');
      if (!v || !FN_VALUE.test(v.type)) return undefined;
      name = node.childForFieldName('name')?.text; bodyNode = v.childForFieldName('body'); kind = 'function';
    } else if (t === 'public_field_definition' || t === 'field_definition') {
      const v = node.childForFieldName('value');
      if (!v || !FN_VALUE.test(v.type)) return undefined;
      name = (node.childForFieldName('name') ?? node.childForFieldName('property'))?.text; bodyNode = v.childForFieldName('body'); kind = 'method';
    } else name = node.childForFieldName('name')?.text;
    if (!name || name.length > 100) return undefined;
    if (fam === 'c' && /^(struct|enum|class)_specifier$/.test(t) && !bodyNode) return undefined;
    if (t === 'mod_item' && !bodyNode) return undefined;
    if (t === 'type_spec') {
      const ty = node.childForFieldName('type')?.type;
      kind = ty === 'struct_type' ? 'struct' : ty === 'interface_type' ? 'interface' : 'type';
    }
    let parent = ctx?.name; let parentIsType = !!ctx?.isType;
    if (t === 'method_declaration' && fam === 'go') {
      const r = node.childForFieldName('receiver')?.text.match(/(\w+)(?:\[[^\]]*\])?\s*\)\s*$/)?.[1];
      if (r) { parent = r; parentIsType = true; }
    }
    if (fam === 'c' && name.includes('::')) {
      const segs = name.split('::'); name = segs.pop()!; parent = segs.join('::'); parentIsType = true;
    }
    if (kind === 'function' && parentIsType) kind = 'method';
    const header = src.slice(node.startIndex, bodyNode ? bodyNode.startIndex : node.endIndex).replace(/\s+/g, ' ').trim().slice(0, 240);
    const sym: RawSymbol = {
      name, kind, parent, line: node.startPosition.row + 1, endLine: node.endPosition.row + 1,
      signature: header, doc: leadingDoc(node), exported: exportedOf(node, name, header),
      calls: [], inherits: TYPE_KINDS.has(kind) ? parseInherits(header, fam) : [],
      terms: TYPE_KINDS.has(kind) ? '' : termBlob(src.slice(node.startIndex, Math.min(node.endIndex, node.startIndex + 4000))),
    };
    if (ctx?.sym) { const arr = members.get(ctx.sym) ?? []; arr.push(name); members.set(ctx.sym, arr); }
    return sym;
  };

  const collectImport = (node: Node) => {
    const t = node.type;
    if (fam === 'js') {
      const s = node.childForFieldName('source');
      if (s) imports.push((/^\s*(?:import|export)\s+type\b/.test(src.slice(node.startIndex, node.startIndex + 40)) ? '~' : '') + strip(s.text));
      return;
    }
    const tx = text(node);
    if (fam === 'py') {
      if (t === 'import_statement') {
        for (const part of tx.replace(/^import\s+/, '').split(',')) { const n = part.trim().split(/\s+as\s+/)[0].trim(); if (n) imports.push(n); }
      } else {
        const m = tx.match(/^from\s+(\.*[\w.]*)\s+import\s+([\s\S]+)$/); if (!m) return;
        const base = m[1]; imports.push(base);
        for (const n of m[2].replace(/[()\\]/g, ' ').split(',').map((x) => x.trim().split(/\s+as\s+/)[0].trim()).filter((x) => x && x !== '*'))
          imports.push('?' + (base.endsWith('.') ? base + n : base + '.' + n));
      }
    } else if (fam === 'go') { const p = node.childForFieldName('path'); if (p) imports.push(strip(p.text)); }
    else if (fam === 'java') { const m = tx.match(/import\s+(?:static\s+)?([\w.]+(?:\.\*)?)\s*;/); if (m) imports.push(m[1]); }
    else if (fam === 'rust') {
      if (t === 'mod_item') { const n = node.childForFieldName('name')?.text; if (n && !node.childForFieldName('body')) imports.push('mod:' + n); return; }
      const m = tx.match(/use\s+([^;{*]+?)(?:::\s*[{*]|\s+as\s|;|\{|$)/); if (m) imports.push(m[1].trim().replace(/::$/, ''));
    } else if (fam === 'c') {
      const p = node.childForFieldName('path')?.text ?? ''; 
      if (p.startsWith('"')) imports.push(strip(p)); else if (p.startsWith('<')) imports.push('?' + p);
    } else if (fam === 'cs') { const m = tx.match(/using\s+(?:static\s+)?(?:\w+\s*=\s*)?([\w.]+)\s*;/); if (m) imports.push('?' + m[1]); }
  };

  const walk = (node: Node, cur: RawSymbol | undefined, ctx: Ctx | undefined, depth: number): void => {
    if (depth > 300) return;
    const t = node.type; let nextSym = cur; let nextCtx = ctx;
    if (fam === 'cs' && (t === 'namespace_declaration' || t === 'file_scoped_namespace_declaration')) ns = ns ?? node.childForFieldName('name')?.text;
    if (fam === 'java' && t === 'package_declaration') pkg = text(node).match(/package\s+([\w.]+)/)?.[1];
    if (impSet.has(t)) collectImport(node);
    if (callSet.has(t)) {
      const name = calleeName(node);
      if (name) {
        if (fam === 'js' && (name === 'require' || name === 'import')) { const s = firstStringArg(node); if (s) imports.push(s); }
        else if (fam === 'rb' && /^(require_relative|require|load)$/.test(name)) { const s = firstStringArg(node); if (s) imports.push(name === 'require_relative' ? './' + s : s); }
        else if (cur) cur.calls.push(name);
      }
    }
    let kind: SymKind | undefined = spec.defs[t];
    if (!kind && fam === 'js' && (t === 'variable_declarator' || t === 'public_field_definition' || t === 'field_definition')) kind = 'function';
    if (kind) {
      const sym = makeSymbol(node, kind, ctx);
      if (sym) {
        symbols.push(sym); nextSym = sym;
        if (TYPE_KINDS.has(sym.kind)) nextCtx = { name: sym.parent ? sym.parent + '.' + sym.name : sym.name, isType: sym.kind !== 'module', sym };
        else if (sym.kind === 'method' || sym.kind === 'function') nextCtx = ctx ? { ...ctx, sym: undefined } : undefined;
      }
    } else if (contSet.has(t)) {
      const n = node.childForFieldName('type')?.text.replace(/<.*$/s, '').trim();
      if (n) nextCtx = { name: n, isType: true };
    }
    for (let i = 0; i < node.namedChildCount; i++) { const c = node.namedChild(i); if (c) walk(c, nextSym, nextCtx, depth + 1); }
  };
  walk(root, undefined, undefined, 0);

  for (const s of symbols) {
    s.calls = [...new Set(s.calls)].slice(0, 80);
    if (TYPE_KINDS.has(s.kind)) s.terms = termBlob(`${s.signature} ${(members.get(s) ?? []).join(' ')}`, 50);
  }
  // header doc
  let headerDoc = '';
  const first = root.namedChild(0);
  if (first) {
    if (fam === 'py' && first.type === 'expression_statement' && first.namedChild(0)?.type === 'string') headerDoc = clean(first.namedChild(0)!.text);
    else { const parts: string[] = []; for (let i = 0; i < root.namedChildCount && parts.length < 4; i++) { const c = root.namedChild(i)!; if (!/comment/.test(c.type)) break; parts.push(c.text); } headerDoc = clean(parts.join('\n')); }
  }
  let loc = 1; for (let i = 0; i < src.length; i++) if (src.charCodeAt(i) === 10) loc++;
  return { lang: spec.id, loc, imports: [...new Set(imports)], symbols, headerDoc, pkg, ns, terms: termBlob(src.slice(0, 1500), 40) };
}
