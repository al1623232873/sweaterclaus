import { createHash, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { discoverConnectors, type Runtime } from '../connectors/sprites-discovery.js';
import { CLAIM_LEASE_MS, GUARD_MS, remainingWriteMs, type Preflight } from '../connectors/gateway-write.js';
import { DemoGitHubClient, LiveSpritesGitHubClient, validateRepoSlug,
  type GitHubClient } from '../connectors/github-connector.js';
import { DemoBoxClient, LiveSpritesBoxClient, receiptFolder, folderId, safeSegment,
  type BoxClient } from '../connectors/box-connector.js';
import { judgeRepo, type Audit } from './repo-judge.js';
import { AuditLedger, hashPayload, readOptional, type RemoteResult, type Receipt, type Proposal,
  type Claim, type ActionStatus as Status } from './audit-ledger.js';
import { assertLockOwned, withDataDirLock } from './data-lock.js';
import { verifyZeroSecrets } from './zero-secret.js';
import { sweaterSvg } from './sweater-svg.js';
import { AppError } from './errors.js';
import { redact } from './redaction.js';

const defaults = 'superfly/flyctl,al1623232873/vaultops,al1623232873/ops-compliance';
type Source = 'github'|'demo';
export type StoredAudit = Audit & {source:Source; auditedAt:string};
export type Action = Proposal & Partial<Claim> & {
  id:string; status:Status; error?:string; result?:RemoteResult;
};
type State = {repos:StoredAudit[]; actions:Action[]; visitorCount:number; diskProviders?:string; providers?:string; warnings?:string[]};
const initial = ():State => ({repos:[],actions:[],visitorCount:0});
const same = (a:string,b:string) => a.toLowerCase() === b.toLowerCase();
const errorCode = (e:unknown) => e instanceof AppError ? e.code : 'GATEWAY_UNAVAILABLE';
const isGuardError = (e:unknown) => e instanceof AppError && (e.status === 409 || e.status === 503);
const interrupted = 'The gateway outcome is uncertain. Check Box or GitHub before retrying. A retry may duplicate a remote write.';
const inFlight = (state:State,slug:string) => state.actions.some(a => same(a.slug,slug) && a.status === 'executing');
const hasRemoteSideEffect = (a:{result?:RemoteResult}) => !!(a.result?.issue || a.result?.folder ||
  a.result?.svg || a.result?.markdown);
const preserve = (a:Action) => a.status !== 'pending' || hasRemoteSideEffect(a);
const businessKey = (a:Action) => JSON.stringify([a.slug.toLowerCase(),a.kind,a.live]);
const committed = (a:Action|Receipt) =>
  (a.status !== 'pending' && a.status !== 'failed') || hasRemoteSideEffect(a);

function hasProposal(r:Receipt):r is Receipt & Proposal {
  return !!(r.slug && r.target && r.gatewayFingerprint && r.auditedAt && r.payload && r.payloadHash &&
    typeof r.live === 'boolean' && (r.source === 'demo' || r.source === 'github') &&
    ((r.kind === 'github_stocking_issue' && 'body' in r.payload) ||
     (r.kind === 'box_receipt_upload' && 'svgContent' in r.payload)));
}
const providers = (runtime:Runtime) => JSON.stringify([runtime.mode,runtime.github,runtime.box]);
function fingerprint(runtime:Runtime,kind:Action['kind'],target:string) {
  const base = kind === 'github_stocking_issue' ? runtime.github : runtime.box;
  return createHash('sha256').update((base ?? 'demo')+'|'+target).digest('hex');
}
function clients(runtime:Runtime) {
  return {
    github:runtime.github ? new LiveSpritesGitHubClient(runtime.github) : new DemoGitHubClient(),
    box:runtime.box ? new LiveSpritesBoxClient(runtime.box) : new DemoBoxClient(),
  };
}

// The gateway adapters preserve the upstream status in the code. Their
// local HTTP status is often 502 even for a definite upstream rejection.
function definiteRejection(e:unknown) {
  if (!(e instanceof AppError)) return false;
  return /^(?:BOX|GITHUB)_HTTP_(?:400|401|403|404|409|413|422|429)$/.test(e.code) ||
    ['BOX_CONFLICT_TYPE_MISMATCH','BOX_CONFLICT_AMBIGUOUS','INVALID_BOX_ID',
      'INVALID_BOX_NAME','BOX_FILE_TOO_LARGE','INVALID_REPO_SLUG'].includes(e.code);
}

function assertZeroSecrets(env:NodeJS.ProcessEnv) {
  if (!verifyZeroSecrets(env).ok) throw new AppError(503,'ZERO_SECRET_CHECK_FAILED');
}
function hasLiveOwner(a:Action) {
  // Worker threads share a PID and have separate module memory.
  // Every worker must honor the persisted deadline.
  const expires = a.leaseExpiresAt ?? Date.parse(a.startedAt ?? '') + CLAIM_LEASE_MS;
  return Number.isFinite(expires) && Date.now() <= expires + GUARD_MS;
}

function proposal(repo:StoredAudit, kind:Action['kind'], live:boolean, target:string, runtime:Runtime):Action {
  const {slug,score,verdict,checks,roast,checklist,source,auditedAt} = repo;
  const report = redact(`# SweaterClaus · ${slug}\n\n**${score}/100 · ${verdict}**\n\n${roast}\n\n` +
    checks.map(c => `- ${c.name} · ${c.points}/${c.max} — ${c.evidence}`).join('\n') +
    '\n\n## Engineering remediation checklist\n\n' + checklist.map(f => '- [ ] '+f).join('\n') +
    '\n\n_Zero secrets on Fly Sprite · SweaterClaus_');
  const id = randomUUID();
  const base = {id,slug,source,auditedAt,live,target,status:'pending' as const,
    gatewayFingerprint:fingerprint(runtime,kind,target)};
  if (kind === 'github_stocking_issue') return {...base,kind,payload:{
    title:`[SweaterClaus] Stocking Stuffer Checklist for ${slug}`,body:report,labels:['sweaterclaus'],
  }};
  const suffix = safeSegment(slug.replace('/','_')) + '_' + id;
  // Neither artifact may be reconstructed from the latest audit on retry.
  return {...base,kind,payload:{
    svg:'sweater_'+suffix+'.svg',markdown:'receipt_'+suffix+'.md',
    svgContent:sweaterSvg(repo,id),receipt:report+`\n\nAction ID · ${id}\nAudited · ${auditedAt}\n`,
  }};
}

export class SweaterService {
  readonly instanceId = randomUUID();
  readonly dir:string;
  readonly ledger:AuditLedger;
  readonly defaultRepos:string[];
  private path:string;
  private target:string;
  private parent:string;
  runtime!:Runtime;
  private github!:GitHubClient;
  private box!:BoxClient;
  private warnings:string[] = [];

  constructor(private env = process.env) {
    this.dir = resolve(env.SWEATER_DATA_DIR || './data');
    this.path = join(this.dir,'state.json');
    this.ledger = new AuditLedger(this.dir);
    this.defaultRepos = (env.SWEATER_DEFAULT_REPOS || defaults).split(',').map(validateRepoSlug)
      .filter((slug,i,all) => all.findIndex(s => same(s,slug)) === i);
    this.target = validateRepoSlug(env.GITHUB_TARGET_REPO || 'al1623232873/ops-compliance');
    this.parent = folderId((env.BOX_WATCH_FOLDER_ID || '').trim() || '0');
  }

  private async record(state:State,event:string,actor:string,detail:string,action?:Action) {
    const receipt = action && {actionId:action.id,status:action.status,result:action.result ?? {},error:action.error,
      slug:action.slug,kind:action.kind,live:action.live,target:action.target,source:action.source,auditedAt:action.auditedAt,
      title:action.kind === 'github_stocking_issue' ? action.payload.title : action.payload.markdown,
      payload:action.payload,payloadHash:hashPayload(action.payload),
      gatewayFingerprint:action.gatewayFingerprint,claim:action.claim,startedAt:action.startedAt,
      leaseExpiresAt:action.leaseExpiresAt,ownerPid:action.ownerPid,ownerInstanceId:action.ownerInstanceId};
    await this.ledger.appendLocked(event,actor,detail,JSON.stringify(state),receipt);
  }

  private async readStateLocked():Promise<State> {
    const raw = await readOptional(this.path);
    const state:State = raw === null ? initial() : JSON.parse(raw);
    state.diskProviders ??= state.providers;
    delete state.providers;
    return state;
  }

  private async reconcileRuntime(state:State) {
    // A journal replay or another worker may have committed a transition.
    // Re-discover locally so disk contents cannot redirect gateway requests.
    if (state.diskProviders && (!this.runtime || state.diskProviders !== providers(this.runtime))) {
      const runtime = await discoverConnectors(this.env);
      if (!this.runtime || providers(this.runtime) !== providers(runtime)) {
        const {github,box} = clients(runtime);
        assertLockOwned(this.dir);
        this.runtime = runtime;
        this.github = github;
        this.box = box;
      }
    }
    this.warnings = state.warnings ?? [];
    return this.runtime;
  }

  async currentRuntime() {
    return withDataDirLock(this.dir,async()=>this.reconcileRuntime(await this.readStateLocked()));
  }

  private async loadLocked(syncing=false) {
    const state = await this.readStateLocked();
    if (!syncing) await this.reconcileRuntime(state);
    state.visitorCount = Number.isSafeInteger(state.visitorCount)
      ? Math.max(0,Math.min(99999999,state.visitorCount)) : 0;
    // Old snapshots cannot establish live provenance for a new remote write.
    for (const repo of state.repos) {
      repo.source ??= 'demo';
      repo.auditedAt ??= new Date(0).toISOString();
    }
    for (const a of state.actions) {
      a.source ??= 'demo';
      a.auditedAt ??= new Date(0).toISOString();
    }
    await this.reconcileActions(state);
    return state;
  }

  private async reconcileActions(state:State) {
    // Start from the full verified chain. An older state file may predate
    // even the creation of an action which has since reached the gateway.
    const index = await this.ledger.receiptsLocked();
    const retired = (a:Action) => a.live === false && index?.retiredDemoIds.has(a.id);
    const present = new Set(state.actions.map(a=>a.id));
    if (index) for (const receipt of index.values()) {
      if (present.has(receipt.actionId) || !committed(receipt) || !hasProposal(receipt)) continue;
      const {actionId,title,payloadHash,...saved} = receipt;
      state.actions.push({...structuredClone(saved),id:actionId});
    }
    const changes = new Map<Action,string>();
    const decided = new Set<string>();
    for (const a of state.actions) {
      if (retired(a)) continue;
      const decision = index?.get(a.id);
      const existing = present.has(a.id);
      const before = decision && existing ? JSON.stringify(a) : undefined;
      if (decision && existing) {
        const {actionId,title,payloadHash,result,gatewayFingerprint,...saved} = structuredClone(decision);
        Object.assign(a,saved);
        if (gatewayFingerprint) a.gatewayFingerprint = gatewayFingerprint;
        if (Object.keys(result).length) a.result = {...a.result,...result};
      }
      const orphan = (a.status === 'executing' && !hasLiveOwner(a)) ||
        (a.status === 'failed' && a.error?.startsWith('Interrupted by server restart'));
      if (orphan) {
        if (!index) throw new AppError(503,'AUDIT_CHAIN_INVALID');
        a.status = 'uncertain';
        a.error = interrupted;
        changes.set(a,'INTERRUPTED');
      } else if (decision && (!existing || before !== JSON.stringify(a) ||
          (!decision.payload && a.payload && a.gatewayFingerprint))) {
        // Backfill early ID-only receipts while their original proposal
        // is still available in state, before another restore can lose it.
        changes.set(a,'RECONCILED');
      }
      if (decision && committed(a)) decided.add(businessKey(a));
    }
    // A decision owns its business key until a deliberate demo reset.
    // Retire stale IDs without ever forwarding an approval to another ID.
    const count = state.actions.length;
    state.actions = state.actions.filter(a => !retired(a) && (committed(a) || !decided.has(businessKey(a))));
    let persisted = false;
    for (const a of state.actions) {
      const event = changes.get(a);
      if (event) {
        await this.record(state,event,'system',a.id,a);
        persisted = true;
      }
    }
    if (!persisted && count !== state.actions.length) await this.ledger.saveStateLocked(JSON.stringify(state));
  }

  async init() { return this.sync(); }

  async sync(reset = false) {
    assertZeroSecrets(this.env);
    const runtime = await discoverConnectors(this.env);
    if (reset && (runtime.isLive || this.runtime?.isLive)) throw new AppError(409,'RESET_DEMO_ONLY');
    const {github,box} = clients(runtime);
    const results = await Promise.allSettled(this.defaultRepos.map(async slug => judgeRepo(await github.fetchRepo(slug))));
    await withDataDirLock(this.dir,async () => {
      const state = await this.loadLocked(true);
      const changing = state.diskProviders !== providers(runtime);
      if ((reset || changing) && state.actions.some(a => a.status === 'executing'))
        throw new AppError(409,'ACTION_ALREADY_EXECUTING');
      if (reset) {
        state.actions = state.actions.filter(a => a.live);
        state.repos = state.repos.filter(r => r.source === 'github');
      }
      const warnings:string[] = [];
      if (runtime.github) {
        state.repos = state.repos.filter(r => r.source === 'github');
        state.actions = state.actions.filter(a => preserve(a) || state.repos.some(r => same(r.slug,a.slug)));
      }
      for (const [i,result] of results.entries()) {
        const slug = this.defaultRepos[i];
        if (inFlight(state,slug)) warnings.push(slug + ' · approval in progress, refresh skipped');
        else if (result.status === 'fulfilled') this.upsert(state,result.value,runtime);
        else warnings.push(slug + ' · ' + errorCode(result.reason));
      }
      for (const repo of state.repos) {
        if (!inFlight(state,repo.slug)) this.refreshActions(state,repo,runtime);
      }
      state.diskProviders = providers(runtime);
      state.warnings = warnings;
      await this.record(state,reset ? 'DEMO_RESET':'SYNC','system',runtime.badge + ' · ' + (results.length-warnings.length) + ' repositories');
      assertLockOwned(this.dir);
      this.runtime = runtime;
      this.github = github;
      this.box = box;
      this.warnings = warnings;
    });
    return {ok:true,reset};
  }

  private refreshActions(state:State, repo:StoredAudit, runtime:Runtime) {
    for (const kind of ['github_stocking_issue','box_receipt_upload'] as const) {
      const issue = kind === 'github_stocking_issue';
      const target = issue ? this.target : this.parent;
      const live = repo.source === 'github' && !!runtime.github && (issue || !!runtime.box);
      const matches = (a:Action) => same(a.slug,repo.slug) && a.kind === kind;
      // Only untouched drafts can be discarded on a mode change. A simulated
      // decision and a real decision are independent, even for the same slug.
      state.actions = state.actions.filter(a => !matches(a) || a.live === live || preserve(a));
      const old = state.actions.find(a => matches(a) && a.live === live);
      if (old && (preserve(old) || (old.gatewayFingerprint === fingerprint(runtime,kind,target) &&
          old.target === target && old.auditedAt === repo.auditedAt &&
          old.source === repo.source && (old.kind !== 'box_receipt_upload' || old.payload.svgContent)))) continue;
      const fresh = proposal(repo,kind,live,target,runtime);
      if (old) state.actions[state.actions.indexOf(old)] = fresh;
      else state.actions.push(fresh);
    }
  }

  private upsert(state:State, repo:Audit, runtime:Runtime) {
    if (inFlight(state,repo.slug)) throw new AppError(409,'ACTION_ALREADY_EXECUTING');
    const existing = state.repos.findIndex(r => same(r.slug,repo.slug));
    const previous = state.repos[existing];
    const source = runtime.github ? 'github':'demo';
    const stored:StoredAudit = {...repo,slug:previous?.slug ?? repo.slug,source,
      auditedAt:previous?.auditedAt ?? new Date().toISOString()};
    if (previous && JSON.stringify(stored) !== JSON.stringify(previous))
      stored.auditedAt = new Date(Math.max(Date.now(),Date.parse(previous.auditedAt)+1)).toISOString();
    if (existing < 0) state.repos.push(stored);
    else state.repos[existing] = stored;
    const custom = state.repos.filter(r => !this.defaultRepos.some(d => same(d,r.slug)));
    while (custom.length > 15) {
      const index = custom.findIndex(r => r !== stored && !inFlight(state,r.slug));
      if (index < 0) throw new AppError(409,'ACTION_ALREADY_EXECUTING');
      const [oldest] = custom.splice(index,1);
      state.repos = state.repos.filter(r => !same(r.slug,oldest.slug));
      state.actions = state.actions.filter(a => !same(a.slug,oldest.slug) || preserve(a));
    }
    return stored;
  }

  async auditRepo(raw:string, actor:string) {
    assertZeroSecrets(this.env);
    const slug = validateRepoSlug(raw);
    await this.currentRuntime();
    const github = this.github;
    const repo = judgeRepo(await github.fetchRepo(slug));
    return withDataDirLock(this.dir,async () => {
      const state = await this.loadLocked();
      if (github !== this.github) throw new AppError(409,'SYNC_IN_PROGRESS');
      const stored = this.upsert(state,repo,this.runtime);
      this.refreshActions(state,stored,this.runtime);
      await this.record(state,'REPO_AUDITED',actor,`${stored.slug} · ${repo.score}/100`);
      return stored;
    });
  }

  async visit() {
    await withDataDirLock(this.dir,async () => {
      const state = await this.loadLocked();
      state.visitorCount = Math.min(99999999,state.visitorCount + 1);
      await this.ledger.saveStateLocked(JSON.stringify(state));
    });
  }
  async state() {
    return withDataDirLock(this.dir,async () => {
      const state = await this.loadLocked();
      const ledger = await this.ledger.summaryLocked();
      const sources = new Set(state.repos.map(r=>r.source));
      const snapshotSource = sources.size > 1 ? 'mixed' : state.repos[0]?.source ?? 'empty';
      const providerMismatch = state.diskProviders !== providers(this.runtime) ||
        state.repos.some(r=>r.source !== (this.runtime.github ? 'github':'demo'));
      return {...state,runtime:this.runtime,snapshotSource,providerMismatch,warnings:this.warnings,
        zeroSecrets:verifyZeroSecrets(this.env).ok,ledger};
    });
  }
  async certificate(slug:string,version?:string|null) {
    return withDataDirLock(this.dir,async () => {
      const repo = (await this.loadLocked()).repos.find(r => same(r.slug,slug));
      if (!repo) throw new AppError(404,'REPO_NOT_AUDITED');
      if (version != null && version !== repo.auditedAt) throw new AppError(409,'AUDIT_VERSION_CHANGED');
      return sweaterSvg(repo);
    });
  }
  private actionable(state:State,id:string) {
    const a = state.actions.find(a => a.id === id);
    if (!a) throw new AppError(404,'ACTION_NOT_FOUND');
    if (!['pending','failed','uncertain'].includes(a.status))
      throw new AppError(409,'ACTION_ALREADY_'+a.status.toUpperCase());
    return a;
  }
  async rejectAction(id:string,keyed=true) {
    assertZeroSecrets(this.env);
    return withDataDirLock(this.dir,async () => {
      const state = await this.loadLocked();
      if (this.runtime.isLive && !keyed) throw new AppError(401,'OPERATOR_KEY_REQUIRED');
      const a = this.actionable(state,id);
      a.status = 'rejected';
      delete a.error;
      await this.record(state,'REJECTED','operator',a.slug+' · '+id,a);
      return a;
    });
  }

  private async checkpoint(claim:Action,result:RemoteResult,event:string,status:Status,error?:string) {
    return withDataDirLock(this.dir,async () => {
      const state = await this.loadLocked();
      const a = state.actions.find(a => a.id === claim.id);
      if (!a || a.status !== 'executing' || !claim.claim || a.claim !== claim.claim)
        throw new AppError(409,'STALE_ACTION');
      a.status = status;
      a.error = error;
      a.result = {...a.result,...result};
      await this.record(state,event,'operator',a.slug+' · '+a.id+(error ? ' · '+error:''),a);
      return a;
    });
  }

  async approveAction(id:string,options:{confirmUncertainRetry?:boolean;keyed?:boolean}={}) {
    assertZeroSecrets(this.env);
    const {action,github,box} = await withDataDirLock(this.dir,async () => {
      const action = await this.claimLocked(id,options.confirmUncertainRetry === true,options.keyed !== false);
      assertLockOwned(this.dir);
      return {action,github:this.github,box:this.box};
    });
    return this.execute(action,github,box);
  }

  private async claimLocked(id:string,confirm:boolean,keyed:boolean) {
    const state = await this.loadLocked();
    if (this.runtime.isLive && !keyed) throw new AppError(401,'OPERATOR_KEY_REQUIRED');
    const action = this.actionable(state,id);
    const gh = action.kind === 'github_stocking_issue';
    const connected = Boolean(gh ? this.runtime.github : this.runtime.box);
    const current = state.repos.find(r=>same(r.slug,action.slug));
    // Frozen live provenance survives FIFO eviction. Never upgrade a demo payload.
    if (connected && (!this.runtime.github || action.source !== 'github' || current?.source === 'demo'))
      throw new AppError(409,'MIXED_MODE_WRITE_BLOCKED');
    if (action.live !== connected) throw new AppError(409,'STALE_ACTION');
    const target = gh ? this.target : this.parent;
    if (action.target !== target || action.gatewayFingerprint !== fingerprint(this.runtime,action.kind,target))
      throw new AppError(409,'CONNECTOR_CHANGED');
    if (action.status === 'uncertain' && !confirm)
      throw new AppError(409,'UNCERTAIN_ACTION_CONFIRMATION_REQUIRED');
    if (!gh && !action.payload.svgContent) throw new AppError(409,'ARCHIVE_SNAPSHOT_MISSING');
    assertZeroSecrets(this.env);
    const confirmed = action.status === 'uncertain';
    action.status = 'executing';
    const now = Date.now();
    action.startedAt = new Date(now).toISOString();
    action.leaseExpiresAt = now + CLAIM_LEASE_MS;
    action.claim = randomUUID();
    action.ownerInstanceId = this.instanceId;
    action.ownerPid = process.pid;
    delete action.error;
    await this.record(state,'EXECUTING','operator',action.kind+' · '+action.slug+' · '+id+
      (confirmed ? ' · uncertain retry confirmed':''),action);
    return action;
  }

  private async preflight(action:Action) {
    return withDataDirLock(this.dir,async()=>{
      const state = await this.readStateLocked();
      const current = state.actions.find(a=>a.id === action.id);
      const index = await this.ledger.receiptsLocked();
      if (!index) throw new AppError(503,'AUDIT_CHAIN_INVALID');
      const decision = index.get(action.id);
      const expires = action.leaseExpiresAt;
      if (!expires || !action.claim ||
          current?.status !== 'executing' || current.claim !== action.claim || current.leaseExpiresAt !== expires ||
          decision?.status !== 'executing' || decision.claim !== action.claim)
        throw new AppError(409,'STALE_ACTION');
      if (current.gatewayFingerprint !== action.gatewayFingerprint ||
          decision.gatewayFingerprint !== action.gatewayFingerprint ||
          fingerprint(this.runtime,action.kind,action.target) !== action.gatewayFingerprint)
        throw new AppError(409,'CONNECTOR_CHANGED');
      assertZeroSecrets(this.env);
      return {leaseExpiresAt:expires,timeoutMs:remainingWriteMs(expires)};
    }).catch((error:unknown)=>{
      if (isGuardError(error)) throw error;
      // No request started. Leave the claim under its full lease and
      // report the storage failure outside the gateway error handler.
      const unavailable = new AppError(503,'PREFLIGHT_STORAGE_FAILED');
      unavailable.cause = error;
      throw unavailable;
    });
  }

  private async execute(action:Action,github:GitHubClient,box:BoxClient) {
    const result:RemoteResult = {...action.result};
    const check:Preflight = () => this.preflight(action);
    // Only settled gateway outcomes get a checkpoint here. A storage or
    // claim error leaves recovery to the journal and the guarded lease.
    const remote = async <T>(call:()=>Promise<T>) => {
      if (!action.leaseExpiresAt || Date.now() >= action.leaseExpiresAt-GUARD_MS)
        throw new AppError(409,'STALE_ACTION');
      if (!action.live) await this.preflight(action);
      try { return await call(); }
      catch (e) {
        if (isGuardError(e)) throw e;
        const uncertain = !definiteRejection(e);
        const code = errorCode(e);
        await this.checkpoint(action,result,uncertain?'UNCERTAIN':'FAILED',uncertain?'uncertain':'failed',
          uncertain ? interrupted : code);
        throw new AppError(502,code);
      }
    };
    if (action.kind === 'github_stocking_issue') {
      result.issue = await remote(()=>github.createIssue(action.target,action.payload,check));
    } else {
      const payload = action.payload;
      if (!result.folder) {
        result.folder = await remote(()=>box.ensureFolder(receiptFolder,action.target,check));
        if (action.live) result.folderUrl = 'https://app.box.com/folder/'+result.folder;
        await this.checkpoint(action,result,'BOX_FOLDER_RECORDED','executing');
      }
      const folder = result.folder;
      if (!result.svg) {
        result.svg = await remote(()=>box.uploadFile(folder,payload.svg,
          new Blob([payload.svgContent],{type:'image/svg+xml'}),check));
        await this.checkpoint(action,result,'BOX_SVG_RECORDED','executing');
      }
      if (!result.markdown) {
        result.markdown = await remote(()=>box.uploadFile(folder,payload.markdown,
          new Blob([payload.receipt],{type:'text/markdown; charset=utf-8'}),check));
        await this.checkpoint(action,result,'BOX_MARKDOWN_RECORDED','executing');
      }
    }
    return this.checkpoint(action,result,'EXECUTED','executed');
  }
}
export type Dashboard = Awaited<ReturnType<SweaterService['state']>> & {operatorRequired:boolean; auditNeedsKey:boolean};
