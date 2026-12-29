import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { AppError } from '../core/errors.js';

const run = promisify(execFile);

export function detectFlySpriteEnvironment(env = process.env) {
  return Boolean(env.SPRITE_NAME || env.FLY_SPRITE_ID || env.SPRITES_ORG || env.SPRITE_ID ||
    existsSync('/.fly/AGENTS.md') || existsSync('/usr/local/bin/sprite-env'));
}

export function isAllowedGatewayUrl(raw: string) {
  try {
    if (!/^https?:\/\/(?:sprite\.internal|127\.0\.0\.1|localhost|api\.sprites\.dev)(?::\d+)?(?:\/|$)/i.test(raw)
      || /[\s\\?#@]/.test(raw)) return false;
    const url = new URL(raw);
    return !url.username && !url.password && (url.hostname === 'api.sprites.dev'
      ? url.protocol === 'https:'
      : ['localhost', '127.0.0.1', 'sprite.internal'].includes(url.hostname));
  } catch { return false; }
}

export function gatewayBase(raw: string) {
  if (!isAllowedGatewayUrl(raw)) throw new AppError(500, 'INVALID_GATEWAY_URL');
  return raw.replace(/\/+$/, '');
}

async function find(provider: 'github' | 'box', env: NodeJS.ProcessEnv) {
  const override = env[provider.toUpperCase() + '_GATEWAY_BASE_URL'];
  if (override) return gatewayBase(override);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { stdout } = await run('sprite-env', ['connectors','find',provider], { timeout: 4000, env });
      const result = JSON.parse(stdout);
      if (result.match === 'connected') return gatewayBase(result.connector.gateway_base_url);
    } catch (e) {
      if (e instanceof AppError) throw e;
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    }
    if (!attempt) await delay(150);
  }
  return null;
}

export async function discoverConnectors(env = process.env) {
  const mode = env.SWEATER_MODE || 'auto';
  if (!['auto','live','demo'].includes(mode)) throw new AppError(500, 'INVALID_MODE');
  const [github, box] = mode === 'demo' ? [null,null] : await Promise.all([find('github',env), find('box',env)]);
  const badge = github && box ? 'LIVE: BOX + GITHUB' : github ? 'LIVE: GITHUB (DEMO BOX)'
    : box ? 'LIVE: BOX (DEMO GITHUB)' : 'SANDBOX DEMO';
  return { mode, sprite: detectFlySpriteEnvironment(env), github, box, badge,
    isLive: Boolean(github || box || mode === 'live') };
}
export type Runtime = Awaited<ReturnType<typeof discoverConnectors>>;
