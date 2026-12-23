/** Mask values that look like secrets before they reach the audit log. */

const MASK = "[redacted]";

const PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, MASK],
  // https://user:password@host
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)[^\s/@]+@/gi, `$1${MASK}@`],
  [/\b(bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${MASK}`],
  // Well-known token shapes.
  [/\b(sk|pk|rk)[-_][A-Za-z0-9_-]{16,}/g, MASK],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, MASK],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, MASK],
  [/\bglpat-[A-Za-z0-9_-]{16,}/g, MASK],
  [/\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g, MASK],
  [/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, MASK],
  [/\bAIza[A-Za-z0-9_-]{30,}/g, MASK],
  [/\bnpm_[A-Za-z0-9]{30,}/g, MASK],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, MASK],
  // NAME_TOKEN=value, "password": "value", --api-key value
  [
    /((?:[\w-]*(?:api[-_]?key|access[-_]?key|secret|token|passwd|password|passphrase|credential)[\w-]*)["']?\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s"'&;|]+)/gi,
    `$1${MASK}`,
  ],
  [/(--?(?:[\w-]*(?:api-?key|secret|token|passwd|password|passphrase))\s+)("[^"]*"|'[^']*'|[^\s"'&;|-][^\s"'&;|]*)/gi, `$1${MASK}`],
];

export function redact(text: string): string {
  return PATTERNS.reduce((result, [pattern, replacement]) => result.replace(pattern, replacement), text);
}

/** Redact, then cut to a length that keeps the log readable. */
export function brief(text: string, limit = 500): string {
  const clean = redact(text);
  return clean.length <= limit ? clean : `${clean.slice(0, limit)}… (${clean.length - limit} more characters)`;
}
