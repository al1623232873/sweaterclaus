import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type IncomingHttpHeaders } from 'node:http';
import { it, expect } from 'vitest';
import { LiveSpritesBoxClient } from '../src/connectors/box-connector.js';
import { LiveSpritesGitHubClient } from '../src/connectors/github-connector.js';
import { judgeRepo } from '../src/core/repo-judge.js';
import { app, mockGateway } from './helpers.js';

type Call = {path:string;method:string;headers:IncomingHttpHeaders;body:string};
const token = 'ghp_'+'a'.repeat(34);
const basePath = '/gh/repos/superfly/flyctl';
const issuePath = '/gh/repos/al1623232873/ops-compliance/issues';

async function fixture(options:{badFolder?:boolean;badFile?:boolean; missing?:boolean;private?:boolean;
  failMarkdown?:boolean; delayIssue?:Promise<void>;onIssue?:()=>void;arrayFile?:boolean;
  overrides?:Record<string,[number,unknown]>}={}) {
  const calls:Call[] = [];
  let uploaded=false;
  const base = await mockGateway(async(req,res)=>{
    const path=req.url!, chunks:Buffer[]=[];
    for await (const c of req) chunks.push(c);
    const body=Buffer.concat(chunks).toString();
    calls.push({path,method:req.method!,headers:req.headers,body});
    const send=(status:number,data:unknown)=>{
      res.writeHead(status,{'Content-Type':'application/json'});
      res.end(JSON.stringify(data));
    };
    const override = options.overrides?.[path.toLowerCase()];
    if (override) return send(...override);
    switch (path.toLowerCase()) {
      case basePath: return send(200,{private:!!options.private,description:'Cloud tooling '+token,
        topics:['ops'],stargazers_count:200,open_issues_count:10,license:{spdx_id:'MIT'}});
      case basePath+'/contents': return send(200,[{name:'LICENSE'},{name:'.gitignore'},{name:'tests'}]);
      case basePath+'/contents/.github/workflows': return options.missing?send(404,{}):send(200,[{name:'ci.yml'}]);
      case basePath+'/commits?per_page=10':return send(200,[{commit:{message:'Fix '+token,author:{date:new Date().toISOString()}}}]);
      case basePath+'/issues?state=open&per_page=10':return send(200,[{title:token},{title:'PR',pull_request:null}]);
      case basePath+'/releases?per_page=5':return send(200,[{tag_name:'v1.0'}]);
      case basePath+'/readme':return options.missing?send(404,{}):send(200,{
        content:Buffer.from('## Usage\n'+token+'a'.repeat(70000)+'OUT_OF_BOUNDS').toString('base64')});
      case issuePath:
        options.onIssue?.();
        await options.delayIssue;
        return send(201,{number:77});
      case '/box/2.0/folders': {
        const {name}=JSON.parse(body);
        return send(409,{context_info:{conflicts:[{type:'file',id:'13',name},
          ...options.badFolder?[]:[{type:'folder',id:'99',name}]]}});
      }
      case '/box/upload/files/content': {
        if (body.includes('.md"')) {
          if (options.failMarkdown) {options.failMarkdown=false;return send(503,{});}
          return send(201,{entries:[{id:'89'}]});
        }
        if (options.failMarkdown && !uploaded) {
          uploaded=true;
          return send(201,{entries:[{id:'88'}]});
        }
        const conflict={type:options.badFile?'folder':'file',id:'88',name:body.match(/filename="([^"]+)"/)?.[1]};
        return send(409,{context_info:{conflicts:options.arrayFile?[conflict]:conflict}});
      }
      case '/box/upload/files/88/content':return send(201,{entries:[{id:'88'}]});
      default:return send(405,{});
    }
  });
  const env={SWEATER_MODE:'live',SWEATER_DEFAULT_REPOS:'superfly/flyctl',
    GITHUB_GATEWAY_BASE_URL:base+'/gh',BOX_GATEWAY_BASE_URL:base+'/box'};
  return {env,calls,github:new LiveSpritesGitHubClient(base+'/gh'),box:new LiveSpritesBoxClient(base+'/box')};
}
function verifyHeaders(calls:Call[]) {
  expect(calls.length).toBeGreaterThan(0);
  for (const {headers,path} of calls) {
    expect(headers).not.toHaveProperty('authorization');
    expect(headers).not.toHaveProperty('x-sweaterclaus-key');
    if (path.startsWith('/gh/')) {
      expect(headers.accept).toBe('application/vnd.github+json');
      expect(headers['user-agent']).toBe('SweaterClaus-FlySprite/1.0');
    }
  }
}

