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
