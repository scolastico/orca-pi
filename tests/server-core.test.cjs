const {test} = require('node:test');
const assert = require('node:assert/strict');
const {Workspace, memoryStorage, matchesAccept} = require('../internal/overlay/web/server-core.js');
function deferred(){let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return {promise,resolve,reject};}
function reply(body,etag='"config-0"',status=200){return new Response(JSON.stringify(body),{status,headers:{ETag:etag}});}
const empty={revision:'config-0',files:[],storage:{},fileBindings:{}};

test('hydration uses only acknowledged server state and never echoes a save',async()=>{
 let calls=[];let restored;
 const w=new Workspace({fetch:async(url,init)=>{calls.push([url,init]);return reply({...empty,storage:{'wx/theme':'dark'}})}});
 await w.hydrate(async(snapshot)=>{restored=snapshot;});
 await w.flush();
 assert.equal(restored.storage['wx/theme'],'dark');assert.equal(calls.length,1);
 assert.equal(w.storage.getItem('wx/theme'),'dark');
});

test('API failure does not become an empty successful hydration',async()=>{
 let restored=false;
 const w=new Workspace({fetch:async()=>reply({error:{message:'unavailable'}},'',500)});
 await assert.rejects(w.hydrate(async()=>{restored=true}),/unavailable/);
 assert.equal(restored,false);assert.equal(w.hydrated,false);
});

test('flush waits for durable acknowledgement and serializes edits under successive revisions',async()=>{
 const started=deferred(),ack=deferred();const puts=[];let state='first';
 const w=new Workspace({fetch:async(url,init)=>{
  if(!init)return reply(empty);
  puts.push({body:JSON.parse(init.body),etag:init.headers['If-Match']});
  if(puts.length===1){started.resolve();await ack.promise;}
  return reply({revision:'config-'+puts.length},'"config-'+puts.length+'"');
 }});
 await w.hydrate(async()=>{});w.snapshot=()=>[{path:'.config/prefs',dataBase64:btoa(state),mode:384,mtimeMs:0}];
 w.storage.setItem('wx/theme','dark');
 const flushing=w.flush();await started.promise;
 let finished=false;flushing.then(()=>{finished=true});await Promise.resolve();assert.equal(finished,false);
 state='second';w.changed();ack.resolve();await flushing;
 assert.equal(puts.length,2);assert.equal(puts[0].etag,'"config-0"');assert.equal(puts[1].etag,'"config-1"');
 assert.equal(atob(puts[1].body.files[0].dataBase64),'second');assert.equal(w.pending,false);
});

test('conflict preserves pending local edits and exact revision without silent retry',async()=>{
 const puts=[];
 const w=new Workspace({fetch:async(url,init)=>{
  if(!init)return reply(empty);puts.push(init);
  return reply({error:{message:'conflict'}},'',412);
 }});
 await w.hydrate(async()=>{});w.storage.setItem('b3d-secret:OrcaSlicer/test','kept');
 await assert.rejects(w.flush(),/conflict/);
 assert.equal(w.pending,true);assert.equal(w.storage.getItem('b3d-secret:OrcaSlicer/test'),'kept');
 assert.equal(w.revision,'"config-0"');assert.equal(puts.length,1);
});

test('memory storage supports wx enumeration, property writes, deletion and clear',()=>{
 let writes=0;const s=memoryStorage(()=>writes++);
 s.setItem('one',1);s.two='2';assert.deepEqual(Object.keys(s),['one','two']);
 assert.equal(s.length,2);assert.equal(s.key(1),'two');assert.equal(s.one,'1');
 delete s.one;assert.equal(s.getItem('one'),null);s.clear();assert.equal(s.length,0);assert.equal(writes,4);
});

test('accept recognizes case-insensitive extensions and MIME wildcards',()=>{
 assert.equal(matchesAccept({name:'part.STL'},'.stl,.3mf'),true);
 assert.equal(matchesAccept({name:'part.obj'},'.stl,.3mf'),false);
 assert.equal(matchesAccept({name:'photo.png'},'image/*'),true);
 assert.equal(matchesAccept({name:'part.stl'},'model/stl'),true);
 assert.equal(matchesAccept({name:'display.backup',runtimeName:'f_one__part.STL'},'.stl'),true);
});

