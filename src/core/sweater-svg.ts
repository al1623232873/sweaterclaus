import type { Audit } from './repo-judge.js';
import { stitches, flake, deer, pine, rudolph } from './knit.js';

export function escapeXml(value:unknown) {
  return String(value).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g,'')
    .replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
    .replaceAll('"','&quot;').replaceAll("'",'&apos;');
}
const repeat = (n:number, fn:(i:number)=>string) => Array.from({length:n},(_,i)=>fn(i)).join('');
const garment = 'M352 38 Q440 94 528 38 L620 69 Q665 82 686 129 L844 421 729 482 635 299 641 523 Q440 545 239 523 L245 299 151 482 36 421 194 129 Q215 82 260 69Z';
const tiers = {
  'EXTRA NICE':['#c61931','#056443','#ffe076'],
  'NICE LIST':['#06754f','#a81030','#ffd047'],
  'BORDERLINE':['#a92863','#523877','#ffba31'],
  'NAUGHTY LIST':['#592442','#202838','#ff8b43'],
};
const yarn = {a:'#ffd473',b:'#661e17',c:'#df893c',w:'#fff4cb',k:'#2c1123',r:'#ff1839',p:'#ff7159',g:'#20ac67',y:'#ffd83f'};
const face = Object.entries(yarn).map(([ink,color]) =>
  `<path fill="${escapeXml(color)}" d="${escapeXml(stitches(rudolph,ink))}"/>`).join('');
const burst = repeat(40,i => {
  const r = i % 2 ? 70:81;
  return `${r*Math.cos(i*Math.PI/20)},${r*Math.sin(i*Math.PI/20)} `;
});

