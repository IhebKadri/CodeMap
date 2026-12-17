export type LlmErrorKind = 'auth' | 'rate' | 'quota' | 'model' | 'context' | 'network' | 'server' | 'bad_response' | 'aborted' | 'config';
export class LlmError extends Error {
  constructor(message: string, public kind: LlmErrorKind, public status?: number, public retryAfterMs?: number) { super(message); }
}
export interface ChatMsg { role: 'system' | 'user' | 'assistant'; content: string }
export interface ChatOpts {
  messages: ChatMsg[]; maxTokens?: number; temperature?: number; signal?: AbortSignal;
  onToken?: (t: string) => void; onStatus?: (s: string) => void; onReset?: () => void;
}
export interface LlmBackend { readonly label: string; readonly ctxTokens: number; chat(o: ChatOpts): Promise<string> }

export interface OpenAIConfig {
  baseUrl: string; apiKey?: string; model: string; fallbackModel?: string;
  rpm: number; concurrency: number; ctxTokens: number; label: string; timeoutMs?: number; maxAttempts?: number;
  /** Called once when the model is rejected as unavailable; may return a replacement model name. */
  onModelUnavailable?: (badModel: string) => Promise<string | undefined>;
}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((res, rej) => {
  if (signal?.aborted) return rej(new LlmError('Cancelled', 'aborted'));
  const t = setTimeout(() => { signal?.removeEventListener('abort', ab); res(); }, ms);
  const ab = () => { clearTimeout(t); rej(new LlmError('Cancelled', 'aborted')); };
  signal?.addEventListener('abort', ab, { once: true });
});

/** Token bucket + concurrency cap + global pause (set when the server tells us to back off). */
class Limiter {
  private tokens: number; private last = Date.now(); private pauseUntil = 0; private active = 0; private waiters: (() => void)[] = []; private cap: number;
  constructor(private rpm: number, private conc: number) { this.cap = Math.max(1, Math.min(rpm, 4)); this.tokens = this.cap; }
  pause(ms: number) { this.pauseUntil = Math.max(this.pauseUntil, Date.now() + ms); }
  async acquire(signal?: AbortSignal): Promise<() => void> {
    while (this.active >= this.conc) {
      if (signal?.aborted) throw new LlmError('Cancelled', 'aborted');
      await new Promise<void>((r) => this.waiters.push(r));
    }
    this.active++;
    const release = () => { this.active--; this.waiters.shift()?.(); };
    try {
      for (;;) {
        const now = Date.now();
        if (now < this.pauseUntil) { await sleep(this.pauseUntil - now, signal); continue; }
        this.tokens = Math.min(this.cap, this.tokens + ((now - this.last) / 60000) * this.rpm); this.last = now;
        if (this.tokens >= 1) { this.tokens -= 1; return release; }
        await sleep(Math.ceil(((1 - this.tokens) / this.rpm) * 60000) + 20, signal);
      }
    } catch (e) { release(); throw e; }
  }
}

/** Removes <think>…</think> blocks emitted by reasoning models, streaming-safe. */
class ThinkFilter {
  private buf = ''; private inThink = false;
  private static tail(s: string, tag: string): number { for (let k = Math.min(tag.length - 1, s.length); k > 0; k--) if (s.endsWith(tag.slice(0, k))) return k; return 0; }
  push(chunk: string): string {
    this.buf += chunk; let out = '';
    for (;;) {
      if (!this.inThink) {
        const i = this.buf.indexOf('<think>');
        if (i >= 0) { out += this.buf.slice(0, i); this.buf = this.buf.slice(i + 7); this.inThink = true; continue; }
        const k = ThinkFilter.tail(this.buf, '<think>'); out += this.buf.slice(0, this.buf.length - k); this.buf = this.buf.slice(this.buf.length - k); break;
      } else {
        const j = this.buf.indexOf('</think>');
        if (j >= 0) { this.buf = this.buf.slice(j + 8).replace(/^\s+/, ''); this.inThink = false; continue; }
        const k = ThinkFilter.tail(this.buf, '</think>'); this.buf = this.buf.slice(this.buf.length - k); break;
      }
    }
    return out;
  }
  flush(): string { const r = this.inThink ? '' : this.buf; this.buf = ''; return r; }
}