it.each([
  ...[408,502,503,504,524].map(status=>({path:issuePath,status,body:{},error:'GITHUB_HTTP_'+status})),
  {path:issuePath,status:201,body:{number:0},error:'GITHUB_INVALID_ISSUE_RESPONSE'},
  {path:'/box/2.0/folders',status:201,body:{},error:'BOX_INVALID_FOLDER_RESPONSE'},
  {path:'/box/upload/files/content',status:201,body:{entries:[{}]},error:'BOX_INVALID_UPLOAD_RESPONSE'},
  {path:'/box/upload/files/88/content',status:201,body:{entries:[{id:'0'}]},error:'BOX_INVALID_UPLOAD_RESPONSE'},
  {path:'/box/upload/files/content',status:504,body:{},error:'BOX_HTTP_504'},
])('requires confirmation for $path returning $status with $error',async({path,status,body,error})=>{
  const {env,calls}=await fixture({overrides:{[path]:[status,body]}});
  const {service,post,key}=await app(env);
  const index=path===issuePath?0:1;
  const route='actions/'+(await service.state()).actions[index].id+'/approve';
  const first=await post(route,{},key);
  expect(first.status).toBe(502);
  expect(await first.json()).toEqual({error});
  expect((await service.state()).actions[index].status).toBe('uncertain');
  const rejected=await post(route,{},key);
  expect(rejected.status).toBe(409);
  expect(await rejected.json()).toEqual({error:'UNCERTAIN_ACTION_CONFIRMATION_REQUIRED'});
  expect(calls.filter(c=>c.path===path)).toHaveLength(1);
  verifyHeaders(calls);
});

it('allows plain retry after a definite upstream rejection',async()=>{
  const overrides:Record<string,[number,unknown]>={[issuePath]:[422,{}]};
  const {env}=await fixture({overrides});
  const {service}=await app(env);
  const id=(await service.state()).actions[0].id;
  await expect(service.approveAction(id)).rejects.toThrow('GITHUB_HTTP_422');
  expect((await service.state()).actions[0].status).toBe('failed');
  delete overrides[issuePath];
  expect((await service.approveAction(id)).status).toBe('executed');
});

