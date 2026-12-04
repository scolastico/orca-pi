const {test}=require('node:test');
const assert=require('node:assert/strict');
const {Workspace}=require('../internal/overlay/web/server-core.js');
const first='f_'+'1'.repeat(32), second='f_'+'2'.repeat(32), saved='f_'+'3'.repeat(32), repeated='f_'+'4'.repeat(32);
const file=(id,name,parentId='root')=>({id,name,parentId,runtimeName:id+'__'+name,size:3,sha256:'abc'});
function fixture(files,bindings={}){
 const writes=[];let revision=0;
 const w=new Workspace({fetch:async(url,init)=>{
  if(url.endsWith('/config')){
   if(init){writes.push(JSON.parse(init.body));return Response.json({}, {headers:{ETag:'"config-'+(++revision)+'"'}})}
   return Response.json({files:[],storage:{},fileBindings:bindings},{headers:{ETag:'"config-0"'}});
  }
  if(url.endsWith('/files'))return Response.json({files});
  const id=decodeURIComponent(url.split('/').at(-2));
  return new Response(new TextEncoder().encode(id),{headers:{ETag:'"sha256-'+id+'"'}});
 }});
 return {w,writes};
}
test('native selection keeps readable Unicode basenames and separate canonical bindings for duplicate names',async()=>{
 const a=file(first,'film door 模型.stl','d_a'),b=file(second,'film door 模型.stl','d_b');
 const catalog=[a,b];const {w}=fixture(catalog);await w.hydrate(()=>{});
 const selected=await w.select([a,b]);
 assert.deepEqual(selected.map(f=>f.name),['film door 模型.stl','film door 模型 (2).stl']);
 assert.notEqual(selected[0].serverPath,selected[1].serverPath);
 for(let i=0;i<selected.length;i++){
  assert.equal(w.bindings[selected[i].serverPath],[first,second][i]);
  assert.equal(selected[i].serverPath.split('/').at(-1),selected[i].name);
  assert.equal(await selected[i].text(),[first,second][i]);
 }
 const again=await w.select([b]);assert.equal(again[0].serverPath,selected[1].serverPath);
 const moved={...a,name:'renamed.backup',parentId:'d_b'};catalog[0]=moved;
 const renamed=(await w.select([moved]))[0];assert.equal(renamed.name,'renamed.stl');
 assert.equal(w.bindings[renamed.serverPath],first);assert.equal(w.bindings[selected[0].serverPath],first);
});
test('legacy aliases hydrate unchanged while known generated output chains reopen without prefix propagation',async()=>{
 const source=file(first,'part.stl');
 const output=file(saved,source.runtimeName.replace('.stl','.3mf'));
 const twice=file(repeated,output.runtimeName);
 const legitimate=file(second,source.runtimeName.replace('.stl','.3mf'));
 const bindings={['Uploads/'+source.runtimeName]:first,['Downloads/'+output.name]:saved,['Downloads/'+twice.name]:repeated,['Uploads/'+output.runtimeName]:saved,['Uploads/'+legitimate.runtimeName]:second};
 const {w}=fixture([source,output,twice,legitimate],bindings);let hydrated;
 await w.hydrate((snapshot,contents)=>{hydrated=contents});
 for(const [path,id]of Object.entries(bindings)){
  assert.equal(w.bindings[path],id);assert.equal(new TextDecoder().decode(hydrated.find(f=>f.path===path).bytes),id);
 }
 const selected=await w.select([output,twice,legitimate]);
 assert.deepEqual(selected.map(f=>f.name),['part (2).3mf','part (3).3mf',first+'__part (2).3mf']);
 assert.notEqual(selected[0].serverPath,selected[1].serverPath);
 assert.equal(w.bindings[selected[0].serverPath],saved);assert.equal(w.bindings[selected[1].serverPath],repeated);
 assert.equal(w.catalog.get(second).name,legitimate.name,'a prefix-like uploaded name is user data');
 assert.ok(selected[2].name.startsWith(first+'__part'),'the legitimate prefix survives collision disambiguation');
});

test('native output-name reservations avoid an existing Downloads binding even when reopening that same project',async()=>{
 const project=file(first,'part.3mf'),other=file(second,'part.3mf');
 const {w}=fixture([project,other],{'Downloads/part.3mf':first});
 await w.hydrate(()=>{});
 const a=(await w.select([project]))[0],b=(await w.select([other]))[0];
 assert.equal(a.name,'part (2).3mf');assert.equal(b.name,'part (3).3mf');
 assert.equal(w.bindings['Downloads/part.3mf'],first);
 assert.equal(w.bindings[a.serverPath],first);assert.equal(w.bindings[b.serverPath],second);
});

