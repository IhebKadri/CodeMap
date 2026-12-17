/**
 * Best-effort redaction of likely secrets before code is sent to a remote LLM.
 *
 * This reduces accidental leakage but cannot guarantee removal of every secret.
 * Users should keep redaction enabled and prefer local/offline providers for
 * highly sensitive repositories.
 */
const REDACTED = '[REDACTED]';

const PATTERNS: Array<[RegExp, string | ((...args: string[]) => string)]> = [
  // Private keys / certificates
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]'],

  // Common cloud/provider tokens
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED], // AWS access key ID
  [/\b(?:aws)?_?secret(?:_access)?_key\s*[:=]\s*["']?([A-Za-z0-9/+=]{30,})["']?/gi, (_m, _v) => `aws_secret_access_key=${REDACTED}`],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, REDACTED],
  [/\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, REDACTED],
  [/\bgsk_[A-Za-z0-9]{16,}\b/g, REDACTED],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, REDACTED],
  [/\bnpm_[A-Za-z0-9]{20,}\b/g, REDACTED],
  [/\bpypi-[A-Za-z0-9._-]{20,}\b/g, REDACTED],
  [/\b(?:sk_live|rk_live|pk_live)_[A-Za-z0-9]{16,}\b/g, REDACTED],

  // JWTs
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED JWT]'],

  // Bearer/basic auth headers
  [/\b(Bearer\s+)[A-Za-z0-9._\-~+/]+=*/gi, '$1[REDACTED]'],
  [/\b(Basic\s+)[A-Za-z0-9._\-~+/]+=*/gi, '$1[REDACTED]'],

  // URLs with embedded credentials
  [/\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^@\s/]+)@/gi, '$1[REDACTED]:[REDACTED]@'],

  // Common connection strings / credentials
  [/\b((?:mongodb(?:\+srv)?|postgres(?:ql)?|mysql|mariadb|redis|amqps?|mssql):\/\/)([^\s"'`]+)/gi, (_m, proto: string, rest: string) => {
    if (rest.includes('@')) return `${proto}[REDACTED]`;
    return `${proto}${rest.replace(/(password|pwd)=([^;&\s]+)/gi, '$1=[REDACTED]')}`;
  }],

  // Generic assignments / object properties
  [/\b((?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret|session[_-]?secret|token)\w*["']?\s*[:=]\s*)(["'`])([^"'`\n]{6,})\2/gi,
    (_m, pre: string, q: string) => `${pre}${q}${REDACTED}${q}`],
  [/\b((?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret|session[_-]?secret|token)\w*\s*=\s*)([^\s"'`#;]{6,})/gi,
    (_m, pre: string, value: string) => looksSensitiveValue(value) ? `${pre}${REDACTED}` : `${pre}${value}`],
];

function looksSensitiveValue(value: string): boolean {
  if (value === REDACTED || value.includes('[REDACTED')) return false;
  if (/^\$\{?[A-Z0-9_]+\}?$/.test(value)) return false; // env placeholder
  if (/^(true|false|null|undefined|\d+)$/.test(value)) return false;
  return /[A-Za-z]/.test(value) && /[0-9_\-+/=]/.test(value) && value.length >= 8;
}

export function redact(text: string): string {
  let out = text;
  for (const [pattern, replacement] of PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, replacement as never);
  }
  return out;
}

export function redactionNotice(): string {
  return 'Code sent to AI is redacted with best-effort patterns. Review sensitive repositories before using remote providers.';
}
