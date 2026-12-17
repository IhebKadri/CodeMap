import type { ViewModel } from './viewmodel';
import type { StyleState } from './filters';
import type { HighlightView, ToHost } from '../src/ext/protocol';

/** What the feature modules (impact, health, tour) may use from the main view. */
export interface UiCtx {
  vm: ViewModel; style: StyleState; send(m: ToHost): void; toast(msg: string, action?: string, fn?: () => void): void;
  reveal(t: { fileId?: string; symId?: string }, openCard?: boolean): Promise<void>;
  setHighlight(h: HighlightView): Promise<void>; clearHighlight(): void; render(o?: { fit?: boolean; relayout?: boolean }): void;
  resetFilters(): void; renderMd(src: string, into: HTMLElement, onCite: (n: number) => void): void;
  selection(): { fileId?: string; symId?: string } | undefined; aiReady(): boolean; fit(): void; hideDetail(): void;
  exitImpact(): void; exitTour(): void; showSide(tab: 'explorer' | 'filters' | 'style' | 'health'): void;
}
export const symName = (id: string) => id.slice(id.indexOf('#') + 1).replace(/:\d+$/, '');
export const base = (p: string) => p.split('/').pop()!;
