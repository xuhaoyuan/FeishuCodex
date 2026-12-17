import assert from 'node:assert/strict';
import {createHash,createCipheriv,createDecipheriv} from 'node:crypto';
import {test} from 'node:test';
import {downloadItem,uploadItem} from './media.mjs';

const origin='https://novac2c.cdn.weixin.qq.com';
const endpoint=origin+'/c2c/';
const md5=data=>createHash('md5').update(data).digest('hex');
const owner='person@im.wechat',name='测试 2.log',data=Buffer.from('1234567890abcdef');
const opts={owner,name,data,image:false};
const key=Buffer.from('d07cad44557c260b2c9cc5f656dfdc20','hex'),hex=key.toString('hex');
const encrypt=bytes=>{
  const cipher=createCipheriv('aes-128-ecb',key,null);
  return Buffer.concat([cipher.update(bytes),cipher.final()]);
};
const payload=encrypt(data);
const query='example/+?&=';
const media={encrypt_query_param:query,aes_key:key.toString('base64')};
const image={type:2,image_item:{media}};
const file={type:4,file_item:{media,len:String(data.length),md5:md5(data)}};
const voice={type:3,voice_item:{media,encode_type:6}};
const get=bytes=>async()=>new Response(bytes);
const ack=()=>new Response(null,{headers:{'x-encrypted-param':query}});
const signed=async()=>({upload_param:query});
const failure={message:'wechat_media_error'};
const large={message:'wechat_media_too_large'};

test('iLink download supports both base64 key encodings and the image hex override',async()=>{
  let call;
  const fetchImpl=async(url,options)=>{
    call={url,options};
    return new Response(payload,{headers:{'Content-Length':String(payload.length)}});
  };
  for(const item of [image,voice,file,
    {type:2,image_item:{media:{...media,aes_key:'invalid'},aeskey:hex}},
    {type:4,file_item:{...file.file_item,media:{...media,aes_key:Buffer.from(hex).toString('base64')},
      md5:md5(data).toUpperCase()}}]){
    assert.deepEqual(await downloadItem(item,{fetchImpl,maxBytes:data.length}),data);
    assert.equal(call.url,endpoint+'download?encrypted_query_param='+encodeURIComponent(query));
    assert.equal(call.options.method,'GET');
    assert.equal(call.options.redirect,'error');
    assert.equal(call.options.credentials,'omit');
    assert.ok(call.options.signal instanceof AbortSignal);
    assert.deepEqual(call.options.headers,{'Accept-Encoding':'identity'});
  }
});

test('image can be unencrypted, media.full_url takes priority, no credentials sent',async()=>{
  const url=endpoint+'download?encrypted_query_param=a%2Fb&taskid=demo';
  const item={type:2,image_item:{media:{encrypt_query_param:query,full_url:url}}};
  const plain=Buffer.alloc(100000,41);
  let seen;
  const received=await downloadItem(item,{maxBytes:plain.length,fetchImpl:async u=>{
    seen=u;
    return new Response(new ReadableStream({start(c){
      c.enqueue(plain.subarray(0,58000));c.enqueue(plain.subarray(58000));c.close();
    }}));
  }});
  assert.equal(seen,url);
  assert.deepEqual(plain,received);
});

