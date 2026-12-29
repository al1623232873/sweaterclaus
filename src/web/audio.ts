// J. Pierpont, The One Horse Open Sleigh (Oliver Ditson, 1857).
// Public-domain refrain, transposed for a square-wave lead and triangle bass.
const phrase = 'E1 E1 E2 E1 E1 E2 E1 G1 C1.5 D0.5 E4 F1 F1 F1.5 F0.5 F1 E1 E1 E0.5 E0.5 ';
const notes = (phrase+'E1 D1 D1 E1 D2 G2 '+phrase+'G1 G1 F1 D1 C4').split(' ');
const hz:Record<string,number> = {C:523.25,D:587.33,E:659.25,F:698.46,G:783.99};
let context:AudioContext|undefined;
let timer:number|undefined;
export function stopMusic() {
  window.clearTimeout(timer);
  const old = context;
  context = undefined;
  if (old) void closeContext(old);
}
async function closeContext(ctx:AudioContext) {
  try { await ctx.close(); } catch { /* Audio device already lost. */ }
}
export async function startMusic():Promise<boolean> {
  stopMusic();
  let ctx:AudioContext;
  try { ctx = context = new AudioContext(); } catch { return false; }
  try { await ctx.resume(); }
  catch {
    if (context === ctx) stopMusic();
    return false;
  }
  if (context !== ctx) return false;
  const beat = .205;
  function tone(note:string,time:number,duration:number,bass = false) {
    const osc = ctx.createOscillator(), gain = ctx.createGain();
    osc.type = bass ? 'triangle':'square';
    osc.frequency.value = hz[note] / (bass ? 4:1);
    gain.gain.setValueAtTime(.001,time);
    gain.gain.exponentialRampToValueAtTime(bass ? .083:.033,time+.009);
    gain.gain.exponentialRampToValueAtTime(.001,time+duration*.93);
    osc.connect(gain).connect(ctx.destination);
    osc.start(time); osc.stop(time+duration);
  }
  let next = ctx.currentTime+.04;
  function play() {
    if (context !== ctx) return;
    if (next < ctx.currentTime+.04) next = ctx.currentTime+.04;
    const start = next;
    for (const [i,root] of Array.from('CCCCCCCGFFFFCGGGCCCCCCCGFFFFGGCC').entries())
      tone(root,start+i*beat*2,beat*1.8,true);
    for (const n of notes) {
      const duration = Number(n.slice(1))*beat;
      tone(n[0],next,duration);
      next += duration;
    }
    timer = window.setTimeout(play,Math.max(0,(next-ctx.currentTime-.2)*1000));
  }
  play();
  return true;
}
