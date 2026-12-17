import assert from 'node:assert/strict';
import {test} from 'node:test';
import {execFileSync} from 'node:child_process';
import {voiceWav} from './voice.mjs';
import {encode} from './vendor/silk-wasm/index.mjs';

const rate=24000;
const pcm=Buffer.alloc(2*rate);
for(let i=0;i<rate;i++)pcm.writeInt16LE(Math.round(14000*Math.sin(2*Math.PI*440*i/rate)),i*2);
const raw={encode_type:1,sample_rate:rate,bits_per_sample:16};

function checkWave(wav,hz){
  assert.ok(Buffer.isBuffer(wav));
  assert.equal(wav.toString('ascii',0,4),'RIFF');
  assert.equal(wav.readUInt32LE(4),wav.length-8);
  assert.equal(wav.toString('ascii',8,16),'WAVEfmt ');
  assert.equal(wav.readUInt16LE(20),1);
  assert.equal(wav.readUInt16LE(22),1);
  assert.equal(wav.readUInt32LE(24),hz);
  assert.equal(wav.readUInt16LE(34),16);
  assert.equal(wav.readUInt32LE(40),wav.length-44);
  let peak=0;
  for(let i=44;i<wav.length;i+=2)peak=Math.max(peak,Math.abs(wav.readInt16LE(i)));
  assert.ok(peak>100);
}

test('one second of synthetic WeChat SILK becomes playable 16 kHz mono PCM',async()=>{
  const {data}=await encode(pcm,rate);
  assert.equal(data[0],2);
  const wav=await voiceWav(data,{encode_type:6,sample_rate:rate,playtime:1000});
  checkWave(wav,16000);
  assert.equal(wav.length,32044);
  const alternate=Buffer.concat([data.subarray(1),Buffer.from([255,255])]);
  assert.deepEqual(await voiceWav(alternate),wav);
});

test('PCM and RIFF inputs preserve samples but discard metadata',async()=>{
  const wav=await voiceWav(pcm,raw);
  checkWave(wav,rate);
  assert.deepEqual(wav.subarray(44),pcm);
  const extra=Buffer.concat([wav,Buffer.from('JUNK\x04\x00\x00\x00note','binary')]);
  extra.writeUInt32LE(extra.length-8,4);
  assert.deepEqual(await voiceWav(extra),wav);
  extra.writeUInt32LE(900,extra.length-8);
  await assert.rejects(voiceWav(extra),/voice_unavailable/);
});

test('rejects unknown, truncated, oversized and unsupported voice payloads',async()=>{
  for (const [data,item] of [
    [Buffer.alloc(0),raw],[Buffer.alloc(4194305),raw],[Buffer.alloc(3),raw],
    [pcm,{...raw,bits_per_sample:32}],[pcm,{...raw,sample_rate:200000}],
    [pcm,{...raw,playtime:91000}],[pcm,{encode_type:4}],[pcm,{}],
    [Buffer.alloc(8000*2*91),{...raw,sample_rate:8000}],
    [Buffer.from('#!SILK_V3'),{}],[Buffer.from('#!SILK_V3\x03\x00a','latin1'),{}],
    [Buffer.from('#!SILK_V3\xff\x7f','latin1'),{}],
    [Buffer.from('#!SILK_V3\x01\x00a','latin1'),{}],
    [Buffer.from('#!SILK_V3'+('\x01\x00a'.repeat(4501)),'latin1'),{}],
    [Buffer.from('RIFFbad'),{}]
  ])await assert.rejects(voiceWav(data,item),/voice_unavailable/);
});

test('pre-cancelled and in-flight voice conversion honor cancellation',async()=>{
  const controller=new AbortController(),signal=controller.signal;
  const {data}=await encode(pcm,rate);
  const pending=voiceWav(data,{encode_type:6},{signal});
  controller.abort();
  await assert.rejects(pending,{name:'AbortError'});
  await assert.rejects(voiceWav(pcm,raw,{signal}),{name:'AbortError'});
});

// Optional macOS smoke test. The command sandbox blocks Core Audio's MP3
// decoder. Production needs only afconvert, lame generates our test fixture.
if(process.env.AGENTLINK_MAC_MP3_TEST==='1'){
  test('macOS Core Audio converts a synthetic MP3',async()=>{
    const mp3=execFileSync('/opt/homebrew/bin/lame',['--silent','-r','-s','24','-m','m','-','-'],{input:pcm});
    const wav=await voiceWav(mp3,{encode_type:7});
    checkWave(wav,16000);
    assert.ok(wav.length>30000&&wav.length<38000);
  });
}
