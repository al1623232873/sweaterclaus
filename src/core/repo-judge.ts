import type { RepoSnapshot } from '../connectors/github-connector.js';
import { containsSecret, redact } from './redaction.js';

export interface Check { id:string; name:string; points:number; max:number; evidence:string; fix:string }
export function verdictFor(score:number):'EXTRA NICE'|'NICE LIST'|'BORDERLINE'|'NAUGHTY LIST' {
  return score >= 85 ? 'EXTRA NICE' : score >= 65 ? 'NICE LIST' : score >= 45 ? 'BORDERLINE' : 'NAUGHTY LIST';
}

export function readmeSignals(text:string) {
  const doc = text.trim();
  return {length:doc.length, guide:/^#{1,6}[ \t]+.*(?:install|usage|quick\s*start|getting started)/im.test(doc)};
}

export function judgeRepo(repo: RepoSnapshot, now = Date.now()) {
  const checks: Check[] = [];
  const add = (id:string, name:string, points:number, max:number, evidence:string, fix:string) =>
    checks.push({id,name,points,max,evidence:redact(evidence),fix});
  const has = (pattern:RegExp) => repo.files.some(name => pattern.test(name));
  const days = (date:string) => Math.floor((now - Date.parse(date)) / 86400000);
  const doc = repo.readme;
  const {length,guide} = repo.readmeSignals ?? readmeSignals(doc);
  add('readme_craft','README craft', (length ? 3:0) + (length >= 400 ? 3:0) + (guide ? 4:0),10,
    `${length} characters · ${guide ? 'setup guide found':'no setup heading'}`,
    'Write a README of at least 400 characters with a Quickstart section and a working example.');
  const license = has(/^(licen[cs]e|copying)(\..+)?$/i) && repo.license !== 'NOASSERTION';
  add('license_clarity','License clarity',license ? 10:0,10,
    license ? repo.license || 'LICENSE file present' : 'No clear root license',
    'Choose an open-source license and add its full text in a root LICENSE file.');
  const ci = repo.workflows.some(w => /\.ya?ml$/i.test(w))
    || has(/^(\.github\/workflows|\.circleci|\.gitlab-ci\.yml|\.travis\.yml|jenkinsfile|azure-pipelines\.yml)$/i);
  add('ci_automation','CI automation',ci ? 12:0,12,ci ? 'CI configuration found':'No CI configuration',
    'Add a .github/workflows/ci.yml job to build and run tests on pull requests.');
  const tests = has(/^(tests?|__tests__)\/?$|[._-](?:spec|test)\.\w+$|^test[_\.].+/i);
  add('test_discipline','Test discipline',tests ? 12:0,12,tests ? 'Test suite found':'No root test suite',
    'Create a tests/ directory and cover the happy path and one failure case.');
  const risky = has(/^(?:\.env(?:\.(?!example$|sample$|template$).+)?|id_(rsa|ed25519)|credentials\.json)$|\.(pem|key|p12|pfx)$/i);
  const ignore = has(/^\.gitignore$/i), security = has(/^security\.md$/i);
  add('security_posture','Security posture',risky ? 0 : 4 + 4*Number(ignore) + 4*Number(security),12,
    risky ? 'Potential key material at root' : ['Clean root',ignore && '.gitignore', security && 'SECURITY.md'].filter(Boolean).join(' · '),
    [risky && 'Investigate sensitive files and rotate any exposed credentials.', !ignore && 'Ignore local settings in .gitignore.',
      !security && 'Add SECURITY.md with a private reporting channel.'].filter(Boolean).join(' '));
  const age = Math.max(0,days(repo.commits[0]?.date));
  const fresh = age >= 0 && age < 90;
  const commitSecret = repo.commits.some(c => c.hasSecret || containsSecret(c.message));
  const clean = !commitSecret && repo.commits.length && repo.commits.every(c =>
    c.message.trim().length >= 8 && !/^(wip\b|fixup!|oops\b)/i.test(c.message));
  add('commit_freshness','Commit freshness',(fresh ? 6:0) + (clean ? 4:0),10,
    Number.isFinite(age) ? `Last commit ${age}d ago · ${clean ? 'clear':'review'} messages` : 'No recent history',
    commitSecret ? 'Review the flagged commit history and rotate any exposed credentials immediately.' :
      'Review stale branches and use descriptive commit subjects for the next change.');
  add('release_cadence','Release cadence',repo.releases.length ? 8:0,8,
    `${repo.releases.length} recent release(s) found`,'Publish a tagged release with change notes and upgrade instructions.');
  const neglected = repo.issues.filter(i => days(i.updated) >= 90).length;
  const load = repo.openCount;
  add('issue_hygiene','Issue hygiene',neglected >= 3 || load > 100 ? 0 : load > 20 || neglected ? 4:8,8,
    `${load} open items · ${neglected} stale in sample`,
    'Triage open issues, assign owners and close resolved reports. Review the queue weekly.');
  const contributor = has(/^(\.env\.example|contributing\.md)$/i);
  add('contributor_docs','Contributor docs',(repo.description ? 2:0) + (repo.topics.length ? 2:0) + (contributor ? 4:0),8,
    `${repo.topics.length} topics · ${contributor ? 'onboarding file found':'no onboarding file'}`,
    'Fill in the project description and topics, then add CONTRIBUTING.md or .env.example.');
  const cloud = has(/^(fly\.toml|Dockerfile|\.devcontainer|compose\.ya?ml|\.env\.example)$/i) || /\b(sprites?|fly\.io|cloud.native)\b/i.test(doc);
  const secret = commitSecret || risky || repo.hasSecrets || containsSecret(doc) || repo.files.some(containsSecret);
  add('zero_secret_spirit','Zero-secret spirit',secret ? 0 : cloud ? 10:6,10,
    commitSecret ? 'Potential secret in commit history' : secret ? 'Potential secret detected' :
      cloud ? 'Clean sample · cloud setup found' : 'Clean sample · no cloud setup',
    secret ? 'Remove exposed material and rotate affected keys. Use gateway credentials.' :
    'Document the Sprite environment or add a Dockerfile with runtime configuration.');

  const score = checks.reduce((s,c) => s+c.points,0);
  const verdict = verdictFor(score);
  const headline = !license ? 'No LICENSE? Even my elves have a union.' :
    !repo.releases.length ? 'All wrapped up and no release tag. Who gets this present?' :
    !tests ? 'No tests? Even Rudolph checks his nose before takeoff.' :
    load > 20 ? `${load} open items? My naughty list is shorter.` :
    !security ? 'No SECURITY.md? The chimney is wide open.' :
    'The elves want your build pipeline for Christmas.';
  const stars = repo.stars.toLocaleString('en-US');
  const roast = `${stars} stars${fresh ? ' and a commit ' + age + ' days ago' : ''}. ${headline} ${!tests
    ? 'Testing in production is how we lost the first sleigh.'
    : !security ? 'Leave me a SECURITY.md next to the cookies.' : 'Save some holiday magic for the rest of us!'}`;
  const checklist = checks.filter(c => c.points < c.max).map(c => c.fix);
  if (!checklist.length) checklist.push('Keep CI green and schedule a dependency review before the next release.');
  return {slug:repo.slug, stars:repo.stars, description:redact(repo.description), license:redact(repo.license),
    openCount:load, score, verdict, checks, roast, headline, checklist};
}
export type Audit = ReturnType<typeof judgeRepo>;
