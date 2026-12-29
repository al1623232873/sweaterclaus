import { deer, flake, pine, stitches } from '../core/knit';

const yarn = `<pattern id="v" patternUnits="userSpaceOnUse" width="5" height="6">
  <path d="M0 0L2.5 5 5 0" fill="none" stroke="#12000b" stroke-width="1.4" opacity=".27"/>
  <path d="M1 0L2.5 3 4 0" fill="none" stroke="#fff4cc" opacity=".14"/></pattern>`;
function tile(w:number,h:number,content:string) {
  return `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
  <defs>${yarn}</defs>${content}<rect width="100%" height="100%" fill="url(#v)"/></svg>`)}")`;
}
export const wool = tile(10,12,'');
export const wallpaper = tile(200,300,`
  <rect width="200" height="300" fill="#004a32"/>
  <rect y="75" width="200" height="135" fill="#b50f24"/>
  <rect y="235" width="200" height="40" fill="#007a2f"/>
  <path stroke="#fff8e7" stroke-width="4" d="M0 75H200M0 210H200M0 235H200M0 275H200"/>
  <path d="${deer}" transform="translate(9 118) scale(4)" fill="#fff8e7"/>
  <path d="${deer}" transform="translate(191 118) scale(-4 4)" fill="#fff8e7"/>
  <path d="${pine}" transform="translate(78 9) scale(4)" fill="#fff8e7"/>
  ${[0,1].map(i=>`<path d="${flake}" transform="translate(${9+130*i} 14) scale(4)" fill="#fff8e7"/>`).join('')}
  ${[0,1,2,3].map(i=>`<g transform="translate(${50*i})">
  <path d="M0 104L25 85 50 104 M0 182L25 201 50 182" stroke="#fff8e7" fill="none" stroke-width="6"/>
  <path d="M0 255L25 234 50 255 25 276Z" fill="#fff8e7"/>
  <path d="M13 255L25 244 37 255 25 266Z" fill="#b50f24"/>
  <path d="M25 99v12M19 105h12M25 176v12M19 182h12M0 221h50M0 288h50" stroke="#ffd700" stroke-width="5" stroke-dasharray="12 8"/></g>`).join('')}`);
export const band = tile(48,18,`<path d="M0 9L12 0 24 9 12 18Z M32 2H38V16H32Z M28 6H43V12H28Z" fill="#fff8e7"/><path d="M7 9L12 5 17 9 12 13Z" fill="#b50f24"/>`);

const letters:Record<string,string> = {
  S:'.#####./##...##/##...../.#####./.....##/##...##/.#####.',
  w:'........./........./##.....##/##..#..##/##.###.##/#########/.###.###.',
  e:'....../....../.####./##..##/######/##..../.#####',
  a:'....../....../.####./....##/.#####/##..##/.#####',
  t:'.##../.##../#####/.##../.##../.##.#/..###',
  r:'....../....../##.##./###.##/##..../##..../##....',
  C:'.#####./##...##/##...../##...../##...../##...##/.#####.',
  l:'###./.##./.##./.##./.##./.##./.###',
  u:'....../....../##..##/##..##/##..##/##..##/.#####',
  s:'....../....../.#####/##..../.####./....##/#####.',
};
function wordmark() {
  let x = 0;
  return Array.from('SweaterClaus').map((l,i) => {
    const glyph = letters[l];
    const logo = <path key={i} transform={`translate(${x})`} d={stitches(glyph.replaceAll('/','\n'))}
      fill={i < 7 ? 'url(#cream)' : 'url(#yellow)'}/>;
    x += glyph.indexOf('/')+1;
    return logo;
  });
}

