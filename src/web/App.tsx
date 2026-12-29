import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import type { Dashboard, Action, StoredAudit } from '../core/sweater-service';
import { sweaterSvg } from '../core/sweater-svg';
import { Banner, Counter, Pixel, Sprite, wool, wallpaper, band } from './art';
import { startMusic, stopMusic } from './audio';
import { fetchState, hasKey, post, useKey, verify } from './api';

const tabs = [
  ['judge','Sweater Judge','sweater'],
  ['approvals','Approval Stockings','stocking'],
  ['architecture','Sprite & Ledger','terminal'],
] as const;
type Tab = typeof tabs[number][0];
type Run = (task:()=>Promise<string>)=>void;
const available = (a:Action) => ['pending','failed','uncertain'].includes(a.status);

function Controls({level,setLevel,count}:{level:number;setLevel:(v:number)=>void;count:number}) {
  const [snow,setSnow] = useState(true);
  const [music,setMusic] = useState(false);
  useEffect(()=>stopMusic,[]);
  const label = level <= 3 ? 'Office Safe' : level <= 7 ? "Aunt Mildred’s Masterpiece" :
    level <= 10 ? 'GeoCities Tinsel Overload' : 'GOES TO 11 — NUCLEAR GRANDMA KNIT';
  return <>
    {snow && <div aria-hidden="true" className="snow">{Array.from({length:level===11?100:level*4},(_,i)=>
      <i key={i} style={{left:(i*37.41%100)+'%', animationDuration:(6+i%9)+'s',animationDelay:-(i*3.19%15)+'s'}}/>)}</div>}
    <section className="controls">
      <div className="dial">
        <label htmlFor="ugliness">Ugliness Dial <output>{level}</output></label>
        <div className="slider">
          <button aria-label="Set ugliness to 1" onClick={()=>setLevel(1)}>1</button>
          <input type="range" id="ugliness" data-testid="ugliness-dial" min={1} max={11}
            value={level} onChange={e=>setLevel(e.target.valueAsNumber)}/>
          <button title="Nuclear Grandma Knit" aria-label="Set ugliness to 11" onClick={()=>setLevel(11)}>11</button>
        </div>
        <em>{label}</em>
      </div>
      <button className="toggle" aria-pressed={snow} data-testid="toggle-snow" onClick={()=>setSnow(!snow)}>
        <strong>❄</strong> Snow {snow?'ON':'OFF'}</button>
      <button className="toggle" aria-pressed={music} data-testid="toggle-music"
        onClick={async()=>{
          if (music) { stopMusic(); setMusic(false); }
          else setMusic(await startMusic());
        }}>
        <strong>♫</strong> Music {music?'ON':'OFF'}</button>
      <Counter value={count}/>
    </section>
  </>;
}

function RepoMark() {
  return <svg viewBox="0 0 24 24" width="23" height="23" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden="true">
    <circle cx="6" cy="5" r="3"/><circle cx="6" cy="19" r="3"/><circle cx="18" cy="5" r="3"/>
    <path d="M6 8V16M18 8Q18 14 12 14T6 17"/></svg>;
}

