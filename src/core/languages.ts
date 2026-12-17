import { SymKind } from './types';

export interface LangSpec {
  id: string; wasm: string; exts: string[];
  defs: Record<string, SymKind>;
  calls: string[]; imports: string[];
  /** container-only nodes (names methods inside, but is not itself a symbol) */
  containers?: string[];
}

const jsDefs: Record<string, SymKind> = {
  function_declaration: 'function', generator_function_declaration: 'function',
  class_declaration: 'class', method_definition: 'method',
};
const tsDefs: Record<string, SymKind> = {
  ...jsDefs, abstract_class_declaration: 'class', interface_declaration: 'interface',
  enum_declaration: 'enum', type_alias_declaration: 'type',
};
const jsCalls = ['call_expression', 'new_expression'];
const jsImports = ['import_statement', 'export_statement'];

export const LANGS: LangSpec[] = [
  { id: 'typescript', wasm: 'tree-sitter-typescript.wasm', exts: ['.ts', '.mts', '.cts'], defs: tsDefs, calls: jsCalls, imports: jsImports },
  { id: 'tsx', wasm: 'tree-sitter-tsx.wasm', exts: ['.tsx'], defs: tsDefs, calls: jsCalls, imports: jsImports },
  { id: 'javascript', wasm: 'tree-sitter-javascript.wasm', exts: ['.js', '.jsx', '.mjs', '.cjs'], defs: jsDefs, calls: jsCalls, imports: jsImports },
  { id: 'python', wasm: 'tree-sitter-python.wasm', exts: ['.py'], defs: { function_definition: 'function', class_definition: 'class' }, calls: ['call'], imports: ['import_statement', 'import_from_statement'] },
  { id: 'go', wasm: 'tree-sitter-go.wasm', exts: ['.go'], defs: { function_declaration: 'function', method_declaration: 'method', type_spec: 'type' }, calls: ['call_expression'], imports: ['import_spec'] },
  { id: 'java', wasm: 'tree-sitter-java.wasm', exts: ['.java'], defs: { class_declaration: 'class', interface_declaration: 'interface', enum_declaration: 'enum', record_declaration: 'class', method_declaration: 'method', constructor_declaration: 'method' }, calls: ['method_invocation', 'object_creation_expression'], imports: ['import_declaration'] },
  { id: 'rust', wasm: 'tree-sitter-rust.wasm', exts: ['.rs'], defs: { function_item: 'function', struct_item: 'struct', enum_item: 'enum', trait_item: 'trait', type_item: 'type', mod_item: 'module' }, calls: ['call_expression'], imports: ['use_declaration', 'mod_item'], containers: ['impl_item'] },
  { id: 'c', wasm: 'tree-sitter-c.wasm', exts: ['.c', '.h'], defs: { function_definition: 'function', struct_specifier: 'struct', enum_specifier: 'enum' }, calls: ['call_expression'], imports: ['preproc_include'] },
  { id: 'cpp', wasm: 'tree-sitter-cpp.wasm', exts: ['.cpp', '.cc', '.cxx', '.hpp', '.hh', '.hxx'], defs: { function_definition: 'function', struct_specifier: 'struct', enum_specifier: 'enum', class_specifier: 'class' }, calls: ['call_expression'], imports: ['preproc_include'] },
  { id: 'c_sharp', wasm: 'tree-sitter-c_sharp.wasm', exts: ['.cs'], defs: { class_declaration: 'class', interface_declaration: 'interface', struct_declaration: 'struct', enum_declaration: 'enum', record_declaration: 'class', method_declaration: 'method', constructor_declaration: 'method' }, calls: ['invocation_expression', 'object_creation_expression'], imports: ['using_directive'] },
  { id: 'ruby', wasm: 'tree-sitter-ruby.wasm', exts: ['.rb'], defs: { class: 'class', module: 'module', method: 'method', singleton_method: 'method' }, calls: ['call'], imports: [] },
];

const byExt = new Map<string, LangSpec>();
for (const l of LANGS) for (const e of l.exts) byExt.set(e, l);
export function langForFile(rel: string): LangSpec | undefined {
  const i = rel.lastIndexOf('.');
  return i < 0 ? undefined : byExt.get(rel.slice(i).toLowerCase());
}
export const SUPPORTED_EXTS = new Set(byExt.keys());
export function langFamily(id: string): 'js' | 'py' | 'go' | 'java' | 'rust' | 'c' | 'cs' | 'rb' {
  if (id === 'typescript' || id === 'tsx' || id === 'javascript') return 'js';
  if (id === 'python') return 'py';
  if (id === 'cpp' || id === 'c') return 'c';
  if (id === 'c_sharp') return 'cs';
  if (id === 'ruby') return 'rb';
  return id as 'go' | 'java' | 'rust';
}
