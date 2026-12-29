const secrets = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi,
  /\bAuthorization:\s*Basic\s+(?=[a-z0-9+/=]{12,})[a-z0-9+/]+={0,2}/gi,
  /\bBearer\s+(?=[a-z]*[0-9._~+/=-]|([a-z])\1{15})[a-z0-9._~+/-]{16,}=*/gi,
  /(?:gh[pousr]_|github_pat_)[\w-]{6,}|AIza[\w-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16,}|xox[baprs]-[\w-]{8,}/g,
  // Separated key bodies need mixed case and digits to distinguish CSS slugs.
  /\bsk-(?:proj-|ant-|live-|test-)?(?:[A-Za-z0-9]{20,}[\w-]*|(?=[\w-]*[A-Z])(?=[\w-]*[a-z])(?=[\w-]*\d)[\w-]{20,})/g,
  /\beyJ[\w-]+\.[\w-]+\.[\w-]+/g,
  /\b(?:password|api[_-]?key|access[_-]?token|client[_-]?secret)\s*[:=]\s*["']?[^\s"',;]+/gi,
];
const personal = [
  /\b\d{3}-\d{2}-\d{4}\b/g,
  /\b[A-Z]{2}\d{2}(?:[ ]?[A-Z\d]){11,30}\b/gi,
  /\b3[47]\d{2}[ -]?\d{6}[ -]?\d{5}\b/g,
  /\b(?:\d[ -]?){12,18}\d\b/g,
  /[\w.+-]{1,64}@[\w.-]{1,253}\.[A-Za-z]{2,}/g,
];

// A bare Basic scheme needs stronger evidence than a header with a scheme.
const basic = /\bBasic\s+([A-Za-z0-9+/]{10,}={0,2})/g;
function credential(payload:string) {
  if (payload.length < 12) return false;
  return (payload.length >= 16 && /[0-9+/=]/.test(payload)) ||
    /^[\x20-\x7e]*:[\x20-\x7e]*$/.test(Buffer.from(payload,'base64').toString('utf8'));
}
export function containsSecret(value: string) {
  if (secrets.some(pattern => value.search(pattern) !== -1)) return true;
  for (const match of value.matchAll(basic)) if (credential(match[1])) return true;
  return false;
}
export function redact(value: string) {
  const masked = secrets.reduce((text, pattern) => text.replace(pattern, '[REDACTED]'), value)
    .replace(basic,(whole,payload)=>credential(payload) ? '[REDACTED]' : whole);
  return personal.reduce((text, pattern) => text.replace(pattern, '[REDACTED]'), masked);
}
