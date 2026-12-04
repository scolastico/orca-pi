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