test('server selection binds canonical names without re-uploading picker writes',async()=>{
 let fileWrites=0;const bytes=new TextEncoder().encode('mesh');
 const metadata={id:'f_one',name:'part.stl',runtimeName:'f_one__part.stl',size:4,sha256:'abc',modifiedAt:'2026-12-02T00:00:00Z'};
 const w=new Workspace({fetch:async(url,init)=>{
  if(url.endsWith('/config'))return init?reply({revision:'config-1'},'"config-1"'):reply(empty);
  if(url.endsWith('/files'))return reply({files:[metadata]});
  if(init){fileWrites++;throw Error('must not upload server selection')}
  return new Response(bytes,{headers:{ETag:'"sha256-abc"'}});
 }});
 await w.hydrate(async()=>{});const files=await w.select([metadata]);
 assert.equal(files[0].name,'part.stl');assert.equal(await files[0].text(),'mesh');
 w.output(files[0].serverPath,bytes);await w.flush();
 assert.equal(fileWrites,0);assert.equal(w.bindings[files[0].serverPath],'f_one');
});

test('completed new output is durable before binding save; replacement preserves canonical ID and ETag',async()=>{
 const calls=[];let version=0;
 const w=new Workspace({fetch:async(url,init)=>{
  calls.push([url,init]);
  if(url.endsWith('/config'))return init?reply({revision:'config-'+(++version)},'"config-'+version+'"'):reply(empty);
  if(url.endsWith('/files')){
   assert.equal(await init.body.get('files').text(),'first');
   return reply({files:[{id:'f_output',runtimeName:'f_output__project.3mf',sha256:'first'}]},'',201);
  }
  assert.equal(init.method,'PUT');assert.equal(init.headers['If-Match'],'"sha256-first"');
  assert.equal(new TextDecoder().decode(init.body),'second');
  return reply({id:'f_output',sha256:'second'},'"sha256-second"');
 }});
 await w.hydrate(async()=>{});
 w.output('Downloads/project.3mf',new TextEncoder().encode('first'));await w.flush();
 assert.equal(w.bindings['Downloads/project.3mf'],'f_output');
 w.output('Downloads/project.3mf',new TextEncoder().encode('second'));await w.flush();
 assert.equal(calls.filter(([u,i])=>u.endsWith('/files')&&i?.method==='POST').length,1);
 assert.equal(w.bindings['Downloads/project.3mf'],'f_output');
 assert.equal(w.contentTags.get('f_output'),'"sha256-second"');
});

const {ImportQueue}=require('../internal/overlay/web/server-core.js');
test('drop batch waits for durability and native readiness; unrelated picker cannot steal it',async()=>{
 const committed=deferred();let ready=false;let invoked=0;
 const q=new ImportQueue({upload:()=>committed.promise,canImport:()=>ready,invoke:()=>invoked++});
 const uploading=q.enqueue([new File(['mesh'],'part.stl')]);
 q.pump();assert.equal(invoked,0);assert.equal(q.claim('.stl',true),null);
 committed.resolve([{id:'f_one',name:'part.stl',runtimeName:'f_one__part.stl'}]);await uploading;
 assert.equal(invoked,0);assert.equal(q.claim('.stl',true),null);
 ready=true;q.pump();assert.equal(invoked,1);
 const claimed=q.claim('.stl',true);assert.equal(claimed.files[0].id,'f_one');
 assert.equal(q.claim('.stl',true),null);claimed.complete();assert.equal(q.length,0);
});

test('concurrent drops stay FIFO and wait for prior native operation completion',async()=>{
 const first=deferred(),second=deferred();let invoked=0;let count=0;
 const q=new ImportQueue({upload:()=>++count===1?first.promise:second.promise,canImport:()=>true,invoke:()=>invoked++});
 const a=q.enqueue([new File(['1'],'first.stl')]),b=q.enqueue([new File(['2'],'second.stl')]);
 second.resolve([{id:'second',name:'second.stl'}]);await b;assert.equal(invoked,0);
 first.resolve([{id:'first',name:'first.stl'}]);await a;assert.equal(invoked,1);
 const claim=q.claim('.stl',true);assert.equal(claim.files[0].id,'first');q.pump();assert.equal(invoked,1);
 claim.complete();q.pump();assert.equal(invoked,2);assert.equal(q.claim('.stl',true).files[0].id,'second');
});