const santa = `
...............kkkkkkkk............
............kkkrrrrrrrrkk..........
..........kkrrrrrrrrrrrrrkk........
.........krrrrrrrrrrrrrrrPrk.......
........krrrPPrrrrrrrrrrrrPrk......
.......krrPrddddrrrrrrrrrrrPrk.....
......krrPddrrrrrrrrrrrrrrrrrk.....
......krddrrrrrrrrrrrrrrrrrrrrk....
.....krddrkkkwwwwwwwwwwwwwwwkkk....
.....kddkkwwwwwwwwwwwwwwwwwwwwwk...
....kkdkwwwwwwwwwwwwwwwwwwwwwwwwk..
...kwwkkwbbbbbbbbbbbbbbbbbbbbbbwk..
..kwwwwkkbbbwwwwbbbbbbbwwwwbbbbk...
..kwwwwkwwfpwwwwwpppppwwwwwpfwwk...
..kbwwbkwffpppppppppppppppppffwk...
...kbbkkwwpppkkpppppppppkkpppwwk...
....kk.kwwpppkkpppfffpppkkpppwwk...
......kwwpfffppppfPPPfppppfffpwwk..
......kwwPrrPfppfPwwwPfppfPrrPwwk..
......kwwpfffwwwfPPPPPfwwwfffpwwk..
.....kwwwwwwwwwwwfffffwwwwwwwwwwwk.
.....kwwwwwwwwwwwwwwwwwwwwwwwwwwwk.
.....kwwwwwwwwwwkkkkkkkwwwwwwwwwwk.
.....kbwwwwwwwwkdrPPPrdkwwwwwwwwbk.
......kbbwwwbbwwkrrrrrkwwbbwwwbbk..
.....krkbbbbbwwwwkkkkkwwwwbbbbbkdk.
....krrrkbbwwwwwwwwwwwwwwwwwbbkrrrk
...krrrdrkbwwwwwwwwwwwwwwwwwbkrdrrr
..krrrddrrkbbwwwwwwwwwwwwwbbkrrddrr
..krrrrdrrrkkbbwwwwwwwwwbbkkrrrdrrr
.krrrrrdrrrrrkkbbbwwwbbbkkrrrrrdrrr
.kddddddrrrrrrrkkkkkkkkkrrrrrrrdddd`;
const tree = `
...............y...............
..............yyy..............
...........yyyyyyyyy...........
.............yyyyy.............
............yy.g.yy............
..............ggg..............
.............ggllg.............
............gglllgg............
...........gggggyygg...........
..........ggPrggyyygg..........
.........gggrrggglgggg.........
........gggggglllgggggg........
.......wwwwggggggggwwwww.......
..........gggggyygggg..........
.........gggyyygggPrgg.........
........gyyyggggggrrggg........
.......gggggbwgggggggggg.......
......ggggggbbgggggggyygg......
.....gggPrggggggggyyyggggg.....
....wwwgrrgggggyyygggggwwww....
.......gggggyyyggggggggg.......
......gggyyygggggggPrgggg......
.....gyyyggggglggggrrggggg.....
....ggggggggglggggggggggggg....
...gggyygggPrggggggbbggggggg...
..ggggyygggrrggggggbwggggyygg..
.wwwwgggggggggggggggggggggwwww.
.....wwwwwggwwwwwwggwwwwww.....
......y.y....kaak......y.y.....
...rrrryrrr..kaak...yyyryyyy...
...yyyyyyyy..kaak...rrrrrrrr...
...rrrryrrr..kaak...yyyryyyy...`;
const colors:Record<string,string> = { k:'#321926',w:'#fffbea',b:'#acd6e2',d:'#910e21',r:'#f42634',
  f:'#da6742',p:'#ffc587',P:'#ff8270',y:'#ffdb1a',l:'#21ce61',g:'#006c3a',a:'#88412b' };
