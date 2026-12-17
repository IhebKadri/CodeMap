export interface Preset {
  id: string; label: string; baseUrl: string; model: string; rpm: number; ctxTokens: number; concurrency: number;
  needsKey: boolean; keyUrl?: string; note: string;
}
/** Conservative defaults that fit the usual FREE tiers. Everything is overridable in settings. */
export const PRESETS: Record<string, Preset> = {
  gemini: {
    id: 'gemini', label: 'Google Gemini (free tier)', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-3.5-flash-lite', rpm: 10, ctxTokens: 14000, concurrency: 2, needsKey: true, keyUrl: 'https://aistudio.google.com/apikey',
    note: 'Best free option: large context, good code understanding. Free key from Google AI Studio.',
  },
  groq: {
    id: 'groq', label: 'Groq (free tier)', baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile',
    rpm: 20, ctxTokens: 4500, concurrency: 1, needsKey: true, keyUrl: 'https://console.groq.com/keys',
    note: 'Very fast. Free tier has small per-minute token limits, so CodeMap sends compact context.',
  },
  openrouter: {
    id: 'openrouter', label: 'OpenRouter (free models)', baseUrl: 'https://openrouter.ai/api/v1', model: 'meta-llama/llama-3.3-70b-instruct:free',
    rpm: 12, ctxTokens: 8000, concurrency: 1, needsKey: true, keyUrl: 'https://openrouter.ai/keys',
    note: 'Many models ending in ":free". Run "CodeMap: Select Model" to pick one that is currently available.',
  },
  ollama: {
    id: 'ollama', label: 'Ollama (local, fully offline)', baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5-coder:7b',
    rpm: 600, ctxTokens: 6000, concurrency: 1, needsKey: false,
    note: 'Runs on your machine: private, no limits. Install Ollama, then `ollama pull qwen2.5-coder:7b`.',
  },
  custom: {
    id: 'custom', label: 'Custom OpenAI-compatible endpoint', baseUrl: '', model: '', rpm: 20, ctxTokens: 8000, concurrency: 1, needsKey: false,
    note: 'Any OpenAI-compatible /chat/completions API (LM Studio, vLLM, Together, Mistral, Cerebras…).',
  },
  'vscode-lm': {
    id: 'vscode-lm', label: 'VS Code Language Model (Copilot Free, etc.)', baseUrl: '', model: '', rpm: 20, ctxTokens: 8000, concurrency: 1,
    needsKey: false, note: 'Uses any chat model already available in VS Code (e.g. GitHub Copilot Free). No key needed.',
  },
};

const BAD_MODEL = /embed|tts|image|imagen|veo|audio|live|vision|aqa|guard|whisper|moderation|robotics|computer-use|transcribe|learnlm|-exp\b|gemma-3n/i;
/** Choose the best currently-available chat model for a provider from its /models list. */
export function pickModel(provider: string, ids: string[], current?: string): string | undefined {
  const ok = ids.filter((i) => !BAD_MODEL.test(i) && i !== current);
  const score = (id: string): number => {
    if (provider === 'gemini') {
      const m = id.match(/^gemini-(\d+(?:\.\d+)?)-(flash-lite|flash)(?!.*(?:image|tts))/); if (!m) return id === 'gemini-flash-latest' ? 5 : -1;
      return parseFloat(m[1]) * 100 + (m[2] === 'flash-lite' ? 30 : 20) - (/preview/.test(id) ? 8 : 0);
    }
    if (provider === 'groq') return /llama-3\.3-70b/.test(id) ? 100 : /gpt-oss-120b/.test(id) ? 90 : /qwen/.test(id) ? 70 : /llama-3\.1-8b/.test(id) ? 60 : 10;
    if (provider === 'openrouter') return !/:free$/.test(id) ? -1 : /llama-3\.3-70b|gpt-oss|qwen.*(72|32|30)b|deepseek|gemini|mistral/.test(id) ? 80 : 20;
    if (provider === 'ollama') return /coder/.test(id) ? 80 : /qwen|llama|mistral/.test(id) ? 50 : 10;
    return 10;
  };
  return ok.map((id) => ({ id, s: score(id) })).filter((x) => x.s >= 0).sort((a, b) => b.s - a.s)[0]?.id;
}