test('failed uploads never arm native Import',async()=>{
 let invoked=0;const q=new ImportQueue({upload:async()=>{throw Error('disk full')},canImport:()=>true,invoke:()=>invoked++});
 await assert.rejects(q.enqueue([new File(['mesh'],'part.stl')]),/disk full/);
 q.pump();assert.equal(invoked,0);assert.equal(q.length,0);
});

test('failed content replacement retains exact output bytes and old content revision',async()=>{
 let fail=false;
 const w=new Workspace({fetch:async(url,init)=>{
  if(url.endsWith('/config'))return reply(empty);
  if(fail)return reply({error:{message:'conflict'}},'',412);
  return reply({files:[{id:'f_output',sha256:'first'}]},'',201);
 }});
 await w.hydrate(async()=>{});w.output('Downloads/export.stl',new Uint8Array([0,255,1]));await w.flush();fail=true;
 w.output('Downloads/export.stl',new Uint8Array([2,0,254]));await assert.rejects(w.flush(),/conflict/);
 assert.equal(w.pending,true);assert.deepEqual([...w.outputs[0].bytes],[2,0,254]);assert.equal(w.contentTags.get('f_output'),'"sha256-first"');
 await assert.rejects(w.retry(),/conflict/);assert.deepEqual([...w.contents.get('f_output')],[0,255,1]);
});

test('a failed head upload releases the next already durable drop',async()=>{
 const first=deferred();let count=0,invoked=0;
 const q=new ImportQueue({upload:()=>++count===1?first.promise:Promise.resolve([{name:'second.stl',id:'second'}]),canImport:()=>true,invoke:()=>invoked++});
 const failed=q.enqueue([new File(['1'],'first.stl')]);const rejected=assert.rejects(failed,/disk full/);
 await q.enqueue([new File(['2'],'second.stl')]);assert.equal(invoked,0);
 first.reject(Error('disk full'));await rejected;assert.equal(invoked,1);assert.equal(q.claim('.stl',true).files[0].id,'second');
});

test('editing after a conflict keeps the unsaved error visible',async()=>{
 const states=[];const w=new Workspace({status:(state,text)=>states.push([state,text]),fetch:async(url,init)=>init?reply({error:{message:'conflict'}},'',412):reply(empty)});
 await w.hydrate(async()=>{});w.storage.setItem('first','1');await assert.rejects(w.flush(),/conflict/);
 w.storage.setItem('second','2');assert.equal(states.at(-1)[0],'error');assert.equal(w.pending,true);
});

test('snapshot preserves Storage keys that collide with method and length properties',async()=>{
 let saved;
 const w=new Workspace({fetch:async(url,init)=>{
  if(!init)return reply(empty);saved=JSON.parse(init.body).storage;return reply({revision:'config-1'},'"config-1"');
 }});
 await w.hydrate(async()=>{});w.storage.setItem('getItem','method-value');w.storage.setItem('length','length-value');w.storage.setItem('__proto__','prototype-value');await w.flush();
 assert.deepEqual(saved,{getItem:'method-value',length:'length-value',['__proto__']:'prototype-value'});
});

test('output returning to acknowledged bytes survives a newer in-flight save',async()=>{
 const started=deferred(),ack=deferred(),writes=[];
 const w=new Workspace({fetch:async(url,init)=>{
  if(url.endsWith('/config'))return init?reply(empty,'"config-1"'):reply({...empty,fileBindings:{'Downloads/project.3mf':'project'}});
  if(url.endsWith('/files'))return reply({files:[{id:'project',name:'project.3mf',runtimeName:'project__project.3mf'}]});
  if(!init)return new Response(new Uint8Array([1]),{headers:{ETag:'"a"'}});
  writes.push([...init.body]);if(writes.length===1){started.resolve();await ack.promise;}
  return reply({id:'project'},'"version-'+writes.length+'"');
 }});
 await w.hydrate(async()=>{});w.output('Downloads/project.3mf',new Uint8Array([2]));const saving=w.flush();await started.promise;
 w.output('Downloads/project.3mf',new Uint8Array([1]));ack.resolve();await saving;
 assert.deepEqual(writes,[[2],[1]]);assert.deepEqual([...w.contents.get('project')],[1]);assert.equal(w.pending,false);
});