function DashboardCards({repo}:{repo:StoredAudit}) {
  const svg = useMemo(()=>sweaterSvg(repo),[repo]);
  const nice = repo.score >= 65;
  return <div className="dashboard">
    <article className="paper certificate">
      <div className="caption"><h2><Pixel name="sweater"/> Knitted Certificate</h2>
      <a className="button gold download" data-testid="download-sweater-btn" download
        href={`/api/repos/${repo.slug}/sweater.svg?v=${encodeURIComponent(repo.auditedAt)}`}><b>↓</b> Download Sweater SVG</a></div>
      <div data-testid="sweater-svg-preview" data-version={repo.auditedAt} className="preview" dangerouslySetInnerHTML={{__html:svg}}/>
    </article>
    <article className="paper report">
      <h2><span>★</span> Santa’s Verdict <span>★</span></h2>
      <div className="summary">
        <h3 data-testid="selected-repo"><RepoMark/>{repo.slug}</h3>
        <div className="meta"><b>★</b> {repo.stars.toLocaleString('en-US')} stars · {repo.openCount} open items · {repo.license || 'No license'}</div>
        <div className={`score ${nice?'':'coal'}`}>
          <div>{repo.score}<small>/100</small></div>
          <strong>{repo.verdict}</strong>
        </div>
        <div className="meter" aria-hidden="true"><div style={{width:repo.score+'%'}}/></div>
        <div className="roast">
          <Sprite/><div><h4>Santa’s Roast</h4>
            <blockquote>“{repo.roast}”</blockquote></div>
        </div>
        <div className="totals">{repo.checks.filter(c=>c.points===c.max).length} / 10 checks passed
          <a href="#checks">View checks ↓</a></div>
      </div>
    </article>
    <article className="paper checks" id="checks">
      <h2>☑ Naughty or Nice Checks</h2>
      <table><thead><tr><th>Check</th><th>Evidence</th><th>Points</th></tr></thead>
        <tbody>{repo.checks.map(c=><tr key={c.id}>
          <th><span className={c.points === c.max?'good':'bad'}>{c.points===c.max?'✓':c.points?'◐':'✕'}</span> {c.name}</th>
          <td>{c.evidence}</td><td>{c.points}/{c.max}</td>
        </tr>)}</tbody>
      </table>
    </article>
    <article className="paper fixes">
      <h2><Pixel name="gift"/> Engineering Remediation Checklist</h2>
      <ul>{repo.checklist.map(c=><li key={c}>{c}</li>)}</ul>
      <p>Send the checklist to GitHub or archive the pair of receipts in Box from Approval Stockings.</p>
    </article>
  </div>;
}

function KeyDrawer({notify}:{notify:(message:string)=>void}) {
  const [draft,setDraft] = useState('');
  return <details className="key">
    <summary>Operator key · {hasKey()?'loaded':'unlock'}</summary>
    <p>Use the key from data/operator.key. Reloading clears it from memory.</p>
    <form onSubmit={e=>{
      e.preventDefault(); useKey(draft); setDraft('');
      notify(hasKey()?'Key loaded. The server will check it on your next action.':'Key cleared.');
    }}>
      <input type="password" aria-label="Operator key" autoComplete="off" placeholder="Operator key"
        value={draft} onChange={e=>setDraft(e.target.value)}/>
      <button className="button green">{draft?'Unlock':'Clear key'}</button>
    </form>
  </details>;
}

