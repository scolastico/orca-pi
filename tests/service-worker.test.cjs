const {test}=require('node:test');const assert=require('node:assert/strict');const {readFileSync}=require('node:fs');const vm=require('node:vm');
test('webview credential sessions never enter persistent browser caches; immutable runtime caching still works',async()=>{
 const opened=[],imports=[];
 const context={Map,Promise,Response,caches:{open:async name=>{opened.push(name);return {persistent:true}}},importScripts:path=>imports.push(path)};
 context.self=context;context.location={pathname:'/orca/wxwebview-sw.js'};vm.createContext(context);
 vm.runInContext(readFileSync('internal/overlay/web/server-worker.js','utf8'),context);
 const session=await context.caches.open('wxwv-lan');await session.put('login/printer:80',new Response('{"password":"secret"}'));
 assert.equal(await (await session.match('login/printer:80')).text(),'{"password":"secret"}');
 assert.equal(await session.delete('login/printer:80'),true);assert.equal(await session.match('login/printer:80'),undefined);
 assert.deepEqual(opened,[]);assert.equal((await context.caches.open('b3d-runtime')).persistent,true);
 assert.deepEqual(imports,['./pristine-wxwebview-sw.js']);
});

test('prefixed webviews fetch native origin-root resources through their host prefix',async()=>{
 const handlers=[],requested=[];const context={Map,Promise,Response,Request,URL,caches:{open:async()=>({})},location:{pathname:'/mounted/orca/wxwebview-sw.js',origin:'http://host'},importScripts:()=>{},addEventListener:(type,fn)=>{if(type==='fetch')handlers.push(fn)},fetch:async request=>{requested.push(request.url);return new Response('resource')}};
 context.self=context;vm.createContext(context);vm.runInContext(readFileSync('internal/overlay/web/server-worker.js','utf8'),context);
 let result,stopped=false;handlers[0]({request:new Request('http://host/orca/resources/icon.png'),stopImmediatePropagation(){stopped=true},respondWith(promise){result=promise}});
 assert.equal(await (await result).text(),'resource');assert.equal(stopped,true);assert.deepEqual(requested,['http://host/mounted/orca/resources/icon.png']);
});