test('successful save Retry resumes a durable drop without native DOM activity',async()=>{
 let fail=true,invoked=0;
 const w=new Workspace({fetch:async(url,init)=>!init?reply(empty):fail?reply({error:{message:'unavailable'}},'',503):reply(empty,'"config-1"')});
 await w.hydrate(async()=>{});w.storage.setItem('key','value');await assert.rejects(w.flush(),/unavailable/);
 const q=new ImportQueue({upload:async()=>[{id:'part',name:'part.stl'}],canImport:()=>!w.error,invoke:()=>invoked++});w.imports=q;
 await q.enqueue([new File(['mesh'],'part.stl')]);assert.equal(invoked,0);
 fail=false;await w.retry();assert.equal(invoked,1);
});

test('incompatible drop suspends automatic opening until explicitly skipped',async()=>{
 let invoked=0;
 const q=new ImportQueue({upload:async files=>files.map(file=>({name:file.name})),canImport:()=>true,invoke:()=>invoked++});
 await q.enqueue([new File(['mesh'],'part.stl'),new File(['text'],'notes.txt')]);
 await q.enqueue([new File(['mesh'],'next.stl')]);assert.equal(invoked,1);
 assert.equal(q.claim('.stl',true),null);assert.equal(q.length,2);
 q.pump();assert.equal(invoked,1,'Cancel must not reopen an incompatible batch');
 assert.equal(q.blocked,true);q.skipBlocked();assert.equal(invoked,2);
 const claim=q.claim('.stl',true);assert.equal(claim.files[0].name,'next.stl');claim.complete();assert.equal(q.length,0);
});

test('pending output comparison follows canonical identity across runtime path aliases',async()=>{
 const started=deferred(),ack=deferred(),writes=[];
 const w=new Workspace({fetch:async(url,init)=>{
  if(url.endsWith('/config'))return init?reply(empty,'"config-1"'):reply({...empty,fileBindings:{'Downloads/project.3mf':'project','Uploads/project__project.3mf':'project'}});
  if(url.endsWith('/files'))return reply({files:[{id:'project',name:'project.3mf',runtimeName:'project__project.3mf'}]});
  if(!init)return new Response(new Uint8Array([1]),{headers:{ETag:'"a"'}});
  writes.push([...init.body]);if(writes.length===1){started.resolve();await ack.promise;}
  return reply({id:'project'},'"version-'+writes.length+'"');
 }});
 await w.hydrate(async()=>{});w.output('Downloads/project.3mf',new Uint8Array([2]));const saving=w.flush();await started.promise;
 w.output('Uploads/project__project.3mf',new Uint8Array([1]));ack.resolve();await saving;
 assert.deepEqual(writes,[[2],[1]]);assert.deepEqual([...w.contents.get('project')],[1]);assert.equal(w.pending,false);
});


test('folder management uses exact workspace revision, chosen names and stable IDs',async()=>{
 const calls=[];
 const w=new Workspace({fetch:async(url,init)=>{
  calls.push([url,init]);
  if(!init)return reply({folder:{id:'d_models'},breadcrumbs:[{id:'root'},{id:'d_models'}],folders:[],files:[{id:'f_one',name:'part.STL'}]},'"workspace-7"');
  if(init.method==='POST' && url.includes('/files?')){assert.equal(init.body.get('files').name,'renamed.stl');return reply({files:[{id:'f_new'}]},'',201)}
  return reply({id:'f_one',name:'renamed.stl'});
 }});
 const folder=await w.folder('d_models','model/*');assert.equal(folder.etag,'"workspace-7"');assert.equal(folder.files.length,1);
 await w.upload([new File(['mesh'],'original.stl')],{parentId:'d_models',etag:folder.etag,names:['renamed.stl']});
 assert.equal(calls[1][0],'/api/v1/files?parentId=d_models');assert.equal(calls[1][1].headers['If-Match'],folder.etag);
 await w.mutate('files','f_one',{parentId:'root',name:'renamed.stl'},folder.etag);
 assert.equal(calls[2][1].method,'PATCH');assert.deepEqual(JSON.parse(calls[2][1].body),{parentId:'root',name:'renamed.stl'});
});