export function sweaterSvg(audit:Audit & {auditedAt?:string}, actionId?:string) {
  const [body,trim,gold] = (Object.hasOwn(tiers,audit.verdict) ? tiers[audit.verdict] : tiers['NAUGHTY LIST']).map(escapeXml);
  const text = (x:number,y:number,size:number,label:string,fill = '#fff8df',width = 0) =>
    `<text x="${x}" y="${y}" font-size="${size}" fill="${escapeXml(fill)}"${width && label.length*size*.61 > width ? ` textLength="${width}" lengthAdjust="spacingAndGlyphs"` : ''}>${escapeXml(label)}</text>`;
  const use = (id:string,x:number,y:number,scale:number,color:string) =>
    `<use href="#${escapeXml(id)}" transform="translate(${x} ${y}) scale(${scale})" fill="${escapeXml(color)}"/>`;
  const stripe = (y:number) => `<g transform="translate(0 ${y})">
    <rect width="880" height="42" fill="${trim}"/><rect width="880" height="4" fill="${gold}"/>
    <rect y="38" width="880" height="4" fill="${gold}"/>
    <rect width="880" y="5" height="32" fill="url(#diamonds)"/></g>`;
  const sleeve = `<g transform="rotate(28 222 126)">
    <rect x="152" y="120" width="137" height="345" fill="${body}"/>
    <g transform="translate(151 0)"><rect y="143" width="137" height="44" fill="${trim}"/>
    <rect y="145" width="137" height="40" fill="url(#diamonds)"/>
    ${use('flake',29,208,6,'#fff7d9')}
    <rect y="307" width="137" height="92" fill="${trim}"/>
    <path d="M0 309H140M0 395H140" stroke="${gold}" stroke-width="6"/>
    ${use('deer',23,315,5,'#fff4d4')}
    <rect y="410" width="137" height="24" fill="url(#zig)"/>
    <rect y="440" width="137" height="54" fill="${trim}"/>
    <rect y="440" width="137" height="54" fill="url(#rib)"/></g></g>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="880" height="620" viewBox="0 0 880 620" role="img" aria-label="${escapeXml(audit.slug)} sweater certificate">
  <title>${escapeXml(audit.slug)} · ${escapeXml(audit.verdict)}</title>
  <metadata>${escapeXml(JSON.stringify({actionId,auditedAt:audit.auditedAt,score:audit.score,repo:audit.slug}))}</metadata>
  <defs>
    <path id="flake" d="${escapeXml(flake)}"/><path id="pine" d="${escapeXml(pine)}"/><path id="deer" d="${escapeXml(deer)}"/>
    <g id="coal"><path d="M0 5H2V3H4V2H9V4H11V10H9V12H2V10H0Z" fill="#17151d"/>
    <path d="M2 5H4V4H7V6H4V8H2Z" fill="#87869b"/></g>
    <radialGradient id="night"><stop stop-color="#196354"/><stop offset="1" stop-color="#082f30"/></radialGradient>
    <linearGradient id="shade"><stop stop-opacity=".24"/><stop offset=".19" stop-color="#fff" stop-opacity=".08"/><stop offset=".55" stop-opacity="0"/><stop offset=".85" stop-color="#fff" stop-opacity=".05"/><stop offset="1" stop-opacity=".24"/></linearGradient>
    <pattern id="wool" width="6" height="7" patternUnits="userSpaceOnUse">
      <path d="M0 0L3 6 6 0" fill="none" stroke="#30071a" stroke-width="2" opacity=".26"/>
      <path d="M1 0L3 4 5 0" fill="none" stroke="#fff3bd" stroke-width="1.4" opacity=".26"/>
    </pattern>
    <pattern id="rib" width="11" height="9" patternUnits="userSpaceOnUse"><rect width="5" height="9" opacity=".28"/><rect x="6" width="2" height="9" fill="white" opacity=".22"/></pattern>
    <pattern id="zig" width="40" height="20" patternUnits="userSpaceOnUse"><path d="M-5 4L0 0 20 16 40 0 45 4" fill="none" stroke="#fff5da" stroke-width="6"/></pattern>
    <pattern id="diamonds" width="56" height="32" y="5" patternUnits="userSpaceOnUse">
      <path d="M0 16L14 2 28 16 14 30Z" fill="#fff5da"/><path d="M8 16L14 10 20 16 14 22Z" fill="${body}"/>
      <path d="M38 6H46V26H38ZM32 12H52V20H32Z" fill="${gold}"/>
    </pattern>
    <clipPath id="shape"><path d="${garment}"/></clipPath>
  </defs>
  <rect width="880" height="620" fill="url(#night)"/>
  ${repeat(118,i => `<rect x="${(i*157+9)%877}" y="${(i*i*47+15)%553}" width="${i%4+2}" height="${i%4+2}" fill="#f8ffdf" opacity=".6"/>`)}
  ${use('flake',44,65,5,'#76b4a3')}${use('flake',110,140,2,'#ffdc63')}${use('flake',75,482,3,'#fff2cf')}${use('flake',725,482,4,'#76b4a3')}${use('flake',788,178,3,'#fff1b3')}
  <path d="${garment}" fill="#001b1e" stroke="#001b1e" stroke-width="12" transform="translate(0 10)"/>
  <path d="${garment}" stroke="#fff5ce" stroke-width="8"/>
  <g clip-path="url(#shape)">
    <rect width="880" height="560" fill="${body}"/>
    <rect y="48" width="880" height="119" fill="${trim}"/>
    ${repeat(11,i => use('pine',115+i*61,91,3.8,i%2 ? '#fff5d9':gold))}
    ${stripe(149)}
    ${stripe(402)}
    ${sleeve}<g transform="translate(880) scale(-1 1)">${sleeve}</g>
    ${repeat(2,i => `<g transform="translate(${i ? 880:0}) scale(${i ? -1:1} 1)">
    <path d="M245 299L245 520" stroke="#430824" opacity=".38" stroke-width="14"/>
    ${use('flake',270,242,5.8,'#fff7df')}${use(audit.score < 45 ? 'coal':'pine',275,324,4, gold)}
    ${use('flake',314,203,2,gold)}${use('flake',267,209,1.5,'#fff4cf')}
    ${use('flake',334,345,2,'#fff4cf')}</g>`)}
    <g transform="translate(343 194) scale(6.7)">${face}</g>
    <rect x="249" y="194" width="382" height="205" fill="url(#shade)"/>
    <rect x="230" y="491" width="420" height="46" fill="${trim}"/><rect x="230" y="491" width="420" height="46" fill="url(#rib)"/>
    <rect width="880" height="550" fill="url(#wool)"/>
    ${repeat(10,i => {
      const c=audit.checks[i];
      const led = c?.points === c?.max ? '#77ff88' : c?.points ? '#ffda38':'#ff4055';
      return `<g transform="translate(${296+i*32} 512)"><title>${escapeXml(c?.name)} · ${escapeXml(c?.points)}/${escapeXml(c?.max)}</title><circle r="10" fill="#12212a"/><circle r="7" fill="${led}"/><circle cx="-2" cy="-2" r="3" fill="white" opacity=".8"/></g>`;
    })}
  </g>
  <path d="M352 38Q440 72 528 38Q515 112 440 114Q365 112 352 38" fill="#441527" stroke="#fff2d1" stroke-width="5"/>
  <path d="M348 37Q360 107 440 107Q520 107 532 37" fill="none" stroke="${trim}" stroke-width="31"/>
  <path d="M348 37Q360 107 440 107Q520 107 532 37" fill="none" stroke="#002215" opacity=".5" stroke-width="30" stroke-dasharray="4 6"/>
  <g font-family="monospace" text-anchor="middle" font-weight="bold">
    ${text(440,478,30,audit.slug,'#fff8df',355)}
    <g transform="translate(733 113) rotate(10)">
      <polygon points="${escapeXml(burst)}" fill="${gold}" stroke="#662119" stroke-width="4"/>
      <circle r="61" fill="none" stroke="#7e360e" stroke-dasharray="5 3" stroke-width="3"/>
      ${text(0,-29,14,'★ SCORE ★','#632311')}${text(0,15,50,String(audit.score),'#632311',99)}
      ${text(0,39,15,audit.verdict,'#632311',100)}
    </g>
    ${text(440,570,21,audit.headline,'#fff5d8',819)}
    ${text(440,603,18,'✦  ZERO SECRETS ON FLY SPRITE  ✦','#ffdc69')}
  </g></svg>`;
}