function Approvals({actions,run,data}:{actions:Action[];run:Run;data:Dashboard}) {
  return <div className="approval">
    <p>Only approved actions can write. Preview the destination and payload before you decide.</p>
    <div className="queue">{actions.map(a=>{
      const github = a.kind==='github_stocking_issue';
      const connected = !!(github ? data.runtime.github : data.runtime.box);
      const preview = connected && (a.source !== 'github' || !data.runtime.github ||
        data.repos.some(r=>r.slug.toLowerCase()===a.slug.toLowerCase() && r.source==='demo'));
      const blocked = preview || connected !== a.live;
      const uncertain = a.status === 'uncertain';
      const decide = (choice:'approve'|'reject')=>{
        const retry = choice === 'approve' && uncertain;
        if (retry && !confirm('The previous write may have succeeded. Have you checked the remote destination and confirmed you want to retry?')) return;
        run(async ()=>{
          await post(`actions/${a.id}/${choice}`,retry ? {confirmUncertainRetry:true} : {});
          return choice==='reject' ? 'Rejected. No further write sent.' : (a.live?'Gateway write complete.':'Demo action complete. No external write.');
        });
      };
      return <article key={a.id} className="paper">
        <h2><Pixel name={github?'stocking':'gift'}/>{github?'GitHub Stocking Stuffer Issue':'Box Receipt Upload'}</h2>
        <div className="action">
          <div className="labels"><b>{a.live?'LIVE':'DEMO'}</b><b data-testid="action-status">{a.status.toUpperCase()}</b></div>
          <h3>{a.slug}</h3>
          {blocked && available(a) && <p className="bad">{preview ?
            'Read-only preview. A demo audit cannot be written to a live destination.' :
            'Destination unavailable. Restore the original connector mode to retry.'}</p>}
          <p>{github ? `Open a checklist issue in ${a.target}` :
            `Upload SVG + Markdown to SweaterClaus-Receipts/ in folder ${a.target}`}</p>
          <details><summary>Preview payload</summary>
            {github ? <pre>{a.payload.title}{'\nLabels · '}{a.payload.labels.join(', ')}{'\n\n'}{a.payload.body}</pre> :
              <pre>{a.payload.svg}{'\n'}{a.payload.markdown}{'\n\n'}{a.payload.receipt}</pre>}
          </details>
          {a.result && <pre>{JSON.stringify(a.result,null,2)}</pre>}
          {a.error && <b className="bad">{a.error}</b>}
          {available(a) && <div className="decide">
            <button data-testid="approve" disabled={blocked} className="button green" onClick={()=>decide('approve')}>
              {uncertain?'Confirm retry':a.status==='failed'?'Retry':'Approve'}</button>
            <button className="button" onClick={()=>decide('reject')}>Reject</button>
          </div>}
        </div>
      </article>;
    })}</div>
  </div>;
}
function Architecture({data,run}:{data:Dashboard;run:Run}) {
  const {runtime,ledger}=data;
  return <>
    <article className="paper"><h2><Pixel name="terminal"/> Fly Sprites 2 Gateway</h2>
      <div className="action">
        <h3>{data.zeroSecrets?'Zero-secret scan passed':'Secret scan failed'}</h3>
        <p>Scans environment variables and four workspace configuration files. The gateway adds organization credentials outside the VM.</p>
        <p>GitHub · <code>{runtime.github || 'Demo fixtures'}</code><br/>Box · <code>{runtime.box || 'Demo uploads'}</code></p>
        <div className="decide">
          <button className="button green" onClick={()=>run(async()=>{await post('sync');return 'Discovery and default audits refreshed.';})}>Sync</button>
          {!runtime.isLive && <button className="button" onClick={()=>{
            if (!confirm('Clear demo audits and approvals? The ledger and visitor counter will remain.')) return;
            run(async()=>{await post('reset-demo');return 'Demo restored.';});
          }}>Reset demo</button>}
        </div>
      </div>
    </article>
    <article className="paper ledger">
      <h2>SHA-256 Audit Ledger</h2>
      <div className="action">
        <button className="button gold" data-testid="reverify-btn" onClick={()=>run(async()=>{
          const result=await verify();
          if (!result.ok) throw new Error('AUDIT_CHAIN_INVALID');
          return `Verified ${result.count} linked entries and the high-water mark.`;
        })}>Re-Verify</button>
        <b>{ledger.ok?`${ledger.count} entries verified`:'Integrity check failed'}</b>
        <p>Head · <code>{ledger.head}</code></p>
        {ledger.entries.map(e=><details key={e.seq}>
          <summary>№ {e.seq} · {e.event} · {e.actor}</summary>
          <p>{e.at} · {e.detail}</p><code>{e.prev} → {e.hash}</code>
        </details>)}
      </div>
    </article>
  </>;
}
const messages:Record<string,string> = {
  OPERATOR_KEY_REQUIRED:'Operator key required. Open the key drawer and enter a valid key.',
  INVALID_REPO_SLUG:'Enter a GitHub repository as owner/repo.',
  RATE_LIMITED:'Too many audits. Give the elves a minute, then retry.',
  GITHUB_HTTP_404:'Repository not found. Check the name and gateway access.',
  CONNECTOR_CHANGED:'This action belongs to a different gateway or target. Restore the original connection before retrying.',
  STALE_ACTION:'This approval expired or was replaced. Check its current status before proceeding.',
};