function parseRetryMs(headers: Headers, body: string): number | undefined {
  const h = headers.get('retry-after');
  if (h) { const n = Number(h); if (!isNaN(n)) return n * 1000; const d = Date.parse(h); if (!isNaN(d)) return Math.max(0, d - Date.now()); }
  const m = body.match(/retryDelay"?\s*[:=]\s*"?(\d+(?:\.\d+)?)s/i) ?? body.match(/try again in\s+(\d+(?:\.\d+)?)\s*(ms|s|m)\b/i) ?? body.match(/retry after\s+(\d+(?:\.\d+)?)\s*(ms|s)?/i);
  if (!m) return undefined;
  const v = parseFloat(m[1]); const unit = (m[2] ?? 's').toLowerCase();
  return unit === 'ms' ? v : unit === 'm' ? v * 60000 : v * 1000;
}
function errMessage(body: string): string {
  try { const j = JSON.parse(body); const e = Array.isArray(j) ? j[0]?.error ?? j[0] : j.error ?? j; return String(e?.message ?? e?.error ?? body).slice(0, 400); } catch { return body.slice(0, 400); }
}
export function classify(status: number, headers: Headers, body: string): LlmError {
  const msg = errMessage(body); const retry = parseRetryMs(headers, body);
  if (status === 401 || status === 403) return new LlmError(`Authentication failed (${status}): ${msg}`, 'auth', status);
  if (status === 404 || (status === 400 && /model/i.test(msg) && /(not found|does not exist|unsupported|invalid|decommission)/i.test(msg))) return new LlmError(`Model not available: ${msg}`, 'model', status);
  if (status === 429) {
    if (/PerDay|per day|daily|RPD|TPD/i.test(body) && !/PerMinute/i.test(body)) return new LlmError(`Daily free quota exhausted: ${msg}`, 'quota', status);
    return new LlmError(`Rate limited: ${msg}`, 'rate', status, retry);
  }
  if (status === 413 || (status === 400 && /(context|too long|too large|maximum.*tokens|reduce the length|token limit|exceeds)/i.test(msg))) return new LlmError(`Prompt too large for this model: ${msg}`, 'context', status);
  if (status >= 500 || status === 408) return new LlmError(`Provider error ${status}: ${msg}`, 'server', status, retry);
  return new LlmError(`Request failed (${status}): ${msg}`, 'bad_response', status);
}

export class OpenAICompatBackend implements LlmBackend {
  private limiter: Limiter; private useMaxCompletion = false;
  constructor(private cfg: OpenAIConfig) { this.limiter = new Limiter(cfg.rpm, cfg.concurrency); }
  get label() { return this.cfg.label; }
  get ctxTokens() { return this.cfg.ctxTokens; }

  async chat(o: ChatOpts): Promise<string> {
    const max = this.cfg.maxAttempts ?? 5; let lastErr: LlmError | undefined; let emitted = false; let recovered = false;
    const wrapped: ChatOpts = { ...o, onToken: o.onToken ? (t) => { emitted = true; o.onToken!(t); } : undefined };
    for (let attempt = 0; attempt < max; attempt++) {
      const model = attempt >= 2 && this.cfg.fallbackModel ? this.cfg.fallbackModel : this.cfg.model;
      const release = await this.limiter.acquire(o.signal);
      try {
        if (emitted) { o.onReset?.(); emitted = false; }
        return await this.once(model, wrapped);
      } catch (e) {
        const err = e instanceof LlmError ? e : new LlmError(e instanceof Error ? e.message : String(e), 'network');
        lastErr = err;
        if (err.kind === 'model' && !recovered && this.cfg.onModelUnavailable) {
          recovered = true; const nm = await this.cfg.onModelUnavailable(model).catch(() => undefined);
          if (nm && nm !== model) { this.cfg.model = nm; o.onStatus?.(`Model "${model}" is no longer available — switched to "${nm}"`); attempt--; continue; }
        }
        if (!['rate', 'server', 'network'].includes(err.kind) || attempt === max - 1) throw err;
        const wait = Math.min(65000, err.retryAfterMs !== undefined ? err.retryAfterMs + 300 : Math.min(30000, 1500 * 2 ** attempt) + Math.random() * 500);
        if (err.kind === 'rate') this.limiter.pause(wait);
        o.onStatus?.(`${err.kind === 'rate' ? 'Rate limited by the provider' : 'Temporary error'} — retrying in ${Math.ceil(wait / 1000)}s (attempt ${attempt + 2}/${max})${attempt + 1 >= 2 && this.cfg.fallbackModel ? ', switching to fallback model' : ''}`);
        if (err.kind !== 'rate') await sleep(wait, o.signal);
      } finally { release(); }
    }
    throw lastErr ?? new LlmError('Unknown error', 'network');
  }