test('new native output provenance preserves deliberate prefix-like user names across reload',async()=>{
 const source=file(first,'part.stl');
 const output=file(saved,source.runtimeName.replace('.stl','.3mf'));
 const bindings={['Uploads/'+source.runtimeName]:first,['Downloads/'+output.name]:saved,['Uploads/.server/'+saved+'/'+output.name]:saved};
 const {w}=fixture([source,output],bindings);await w.hydrate(()=>{});
 assert.equal(w.nativeName(output),output.name,'an explicit readable alias proves the name is intentional');
 assert.ok((await w.select([output]))[0].name.startsWith(first+'__part'));
});

test('hydration uses one canonical content revision for every legacy and readable alias',async()=>{
 let reads=0,restored;
 const w=new Workspace({fetch:async(url)=>{
  if(url.endsWith('/config'))return Response.json({files:[],storage:{},fileBindings:{'Downloads/part.3mf':first,['Uploads/'+first+'__part.3mf']:first}},{headers:{ETag:'"config-0"'}});
  if(url.endsWith('/files'))return Response.json({files:[file(first,'part.3mf')]});
  reads++;return new Response(new Uint8Array([reads]),{headers:{ETag:'"version-'+reads+'"'}});
 }});
 await w.hydrate((snapshot,contents)=>{restored=contents});
 assert.equal(reads,1);assert.ok(restored.length>=3);
 for(const alias of restored){assert.deepEqual([...alias.bytes],[1]);assert.equal(alias.etag,'"version-1"')}
});

test('native path length preserves a long original type and complete UTF-8 stem characters after display rename',async()=>{
 const renamed={...file(first,'界'.repeat(70)+'.backup'),runtimeName:first+'__x.'+'x'.repeat(200)};
 const {w}=fixture([renamed]);await w.hydrate(()=>{});
 const [selected]=await w.select([renamed]);
 assert.equal(selected.name,'界'.repeat(13)+'.'+'x'.repeat(200));
 assert.equal(new TextEncoder().encode(selected.name).length,240);
 assert.equal(w.bindings[selected.serverPath],first);assert.equal(await selected.text(),first);
});

test('native selection uses the current display rename when the picker held stale metadata',async()=>{
 const stale=file(first,'old.stl'),current={...stale,name:'current.backup'};
 const {w}=fixture([current]);await w.hydrate(()=>{});
 const [selected]=await w.select([stale]);
 assert.equal(selected.name,'current.stl');assert.equal(w.bindings[selected.serverPath],first);assert.equal(await selected.text(),first);
});

test('selection refetches when a canonical save finishes while an older content response is in flight',async()=>{
 let started,release;const reading=new Promise(resolve=>started=resolve),gate=new Promise(resolve=>release=resolve);
 const metadata=file(first,'part.3mf');let reads=0,version=1,revision=0;
 const w=new Workspace({fetch:async(url,init)=>{
  if(url.endsWith('/config'))return Response.json({files:[],storage:{},fileBindings:{'Downloads/part.3mf':first}},{headers:{ETag:'"config-'+(++revision)+'"'}});
  if(url.endsWith('/files'))return Response.json({files:[metadata]});
  if(init?.method==='PUT'){version=init.body[0];return Response.json(metadata,{headers:{ETag:'"v'+version+'"'}})}
  const readVersion=version;reads++;if(reads===2){started();await gate}
  return new Response(new Uint8Array([readVersion]),{headers:{ETag:'"v'+readVersion+'"'}});
 }});
 await w.hydrate(()=>{});const selecting=w.select([metadata]);await reading;
 w.output('Downloads/part.3mf',new Uint8Array([2]));await w.flush();release();
 const [selected]=await selecting;
 assert.deepEqual([...new Uint8Array(await selected.arrayBuffer())],[2]);assert.equal(w.contentTags.get(first),'"v2"');assert.equal(reads,3);
});

