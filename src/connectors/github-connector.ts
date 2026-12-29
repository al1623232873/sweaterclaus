import { AppError } from '../core/errors.js';
import { redact, containsSecret } from '../core/redaction.js';
import { readmeSignals } from '../core/repo-judge.js';
import { gatewayBase } from './sprites-discovery.js';
import { gatewayPost, type Preflight } from './gateway-write.js';

export function validateRepoSlug(raw: string) {
  const slug = typeof raw === 'string' ? raw.trim() : '';
  if (!/^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/.test(slug)
      || slug.includes('..') || slug.split('/').includes('.'))
    throw new AppError(400,'INVALID_REPO_SLUG');
  return slug;
}

export interface RepoSnapshot {
  slug: string; stars: number; description: string; topics: string[]; license: string;
  files: string[]; workflows: string[]; commits: {message:string; date:string; hasSecret?:boolean}[];
  issues: {title:string; updated:string}[]; openCount: number; releases: string[];
  readme: string; readmeSignals?:ReturnType<typeof readmeSignals>; hasSecrets: boolean;
}
export interface IssuePayload { title: string; body: string; labels: string[] }
export interface IssueResult { number: number; status: number; demo: boolean; url?:string }
export interface GitHubClient {
  fetchRepo(slug: string): Promise<RepoSnapshot>;
  createIssue(target: string, payload: IssuePayload, preflight?:Preflight): Promise<IssueResult>;
}

type Meta = { private?: boolean; visibility?:string; full_name?:string; stargazers_count:number; open_issues_count:number;
  description?:string; topics?: string[]; license?: {spdx_id?:string} };
type File = { name:string };
type Commit = { commit:{ message:string; author?:{date:string}; committer?:{date:string} } };
type Issue = { title:string; updated_at:string; pull_request?:unknown };

const snippet = (v:unknown) => typeof v === 'string' ? redact(v).slice(0,240) : '';
function commitSnippet(message:string, date:string) {
  const hasSecret = containsSecret(message);
  return {hasSecret, message:snippet(message), date:snippet(date)};
}
function readmeSnapshot(raw:string, files:string[]) {
  const hasSecrets = containsSecret(raw) || files.some(containsSecret);
  const readme = redact(raw);
  return {hasSecrets, readmeSignals:readme === raw ? undefined : readmeSignals(raw), readme};
}
export class LiveSpritesGitHubClient implements GitHubClient {
  private base: string;
  constructor(base: string) { this.base = gatewayBase(base); }

  private async request<T>(path: string, options:{payload?:IssuePayload; empty?:number[]; preflight?:Preflight} = {}): Promise<T|null> {
    const {payload,empty} = options;
    const headers = {Accept:'application/vnd.github+json','User-Agent':'SweaterClaus-FlySprite/1.0'};
    const url = this.base+path;
    const response = payload
      ? await gatewayPost(url,{headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(payload)},options.preflight)
      : await fetch(url,{method:'GET',redirect:'error',headers,signal:AbortSignal.timeout(15000)});
    if (empty?.includes(response.status)) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(()=>undefined);
      throw new AppError(response.status === 404 ? 404 : 502, 'GITHUB_HTTP_' + response.status);
    }
    return await response.json() as T;
  }

  private async list<T>(path:string, empty = [404]):Promise<T[]> {
    const data = await this.request<unknown>(path,{empty});
    return Array.isArray(data) ? data.filter(v => v && typeof v === 'object') : [];
  }

  async fetchRepo(raw: string): Promise<RepoSnapshot> {
    const slug = validateRepoSlug(raw);
    const path = '/repos/' + slug;
    const meta = await this.request<Meta>(path);
    if (meta?.private !== false || (meta.visibility && meta.visibility !== 'public'))
      throw new AppError(404,'PUBLIC_REPO_REQUIRED');
    const canonical = typeof meta.full_name === 'string' && meta.full_name.toLowerCase() === slug.toLowerCase()
      ? validateRepoSlug(meta.full_name) : slug;
    const [root, workflows, commits, issues, releases, doc] = await Promise.all([
      this.list<File>(path + '/contents'),
      this.list<File>(path + '/contents/.github/workflows'),
      this.list<Commit>(path + '/commits?per_page=10',[404,409]),
      this.list<Issue>(path + '/issues?state=open&per_page=10',[404,410]),
      this.list<{tag_name:string}>(path + '/releases?per_page=5'),
      this.request<{content?:string}>(path + '/readme',{empty:[404]}),
    ]);
    const readme = typeof doc?.content === 'string'
      ? Buffer.from(doc.content.replace(/\s/g,'').slice(0,87384),'base64').subarray(0,65536).toString('utf8') : '';
    const names = root.map(f => f.name).filter(name => typeof name === 'string');
    return {
      slug:canonical, stars:Number(meta.stargazers_count) || 0, description:snippet(meta.description),
      topics:Array.isArray(meta.topics) ? meta.topics.map(snippet).filter(Boolean) : [], license:snippet(meta.license?.spdx_id),
      ...readmeSnapshot(readme,names), files:names.map(snippet), workflows:workflows.map(f => snippet(f.name)).filter(Boolean),
      commits:commits.slice(0,10).filter(c => typeof c.commit?.message === 'string').map(({commit:c}) =>
        commitSnippet(c.message,c.committer?.date || c.author?.date || '')),
      openCount:Number(meta.open_issues_count) || 0,
      issues:issues.filter(i => !('pull_request' in i)).map(i => ({title:snippet(i.title), updated:snippet(i.updated_at)})),
      releases:releases.map(r => snippet(r.tag_name)).filter(Boolean),
    };
  }

  async createIssue(target: string, payload: IssuePayload, preflight?:Preflight) {
    const issue = await this.request<{number:number}>(`/repos/${validateRepoSlug(target)}/issues`, {preflight,payload:{
      title:redact(payload.title), body:redact(payload.body), labels: payload.labels.map(redact),
    }});
    if (!issue || !Number.isSafeInteger(issue.number) || issue.number < 1)
      throw new AppError(502,'GITHUB_INVALID_ISSUE_RESPONSE');
    return {number:issue.number, status:201, demo:false,url:`https://github.com/${validateRepoSlug(target)}/issues/${issue.number}`};
  }
}

