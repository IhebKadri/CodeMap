export type SymKind = 'class' | 'interface' | 'enum' | 'struct' | 'trait' | 'type' | 'function' | 'method' | 'module';

/** What the parser extracts from one file (cacheable, JSON-safe). */
export interface RawSymbol {
  name: string; kind: SymKind; line: number; endLine: number; parent?: string;
  signature: string; doc: string; exported: boolean;
  calls: string[]; inherits: string[]; terms: string;
}
export interface RawFile {
  lang: string; loc: number; imports: string[]; symbols: RawSymbol[];
  headerDoc: string; pkg?: string; ns?: string; terms: string;
}
export interface CacheEntry { hash: string; mtime: number; size: number; raw: RawFile }

export interface SymNode {
  id: string; fileId: string; name: string; qname: string; kind: SymKind;
  line: number; endLine: number; signature: string; doc: string; exported: boolean; terms: string;
}
export interface FileNode {
  id: string; lang: string; loc: number; size: number; hash: string; module: string; folder: string;
  rank: number; symbols: SymNode[]; imports: string[]; typeImports: string[]; importedBy: string[]; external: string[];
  headerDoc: string; terms: string; summary?: string;
}
export type EdgeType = 'imports' | 'calls' | 'extends';
export interface Edge { s: string; t: string; type: EdgeType; w: number; conf: 'high' | 'low' }
export interface ModuleInfo { id: string; files: string[]; loc: number; rank: number; summary?: string }

export interface ProjectGraph {
  root: string; name: string;
  files: Map<string, FileNode>; symbols: Map<string, SymNode>;
  fileEdges: Edge[]; symOut: Map<string, Edge[]>; symIn: Map<string, Edge[]>;
  modules: ModuleInfo[]; entryPoints: string[];
  langs: Record<string, number>; external: Map<string, number>;
  readme: string; manifests: Record<string, string>;
  stats: { scanned: number; parsed: number; cached: number; skipped: number; truncated: boolean; ms: number };
}