for(const asImage of [false,true]){
  test('iLink '+(asImage?'image':'file')+' upload sends ciphertext only and yields one valid downstream item',async()=>{
    const full=endpoint+'upload?opaque=1';
    const bytes=asImage?Buffer.from('image bytes'):data;
    let api,cdn;
    const item=await uploadItem({...opts,data:bytes,image:asImage,
      request:async(...params)=>{
        api=params;
        return {upload_param:query,...(asImage?{upload_full_url:full}:{})};
      },
      fetchImpl:async(url,options)=>{cdn={url,options};return ack()}});
    const [method,p,timeout]=api;
    assert.equal(method,'getuploadurl');
    assert.ok(Number.isSafeInteger(timeout)&&timeout>0);
    assert.match(p.filekey,/^[a-f0-9]{32}$/);
    assert.match(p.aeskey,/^[a-f0-9]{32}$/);
    assert.notEqual(p.filekey,p.aeskey);
    assert.deepEqual(p,{filekey:p.filekey,media_type:asImage?1:3,to_user_id:owner,
      rawsize:bytes.length,rawfilemd5:md5(bytes),filesize:asImage?16:32,no_need_thumb:true,aeskey:p.aeskey});
    assert.equal(cdn.url,asImage?full:endpoint+'upload?encrypted_query_param='+encodeURIComponent(query)+'&filekey='+p.filekey);
    assert.equal(cdn.options.redirect,'error');
    assert.equal(cdn.options.credentials,'omit');
    assert.equal(cdn.options.method,'POST');
    assert.ok(cdn.options.signal instanceof AbortSignal);
    assert.deepEqual(cdn.options.headers,{'Content-Type':'application/octet-stream'});
    assert.equal(cdn.options.body.length,p.filesize);
    assert.ok(!cdn.options.body.equals(bytes));
    const decipher=createDecipheriv('aes-128-ecb',Buffer.from(p.aeskey,'hex'),null);
    assert.deepEqual(Buffer.concat([decipher.update(cdn.options.body),decipher.final()]),bytes);
    const m={encrypt_query_param:query,aes_key:Buffer.from(p.aeskey).toString('base64'),encrypt_type:1};
    assert.deepEqual(item,asImage?{type:2,image_item:{media:m,mid_size:16}}:
      {type:4,file_item:{media:m,file_name:name,len:String(bytes.length)}});
    assert.deepEqual(await downloadItem(item,{fetchImpl:get(cdn.options.body)}),bytes);
  });
}

test('invalid URLs never receive a request, even when the fallback parameter is present',async()=>{
  let calls=0;
  const fetchImpl=async()=>{calls++;return ack()};
  for(const url of ['https://127.0.0.1/', 'https://novac2c.cdn.weixin.qq.com.example.org',
    'https://novac2c.cdn.weixin.qq.com@evil.example/', 'https://user:pass@novac2c.cdn.weixin.qq.com',
    'http://novac2c.cdn.weixin.qq.com/','blob:'+origin+'/id',origin+':444/c2c/upload',origin+'/#x',
    'https://arbitrary.qq.com','not a URL']){
    const item={type:2,image_item:{media:{...media,full_url:url}}};
    await assert.rejects(downloadItem(item,{fetchImpl}),failure);
    await assert.rejects(uploadItem({...opts,request:async()=>({upload_full_url:url,upload_param:query}),fetchImpl}),failure);
  }
  assert.equal(calls,0);
});

test('rejects unsupported and malformed key, digest and length fields before downloading',async()=>{
  let calls=0;
  const fetchImpl=async()=>{calls++;return new Response(data)};
  for(const item of [{type:5,video_item:{media}},{type:4,file_item:{media:{encrypt_query_param:query}}},
    {type:3,voice_item:{media:{...media,aes_key:'bad'}}},
    {type:2,image_item:{aeskey:'fake',media}},
    {type:2,image_item:{media:{...media,aes_key:Buffer.alloc(32,240).toString('base64')}}},
    {type:2,image_item:{media:{...media,encrypt_query_param:''}}},
    {...image,is_completed:false},
    {type:4,file_item:{media,len:'-10'}},{type:4,file_item:{media,len:'NaN'}},
    {type:4,file_item:{media,md5:'not-a-hash'}}]){
    await assert.rejects(downloadItem(item,{fetchImpl}),failure);
  }
  await assert.rejects(downloadItem(file,{fetchImpl,maxBytes:data.length-1}),large);
  assert.equal(calls,0);
});