test('bound deletion reconciles only its config revision and preserves pending edits',async()=>{
 const gate=deferred(),started=deferred(),puts=[];let deleted=false,configVersion=0;
 const w=new Workspace({fetch:async(url,init)=>{
  if(url.endsWith('/config')){
   if(!init)return reply({...empty,fileBindings:deleted?{}:{'Uploads/part.stl':'f_one'}},'"config-'+configVersion+'"');
   puts.push(JSON.parse(init.body));configVersion++;return reply(empty,'"config-'+configVersion+'"');
  }
  if(init?.method==='DELETE'){started.resolve();await gate.promise;deleted=true;configVersion++;return new Response(null,{status:204})}
  if(url.endsWith('/files'))return reply({files:[{id:'f_one',name:'part.stl',runtimeName:'f_one__part.stl'}]});
  return new Response('mesh',{headers:{ETag:'"content-0"'}});
 }});
 await w.hydrate(async()=>{});
 const deleting=w.remove('files','f_one','"workspace-1"');await started.promise;
 w.storage.setItem('pending','kept');gate.resolve();await deleting;await w.flush();
 assert.equal(w.storage.getItem('pending'),'kept');assert.deepEqual(w.bindings,{});assert.equal(w.contents.has('f_one'),false);
 assert.equal(puts.at(-1).storage.pending,'kept');assert.deepEqual(puts.at(-1).fileBindings,{});assert.equal(w.pending,false);
});

test('deletion never silently adopts an unrelated device config revision',async()=>{
 let deleted=false;
 const w=new Workspace({fetch:async(url,init)=>{
  if(init?.method==='DELETE'){deleted=true;return new Response(null,{status:204})}
  if(url.endsWith('/config'))return reply({...empty,storage:deleted?{remote:'changed'}:{},fileBindings:deleted?{}:{'Uploads/part.stl':'f_one'}},deleted?'"config-2"':'"config-0"');
  if(url.endsWith('/files'))return reply({files:[{id:'f_one',name:'part.stl',runtimeName:'f_one__part.stl'}]});
  return new Response('mesh',{headers:{ETag:'"content"'}});
 }});
 await w.hydrate(async()=>{});await assert.rejects(w.remove('files','f_one','"workspace-1"'),/conflict/i);
 assert.equal(w.error.status,412);assert.equal(w.revision,'"config-0"');
});

test('cancelled staged drop releases FIFO head without arming native import',async()=>{
 let invoked=0;const cancelled=deferred();let count=0;
 const q=new ImportQueue({upload:()=>++count===1?cancelled.promise:Promise.resolve([{name:'next.stl'}]),canImport:()=>true,invoke:()=>invoked++});
 const first=q.enqueue([new File(['mesh'],'cancel.stl')]);await q.enqueue([new File(['mesh'],'next.stl')]);
 assert.equal(invoked,0);cancelled.resolve(null);assert.equal(await first,null);assert.equal(q.length,1);assert.equal(invoked,1);
});


test('deleted bound paths cannot silently recreate a canonical file on native Save',async()=>{
 let deleted=false,posts=0;
 const w=new Workspace({fetch:async(url,init)=>{
  if(init?.method==='DELETE'){deleted=true;return new Response(null,{status:204})}
  if(url.endsWith('/config'))return reply({...empty,fileBindings:deleted?{}:{'Downloads/project.3mf':'f_one'}},deleted?'"config-1"':'"config-0"');
  if(init?.method==='POST'){posts++;return reply({files:[{id:'replacement'}]})}
  if(url.endsWith('/files'))return reply({files:[{id:'f_one',name:'project.3mf',runtimeName:'f_one__project.3mf'}]});
  return new Response('project',{headers:{ETag:'"content"'}});
 }});
 await w.hydrate(async()=>{});await w.remove('files','f_one','"workspace-1"');
 w.output('Downloads/project.3mf',new Uint8Array([9]));await assert.rejects(w.flush(),/deleted/i);
 assert.equal(posts,0);assert.deepEqual([...w.outputs[0].bytes],[9]);assert.equal(w.error.status,412);
});

