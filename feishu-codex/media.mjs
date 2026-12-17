import {createCipheriv,createDecipheriv,createHash,randomBytes} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';

// Tencent/openclaw-weixin v2.4.10, docs/protocol_zh_CN.md and src/cdn.
// The bot API gets metadata. The CDN only receives the encrypted payload.
const origin='https://novac2c.cdn.weixin.qq.com';
const limit=30*1024*1024;
const padded=n=>n+16-n%16;
const md5=data=>createHash('md5').update(data).digest('hex');
const opaque=s=>typeof s==='string'&&/^[\x21-\x7e]{1,16384}$/.test(s);
const hex=s=>typeof s==='string'&&/^[\da-fA-F]{32}$/.test(s);
const tooLarge=Symbol('tooLarge');
function check(ok){if(!ok)throw Error('wechat_media_error')}
function within(size,max){if(size>max)throw tooLarge}
function fail(e){
  // fetch errors can contain the signed URL. Never return them or the provider response.
  if(e===tooLarge)throw Error('wechat_media_too_large');
  if(e?.message==='wechat_expired')throw Error('wechat_expired');
  throw Error('wechat_media_error');
}
function deadline(signal){
  const timer=AbortSignal.timeout(60000);
  const combined=signal?AbortSignal.any([signal,timer]):timer;
  combined.throwIfAborted();
  return combined;
}

function cdnUrl(action,full,param,filekey){
  if(full!=null && full!==''){
    check(opaque(full)&&!full.includes('\\'));
    const url=new URL(full);
    check(url.protocol==='https:'&&url.origin===origin&&!url.username&&!url.password&&!url.hash);
    return url.href;
  }
  check(opaque(param));
  return origin+'/c2c/'+action+'?encrypted_query_param='+encodeURIComponent(param)+
    (filekey?'&filekey='+filekey:'');
}

function mediaKey(image,part){
  if(image&&part.aeskey){
    check(hex(part.aeskey));
    return Buffer.from(part.aeskey,'hex');
  }
  const key=part.media.aes_key;
  if(image&&(key==null||key===''))return null; // Unencrypted inbound image.
  check(typeof key==='string'&&/^[A-Za-z0-9+/]{22,43}={0,2}$/.test(key));
  const bytes=Buffer.from(key,'base64');
  const encoded=bytes.toString('base64');
  check(encoded===key||encoded.replace(/=+$/,'')===key);
  if(bytes.length===16)return bytes;
  const text=bytes.toString('latin1');
  check(hex(text));
  return Buffer.from(text,'hex');
}

function size(value){
  if(typeof value==='string'&&/^\d{1,16}$/.test(value))value=Number(value);
  check(Number.isSafeInteger(value)&&value>0);
  return value;
}

// Enforce the limit while reading the stream, including chunked responses.
async function readBody(response,cap,signal){
  const length=response.headers.get('content-length');
  const stated=length==null?null:size(length);
  const encoding=response.headers.get('content-encoding');
  check(response.body&&(!encoding||encoding==='identity'));
  if(stated!=null)within(stated,cap);
  let buf=Buffer.alloc(stated??Math.min(cap,65536)), used=0;
  for await(const chunk of response.body){
    signal.throwIfAborted();
    check(chunk instanceof Uint8Array);
    const next=used+chunk.length;
    within(next,cap);
    check(stated==null||next<=stated);
    if(next>buf.length){
      const grown=Buffer.alloc(Math.min(cap,Math.max(next,buf.length*2)));
      buf.copy(grown,0,0,used);
      buf=grown;
    }
    buf.set(chunk,used);
    used=next;
  }
  signal.throwIfAborted();
  check(used>0&&(stated==null||stated===used));
  return buf.subarray(0,used);
}

