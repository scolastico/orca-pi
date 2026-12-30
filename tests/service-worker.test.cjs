const {test}=require('node:test');const assert=require('node:assert/strict');const {readFileSync}=require('node:fs');const vm=require('node:vm');
test('webview credential sessions never enter persistent browser caches; immutable runtime caching still works',async()=>{
 const opened=[],imports=[];
 const context={Map,Promise,Response,caches:{open:async name=>{opened.push(name);return {persistent:true}}},importScripts:path=>imports.push(path)};
 context.self=context;context.location={pathname:'/orca/wxwebview-sw.js',origin:'http://host'};context.URL=URL;context.addEventListener=()=>{};vm.createContext(context);
 vm.runInContext(readFileSync('internal/overlay/web/server-worker.js','utf8'),context);
 const session=await context.caches.open('wxwv-lan');await session.put('login/printer:80',new Response('{"password":"secret"}'));
 assert.equal(await (await session.match('login/printer:80')).text(),'{"password":"secret"}');
 assert.equal(await session.delete('login/printer:80'),true);assert.equal(await session.match('login/printer:80'),undefined);
 assert.deepEqual(opened,[]);assert.equal((await context.caches.open('b3d-runtime')).persistent,true);
 assert.deepEqual(imports,['./pristine-wxwebview-sw.js']);
});

test('webview bridge survives worker restarts and overrides legacy page messages with mounted wss endpoint',async()=>{
 const handlers=[];const context={Map,Promise,Response,Request,URL,caches:{open:async()=>({})},location:{pathname:'/mounted/orca/wxwebview-sw.js',origin:'https://host'},importScripts:()=>{},addEventListener:(type,fn)=>{if(type==='message')handlers.push(fn)}};
 context.self=context;vm.createContext(context);vm.runInContext(readFileSync('internal/overlay/web/server-worker.js','utf8'),context);
 const cache=await context.caches.open('wxwv-lan');
 assert.equal(await (await cache.match('bridge')).text(),'wss://host/mounted/api/v1/printer-link');
 const event={data:{wxwvLanBridge:'ws://localhost:8770/?token=obsolete'}};handlers[0](event);
 assert.equal(event.data.wxwvLanBridge,'wss://host/mounted/api/v1/printer-link');
 await cache.put('bridge',new Response('ws://foreign.example'));
 assert.equal(await (await cache.match('bridge')).text(),'wss://host/mounted/api/v1/printer-link');
});

test('prefixed webviews fetch native origin-root resources through their host prefix',async()=>{
 const handlers=[],requested=[];const context={Map,Promise,Response,Request,URL,caches:{open:async()=>({})},location:{pathname:'/mounted/orca/wxwebview-sw.js',origin:'http://host'},importScripts:()=>{},addEventListener:(type,fn)=>{if(type==='fetch')handlers.push(fn)},fetch:async request=>{requested.push(request.url);return new Response('resource')}};
 context.self=context;vm.createContext(context);vm.runInContext(readFileSync('internal/overlay/web/server-worker.js','utf8'),context);
 let result,stopped=false;handlers[0]({request:new Request('http://host/orca/resources/icon.png'),stopImmediatePropagation(){stopped=true},respondWith(promise){result=promise}});
 assert.equal(await (await result).text(),'resource');assert.equal(stopped,true);assert.deepEqual(requested,['http://host/mounted/orca/resources/icon.png']);
});

test('configured worker survives restart independently of script address and never doubles orca mounts',async()=>{
 for(const prefix of ['/apps/orca','/orca','/orca/apps/orca']){
  const handlers=[],requested=[];const context={Map,Promise,Response,Request,URL,caches:{open:async()=>({})},location:{pathname:'/different/orca/wxwebview-sw.js',origin:'https://host'},importScripts:()=>{},addEventListener:(type,fn)=>{if(type==='fetch')handlers.push(fn)},fetch:async request=>{requested.push(request.url);return new Response('resource')}};
  context.self=context;vm.createContext(context);vm.runInContext(readFileSync('internal/overlay/web/server-worker.js','utf8').replaceAll('/*ORCA_PATH_PREFIX*/null',JSON.stringify(prefix)),context);
  assert.equal(await (await (await context.caches.open('wxwv-lan')).match('bridge')).text(),'wss://host'+prefix+'/api/v1/printer-link');
  let response;handlers[0]({request:new Request('https://host/orca/resources/icon.png?q=1'),stopImmediatePropagation(){},respondWith(p){response=p}});await response;
  assert.deepEqual(requested,['https://host'+prefix+'/orca/resources/icon.png?q=1']);
  for(const url of ['https://host'+prefix+'/orca/resources/icon.png','https://foreign/orca/resources/icon.png','https://host'+prefix+'/api/v1/config'])handlers[0]({request:new Request(url),stopImmediatePropagation(){assert.fail('wrong interception')},respondWith(){assert.fail('wrong interception')}});
 }
});

test('tunnel sockets of the webview worker send a large body in pieces; other sockets and small sends stay whole',()=>{
 // A reverse proxy in front of the host can refuse one large WebSocket message (Home Assistant's panel proxy
 // closes above 4 MiB). The tunnel is a byte stream, so pieces arrive as the same bytes in the same order.
 const sent=[];class WebSocket{static OPEN=1;constructor(url,...rest){this.url=String(url);this.rest=rest}send(data){sent.push([this.url,data])}}
 const context={Map,Promise,Response,Request,URL,Uint8Array,ArrayBuffer,WebSocket,caches:{open:async()=>({})},location:{pathname:'/mounted/orca/wxwebview-sw.js',origin:'https://host'},importScripts:()=>{},addEventListener:()=>{}};
 context.self=context;vm.createContext(context);vm.runInContext(readFileSync('internal/overlay/web/server-worker.js','utf8'),context);
 assert.equal(context.WebSocket.OPEN,1);
 const body=new Uint8Array(5*1024*1024+123);for(let i=0;i<body.length;i++)body[i]=i%251;
 const tunnel=new context.WebSocket('wss://host/mounted/api/v1/printer-link?to=moonraker%3A7125',['binary']);
 assert.deepEqual(tunnel.rest,[['binary']]);
 tunnel.send(body);
 assert.ok(sent.length>1);assert.ok(sent.every(([,piece])=>piece.byteLength<=1024*1024),'no piece above 1 MiB');
 const joined=Buffer.concat(sent.map(([,piece])=>Buffer.from(piece.buffer,piece.byteOffset,piece.byteLength)));assert.ok(joined.equals(Buffer.from(body)));
 sent.length=0;tunnel.send(body.buffer);assert.ok(sent.length>1,'an ArrayBuffer is split too');
 assert.ok(Buffer.concat(sent.map(([,piece])=>Buffer.from(piece.buffer,piece.byteOffset,piece.byteLength))).equals(Buffer.from(body)));
 sent.length=0;const small=new Uint8Array(1000);tunnel.send(small);tunnel.send('text');assert.deepEqual(sent.map(([,data])=>data),[small,'text']);
 // the control socket (no ?to=) carries whole messages with a meaning of their own, and foreign sockets are not ours
 sent.length=0;new context.WebSocket('wss://host/mounted/api/v1/printer-link').send(body);new context.WebSocket('wss://elsewhere.example/x?to=a%3A1').send(body);
 assert.deepEqual(sent.map(([,data])=>data),[body,body]);
});