test('selection cannot return old bytes when a newer native save drains during binding acknowledgement',async()=>{
 let started,release;const writing=new Promise(resolve=>started=resolve),gate=new Promise(resolve=>release=resolve);
 const metadata=file(first,'part.3mf');let version=1,revision=0,held=false;
 const w=new Workspace({fetch:async(url,init)=>{
  if(url.endsWith('/config')){
   if(init&&!held){held=true;started();await gate}
   return Response.json({files:[],storage:{},fileBindings:{'Downloads/part.3mf':first}},{headers:{ETag:'"config-'+(++revision)+'"'}});
  }
  if(url.endsWith('/files'))return Response.json({files:[metadata]});
  if(init?.method==='PUT'){version=init.body[0];return Response.json(metadata,{headers:{ETag:'"v'+version+'"'}})}
  return new Response(new Uint8Array([version]),{headers:{ETag:'"v'+version+'"'}});
 }});
 await w.hydrate(()=>{});const selecting=w.select([metadata]);await writing;
 const path=Object.keys(w.bindings).find(path=>path.startsWith('Uploads/.server/'));
 w.output(path,new Uint8Array([2]));release();const [selected]=await selecting;
 assert.deepEqual([...w.contents.get(first)],[2]);assert.deepEqual([...new Uint8Array(await selected.arrayBuffer())],[2]);
 assert.equal(w.bindings[selected.serverPath],first);assert.equal(w.contentTags.get(first),'"v2"');
});

// These catch restored extensions and growing suffixes exceeding the API's
// display-name budget, including when a UTF-8 character crosses the boundary.
test('extensionless maximum display rename restores native type within the persistence budget',async()=>{
 const model={...file(first,'a'.repeat(240)),runtimeName:first+'__part.stl'};
 const {w}=fixture([model]);await w.hydrate(()=>{});
 const [selected]=await w.select([model]);
 assert.equal(selected.name,'a'.repeat(236)+'.stl');
 assert.equal(await selected.text(),first);assert.equal(w.bindings[selected.serverPath],first);
 assert.equal(w.catalog.get(first).name,'a'.repeat(240),'user display metadata stays intact');
});

test('long duplicate aliases budget suffix growth and persist stable reservations across reload',async()=>{
 for(const parent of ['root','d_other']){
  const files=Array.from({length:11},(_,i)=>file('f_'+i.toString(16).padStart(32,'0'),'界'.repeat(78)+'.stl',i%2?parent:'root'));
  const {w,writes}=fixture(files);await w.hydrate(()=>{});
  const selected=await w.select(files);
  assert.equal(selected[0].name,'界'.repeat(78)+'.stl');
  assert.equal(selected[1].name,'界'.repeat(77)+' (2).stl');
  assert.equal(selected[9].name,'界'.repeat(77)+' (10).stl');
  assert.equal(new Set(selected.map(f=>f.name)).size,11);
  for(let i=0;i<selected.length;i++){
   assert.ok(Buffer.byteLength(selected[i].name)<=240);assert.equal(w.bindings[selected[i].serverPath],files[i].id);
   assert.equal(await selected[i].text(),files[i].id);
  }
  const bindings=writes.at(-1).fileBindings;
  const {w:reloaded}=fixture(files,bindings);await reloaded.hydrate(()=>{});
  // Reversing selection must not reassign the persisted names.
  const again=await reloaded.select([...files].reverse());
  assert.deepEqual(again.map(f=>f.serverPath),selected.map(f=>f.serverPath).reverse());
 }
});

test('collision with a flat Downloads reservation shortens the stem before adding the suffix',async()=>{
 const name='a'.repeat(236)+'.stl',model=file(first,name);
 const {w}=fixture([model,file(saved,'a'.repeat(236)+'.3mf')],{['Downloads/'+'a'.repeat(236)+'.3mf']:saved});
 await w.hydrate(()=>{});const [selected]=await w.select([model]);
 assert.equal(selected.name,'a'.repeat(232)+' (3).stl');
 assert.equal(w.bindings['Downloads/'+'a'.repeat(236)+'.3mf'],saved);
 assert.equal(w.bindings[selected.serverPath],first);
});

test('a numeric user stem cannot exhaust the restored-extension byte budget',async()=>{
 const model={...file(first,' ('+'1'.repeat(237)+')'),runtimeName:first+'__part.stl'};
 const {w}=fixture([model]);await w.hydrate(()=>{});const [selected]=await w.select([model]);
 assert.ok(Buffer.byteLength(selected.name)<=240);
 assert.ok(selected.name.endsWith('.stl'));assert.equal(await selected.text(),first);
 assert.equal(w.catalog.get(first).name,model.name);
});
