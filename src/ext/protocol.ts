export interface GFile { id: string; lang: string; loc: number; rank: number; module: string; imports: number; importedBy: number; symbols: number; desc: string; roles: string[] }
export interface GEdge { s: string; t: string; type: 'imports' | 'calls'; w: number }
export interface AiState { ready: boolean; label: string; provider: string; hint?: string }
export interface GraphPayload {
  name: string; files: GFile[]; edges: GEdge[]; modules: { id: string; files: number }[]; entry: string[];
  stats: { files: number; loc: number; langs: Record<string, number>; truncated: boolean; ms: number }; ai: AiState;
}
export interface SymPayload {
  fileId: string;
  symbols: { id: string; name: string; qname: string; kind: string; line: number; exported: boolean; desc: string }[];
  edges: { s: string; t: string; type: 'calls' | 'extends'; conf: 'high' | 'low' }[];
}
export interface Neighbor { id: string; label: string; kind: 'file' | 'symbol' }
export interface DetailMember { id: string; name: string; kind: string; line: number; sig: string; desc: string; exported: boolean }
export interface DetailPayload {
  ref: string; title: string; subtitle: string; signature?: string; doc?: string; summary?: string;
  badges: { label: string; hint: string }[]; metrics: { label: string; value: string }[]; purpose?: string;
  members?: DetailMember[]; code?: string; codeLang?: string;
  groups: { title: string; items: Neighbor[] }[]; fileId: string; line?: number; external?: string[]; modules?: string[];
}
export interface SourceView { n: number; kind: string; label: string; fileId?: string; symId?: string; line?: number }
export interface HighlightView { symbols: string[]; files: string[]; path?: string[]; filePath?: string[]; cited: boolean }
export interface AnswerView {
  answer: string; sources: SourceView[]; highlight: HighlightView; confidence: 'high' | 'medium' | 'low'; unverified: string[];
  error?: { kind: string; message: string };
}
export type Risk = 'low' | 'medium' | 'high' | 'critical';
export interface ImpactPayload {
  kind: 'node' | 'pr'; title: string; subtitle: string; risk: Risk; reasons: string[];
  seeds: { files: string[]; symbols: string[] }; files: Record<string, number>; symbols: Record<string, number>; possible: string[]; parents: Record<string, string>;
  byDepth: { depth: number; files: string[]; total: number }[]; counts: { files: number; functions: number; modules: number; tests: number };
  modules: string[]; tests: string[]; maxDepth: number;
  pr?: { baseLabel: string; changed: { path: string; status: string }[]; functions: string[]; deleted: string[]; notes: string[]; skipped: number };
}
export interface FindItem { ref: string; kind: 'file' | 'symbol'; label: string; sub: string; fileId: string }

import type { HealthReport } from '../core/health';
import type { Tour } from '../core/tour';
export type { HealthReport, Tour };

export type ToWeb =
  | { type: 'graph'; data: GraphPayload }
  | { type: 'symbols'; data: SymPayload }
  | { type: 'detail'; data: DetailPayload }
  | { type: 'found'; seq: number; items: FindItem[] }
  | { type: 'progress'; msg: string; pct: number }
  | { type: 'ai'; data: AiState }
  | { type: 'askStart'; id: number }
  | { type: 'retrieved'; id: number; sources: SourceView[]; highlight: HighlightView; broad: boolean }
  | { type: 'token'; id: number; text: string }
  | { type: 'status'; id: number; text: string }
  | { type: 'reset'; id: number }
  | { type: 'answer'; id: number; result: AnswerView }
  | { type: 'failed'; id: number; message: string }
  | { type: 'cancelled'; id: number }
  | { type: 'prefill'; text: string }
  | { type: 'impact'; data: ImpactPayload }
  | { type: 'health'; data: HealthReport }
  | { type: 'busy'; what: 'impact' | 'health' | 'tour'; msg: string; pct?: number }
  | { type: 'idle'; what: 'impact' | 'health' | 'tour' }
  | { type: 'notice'; level: 'info' | 'warn' | 'error'; text: string }
  | { type: 'tour'; data: Tour; aiReady: boolean }
  | { type: 'tourAi'; stopId: string; state: 'start' | 'token' | 'done' | 'error'; text?: string; result?: AnswerView; message?: string };

export type ToHost =
  | { type: 'ready' }
  | { type: 'ask'; id: number; q: string }
  | { type: 'cancel' }
  | { type: 'resetChat' }
  | { type: 'open'; fileId: string; line?: number }
  | { type: 'expand'; fileId: string }
  | { type: 'detail'; fileId: string; symId?: string }
  | { type: 'find'; seq: number; q: string }
  | { type: 'impact'; fileId?: string; symId?: string }
  | { type: 'prImpact'; mode: 'working' | 'branch' | 'last' }
  | { type: 'health'; force?: boolean }
  | { type: 'tour' }
  | { type: 'copyText'; text: string }
  | { type: 'tourExplain'; stopId: string }
  | { type: 'export'; what: 'impact' | 'health' | 'tour'; how: 'copy' | 'save' }
  | { type: 'command'; name: 'configure' | 'selectModel' | 'docs' | 'reindex' | 'openRepo' | 'setKey' };
