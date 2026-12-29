import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { containsSecret } from './redaction.js';

const forbidden = new Set([
  'BOX_ACCESS_TOKEN','BOX_DEVELOPER_TOKEN','BOX_CLIENT_SECRET','BOX_REFRESH_TOKEN',
  'GITHUB_TOKEN','GH_TOKEN','GITHUB_PAT','GITHUB_CLIENT_SECRET','OPENAI_API_KEY','ANTHROPIC_API_KEY',
  'OPENROUTER_API_KEY','GEMINI_API_KEY','GOOGLE_API_KEY','SLACK_BOT_TOKEN',
]);

export function verifyZeroSecrets(env = process.env, workspaceRoot = process.cwd()) {
  const violations = new Set<string>();
  function scan(key: string, value: unknown, source: string) {
    key = key.toUpperCase();
    if (key === 'PATH' || key === 'PATHEXT' || key.endsWith('_GATEWAY_BASE_URL')) return;
    if (value == null || (typeof value === 'string' && !value.trim())) return;
    if (forbidden.has(key) || (source === 'box_config.json' && key === 'CLIENTSECRET'))
      violations.add(`${source} (${key})`);
    if (typeof value === 'object' && value !== null) {
      for (const [k,v] of Object.entries(value)) scan(k, v, source);
    } else if (typeof value === 'string' && containsSecret(value)) {
      violations.add(`${source} (secret pattern)`);
    }
  }
  scan('', env, 'environment');
  for (const name of ['.env','.env.local','.env.production','box_config.json']) {
    let raw: string;
    try { raw = readFileSync(join(workspaceRoot, name), 'utf8'); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') violations.add(name + ' (unreadable)');
      continue;
    }
    if (name.endsWith('.json')) {
      try { scan('', JSON.parse(raw), name); }
      catch { violations.add(name + ' (invalid config)'); }
    } else {
      // Parse assignments independently so whitespace after '=' cannot consume
      // the next line, and duplicate keys cannot conceal a previous value.
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim() || line.trimStart().startsWith('#')) continue;
        const parsed = parseEnv(line);
        if (Object.keys(parsed).length) scan('',parsed,name);
        else scan('',line.split('#')[0],name);
      }
    }
  }
  return { ok: !violations.size, violations: [...violations] };
}
