import * as vscode from 'vscode';
import * as crypto from 'crypto';
import { LlmBackend, ChatOpts, LlmError, OpenAICompatBackend } from '../llm/client';
import { PRESETS, Preset, pickModel } from '../llm/presets';
import { AiState } from './protocol';

export const keyName = (provider: string) => `codemap.apiKey.${provider}`;

const keyFingerprint = (key: string | undefined): string =>
  key ? crypto.createHash('sha256').update(key).digest('hex').slice(0, 16) : '';

/** Uses whatever chat models VS Code exposes (e.g. GitHub Copilot Free). */
class VsCodeLmBackend implements LlmBackend {
  label = 'VS Code language model';
  constructor(public ctxTokens: number, private preferred: string) {}
  async chat(o: ChatOpts): Promise<string> {
    const all = await vscode.lm.selectChatModels({});
    if (!all.length) throw new LlmError('No chat model is available in VS Code. Sign in to GitHub Copilot (the free plan works) or pick another provider.', 'config');
    const model = (this.preferred && all.find((m) => m.id === this.preferred || m.family === this.preferred || m.name === this.preferred)) || all[0];
    const sys = o.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    const msgs: vscode.LanguageModelChatMessage[] = []; let sysUsed = false;
    for (const m of o.messages) {
      if (m.role === 'system') continue;
      const text = !sysUsed && m.role === 'user' && sys ? `${sys}\n\n${m.content}` : m.content; if (m.role === 'user') sysUsed = true;
      msgs.push(m.role === 'user' ? vscode.LanguageModelChatMessage.User(text) : vscode.LanguageModelChatMessage.Assistant(text));
    }
    const cts = new vscode.CancellationTokenSource(); const ab = () => cts.cancel(); o.signal?.addEventListener('abort', ab, { once: true });
    try {
      const resp = await model.sendRequest(msgs, {}, cts.token); let full = '';
      for await (const t of resp.text) { full += t; o.onToken?.(t); }
      if (!full.trim()) throw new LlmError('The model returned an empty answer', 'server');
      return full.trim();
    } catch (e) {
      if (e instanceof LlmError) throw e;
      if (o.signal?.aborted) throw new LlmError('Cancelled', 'aborted');
      if (e instanceof vscode.LanguageModelError) {
        const kind = e.code === 'NoPermissions' ? 'auth' : e.code === 'NotFound' ? 'model' : /quota|rate|limit/i.test(e.message) ? 'rate' : 'server';
        throw new LlmError(`${model.name}: ${e.message}`, kind);
      }
      throw new LlmError((e as Error).message, 'network');
    } finally { o.signal?.removeEventListener('abort', ab); cts.dispose(); }
  }
}

export interface Resolved { backend?: LlmBackend; state: AiState; preset: Preset; ctxTokens: number; signature: string }

export async function resolveBackend(secrets: vscode.SecretStorage, previous?: Resolved): Promise<Resolved> {
  const cfg = vscode.workspace.getConfiguration('codemap');
  const provider = cfg.get<string>('llm.provider', 'gemini'); const preset = PRESETS[provider] ?? PRESETS.gemini;
  const model = cfg.get<string>('llm.model', '').trim() || preset.model;
  const fallbackModel = cfg.get<string>('llm.fallbackModel', '').trim() || undefined;
  const baseUrl = (cfg.get<string>('llm.baseUrl', '').trim() || preset.baseUrl).replace(/\/+$/, '');
  const rpm = cfg.get<number>('llm.requestsPerMinute', 0) || preset.rpm;
  const ctxTokens = cfg.get<number>('llm.maxContextTokens', 0) || preset.ctxTokens;
  const key = (await secrets.get(keyName(provider))) ?? undefined;
  const signature = JSON.stringify([provider, model, fallbackModel, baseUrl, rpm, ctxTokens, keyFingerprint(key)]);
  if (previous && previous.signature === signature) return previous; // keep rate-limiter state across questions
  const mk = (backend: LlmBackend | undefined, ready: boolean, label: string, hint?: string): Resolved => ({ backend, preset, ctxTokens, signature, state: { ready, label, provider, hint } });
  if (provider === 'vscode-lm') return mk(new VsCodeLmBackend(ctxTokens, model === '' ? '' : cfg.get<string>('llm.model', '')), true, preset.label);
  if (!baseUrl) return mk(undefined, false, preset.label, 'Set codemap.llm.baseUrl for the custom provider.');
  if (preset.needsKey && !key) return mk(undefined, false, preset.label, 'API key missing');
  if (provider === 'custom' && !model) return mk(undefined, false, preset.label, 'Model name missing');
  try { const u = new URL(baseUrl); if (u.protocol !== 'https:' && !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname)) return mk(undefined, false, preset.label, 'Refusing to send code over plain http to a remote host. Use https.'); }
  catch { return mk(undefined, false, preset.label, 'Invalid base URL'); }
  // eslint-disable-next-line prefer-const
  let be: OpenAICompatBackend;
  be = new OpenAICompatBackend({
    baseUrl, apiKey: key, model, fallbackModel, rpm, concurrency: preset.concurrency, ctxTokens, label: `${preset.label} · ${model}`,
    onModelUnavailable: async (bad) => {
      const pick = pickModel(provider, await be.listModels(), bad); if (!pick) return undefined;
      await cfg.update('llm.model', pick, vscode.ConfigurationTarget.Global);
      void vscode.window.showInformationMessage(`CodeMap: model "${bad}" is no longer available, so it switched to "${pick}" automatically.`);
      return pick;
    },
  });
  return mk(be, true, `${preset.label.replace(/ \(.*\)/, '')} · ${model}`);
}

export async function listModelsFor(r: Resolved): Promise<string[]> {
  if (!(r.backend instanceof OpenAICompatBackend)) throw new LlmError('Model listing is only available for HTTP providers.', 'config');
  return r.backend.listModels();
}
