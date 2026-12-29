import { afterEach, expect, it, vi } from 'vitest';
import { fetchState, hasKey, post, useKey, verify } from '../src/web/api.js';
import { startMusic, stopMusic } from '../src/web/audio.js';
import { app } from './helpers.js';

afterEach(()=>{
  if (typeof window !== 'undefined') stopMusic();
  useKey('');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('handles HTML proxy errors, clears the key on a non-JSON 401 and rejects redirects everywhere',async()=>{
  const request=vi.fn().mockImplementation(async()=>new Response('<html>proxy error</html>',{status:503}));
  vi.stubGlobal('fetch',request);
  useKey('operator');
  await expect(fetchState()).rejects.toThrow('HTTP_503');
  await expect(verify()).rejects.toThrow('HTTP_503');
  expect(hasKey()).toBe(true);
  request.mockResolvedValueOnce(new Response('<h1>Unauthorized</h1>',{status:401}));
  await expect(post('sync')).rejects.toThrow('OPERATOR_KEY_REQUIRED');
  expect(hasKey()).toBe(false);
  request.mockResolvedValueOnce(new Response('<html>wrong origin</html>',{status:200}));
  await expect(fetchState()).rejects.toThrow('INVALID_RESPONSE');
  for(const [,options] of request.mock.calls) expect(options.redirect).toBe('error');
  expect(request.mock.calls[0][1].headers).toBeUndefined();
  expect(request.mock.calls[2][1].headers['x-sweaterclaus-key']).toBe('operator');
});

it('validates dashboard structure and nested records before rendering',async()=>{
  const {get}=await app();
  const valid=await (await get('state')).json();
  const request=vi.fn();
  vi.stubGlobal('fetch',request);
  request.mockResolvedValueOnce(Response.json(valid));
  expect(await fetchState()).toEqual(valid);
  for(const malformed of [
    {message:'gateway unavailable'}, {...valid,actions:[{}]}, {...valid,repos:[{slug:'test/repo'}]},
    {...valid,ledger:{...valid.ledger,entries:[null]}}, {...valid,runtime:{badge:'LIVE'}},
    {...valid,operatorRequired:undefined}, {...valid,visitorCount:'many'}, {...valid,warnings:[42]},
    {...valid,providerMismatch:'false'}, {...valid,snapshotSource:'unknown'},
  ]) {
    request.mockResolvedValueOnce(Response.json(malformed));
    await expect(fetchState()).rejects.toThrow('INVALID_RESPONSE');
  }
});

function audio() {
  const timers:(()=>void)[]=[];
  const starts:number[]=[];
  const resume=vi.fn().mockResolvedValue(undefined);
  const close=vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('window',{
    setTimeout:(fn:()=>void)=>timers.push(fn),
    clearTimeout:vi.fn(),
  });
  const clock={time:0};
  vi.stubGlobal('AudioContext',class {
    get currentTime(){return clock.time;}
    resume=resume;
    close=close;
    createOscillator(){
      return {frequency:{value:0},connect:(node:unknown)=>node,start:(time:number)=>starts.push(time),stop:vi.fn()};
    }
    createGain(){
      return {connect:vi.fn(),gain:{setValueAtTime:vi.fn(),exponentialRampToValueAtTime:vi.fn()}};
    }
  });
  return {timers,starts,clock,close,resume};
}

it('clamps throttled playback to the present and ignores callbacks from stopped or replaced contexts',async()=>{
  const {clock,timers,starts}=audio();
  expect(await startMusic()).toBe(true);
  const cycle=starts.length;
  expect(cycle).toBeGreaterThan(0);
  clock.time=1000;
  timers[0]();
  expect(starts).toHaveLength(2*cycle);
  expect(Math.min(...starts.slice(cycle))).toBeGreaterThanOrEqual(1000.04);
  await startMusic();
  timers[1]();
  expect(starts).toHaveLength(3*cycle);
  stopMusic();
  timers[2]();
  expect(starts).toHaveLength(3*cycle);
});

it('stays muted if audio creation or resume fails and contains close rejections',async()=>{
  const {resume,close,timers,starts}=audio();
  resume.mockRejectedValueOnce(new Error('audio suspended'));
  close.mockRejectedValueOnce(new Error('device removed'));
  expect(await startMusic()).toBe(false);
  expect(close).toHaveBeenCalledOnce();
  vi.stubGlobal('AudioContext',class { constructor(){throw new Error('unavailable');} });
  expect(await startMusic()).toBe(false);
  expect(timers).toHaveLength(0);
  expect(starts).toHaveLength(0);
});

it('cancels a pending resume when the user leaves the page',async()=>{
  const {starts}=audio();
  const pending=startMusic();
  stopMusic();
  expect(await pending).toBe(false);
  expect(starts).toHaveLength(0);
});