export async function downloadItem(item,{fetchImpl=globalThis.fetch,signal,maxBytes=limit}={}){
  try{
    signal=deadline(signal);
    const cap=Math.min(size(maxBytes),limit);
    const image=item?.type===2, file=item?.type===4;
    const part=image?item.image_item:file?item.file_item:item?.type===3?item.voice_item:null;
    check(part?.media&&item.is_completed!==false);
    const media=part.media;
    const url=cdnUrl('download',media.full_url,media.encrypt_query_param);
    const key=mediaKey(image,part);
    const length=file&&part.len!=null?size(part.len):null;
    if(length!=null)within(length,cap);
    const digest=file&&part.md5!==''?part.md5:null;
    if(digest!=null)check(hex(digest));
    const maxWire=key?padded(length??cap):cap;
    const response=await fetchImpl(url,{method:'GET',redirect:'error',credentials:'omit',
      headers:{'Accept-Encoding':'identity'},signal});
    let bytes;
    try{
      signal.throwIfAborted();
      check(!response.redirected&&response.status===200);
      bytes=await readBody(response,maxWire,signal);
    }finally{if(!response.bodyUsed)response.body?.cancel().catch(()=>{})}
    if(key){
      check(bytes.length%16===0);
      const decipher=createDecipheriv('aes-128-ecb',key,null);
      bytes=Buffer.concat([decipher.update(bytes),decipher.final()]);
    }
    within(bytes.length,cap);
    check(bytes.length>0&&(length==null||bytes.length===length));
    if(digest!=null)check(md5(bytes)===digest.toLowerCase());
    return bytes;
  }catch(e){fail(e)}
}

async function postCiphertext(url,data,fetchImpl,signal){
  // Only retry transfer to the same file key. Sending the actual message is
  // a separate operation and must not be replayed if its receipt is lost.
  for(let attempt=0;attempt<3;attempt++){
    if(attempt)await sleep(150*attempt,undefined,{signal});
    signal.throwIfAborted();
    let response;
    try{
      response=await fetchImpl(url,{method:'POST',redirect:'error',credentials:'omit',
        headers:{'Content-Type':'application/octet-stream'},body:data,signal});
    }catch{continue}
    response.body?.cancel().catch(()=>{});
    signal.throwIfAborted();
    check(!response.redirected&&(response.status===200||response.status>=500));
    if(response.status===200){
      const param=response.headers.get('x-encrypted-param');
      if(opaque(param))return param;
    }
  }
  throw Error('wechat_media_error');
}

export async function uploadItem({data,name,image,owner,request,fetchImpl=globalThis.fetch,signal}){
  try{
    signal=deadline(signal);
    check(Buffer.isBuffer(data)&&data.length>0&&typeof image==='boolean');
    within(data.length,limit);
    check(typeof owner==='string'&&/^[\w.-]{1,128}@im\.wechat$/.test(owner));
    check(typeof name==='string'&&name.trim()&&!name.startsWith('.')&&Buffer.byteLength(name)<=255&&
      !/[\/\\\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(name));
    const key=randomBytes(16),filekey=randomBytes(16).toString('hex');
    const cipher=createCipheriv('aes-128-ecb',key,null);
    const encrypted=Buffer.concat([cipher.update(data),cipher.final()]);
    const rawsize=data.length,aeskey=key.toString('hex');
    const result=await request('getuploadurl',{
      filekey,media_type:image?1:3,to_user_id:owner,rawsize,rawfilemd5:md5(data),
      filesize:encrypted.length,no_need_thumb:true,aeskey,
    },15000);
    signal.throwIfAborted();
    check(result&&(result.ret===undefined||result.ret===0)&&(result.errcode===undefined||result.errcode===0));
    const url=cdnUrl('upload',result.upload_full_url,result.upload_param,filekey);
    const param=await postCiphertext(url,encrypted,fetchImpl,signal);
    const media={encrypt_query_param:param,aes_key:Buffer.from(aeskey).toString('base64'),encrypt_type:1};
    return image?{type:2,image_item:{media,mid_size:encrypted.length}}:
      {type:4,file_item:{media,file_name:name,len:String(rawsize)}};
  }catch(e){fail(e)}
}