export function App() {
  const [data,setData] = useState<Dashboard>();
  const [tab,setTab] = useState<Tab>('judge');
  const [selected,select] = useState('');
  const [input,setInput] = useState('');
  const [level,setLevel] = useState(7);
  const [busy,setBusy] = useState(false);
  const [toast,setToast] = useState({text:'',error:false});
  const notify = (text:string,error=false)=>setToast({text,error});
  useEffect(()=>{
    let active = true;
    fetchState().then(state=>{if (active) setData(state);})
      .catch(()=>{if (active) notify('Unable to load the workshop. Reload to retry.',true);});
    return ()=>{active=false;};
  },[]);
  useEffect(()=>{
    if (toast.error || !toast.text) return;
    const id = window.setTimeout(()=>notify(''),4000);
    return ()=>window.clearTimeout(id);
  },[toast]);
  const run:Run = async task=>{
    if (busy) return;
    setBusy(true);
    try {
      const text = await task();
      setData(await fetchState());
      notify(text);
    } catch(e) {
      const code = e instanceof Error ? e.message : 'REQUEST_FAILED';
      notify(messages[code] || code.replaceAll('_',' '),true);
      await fetchState().then(setData).catch(()=>{});
    } finally {setBusy(false);}
  };
  const repo = data?.repos.find(r=>r.slug.toLowerCase()===selected.toLowerCase()) || data?.repos[0];
  const mode = level<=3?'office':level<=7?'mildred':level<=10?'tinsel':'nuclear';
  return <div className={`app ${mode}`} style={{'--wool':wool,'--knit':wallpaper,'--band':band} as CSSProperties}>
    <div className="site">
      <Banner/>
      <Controls level={level} setLevel={setLevel} count={data?.visitorCount || 0}/>
      <nav aria-label="Workshop">
        {tabs.map(([key,title,icon])=><button key={key} data-testid={'tab-'+key}
          aria-pressed={key===tab} onClick={()=>setTab(key)}>
          <Pixel name={icon}/>{title}{key==='approvals' && <b>{data?.actions.filter(available).length || 0}</b>}
        </button>)}
      </nav>
      <main>
        {!data ? 'Knitting your results…' : <>
          <div className="badges">
            <span><i/>{data.runtime.badge}</span>
            <span data-testid="zero-secret-pill">{data.zeroSecrets?'✓ ZERO SECRETS':'! SCAN FAILED'}</span>
            <span data-testid="audit-chain-pill">{data.ledger.ok?'✓ CHAIN VERIFIED':'! CHAIN INVALID'}</span>
          </div>
          {data.providerMismatch && <p className="warning provider-warning" role="alert" data-testid="provider-mismatch">
            <strong>Shared snapshot differs from this worker</strong>
            {data.snapshotSource==='demo' ? 'The saved audits are demo fixtures.' :
              data.snapshotSource==='github' ? 'The saved audits came from live GitHub.' :
              data.snapshotSource==='mixed' ? 'The saved audits include both live GitHub data and demo fixtures.' :
              'The snapshot has no audits.'} The runtime badge describes this worker. Check each repository’s source before approving.
          </p>}
          {data.warnings.map(w=><p className="warning" key={w}>{w}</p>)}
          {data.runtime.box && !data.runtime.github &&
            <p className="warning">Mixed mode · Live Box is read-only for demo audits. Connect GitHub to archive real audits.</p>}
          {data.operatorRequired && (tab!=='judge'||data.auditNeedsKey) && <KeyDrawer notify={notify}/>}
          <fieldset disabled={busy}>
            {tab==='judge' && <>
              <section className="audit paper">
                <form onSubmit={e=>{
                  e.preventDefault();
                  run(async()=>{
                    const slug=input.trim();
                    await post('audit-repo',{slug}); select(slug); setInput('');
                    return 'Sweater knitted for '+slug;
                  });
                }}>
                  <label htmlFor="repo"><RepoMark/>Audit Any Public GitHub Repo</label>
                  <input id="repo" data-testid="repo-input" placeholder="owner/repo" autoComplete="off" required
                    value={input} onChange={e=>setInput(e.target.value)} maxLength={142}/>
                  <button data-testid="audit-repo-btn" className="button red">{busy?'Knitting…':'Audit Repo →'}</button>
                </form>
                <div className="repos">{data.repos.map(r=>
                  <button className="repo" key={r.slug} aria-pressed={repo===r} onClick={()=>select(r.slug)}>
                    <i className={r.score>=65?'':'amber'}/>
                    <span>{r.slug}<small data-testid="repo-source">{r.source==='github'?'GITHUB LIVE':'DEMO FIXTURE'}</small></span>
                    <b>{r.score}</b>
                  </button>)}</div>
              </section>
              {repo && <DashboardCards repo={repo}/>}
            </>}
            {tab==='approvals' && <Approvals run={run} data={data} actions={[...data.actions].sort((a,b)=>
              Number(b.slug.toLowerCase()===repo?.slug.toLowerCase())-Number(a.slug.toLowerCase()===repo?.slug.toLowerCase()))}/>}
            {tab==='architecture' && <Architecture data={data} run={run}/>}
          </fieldset>
        </>}
      </main>
      <footer>★ SWEATERCLAUS ’97 · FLY.IO HACK-MAS 2026 ★</footer>
    </div>
    {toast.text && <button role="alert" data-testid="status-toast" className={'toast '+(toast.error?'error':'')}
      onClick={()=>notify('')}>{toast.text} &nbsp; ×</button>}
  </div>;
}