export function Sprite({kind='santa'}:{kind?:'santa'|'tree'}) {
  const grid = kind === 'santa' ? santa : tree;
  return <svg aria-hidden="true" viewBox="0 0 35 32" className={kind} shapeRendering="crispEdges">
    {Object.entries(colors).map(([ink,fill])=><path key={ink} d={stitches(grid,ink)} fill={fill}/>)}
  </svg>;
}
export function Banner() {
  return <header>
    <div className="lights" aria-hidden="true">{Array.from({length:40},(_,i)=>
      <i key={i} style={{color:['#ff353a','#ffe446','#34fc81','#6bdfff','#ff8ee3'][i%5]}}/>)}</div>
    <div className="mast">
      <Sprite/><div className="wordmark">
        <h1 aria-label="SweaterClaus"><svg viewBox="-1 -1 89 10" aria-hidden="true">
          <defs>{['cream','yellow'].map((id,i)=><linearGradient key={id} id={id} x2="0" y2="1">
            <stop stopColor={i?'#fff465':'#fff'}/><stop offset="1" stopColor={i?'#ffbf18':'#fff0ca'}/>
          </linearGradient>)}</defs>
          <g stroke="#470e1a" strokeWidth="0.6" paintOrder="stroke">
            <g transform="translate(.35 .85)">{wordmark()}</g>{wordmark()}
          </g></svg></h1>
        <div className="subtitle">★ <span>THE NAUGHTY OR NICE GITHUB REPO JUDGE</span> ★</div>
      </div><Sprite kind="tree"/>
      {[5,18,22,79,83,96].map((x,i)=><span key={x} className="sparkle" aria-hidden="true"
        style={{left:x+'%', top:[31,69,15,47,18,62][i]+'%'}}>{i%2?'✦':'✧'}</span>)}
    </div>
    <div className="marquee" data-testid="retro-marquee">
      <div>{[0,1].map(i=><span key={i} aria-hidden={!!i}>★ WELCOME TO THE NORTH POLE ★
        <b> ❄ NOW JUDGING PUBLIC GITHUB REPOS ❄ </b> POWERED BY FLY SPRITES 2
        <b> ♥ HAND-KNITTED WITH ZERO SECRETS ♥ </b> BEST VIEWED IN NETSCAPE NAVIGATOR 4.0 &nbsp; </span>)}</div>
    </div>
  </header>;
}

const icons = {
  sweater:`...rr....rr...
..rrrwwwwrrr..
.rrrrrrrrrrrr.
rrrwwwwwwwwrrr
rrrggryyrggrrr
rr.rrryyrrr.rr
ww.rwwrrwwr.ww
gg.rrrrrrrr.gg
...gggggggg...`,
  stocking:`...wwwwwww.
...wwwwwww.
....rrrrr..
....rryrr..
....ryyyr..
....rryrr..
...rrrrww..
..rrrrrww..
.wwrrrrr...
.wwrrrr....
..www......`,
  terminal:`wwwwwwwwwwww
wkkkkkkkkkkw
wkgkkkkkkkkw
wkkgkkkkkkkw
wkkkgkkkkkkw
wkkgkkkkkkkw
wkgkkggggkkw
wkkkkkkkkkkw
wwwwwwwwwwww`,
  gift:`...yy..yy...
..y..yy..y..
...yyyyyy...
rrrrryyrrrrr
yyyyyyyyyyyy
rrrrryyrrrrr
.rrrgyygrrr.
.rrrgyygrrr.
.rrrgyygrrr.`,
};
export function Pixel({name}:{name:keyof typeof icons}) {
  return <svg aria-hidden="true" className="pixel" viewBox="0 0 14 11" shapeRendering="crispEdges">
    {Object.entries(colors).map(([ink,fill])=><path key={ink} d={stitches(icons[name],ink)} fill={fill}/>)}
  </svg>;
}
const segments = ['abcdef','bc','abged','abgcd','fgbc','afgcd','afgecd','abc','abcdefg','abfgcd'];
const bars = ['M2 1h6','M9 2v6','M9 10v6','M2 17h6','M1 10v6','M1 2v6','M2 9h6'];
export function Counter({value}:{value:number}) {
  return <div className="counter" data-testid="visitor-counter" aria-label={`Visitors ${value}`}>
    <span>VISITORS</span><div>{String(value).padStart(8,'0').split('').map((d,i)=>
      <svg viewBox="0 0 10 18" key={i} aria-hidden="true">
        {bars.map((bar,j)=><path key={bar} d={bar} strokeWidth="1.9" stroke={segments[+d].includes('abcdefg'[j])?'#69ff77':'#163e25'}/>)}
      </svg>)}</div></div>;
}