test('canonical project restore enters native Open queue without uploading again',async()=>{
 let uploads=0,opens=0;
 const q=new ImportQueue({upload:async()=>uploads++,canImport:()=>true,invoke:()=>opens++});
 const metadata={id:'project',name:'saved.3mf'};
 await q.enqueue([metadata],{committed:true,project:true});assert.equal(uploads,0);assert.equal(opens,1);assert.equal(q.armed.project,true);
 assert.equal(q.claim('.3mf',false).files[0].id,'project');
});

test('stale browser listing fails delete without poisoning valid config autosave',async()=>{
 const w=new Workspace({fetch:async(url,init)=>{
  if(init?.method==='DELETE')return reply({error:{message:'Workspace changed'}},'',412);
  return reply(empty);
 }});
 await w.hydrate(async()=>{});await assert.rejects(w.remove('files','f_one','"workspace-stale"'),/Workspace changed/);
 assert.equal(w.error,null);w.storage.setItem('still','saveable');await w.flush();assert.equal(w.pending,false);
});

test('native project save notification waits for content and config acknowledgements',async()=>{
 const configStarted=deferred(),configAck=deferred(),acks=[];
 const w=new Workspace({fetch:async(url,init)=>{
  if(!init)return reply(empty);
  if(url.endsWith('/files'))return reply({files:[{id:'project',sha256:'saved'}]},'',201);
  configStarted.resolve();await configAck.promise;return reply(empty,'"config-1"');
 }});
 await w.hydrate(async()=>{});w.outputAcknowledged=output=>acks.push(output);
 w.output('Downloads/saved.3mf',new Uint8Array([1]));const saving=w.flush();await configStarted.promise;assert.deepEqual(acks,[]);
 configAck.resolve();await saving;assert.deepEqual(acks,[{path:'Downloads/saved.3mf',id:'project'}]);
});

test('canonical deletion holds local config edits while an unrelated device changes config',async()=>{
 let deleted=false;
 const w=new Workspace({fetch:async(url,init)=>{
  if(init?.method==='DELETE'){deleted=true;return new Response(null,{status:204})}
  if(url.endsWith('/config'))return reply({...empty,storage:deleted?{remote:'later'}:{}},deleted?'"config-1"':'"config-0"');
  throw Error('unexpected content request');
 }});
 await w.hydrate(async()=>{});await assert.rejects(w.remove('files','unbound','"workspace-1"'),/conflict/i);assert.equal(w.error.status,412);
 w.storage.setItem('pending','kept');await assert.rejects(w.flush(),/conflict/i);assert.equal(w.storage.getItem('pending'),'kept');
});

test('project queue uses immutable runtime extension after display-name rename',async()=>{
 const q=new ImportQueue({upload:()=>{throw Error('must not upload')},canImport:()=>true,invoke:()=>{}});
 await q.enqueue([{id:'project',name:'Assembly.backup',runtimeName:'f_project__Assembly.3mf'}],{committed:true,project:true});
 assert.equal(q.claim('.3mf',false).files[0].id,'project');
});

test('superseding project restores cancels queued and armed requests without consuming other batches',async()=>{
 let ready=false,invoked=0;
 const q=new ImportQueue({upload:async files=>files,canImport:()=>ready,invoke:()=>invoked++});
 await q.enqueue([{id:'A',name:'A.3mf'}],{committed:true,project:true});q.cancelProjects();
 await q.enqueue([{id:'B',name:'B.3mf'}],{committed:true,project:true});ready=true;q.pump();assert.equal(invoked,1);
 q.cancelProjects();assert.equal(q.takeCancelledHandoff(),true);assert.equal(q.claim('.3mf',false),null);assert.equal(q.length,0);
 await q.enqueue([{name:'mesh.stl'}],{committed:true});assert.equal(invoked,2);assert.equal(q.claim('.stl',true).files[0].name,'mesh.stl');
});

