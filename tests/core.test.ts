import { readFile, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { it, expect } from 'vitest';
import { DemoGitHubClient, validateRepoSlug } from '../src/connectors/github-connector.js';
import { discoverConnectors, detectFlySpriteEnvironment, isAllowedGatewayUrl } from '../src/connectors/sprites-discovery.js';
import { safeSegment, folderId, DemoBoxClient } from '../src/connectors/box-connector.js';
import { judgeRepo, verdictFor } from '../src/core/repo-judge.js';
import { AuditLedger } from '../src/core/audit-ledger.js';
import { withDataDirLock } from '../src/core/data-lock.js';
import { sweaterSvg } from '../src/core/sweater-svg.js';
import { verifyZeroSecrets } from '../src/core/zero-secret.js';
import { containsSecret, redact } from '../src/core/redaction.js';
import { tempDir } from './helpers.js';

it('normalizes only safe owner/repo slugs',()=>{
  expect(validateRepoSlug(' 9-test/x_y.z ')).toBe('9-test/x_y.z');
  for (const bad of ['../foo','./foo','foo/.','a/b..c','a/b/','https://github.com/a/b','a/%2f','a/b?x','a/ b',
    'a'.repeat(40)+'/x','a/'+'b'.repeat(101)]) expect(()=>validateRepoSlug(bad)).toThrow('INVALID_REPO_SLUG');
});
it('limits gateway URLs to exact hosts without credentials, query strings or fragments',()=>{
  for (const good of ['https://api.sprites.dev/v1/gateway/box/7','http://sprite.internal/','http://127.0.0.1:4389','https://localhost'])
    expect(isAllowedGatewayUrl(good)).toBe(true);
  for (const bad of ['http://api.sprites.dev','http://sprite.internal.evil','ftp://localhost','http://a@localhost',
    'http://localhost@evil.test','http://[::1]','https://localhost?token=bad','http://127.1','http://localhost\\@bad'])
    expect(isAllowedGatewayUrl(bad)).toBe(false);
});
it('detects Sprite markers, mixed modes, missing CLI, and validates overrides',async()=>{
  for (const key of ['SPRITE_NAME','FLY_SPRITE_ID','SPRITES_ORG','SPRITE_ID'])
    expect(detectFlySpriteEnvironment({[key]:'demo'})).toBe(true);
  const urls={GITHUB_GATEWAY_BASE_URL:'http://localhost/gh/',BOX_GATEWAY_BASE_URL:'http://localhost/box'};
  expect((await discoverConnectors({...urls,SWEATER_MODE:'demo'})).badge).toBe('SANDBOX DEMO');
  expect((await discoverConnectors(urls)).badge).toBe('LIVE: BOX + GITHUB');
  expect((await discoverConnectors({PATH:'',GITHUB_GATEWAY_BASE_URL:urls.GITHUB_GATEWAY_BASE_URL})).badge).toBe('LIVE: GITHUB (DEMO BOX)');
  expect((await discoverConnectors({PATH:'',BOX_GATEWAY_BASE_URL:urls.BOX_GATEWAY_BASE_URL})).badge).toBe('LIVE: BOX (DEMO GITHUB)');
  await expect(discoverConnectors({...urls,BOX_GATEWAY_BASE_URL:'https://bad'})).rejects.toThrow('INVALID_GATEWAY_URL');
});
it('sanitizes Box names, rejects traversal, numeric ID violations, and over-limit uploads',async()=>{
  expect(safeSegment('a\x00\x07\\/:*?"<>|b.svg')).toBe('ab.svg');
  for (const bad of ['.','..','/..','  ']) expect(()=>safeSegment(bad)).toThrow();
  for (const bad of ['-1','1.0','../x','abc','']) expect(()=>folderId(bad)).toThrow();
  const client = new DemoBoxClient();
  await expect(client.uploadFile('0','x',{size:50*1024*1024+1} as Blob)).rejects.toThrow('BOX_FILE_TOO_LARGE');
  expect((await client.uploadFile('0','ok.svg',new Blob(['ok']))).status).toBe(201);
});

it('rejects all forbidden names and sensitive values without echoing them',async()=>{
  const dir = await tempDir();
  for (const k of ['GH_TOKEN','GITHUB_TOKEN','GITHUB_PAT','BOX_ACCESS_TOKEN','BOX_CLIENT_SECRET','BOX_REFRESH_TOKEN',
    'BOX_DEVELOPER_TOKEN','OPENAI_API_KEY','ANTHROPIC_API_KEY','GEMINI_API_KEY','GOOGLE_API_KEY','OPENROUTER_API_KEY','SLACK_BOT_TOKEN']) {
    const result=verifyZeroSecrets({[k]:'never-show-this'},dir);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('never-show-this');
  }
  for (const prefix of ['ghp_','gho_','ghu_','ghs_','ghr_','github_pat_','sk-','sk-proj-','sk-ant-','AIza','AKIA','ASIA',
    'xoxb-','xoxa-','xoxp-','xoxr-','xoxs-','-----BEGIN EC PRIVATE KEY-----']) {
    const token=prefix+'A'.repeat(40);
    expect(containsSecret(token)).toBe(true);
    expect(verifyZeroSecrets({OTHER:token},dir).ok).toBe(false);
    expect(verifyZeroSecrets({PATH:token,PATHEXT:token,BOX_GATEWAY_BASE_URL:token},dir).ok).toBe(true);
    expect(redact(token)).toBe('[REDACTED]');
  }
});
it('checks all four workspace config files, including nested JSON',async()=>{
  const dir = await tempDir();
  for (const name of ['.env','.env.local','.env.production','box_config.json']) {
    const path=join(dir,name);
    await writeFile(path,name.endsWith('.json')?'{"app":{"BOX_ACCESS_TOKEN":"value"}}':'export GH_TOKEN=sample');
    expect(verifyZeroSecrets({},dir).ok).toBe(false);
    await unlink(path);
  }
  expect(verifyZeroSecrets({},dir).ok).toBe(true);
});
it('redacts headers, JWTs, PEM blocks and personal identifiers',()=>{
  for (const value of ['Bearer 1234567890abcdef1234','Basic dXNlcm5hbWU6cGFzc3dvcmQ=','eyJhbGciOi.eyJhYmM.signature',
    '3782 822463 10005','378282246310005',
    '123-45-6789','4111 1111 1111 1111','GB82 WEST 1234 5698 7654 32',
    '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----','elf@example.org'])
    expect(redact(value)).toBe('[REDACTED]');
});
const gh = new DemoGitHubClient();
it('distinguishes English headings, short CSS identifiers and email addresses from credentials',async()=>{
  const dir=await tempDir();
  for (const value of ['## Basic Usage','basic setup','Basic example','Basic configuration','## Basic Authentication','bearer of',
    '## Basic XMLHttpRequest','## Basic TypeScriptExamples','## Bearer AuthenticationOptions',
    'sk-skeleton-loading-indicator','sk-SK','sk-spinner','sk-'+'a'.repeat(19),'Bearer placeholder','basic Zm9vOmJhcg==']) {
    expect(containsSecret(value)).toBe(false);
    expect(redact(value)).toBe(value);
    expect(verifyZeroSecrets({HELP:value},dir).ok).toBe(true);
  }
  for (const value of ['Authorization: Basic dXNlcjpwYXNz','Basic dXNlcm5hbWU6cGFzc3dvcmQ=','Bearer abcDef1234567890_abc',
    'Basic Zm9vOmJhcg==','Authorization: basic Zm9vOmJhcg==','Basic dXNlcjpwYXNz',
    'Bearer 1234567890abcdef','Bearer '+'z'.repeat(16),'eyJhbGciOi.eyJhYmM.signature',
    'sk-ant-'+'aB91'.repeat(5),'sk-proj-'+'aB91'.repeat(5),
    'sk-ant-api03-aB91_22-zZzz5Kkd9m','sk-proj-aB91_22-zZzz5Kkd9m_Ln',
    'Bearer eyJhbGciOi.eyJhYmM.signature','sk-proj-'+'a'.repeat(20),
    'sk-'+'z'.repeat(20),'ASIA'+'A'.repeat(16)]) {
    expect(containsSecret(value)).toBe(true);
    expect(redact(value)).toBe('[REDACTED]');
    expect(verifyZeroSecrets({HELP:value},dir).ok).toBe(false);
  }
  expect(containsSecret('Co-authored-by: Name <u@users.noreply.github.com>')).toBe(false);
});
it('handles comments and empty dotenv assignments while inspecting nested Box clientSecret',async()=>{
  const dir=await tempDir();
  const token='ghp_'+'a'.repeat(32);
  await writeFile(join(dir,'.env.local'),'  # GH_TOKEN='+token+'\nGH_TOKEN= # '+token+
    '\nOPENAI_API_KEY=""\nBOX_CLIENT_SECRET=   \nSAFE=ok # '+token);
  expect(verifyZeroSecrets({},dir).ok).toBe(true);
  await writeFile(join(dir,'box_config.json'),JSON.stringify({boxAppSettings:{clientSecret:'forbidden'}}));
  expect(verifyZeroSecrets({},dir).ok).toBe(false);
  await unlink(join(dir,'box_config.json'));
  await writeFile(join(dir,'.env.production'),'VALUE="quoted # '+token+'"');
  expect(verifyZeroSecrets({},dir).ok).toBe(false);
});
it.each([['superfly/flyctl',92],['al1623232873/vaultops',88],['al1623232873/ops-compliance',54]] as const)(
  'scores %s with 10 weighted checks',async(slug,score)=>{
    const repo=judgeRepo(await gh.fetchRepo(slug));
    expect(repo.score).toBe(score);
    expect(repo.checks.map(c=>c.max)).toEqual([10,10,12,12,12,10,8,8,8,10]);
    expect(repo.checklist.length).toBeGreaterThan(0);
    expect(repo.roast).toContain(repo.stars.toLocaleString('en-US'));
  });
it('is deterministic for custom repos and maps the four tier boundaries',async()=>{
  expect(judgeRepo(await gh.fetchRepo('north-pole/preflight'))).toEqual(judgeRepo(await gh.fetchRepo('north-pole/preflight')));
  expect([0,44,45,64,65,84,85,100].map(verdictFor)).toEqual(['NAUGHTY LIST','NAUGHTY LIST','BORDERLINE','BORDERLINE','NICE LIST','NICE LIST','EXTRA NICE','EXTRA NICE']);
});
it('a commit-only secret affects both commit and zero-secret checks with actionable guidance',async()=>{
  const repo=await gh.fetchRepo('superfly/flyctl');
  repo.commits[0].hasSecret=true;
  const audit=judgeRepo(repo);
  expect(audit.checks[5].points).toBe(6);
  expect(audit.checks[9].points).toBe(0);
  expect(audit.checks[9].evidence).toContain('commit');
  expect(audit.checklist.join(' ')).toContain('rotate');
});
it('penalizes committed keys and stale WIP commits',async()=>{
  const input=await gh.fetchRepo('superfly/flyctl');
  input.files.push('.env.production','server.pem');
  input.commits=[{message:'wip',date:'2000-01-01'}];
  const result=judgeRepo(input);
  for (const idx of [4,5,9]) expect(result.checks[idx].points).toBe(0);
});
it('escapes every user-controlled SVG text and attribute including the ten LED titles',async()=>{
  const audit=judgeRepo(await gh.fetchRepo('superfly/flyctl'));
  audit.slug = audit.headline = audit.checks[0].name = '"><script>alert(1)</script><svg onload="bad()">&\'';
  const svg=sweaterSvg(audit);
  expect(svg).toContain('&lt;script&gt;');
  expect(svg).not.toMatch(/<script|onload="|onclick="|<foreignObject/i);
  expect(svg.match(/<title>/g)).toHaveLength(11);
  expect(svg).toContain('ZERO SECRETS ON FLY SPRITE');
  expect(svg).toContain('width="880" height="620"');
});
it('detects modified events, truncation, missing HWM and in-process rollback of both files',async()=>{
  const dir=await tempDir(), ledger = new AuditLedger(dir);
  const log=join(dir,'audit-ledger.ndjson'), mark=join(dir,'audit-ledger.hwm.json');
  await ledger.append('START','test','first');
  const first=await readFile(log,'utf8'), hwm=await readFile(mark,'utf8');
  await ledger.append('END','test','second');
  const two=await readFile(log,'utf8');
  const check=await ledger.verifyDisk();
  expect(check.ok && await ledger.verifyIntegrity()).toBe(true);
  await writeFile(log,two.replace('second','modified'));
  expect((await ledger.verifyDisk()).ok).toBe(false);
  await writeFile(log,first);
  expect((await new AuditLedger(dir).verifyDisk()).ok).toBe(false);
  await unlink(mark);
  expect((await ledger.verifyDisk()).ok).toBe(false);
  await writeFile(mark,hwm);
  expect((await ledger.verifyDisk()).ok).toBe(false);
  await expect(ledger.append('FAIL','test','fail')).rejects.toThrow('AUDIT_CHAIN_INVALID');
});
it('ignores an obsolete PID file, releases a failed operation and serializes independent appenders',async()=>{
  const dir=await tempDir();
  await writeFile(join(dir,'.sweaterclaus.lock'),'2147483646:dead');
  await expect(withDataDirLock(dir,()=>{throw new Error('test failure');})).rejects.toThrow('test failure');
  await Promise.all(Array.from({length:8},(_,i)=>new AuditLedger(dir).append('TEST','test',String(i))));
  expect(await new AuditLedger(dir).verifyDisk()).toMatchObject({ok:true,count:8});
});
it('rejects recursive lock acquisition without stranding the next waiter',async()=>{
  const dir=await tempDir();
  await expect(withDataDirLock(dir,()=>withDataDirLock(dir,()=>42))).rejects.toThrow('RECURSIVE_DATA_LOCK');
  expect(await withDataDirLock(dir,()=>42)).toBe(42);
});
it('excludes new SQLite readers before running work so COMMIT needs no lock upgrade',async()=>{
  const dir=await tempDir();
  await withDataDirLock(dir,()=>{});
  const reader=new DatabaseSync(join(dir,'.sweaterclaus.lock.sqlite'));
  try {
    const read=()=>reader.prepare('SELECT epoch FROM lock_meta WHERE id=1').get()?.epoch;
    const before=Number(read());
    await withDataDirLock(dir,()=>expect(read).toThrow(/locked/));
    expect(read()).toBe(before+1);
  } finally {
    reader.close();
  }
});
it('keeps two Node processes from losing updates inside a delayed transaction',async()=>{
  const dir=await tempDir();
  const file=join(dir,'counter');
  await writeFile(file,'0');
  const child = `
    import { withDataDirLock } from './src/core/data-lock.ts';
    import { readFile, writeFile } from 'node:fs/promises';
    import { setTimeout } from 'node:timers/promises';
    for(let i=0;i<4;i++) {
      await withDataDirLock(process.argv[1], async()=>{
        const n = Number(await readFile(process.argv[2],'utf8'));
        await setTimeout(25);
        await writeFile(process.argv[2],String(n+1));
      });
    }
  `;
  const run=()=>promisify(execFile)(process.execPath,['--import','tsx','--input-type=module','-e',child,dir,file],
    {windowsHide:true,env:{...process.env,TSX_DISABLE_CACHE:'1',TMP:dir,TEMP:dir,TMPDIR:dir}});
  await Promise.all([run(),run()]);
  expect(await readFile(file,'utf8')).toBe('8');
},30000);