  private async once(model: string, o: ChatOpts): Promise<string> {
    const ctl = new AbortController(); let timedOut = false; const idle = this.cfg.timeoutMs ?? 60000;
    let timer = setTimeout(() => { timedOut = true; ctl.abort(); }, idle);
    const bump = () => { clearTimeout(timer); timer = setTimeout(() => { timedOut = true; ctl.abort(); }, idle); };
    const onAbort = () => ctl.abort(); o.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json', 'X-Title': 'CodeMap' };
      if (this.cfg.apiKey) headers.Authorization = `Bearer ${this.cfg.apiKey}`;
      const stream = !!o.onToken;
      let res: Response;
      try {
        res = await fetch(this.cfg.baseUrl.replace(/\/+$/, '') + '/chat/completions', {
          method: 'POST', headers, signal: ctl.signal,
          body: JSON.stringify({ model, messages: o.messages, temperature: o.temperature ?? 0.1, [this.useMaxCompletion ? 'max_completion_tokens' : 'max_tokens']: o.maxTokens ?? 900, stream }),
        });
      } catch (e) {
        if (o.signal?.aborted) throw new LlmError('Cancelled', 'aborted');
        throw new LlmError(timedOut ? `No response from the provider within ${idle / 1000}s` : `Network error: ${(e as Error).message}${(e as any).cause?.code ? ` (${(e as any).cause.code})` : ''}`, 'network');
      }
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        if (res.status === 400 && /max_completion_tokens/.test(txt) && !this.useMaxCompletion) { this.useMaxCompletion = true; throw new LlmError('Retrying with max_completion_tokens', 'server', 400, 0); }
        throw classify(res.status, res.headers, txt);
      }
      const filter = new ThinkFilter(); let full = '';
      const emit = (t: string) => { const v = filter.push(t); if (v) { full += v; o.onToken?.(v); } };
      if (!stream || (res.headers.get('content-type') ?? '').includes('application/json')) {
        const j: any = await res.json().catch(() => undefined);
        const c = j?.choices?.[0]?.message?.content; if (typeof c !== 'string') throw new LlmError('Unexpected response format from provider', 'bad_response');
        emit(c);
      } else {
        const reader = res.body!.getReader(); const dec = new TextDecoder(); let buf = '';
        try {
          for (;;) {
            const { done, value } = await reader.read(); if (done) break; bump();
            buf += dec.decode(value, { stream: true }); let i: number;
            while ((i = buf.indexOf('\n')) >= 0) {
              const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
              if (!line.startsWith('data:')) continue;
              const data = line.slice(5).trim(); if (!data || data === '[DONE]') continue;
              let j: any; try { j = JSON.parse(data); } catch { continue; }
              if (j.error) throw new LlmError(String(j.error.message ?? 'stream error'), /rate|quota/i.test(JSON.stringify(j.error)) ? 'rate' : 'server');
              const d = j.choices?.[0]?.delta?.content; if (typeof d === 'string' && d) emit(d);
            }
          }
        } catch (e) {
          if (e instanceof LlmError) throw e;
          if (o.signal?.aborted) throw new LlmError('Cancelled', 'aborted');
          throw new LlmError(timedOut ? 'Provider stopped responding mid-answer' : `Stream interrupted: ${(e as Error).message}`, 'network');
        }
      }
      const tail = filter.flush(); if (tail) { full += tail; o.onToken?.(tail); }
      if (!full.trim()) throw new LlmError('The model returned an empty answer', 'server');
      return full.trim();
    } finally { clearTimeout(timer); o.signal?.removeEventListener('abort', onAbort); }
  }

  /** GET /models — used by "Select Model" so defaults never go stale. */
  async listModels(): Promise<string[]> {
    const headers: Record<string, string> = {}; if (this.cfg.apiKey) headers.Authorization = `Bearer ${this.cfg.apiKey}`;
    const res = await fetch(this.cfg.baseUrl.replace(/\/+$/, '') + '/models', { headers, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw classify(res.status, res.headers, await res.text().catch(() => ''));
    const j: any = await res.json();
    const arr: any[] = j.data ?? j.models ?? [];
    return arr.map((m) => String(m.id ?? m.name ?? '').replace(/^models\//, '')).filter(Boolean).sort();
  }
}