const fixtures = {
  'superfly/flyctl': {
    description:'Command line tools for deploying applications on Fly.io.',
    stars: 2187, topics:['flyio','go','cli'], files:['Dockerfile','go.mod','internal','cmd','test','LICENSE','CONTRIBUTING.md'],
    license:'Apache-2.0', workflows:['test.yml','release.yml','lint.yml'], releases:['v0.4.37','v0.4.36','v0.4.35'],
    messages:['Fix machine checks during rolling deploys','Add IPv6 support to proxy','Document Sprite service ports'],
    titles:['Proxy disconnects on laptop wake','Improve deploy progress on slow links','Support region aliases'], openCount:62,
  },
  'al1623232873/vaultops': {
    description:'Cloud-native vault inventory and policy checks for platform teams.',
    stars: 73, topics:['go','vault','policy'], files:['fly.toml','go.mod','tests','LICENSE','.env.example'],
    license:'MIT', workflows:['policy.yml','ci.yml'], releases:[],
    messages:['Validate retention windows','Improve drift reports','Document recovery workflow'],
    titles:['Export policy summaries','Sort events by namespace'], openCount:2,
  },
  'al1623232873/ops-compliance': {
    description:'Operational compliance reports for small teams.',
    stars: 11, topics:['audit','reports'], files:['scripts','reports','package.json'],
    license:'', workflows:['report.yml'], releases:[],
    messages:['Refresh evidence templates','Group review rows by service'],
    titles:['Missing reports for weekends','Add coverage for the importer','Assign control owners'], openCount:34,
  },
};

export class DemoGitHubClient implements GitHubClient {
  async fetchRepo(raw: string): Promise<RepoSnapshot> {
    const slug = validateRepoSlug(raw);
    const key = slug.toLowerCase();
    const n = [...key].reduce((a,c) => (Math.imul(a,31) + c.charCodeAt(0)) >>> 0, 17);
    const sample = fixtures[key as keyof typeof fixtures] ?? {
      description: `Community tools for ${slug.split('/')[1]} maintainers.`,
      stars:n % 8400, topics:['tools','automation'], files:['src','package.json',
        ...['LICENSE','tests','SECURITY.md','CONTRIBUTING.md','Dockerfile'].filter((_,i) => n & (1 << i))],
      license:n & 1 ? 'MIT':'', workflows:n & 32 ? ['ci.yml']:[], releases:n & 64 ? ['v1.0.0']:[],
      messages:['Improve command help','Handle empty configuration','Refresh examples'],
      titles:['Add shell completions','Document upgrade path'], openCount: n % 50,
    };
    const ago = (days:number) => new Date(Date.now() - days*86400000).toISOString();
    const readme = `# ${slug}\n${sample.description}\n\n## Quickstart\nInstall the command line package and run the help command to inspect supported options. Start with the sample project, review the generated report and save your configuration before continuing.\n\n## Usage\nUse the validation command to check your project. Keep local settings out of version control. When reporting an issue, please include your operating system, version and a minimal reproduction with all sensitive fields removed.`;
    return {
      slug, description:sample.description, stars:sample.stars, topics:sample.topics, license:sample.license,
      files:['README.md','.gitignore',...sample.files], workflows:sample.workflows,
      commits:sample.messages.map((message,i) => commitSnippet(message,ago(2+i*3))),
      issues:sample.titles.map((title,i) => ({title,updated:ago(7+i)})),
      openCount:sample.openCount, releases:sample.releases, ...readmeSnapshot(readme,sample.files),
    };
  }
  async createIssue(target: string, _payload: IssuePayload) {
    validateRepoSlug(target);
    return {number: 1000 + Date.now() % 9000, status:201, demo:true};
  }
}