test('conflicted pending outputs can be extracted without losing bytes or clearing conflicts',async()=>{
 const w=new Workspace();w.error=Object.assign(new Error('deleted'),{status:412});
 w.outputs=[{path:'Downloads/deleted.3mf',bytes:new Uint8Array([0,255,1])},{path:'Downloads/save-as.3mf',bytes:new Uint8Array([8,0,9])}];
 const files=w.pendingFiles();assert.deepEqual(files.map(file=>file.name),['deleted.3mf','save-as.3mf']);
 assert.deepEqual(await Promise.all(files.map(async file=>[...new Uint8Array(await file.arrayBuffer())])),[[0,255,1],[8,0,9]]);
 assert.equal(w.error.status,412);assert.equal(w.outputs.length,2);
});

test('project cancellation preserves a blocked model batch and completes an active claim only once',async()=>{
 const q=new ImportQueue({upload:async files=>files,canImport:()=>true,invoke:()=>{}});
 await q.enqueue([{name:'notes.txt'}],{committed:true});assert.equal(q.claim('.stl',true),null);q.cancelProjects();assert.equal(q.blocked,true);q.skipBlocked();
 await q.enqueue([{name:'project.3mf'}],{committed:true,project:true});const active=q.claim('.3mf',false);
 q.cancelProjects();assert.equal(active.current(),false);await q.enqueue([{name:'mesh.stl'}],{committed:true});
 active.complete();active.complete();q.pump();assert.equal(q.claim('.stl',true).files[0].name,'mesh.stl');
});

test('a draft packs a backup folder into one body and unpacks the same files; damaged or escaping bodies are refused',()=>{
 const {packDraft,unpackDraft}=require('../internal/overlay/web/server-core.js');
 const files=[{path:'.3mf',bytes:new Uint8Array([1,2,3])},{path:'3D/Objects/cube.stl_1.model',bytes:new Uint8Array(70000).map((_,i)=>i%251)},{path:'lock.txt',bytes:new Uint8Array(0)},{path:'Metadata/ünï.config',bytes:new TextEncoder().encode('{}')}];
 const packed=packDraft(files);const back=unpackDraft(packed);
 assert.deepEqual(back.map(f=>f.path),files.map(f=>f.path));
 for(const [i,file] of files.entries())assert.ok(Buffer.from(back[i].bytes).equals(Buffer.from(file.bytes)),file.path);
 assert.deepEqual(unpackDraft(packDraft([])),[]);
 // unpacking a view into a larger buffer reads only its own bytes
 const padded=new Uint8Array(packed.length+9);padded.set(packed,5);assert.equal(unpackDraft(padded.subarray(5,5+packed.length)).length,4);
 for(const path of ['','/etc/passwd','../x','a/../b','a//b','a/./b','a\\b','a/'])assert.throws(()=>packDraft([{path,bytes:new Uint8Array(1)}]),/Invalid draft path/,path);
 const body=(header,rest=[])=>{const h=new TextEncoder().encode(typeof header==='string'?header:JSON.stringify(header));const out=new Uint8Array(4+h.length+rest.length);new DataView(out.buffer).setUint32(0,h.length,true);out.set(h,4);out.set(rest,4+h.length);return out};
 const bad=[new Uint8Array(0),new Uint8Array([9,9,9,9,1]),body('not json'),body({version:2,files:[]}),body({version:1}),
  body({version:1,files:[{path:'../escape',size:1}]},[1]),body({version:1,files:[{path:'/abs',size:1}]},[1]),
  body({version:1,files:[{path:'a',size:2}]},[1]),body({version:1,files:[{path:'a',size:1}]},[1,2]),body({version:1,files:[{path:'a',size:-1}]}),
  body({version:1,files:[{path:'a',size:1},{path:'a',size:1}]},[1,2]),body({version:1,files:[{path:'a',size:1.5}]},[1,2]),packed.subarray(0,packed.length-1)];
 for(const [i,value] of bad.entries())assert.throws(()=>unpackDraft(value),/Invalid draft/,'case '+i);
 assert.throws(()=>unpackDraft('text'),/Invalid draft/);
});