it('makes exactly seven GitHub reads, filters PRs, redacts before use and caps README decoding',async()=>{
  const {github,calls}=await fixture();
  const repo=await github.fetchRepo('superfly/flyctl');
  expect(calls.map(c=>c.method)).toEqual(Array(7).fill('GET'));
  expect(repo.issues).toHaveLength(1);
  expect(repo.workflows).toEqual(['ci.yml']);
  expect(repo.hasSecrets).toBe(true);
  expect(repo.commits[0].hasSecret).toBe(true);
  expect(judgeRepo(repo).checks[5].points).toBe(6);
  expect(JSON.stringify(repo)).not.toContain(token);
  expect(repo.readme).not.toContain('OUT_OF_BOUNDS');
  expect(repo.readme.length).toBeLessThanOrEqual(65536);
  verifyHeaders(calls);
});
it('accepts missing workflows and readme',async()=>{
  const {github,calls}=await fixture({missing:true});
  expect(await github.fetchRepo('superfly/flyctl')).toMatchObject({workflows:[],readme:''});
  verifyHeaders(calls);
});
it('evaluates raw README length, basic headings and secret flags before redacting PII or truncating commits',async()=>{
  const message='Document basic setup\n\nCo-authored-by: Name <user@users.noreply.github.com>';
  const readme=('## Basic Usage\nInstall on Fly.io. Contact maintainer@example.org.\n').padEnd(401,'x');
  const commits=basePath+'/commits?per_page=10';
  const date=new Date(Date.now()+60000).toISOString();
  const overrides:Record<string,[number,unknown]>={
    [basePath+'/readme']:[200,{content:Buffer.from(readme).toString('base64')}],
    [commits]:[200,[{commit:{message,author:{date}}}]],
  };
  const {github}=await fixture({overrides});
  const repo=await github.fetchRepo('superfly/flyctl');
  expect(repo.hasSecrets).toBe(false);
  expect(repo.commits[0].hasSecret).toBe(false);
  expect(repo.commits[0].message).toContain('[REDACTED]');
  expect(JSON.stringify(repo)).not.toContain('@');
  const result=judgeRepo(repo);
  expect(result.checks[0].points).toBe(10);
  expect(result.checks[5].points).toBe(10);
  expect(result.checks[5].evidence).toContain('0d ago');
  expect(result.checks[9].points).toBe(10);
  overrides[commits]=[200,[{commit:{message:message+' '.repeat(300)+token,author:{date}}}]];
  expect(judgeRepo(await github.fetchRepo('superfly/flyctl')).checks[5].points).toBe(6);
});
it.each([[409,410],[404,404]])('handles empty repos with commits HTTP %i and issues HTTP %i',async(commits,issues)=>{
  const {github}=await fixture({overrides:{
    [basePath+'/contents']:[404,{}],
    [basePath+'/contents/.github/workflows']:[200,{type:'file'}],
    [basePath+'/commits?per_page=10']:[commits,{}],
    [basePath+'/issues?state=open&per_page=10']:[issues,{}],
    [basePath+'/releases?per_page=5']:[404,{}],
    [basePath+'/readme']:[200,{type:'symlink'}],
  }});
  expect(await github.fetchRepo('superfly/flyctl')).toMatchObject({
    files:[],workflows:[],commits:[],issues:[],releases:[],readme:'',
  });
});
it('guards malformed list and document responses without swallowing permission failures',async()=>{
  const overrides:Record<string,[number,unknown]>={[basePath]:[200,{private:false,topics:'tools'}]};
  for(const part of ['/contents','/contents/.github/workflows','/commits?per_page=10',
    '/issues?state=open&per_page=10','/releases?per_page=5','/readme']) overrides[basePath+part]=[200,{content:12}];
  const {github}=await fixture({overrides});
  expect(await github.fetchRepo('superfly/flyctl')).toMatchObject({
    files:[],workflows:[],commits:[],issues:[],releases:[],topics:[],readme:'',
  });
  overrides[basePath+'/contents']=[403,{}];
  await expect(github.fetchRepo('superfly/flyctl')).rejects.toThrow('GITHUB_HTTP_403');
});
it('stops after metadata for private repositories',async()=>{
  const {github,calls}=await fixture({private:true});
  await expect(github.fetchRepo('superfly/flyctl')).rejects.toThrow('PUBLIC_REPO_REQUIRED');
  expect(calls).toHaveLength(1);
  verifyHeaders(calls);
});
it('blocks a file masquerading as the receipt folder',async()=>{
  const {box,calls}=await fixture({badFolder:true});
  await expect(box.ensureFolder('receipts','0')).rejects.toThrow('BOX_CONFLICT_TYPE_MISMATCH');
  expect(calls).toHaveLength(1);
  verifyHeaders(calls);
});
it('blocks a folder masquerading as a conflicting file',async()=>{
  const {box,calls}=await fixture({badFile:true});
  await expect(box.uploadFile('0','a.svg',new Blob(['x']))).rejects.toThrow('BOX_CONFLICT_TYPE_MISMATCH');
  expect(calls).toHaveLength(1);
  verifyHeaders(calls);
});
it('handles array file conflicts defensively and rejects invalid destination IDs locally',async()=>{
  const {box,calls}=await fixture({arrayFile:true});
  await expect(box.uploadFile('../x','a.svg',new Blob(['x']))).rejects.toThrow('INVALID_BOX_ID');
  expect(calls).toHaveLength(0);
  expect((await box.uploadFile('7','a.svg',new Blob(['x']))).version).toBe(true);
  expect(calls[1].path).toBe('/box/upload/files/88/content');
  verifyHeaders(calls);
});
it('uploads both artifacts with ordered multipart data and only whitelisted Box POST routes',async()=>{
  const {env,calls}=await fixture();
  const {service,key,post,dir}=await app({...env,BOX_WATCH_FOLDER_ID:'23'});
  const action=(await service.state()).actions[1];
  const res=await post('actions/'+action.id+'/approve',{},key);
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({status:'executed',result:{folder:'99',
    svg:{id:'88',version:true,status:201},markdown:{id:'89',version:false,status:201}}});
  const writes=calls.filter(c=>c.method==='POST');
  expect(writes.map(c=>c.path)).toEqual(['/box/2.0/folders','/box/upload/files/content',
    '/box/upload/files/88/content','/box/upload/files/content']);
  expect(JSON.parse(writes[0].body)).toEqual({name:'SweaterClaus-Receipts',parent:{id:'23'}});
  for (const call of writes.slice(1)) {
    const {body}=call;
    expect(body.indexOf('name="attributes"')).toBeGreaterThan(-1);
    expect(body.indexOf('name="file"')).toBeGreaterThan(body.indexOf('name="attributes"'));
    const attrs=JSON.parse(body.split('name="attributes"\r\n\r\n')[1].split('\r\n')[0]);
    const name=body.match(/filename="([^"]+)"/)?.[1];
    expect(name).toBeTruthy();
    expect(attrs).toEqual(call.path==='/box/upload/files/content' ? {name,parent:{id:'99'}} : {name});
    expect(body).toContain(action.id);
  }
  expect(writes[1].body).toContain('sweater_superfly_flyctl_'+action.id+'.svg');
  expect(writes[2].body).toContain('Content-Type: image/svg+xml');
  expect(writes[3].body).toContain('receipt_superfly_flyctl_'+action.id+'.md');
  expect(writes[3].body).toContain('Content-Type: text/markdown; charset=utf-8');
  expect(await readFile(join(dir,'state.json'),'utf8')).not.toContain(token);
  verifyHeaders(calls);
});
it('keeps a partial upload across repeated failures and retries only the missing file',async()=>{
  const options={failMarkdown:true,badFolder:false};
  const {env,calls}=await fixture(options);
  const {service,key,post}=await app(env);
  const {id}=(await service.state()).actions[1];
  const route='actions/'+id+'/approve';
  expect((await post(route,{},key)).status).toBe(502);
  expect((await service.state()).actions[1]).toMatchObject({status:'uncertain',result:{svg:{id:'88'}}});
  expect((await post(route,{},key)).status).toBe(409);
  options.badFolder=true;
  options.failMarkdown=true;
  expect((await post(route,{confirmUncertainRetry:true},key)).status).toBe(502);
  await service.sync();
  expect((await service.state()).actions[1]).toMatchObject({id,status:'uncertain',result:{folder:'99',svg:{id:'88'}}});
  options.badFolder=false;
  expect((await post(route,{confirmUncertainRetry:true},key)).status).toBe(200);
  expect((await service.state()).actions[1]).toMatchObject({status:'executed',result:{
    svg:{id:'88',version:false},markdown:{id:'89'}}});
  expect(calls.filter(c=>c.body.includes('.svg"'))).toHaveLength(1);
  expect(calls.filter(c=>c.body.includes('.md"'))).toHaveLength(3);
  expect(calls.filter(c=>c.path==='/box/2.0/folders')).toHaveLength(1);
  expect(calls.filter(c=>c.path.includes('/upload/')).every(c=>c.body.includes(id))).toBe(true);
  verifyHeaders(calls);
});
it('lets public audits read GitHub but sends no gateway writes until approval',async()=>{
  const {env,calls}=await fixture();
  const {post}=await app({...env,SWEATER_PUBLIC_VIEW:'1'});
  expect((await post('audit-repo',{slug:'superfly/flyctl'})).status).toBe(200);
  expect(calls).toHaveLength(14);
  expect(calls.every(c=>c.method==='GET')).toBe(true);
  verifyHeaders(calls);
});
it('preserves canonical names, issue numbers and rejected decisions across visitor changes and sync',async()=>{
  const meta={private:false,full_name:'SuperFly/Flyctl',stargazers_count:101,open_issues_count:1};
  const {env,calls}=await fixture({overrides:{[basePath]:[200,meta]}});
  const {service,post,key}=await app({...env,SWEATER_PUBLIC_VIEW:'1'});
  const [issue,box]=(await service.state()).actions;
  await service.approveAction(issue.id);
  await service.rejectAction(box.id);
  const before=(await service.state()).actions;
  expect(before[0].result?.issue?.number).toBe(77);
  meta.full_name='SUPERFLY/FLYCTL';
  meta.stargazers_count++;
  meta.open_issues_count++;
  const updated=await post('audit-repo',{slug:'SUPERFLY/flyctl'});
  expect(await updated.json()).toMatchObject({slug:'SuperFly/Flyctl',stars:102,openCount:2});
  await service.sync();
  expect((await service.state()).actions).toEqual(before);
  expect((await post('actions/'+issue.id+'/approve',{},key)).status).toBe(409);
  expect(calls.filter(c=>c.path===issuePath)).toHaveLength(1);
});
it('keeps live state intact when an operator requests a demo reset',async()=>{
  const {env,calls}=await fixture();
  const {post,service,key}=await app(env);
  const snapshot=await service.state();
  expect((await post('reset-demo')).status).toBe(401);
  const reset=await post('reset-demo',{},key);
  expect(reset.status).toBe(409);
  expect(await reset.json()).toMatchObject({error:'RESET_DEMO_ONLY'});
  expect(await service.state()).toEqual(snapshot);
  expect(calls.every(c=>c.method==='GET')).toBe(true);
});
it('serializes duplicate approvals across servers and never sends the same issue twice',async()=>{
  let release!:()=>void,started!:()=>void;
  const issuing=new Promise<void>(done=>{started=done;});
  const {env,calls}=await fixture({delayIssue:new Promise<void>(done=>{release=done;}),onIssue:started});
  const first=await app(env);
  const second=await app({...env,SWEATER_DATA_DIR:first.dir});
  const {id}=(await first.service.state()).actions[0];
  const route='actions/'+id+'/approve';
  const write=first.post(route,{},first.key);
  try {
    await issuing;
    expect((await second.service.state()).actions[0].status).toBe('executing');
    const restarted=await app({...env,SWEATER_DATA_DIR:first.dir});
    expect((await restarted.service.state()).actions[0]).toMatchObject({id,status:'executing'});
    const duplicate=await second.post(route,{},second.key);
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toEqual({error:'ACTION_ALREADY_EXECUTING'});
  } finally {release();}
  expect(await (await write).json()).toMatchObject({status:'executed',result:{issue:{number:77}}});
  const after=await first.post(route,{},first.key);
  expect(after.status).toBe(409);
  expect(await after.json()).toEqual({error:'ACTION_ALREADY_EXECUTED'});
  const posts=calls.filter(c=>c.method==='POST');
  expect(posts).toHaveLength(1);
  expect(posts[0].path).toBe(issuePath);
  expect(JSON.parse(posts[0].body)).toMatchObject({title:expect.stringContaining('Stocking Stuffer'),
    body:expect.stringContaining('Engineering remediation checklist'),labels:['sweaterclaus']});
  expect(posts[0].body).not.toContain(token);
  verifyHeaders(calls);
});
