const {test}=require('node:test');const assert=require('node:assert/strict');const {readFileSync}=require('node:fs');const vm=require('node:vm');
const html=readFileSync('internal/overlay/web/index.html','utf8');
const bootstrap=html.match(/<script>(.*?)<\/script>/s)[1];
function shell(prefix,pathname){
 const context={location:{pathname,origin:'https://host',href:'https://host'+pathname},document:{write:()=>{},createElement:()=>({}),head:{appendChild(base){context.base=base.href}}}};context.window=context;
 vm.createContext(context);vm.runInContext(bootstrap.replace('/*ORCA_PATH_PREFIX*/null',JSON.stringify(prefix)),context);return context;
}
test('configured mount overrides visible root/versioned shells; empty keeps mounted auto detection',()=>{
 for(const prefix of ['/apps/orca','/orca/apps/orca'])for(const visible of ['/','/unrelated/','/orca/2.3.2-oto34s4/','/other/orca/2.3.2-oto34/index.html']){
  const context=shell(prefix,visible);assert.equal(context.ORCA_HOST_PREFIX,prefix);assert.equal(context.base,prefix+'/orca/2.3.2-oto34s4/');
 }
 for(const prefix of ['', '/mounted','/orca/apps/orca'])for(const suffix of ['/','/orca/2.3.2-oto34s4/','/orca/2.3.2-oto34/index.html'])assert.equal(shell(null,prefix+suffix).ORCA_HOST_PREFIX,prefix);
});
test('runtime metadata and native webviews use configured mount exactly once with real origin checks',async()=>{
 for(const prefix of ['/apps/orca','/orca','/orca/apps/orca']){
  const requested=[];const context=shell(prefix,'/entry/');Object.assign(context,{URL,Request,Module:{},fetch:async(...args)=>{requested.push(args);return new Response('metadata')}});
  vm.runInContext(readFileSync('internal/overlay/web/server-routing.js','utf8'),context);
  await context.fetch('https://host/entry/files.js',{headers:{'x-b3d-install':'1'}});
  assert.equal(requested[0][0], 'https://host'+prefix+'/orca/2.3.2-oto34s4/files.js');assert.equal(requested[0][1].headers['x-b3d-install'],'1');
  await context.fetch('https://foreign/entry/files.js');assert.equal(requested[1][0],'https://foreign/entry/files.js');
  await context.fetch(prefix+'/api/v1/config');assert.equal(requested[2][0],prefix+'/api/v1/config');
  const nativeResolve=value=>value.startsWith('file://')?'https://host'+value.slice(7):value;
  context.Module.wxwvResolve=nativeResolve;context.Module.wxwvUnresolve=value=>value.startsWith('https://host/')?'file://'+new URL(value).pathname:value;
  const resource='/orca/resources/web/homepage/index.html?x=1#view',mounted='https://host'+prefix+resource;
  assert.equal(context.Module.wxwvResolve('file://'+resource),mounted);
  assert.equal(context.Module.wxwvResolve(mounted),mounted);
  const api='https://host'+prefix+'/api/v1/config';assert.equal(context.Module.wxwvResolve(api),api);
  assert.equal(context.Module.wxwvUnresolve(mounted),'file://'+resource.split('?')[0]);
  const foreign='https://host.evil'+prefix+resource;assert.equal(context.Module.wxwvResolve(foreign),foreign);assert.equal(context.Module.wxwvUnresolve(foreign),foreign);
 }
});

test('native LAN resolution uses the webview worker scope at root and every mounted or independent shell URL',()=>{
 for(const prefix of ['', '/apps/orca','/orca','/orca/apps/orca','/__lan/apps'])for(const visible of ['/', '/entry/', prefix+'/orca/2.3.2-oto34s4/']){
  const context=shell(prefix,visible);Object.assign(context,{URL,Request,Module:{},fetch:async()=>new Response('metadata')});
  vm.runInContext(readFileSync('internal/overlay/web/server-routing.js','utf8'),context);
  // Reproduce the pristine resolver's location-based construction and native
  // LAN classification. The browser fixture exercises the actual native code.
  context.Module.wxwvHouseUrl=value=>{
   const source=new URL(value);if(!['127.0.0.1','printer.local','host'].includes(source.hostname))return null;
   return new URL('__lan/'+encodeURIComponent(source.hostname)+'/'+(source.port||(source.protocol==='https:'?'443':'80'))+source.pathname+source.search+source.hash,new URL('./',context.location.href)).href;
  };
  context.Module.wxwvResolve=value=>context.Module.wxwvHouseUrl(value)||value;
  for(const [input,suffix] of [['http://127.0.0.1:7125/nested/__lan/path?x=1#view','127.0.0.1/7125/nested/__lan/path?x=1#view'],['https://printer.local/status','printer.local/443/status']]){
   const expected='https://host'+prefix+'/orca/__lan/'+suffix;
   assert.equal(context.Module.wxwvHouseUrl(input),expected,`${prefix} at ${visible}`);
   assert.equal(context.Module.wxwvResolve(input),expected,`${prefix} at ${visible}`);
   assert.equal(context.Module.wxwvResolve(expected),expected,'already mounted LAN URL');
  }
  assert.equal(context.Module.wxwvResolve('https://public.example/status'),'https://public.example/status');
  context.Module.wxwvHouseUrl=()=> 'https://host.evil/__lan/printer/80/';
  assert.equal(context.Module.wxwvResolve('http://printer.local/'),'https://host.evil/__lan/printer/80/');
 }
});
