import {Worker,isMainThread,parentPort,workerData} from 'node:worker_threads';
import {execFile} from 'node:child_process';
import {mkdtemp,readFile,rm,stat,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';

const maxInput=4*1024*1024, maxSeconds=90, outputRate=16000;
const maxConverted=outputRate*maxSeconds*2+65536;
const invalid=()=>new Error('voice_unavailable');
const header=Buffer.from('#!SILK_V3');
const has=(data,bytes)=>data.subarray(0,bytes.length).equals(bytes);

// No opaque chunks, tags, or filenames from the source travel to the model.
function wav(pcm,rate) {
  if (!Number.isInteger(rate) || rate<8000 || rate>48000 || !pcm.length ||
      pcm.length%2!==0 || pcm.length>rate*2*maxSeconds || pcm.length>maxInput) throw invalid();
  const out=Buffer.alloc(44+pcm.length);
  out.write('RIFF');
  out.writeUInt32LE(out.length-8,4);
  out.write('WAVEfmt ',8);
  out.writeUInt32LE(16,16);
  out.writeUInt16LE(1,20);
  out.writeUInt16LE(1,22);
  out.writeUInt32LE(rate,24);
  out.writeUInt32LE(rate*2,28);
  out.writeUInt16LE(2,32);
  out.writeUInt16LE(16,34);
  out.write('data',36);
  out.writeUInt32LE(pcm.length,40);
  out.set(pcm,44);
  return out;
}

function cleanWave(source) {
  if (source.length<44 || source.toString('latin1',0,4)!=='RIFF' ||
      source.toString('latin1',8,12)!=='WAVE' || source.readUInt32LE(4)!==source.length-8)
    throw invalid();
  let rate,pcm,offset=12;
  for(let count=0;offset+8<=source.length && count<64;count++){
    const id=source.toString('latin1',offset,offset+4);
    const n=source.readUInt32LE(offset+4);
    offset+=8;
    if(n>source.length-offset)throw invalid();
    if(id==='fmt '){
      if(rate!=null||n<16||source.readUInt16LE(offset)!==1||source.readUInt16LE(offset+2)!==1||
         source.readUInt16LE(offset+12)!==2||source.readUInt16LE(offset+14)!==16)throw invalid();
      rate=source.readUInt32LE(offset+4);
    }else if(id==='data'){
      if(pcm)throw invalid();
      pcm=source.subarray(offset,offset+n);
    }
    offset+=n+(n&1);
  }
  if(!pcm||offset!==source.length)throw invalid();
  return wav(pcm,rate);
}

// The bundled Tencent SILK codec expects the 0x02 marker and preloads two
// packets. Check each length before entering WASM and supply an explicit EOF.
function packets(input){
  let pos=input[0]===2?1:0;
  if(!has(input.subarray(pos),header))throw invalid();
  pos+=header.length;
  let count=0;
  while(pos<input.length){
    if(pos+2>input.length)throw invalid();
    const n=input.readInt16LE(pos);
    if(n===-1&&pos+2===input.length)break;
    if(n<1||n>1250||pos+2+n>input.length||++count>maxSeconds*50)throw invalid();
    pos+=2+n;
  }
  if(count<2)throw invalid();
  return Buffer.concat([input[0]===2?Buffer.alloc(0):Buffer.from([2]),
    input.subarray(0,pos),Buffer.from([255,255])]);
}

// A decoder stall cannot block the long poll, approval timer or /停止.
if(!isMainThread&&workerData?.agentLinkSilk instanceof Uint8Array){
  try{
    const {decode}=await import('./vendor/silk-wasm/index.mjs');
    const {data}=await decode(workerData.agentLinkSilk,outputRate);
    if(!data.length||data.length>outputRate*maxSeconds*2)throw invalid();
    parentPort.postMessage(data,[data.buffer]);
  }catch{parentPort.postMessage(null)}
}
async function decodeSilk(source,signal){
  const worker=new Worker(new URL(import.meta.url),{
    env:{},execArgv:[],workerData:{agentLinkSilk:packets(source)},
    stdout:true,stderr:true,resourceLimits:{maxOldGenerationSizeMb:48,maxYoungGenerationSizeMb:8},
  });
  let abort;
  try {
    const pcm=await new Promise((resolve,reject)=>{
      abort=()=>reject(invalid());
      worker.once('message',resolve);
      worker.once('error',abort);
      worker.once('exit',abort);
      signal.addEventListener('abort',abort,{once:true});
      if(signal.aborted)abort();
    });
    if(!pcm)throw invalid();
    return wav(pcm,outputRate);
  }finally{
    signal.removeEventListener('abort',abort);
    await worker.terminate();
  }
}

// The macOS converter accepts files. Use fixed basenames in a private
// per-request directory and remove both files on success, failure or abort.
async function convert(source,ext,signal) {
  const folder=await mkdtemp(join(tmpdir(),'agentlink-voice-'));
  const input=join(folder,'source.'+ext),output=join(folder,'mono.wav');
  const stop=new AbortController();
  let monitor;
  try{
    await writeFile(input,source,{flag:'wx',mode:0o600,signal});
    monitor=setInterval(()=>{
      stat(output).then(s=>{if(s.size>maxConverted)stop.abort()},()=>{});
    },30);
    await promisify(execFile)('/usr/bin/afconvert',
      ['-f','WAVE','-d','LEI16@16000','-c','1','--no-filler',input,output],{
        env:{PATH:'/usr/bin:/bin',TMPDIR:folder},killSignal:'SIGKILL',
        maxBuffer:32768,signal:AbortSignal.any([signal,stop.signal])
      });
    if((await stat(output)).size>maxConverted)throw invalid();
    return cleanWave(await readFile(output,{signal}));
  }finally{
    clearInterval(monitor);
    await rm(folder,{force:true,recursive:true});
  }
}

export async function voiceWav(data,voiceItem={}, {signal}={}){
  const timeout=AbortSignal.timeout(8000);
  const deadline=signal?AbortSignal.any([timeout,signal]):timeout;
  try{
    deadline.throwIfAborted();
    if(!(data instanceof Uint8Array)||!data.byteLength||data.byteLength>maxInput||
        voiceItem.playtime>maxSeconds*1000)throw invalid();
    const input=Buffer.from(data.buffer,data.byteOffset,data.byteLength);
    if(has(input,header)||input[0]===2&&has(input.subarray(1),header))
      return await decodeSilk(input,deadline);
    if(input.toString('latin1',0,4)==='RIFF')return cleanWave(input);
    // Weixin iLink v2.4.10 VoiceItem. Never guess raw PCM for unknown types.
    const kind=voiceItem.encode_type;
    if(kind===1 && (voiceItem.bits_per_sample??16)===16)return wav(input,voiceItem.sample_rate);
    if((kind==null||kind===5) && (has(input,Buffer.from('#!AMR\n'))||has(input,Buffer.from('#!AMR-WB\n'))))
      return await convert(input,'amr',deadline);
    if((kind==null||kind===7) && (has(input,Buffer.from('ID3'))||input[0]===255&&(input[1]&224)===224))
      return await convert(input,'mp3',deadline);
    throw invalid();
  }catch{
    signal?.throwIfAborted();
    throw invalid();
  }
}