test('checks plaintext file length, MD5, ciphertext integrity and transport length',async()=>{
  for(const props of [{len:'17'},{md5:'b'.repeat(32)}])
    await assert.rejects(downloadItem({type:4,file_item:{...file.file_item,...props}},{fetchImpl:get(payload)}),failure);
  for(const bytes of [payload.subarray(0,31),Buffer.alloc(0),Buffer.alloc(32)])
    await assert.rejects(downloadItem(file,{fetchImpl:get(bytes)}),failure);
  for(const headers of [{'Content-Length':'31'},{'Content-Encoding':'gzip'},{'Content-Length':'invalid'}])
    await assert.rejects(downloadItem(file,{fetchImpl:async()=>new Response(payload,{headers})}),failure);
  for(const response of [new Response(null,{status:302}),new Response(payload,{status:206}),
    {status:200,redirected:true}]){
    await assert.rejects(downloadItem(file,{fetchImpl:async()=>response}),failure);
  }
});

test('bounds plaintext after decryption, enforces both chunked and advertised size caps',async()=>{
  await assert.rejects(downloadItem(voice,{fetchImpl:get(encrypt(Buffer.alloc(22))),maxBytes:20}),large);
  for(const declared of [true,false]){
    let cancelled=false;
    const fetchImpl=async()=>new Response(new ReadableStream({
      start(controller){controller.enqueue(Buffer.alloc(16));controller.enqueue(Buffer.alloc(17))},
      cancel(){cancelled=true},
    }),{headers:declared?{'Content-Length':'99999'}:{}});
    await assert.rejects(downloadItem(voice,{fetchImpl,maxBytes:20}),large);
    assert.equal(cancelled,true);
  }
});

test('does not upload invalid filenames, outbound recipients, oversized files or rejected metadata',async()=>{
  let metas=0,posts=0;
  const request=async()=>{metas++;return signed()};
  const fetchImpl=async()=>{posts++;return ack()};
  for(const fields of [{owner:'someone@example.com'},{data:Buffer.alloc(0)},{name:'../private'},
    {name:'dir\\file'},{name:'x\u202ey'},{name:'a\nfile'},{name:'.env'},{name:'a'.repeat(256)}]){
    await assert.rejects(uploadItem({...opts,request,fetchImpl,...fields}),failure);
  }
  await assert.rejects(uploadItem({...opts,request,fetchImpl,data:Buffer.alloc(30*1024*1024+1)}),large);
  assert.equal(metas,0);
  for(const result of [{},{ret:1,upload_param:'x'},{errcode:9,upload_param:'x'}]){
    await assert.rejects(uploadItem({...opts,request:async()=>result,fetchImpl}),failure);
  }
  assert.equal(posts,0);
});

test('CDN retries reuse the same ciphertext and one ticket, only a 200 with receipt succeeds',async()=>{
  let metas=0;
  const calls=[];
  await uploadItem({...opts,request:async()=>{metas++;return signed()},fetchImpl:async(url,opt)=>{
    calls.push([url,opt.body]);
    return calls.length===1?new Response(null,{status:503}):calls.length===2?new Response(null):ack();
  }});
  assert.equal(metas,1);
  assert.equal(calls.length,3);
  assert.deepEqual(calls[0],calls[1]);
  assert.deepEqual(calls[1],calls[2]);
  for(const status of [302,401,403,429]){
    let count=0;
    await assert.rejects(uploadItem({...opts,request:signed,fetchImpl:async()=>{
      count++;return new Response(null,{status,headers:{'x-encrypted-param':'fake'}});
    }}),failure);
    assert.equal(count,1);
  }
});

test('cancellation interrupts media, errors redact signed URL and API diagnostics',async()=>{
  const ctl=new AbortController();
  let calls=0;
  const fetchImpl=async()=>{calls++;throw Error('signed-url/private/token')};
  await assert.rejects(downloadItem(image,{fetchImpl}),failure);
  await assert.rejects(uploadItem({...opts,request:async()=>{throw Error('bad key/value')},fetchImpl}),failure);
  await assert.rejects(uploadItem({...opts,request:async()=>{throw Error('wechat_expired')},fetchImpl}),{message:'wechat_expired'});
  await assert.rejects(uploadItem({...opts,signal:ctl.signal,request:async()=>{
    ctl.abort(Error('private reason'));return signed();
  },fetchImpl}),failure);
  await assert.rejects(downloadItem(image,{fetchImpl,signal:ctl.signal}),failure);
  assert.equal(calls,1);
});
