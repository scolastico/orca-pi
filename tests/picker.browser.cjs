const {startHost,launch,localContext}=require('./browser-helper.cjs');
const {test}=require('node:test');const assert=require('node:assert/strict');
test('native picker seam offers server files, honors cancel, and returns canonical Files without re-upload',async()=>{
 const fixture=await startHost(),origin=fixture.origin;const b=await launch();
 try{
 const context=await localContext(b,origin);const p=await context.newPage();
 await p.route('**/orcaslicer.js',async route=>{await p.evaluate(()=>{Module.noInitialRun=true;Module.onRuntimeInitialized=()=>{Module.testReady=true}});await route.continue()});
 await p.goto(origin+'/orca/2.3.2-oto34s4/');await p.waitForFunction(()=>Module.testReady);
 const form=new FormData();form.append('files',new File(['mesh bytes'],'picker-check.STL'));const uploaded=await fetch(origin+'/api/v1/files',{method:'POST',body:form});assert.equal(uploaded.status,201);const meta=(await uploaded.json()).files[0];
 await p.evaluate(async file=>{const w=Module.serverWorkspace;let view=await w.folder();const folder=await w.mutate('folders',null,{parentId:'root',name:'Parts'},view.etag);view=await w.folder();await w.mutate('files',file.id,{parentId:folder.id,name:file.name},view.etag)},meta);
 let uploads=0;p.on('request',r=>{if(r.method()==='POST'&&r.url().endsWith('/api/v1/files'))uploads++});
 await p.evaluate(()=>{
  const input=document.createElement('input');input.type='file';input.accept='.stl';input.multiple=true;document.body.appendChild(input);
  window.pickerResult=new Promise(resolve=>{input.onchange=async()=>resolve({name:'Uploads/'+input.files[0].name,text:new TextDecoder().decode(await input.files[0].arrayBuffer())});input.oncancel=()=>resolve('cancel')});input.click();
 });
 await p.getByRole('dialog',{name:'Server files'}).waitFor();
 await p.getByRole('button',{name:'Folder Parts',exact:true}).click();
 await p.getByRole('button',{name:'Rename picker-check.STL',exact:true}).click();await p.getByLabel('New name',{exact:true}).fill('renamed.backup');await p.getByRole('button',{name:'Apply rename',exact:true}).click();
 await p.getByText('renamed.backup',{exact:true}).waitFor();
 await p.locator(`input[data-file-id="${meta.id}"]`).check();await p.getByRole('button',{name:'Open selected'}).click();
 assert.deepEqual(await p.evaluate(()=>pickerResult),{name:'Uploads/.server/'+meta.id+'/renamed.STL',text:'mesh bytes'});assert.equal(uploads,0);
 await p.evaluate(()=>{const input=document.createElement('input');input.type='file';input.accept='.3mf';window.pickerCancel=new Promise(r=>input.oncancel=()=>r(true));input.click()});
 await p.getByRole('dialog',{name:'Server files'}).waitFor();await p.getByRole('button',{name:'Cancel',exact:true}).click();assert.equal(await p.evaluate(()=>pickerCancel),true);
 }finally{await b.close();await fixture.close()}
});

test('incompatible committed drop cancels once, stays recoverable, and does not block a later batch after Skip',async()=>{
 const fixture=await startHost(),origin=fixture.origin;const b=await launch();
 try{
 const context=await localContext(b,origin);const p=await context.newPage();
 await p.route('**/orcaslicer.js',async route=>{await p.evaluate(()=>{Module.noInitialRun=true;Module.onRuntimeInitialized=()=>{Module.testReady=true}});await route.continue()});
 await p.goto(origin+'/orca/2.3.2-oto34s4/');await p.waitForFunction(()=>Module.testReady);
 // Isolate the browser adapter: the native UI/mesh path has its own real-WASM test.
 await p.evaluate(()=>{
  window.importInvocations=0;window.receivedFile=new Promise(resolve=>window.fileReceived=resolve);
  Module.wxRunning=()=>true;Module.wxPage={gl:{},post(packet){if(packet.t!=='keydown')return;importInvocations++;
   const input=document.createElement('input');input.type='file';input.accept='.stl';input.multiple=true;
   input.onchange=()=>fileReceived(input.files[0].name);queueMicrotask(()=>input.click());
  }};Module.print('Running app');
  const transfer=new DataTransfer();transfer.items.add(new File(['mesh'],'part.stl'));transfer.items.add(new File(['text'],'notes.txt'));
  window.dispatchEvent(new DragEvent('drop',{bubbles:true,dataTransfer:transfer}));
 });
 await p.getByRole('button',{name:'Upload and open',exact:true}).click();
 await p.getByRole('dialog',{name:'Server files'}).waitFor();await p.getByRole('button',{name:'Cancel',exact:true}).click();
 await p.waitForFunction(()=>Module.serverWorkspace.imports.blocked&&!document.querySelector('dialog'));
 assert.equal(await p.evaluate(()=>importInvocations),1);
 await p.getByRole('button',{name:'Skip automatic open',exact:true}).click();
 await p.evaluate(()=>{const transfer=new DataTransfer();transfer.items.add(new File(['mesh'],'next.stl'));window.dispatchEvent(new DragEvent('drop',{bubbles:true,dataTransfer:transfer}))});
 await p.getByRole('button',{name:'Upload and open',exact:true}).click();
 assert.match(await p.evaluate(()=>receivedFile),/^\.server\/f_[a-f0-9]{32}\/next\.stl$/);
 assert.equal(await p.evaluate(()=>importInvocations),2);
 const files=(await (await fetch(origin+'/api/v1/files')).json()).files;assert.equal(files.length,3,'skipping opening must keep all committed bytes');
 }finally{await b.close();await fixture.close()}
});

test('Retry acknowledges pending config then dispatches a queued drop without native DOM changes',async()=>{
 const fixture=await startHost(),origin=fixture.origin;const b=await launch();
 try{
 const context=await localContext(b,origin);const p=await context.newPage();
 await p.route('**/orcaslicer.js',async route=>{await p.evaluate(()=>{Module.noInitialRun=true;Module.onRuntimeInitialized=()=>{Module.testReady=true}});await route.continue()});
 let fail=true;await context.route('**/api/v1/config',route=>route.request().method()==='PUT'&&fail?route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:{message:'unavailable'}})}):route.continue());
 await p.goto(origin+'/orca/2.3.2-oto34s4/');await p.waitForFunction(()=>Module.testReady);
 await p.evaluate(()=>{window.importInvocations=0;Module.wxRunning=()=>true;Module.wxPage={gl:{},post(packet){if(packet.t==='keydown')importInvocations++}};Module.print('Running app');localStorage.setItem('retry-check','pending')});
 await p.waitForFunction(()=>Module.serverWorkspace.error?.status===503);
 await p.evaluate(()=>{const transfer=new DataTransfer();transfer.items.add(new File(['mesh'],'retry.stl'));window.dispatchEvent(new DragEvent('drop',{bubbles:true,dataTransfer:transfer}))});
 await p.getByRole('button',{name:'Upload and open',exact:true}).click();
 await p.waitForFunction(()=>Module.serverWorkspace.imports.queue[0]?.files);
 assert.equal(await p.evaluate(()=>importInvocations),0);
 fail=false;await p.getByRole('button',{name:'Retry',exact:true}).click();await p.waitForFunction(()=>importInvocations===1);
 assert.equal((await (await fetch(origin+'/api/v1/config')).json()).storage['retry-check'],'pending');
 }finally{await b.close();await fixture.close()}
});

test('Files management browses folders, stages chosen upload names and never invokes native import',async()=>{
 const fixture=await startHost(),origin=fixture.origin,b=await launch();
 try{
 const context=await localContext(b,origin),p=await context.newPage();
 await p.route('**/orcaslicer.js',async route=>{await p.evaluate(()=>{Module.noInitialRun=true;Module.onRuntimeInitialized=()=>{Module.testReady=true}});await route.continue()});
 await p.goto(origin+'/');await p.waitForFunction(()=>Module.testReady);
 await p.getByRole('button',{name:'Files',exact:true}).click();
 const dialog=p.getByRole('dialog',{name:'Server files'});await dialog.waitFor();
 await dialog.getByLabel('Folder name',{exact:true}).fill('Models');await dialog.getByRole('button',{name:'Create folder',exact:true}).click();
 await dialog.getByRole('button',{name:'Folder Models',exact:true}).click();
 const chooser=p.waitForEvent('filechooser');await dialog.getByRole('button',{name:'Upload',exact:true}).click();
 await (await chooser).setFiles({name:'original.stl',mimeType:'model/stl',buffer:Buffer.from('mesh bytes')});
 await dialog.getByLabel('Upload filename 1', {exact:true}).fill('chosen.stl');
 await dialog.getByRole('button',{name:'Upload files',exact:true}).click();
 await dialog.getByText('chosen.stl',{exact:true}).waitFor();
 const files=(await (await fetch(origin+'/api/v1/files')).json()).files;
 assert.equal(files.length,1);assert.equal(files[0].name,'chosen.stl');assert.notEqual(files[0].parentId,'root');
 assert.equal(await p.evaluate(()=>Module.serverWorkspace.imports.length),0);
 await dialog.getByRole('button',{name:'Rename chosen.stl',exact:true}).click();
 await dialog.getByLabel('New name',{exact:true}).fill('renamed.stl');await dialog.getByRole('button',{name:'Apply rename',exact:true}).click();
 await dialog.getByText('renamed.stl',{exact:true}).waitFor();
 await dialog.getByRole('button',{name:'Move renamed.stl',exact:true}).click();
 const destination=p.getByRole('dialog',{name:'Choose destination folder'});await destination.getByRole('button',{name:'Home',exact:true}).click();
 await destination.getByRole('button',{name:'Move here',exact:true}).click();
 await dialog.getByRole('button',{name:'Home',exact:true}).click();await dialog.getByText('renamed.stl',{exact:true}).waitFor();
 const moved=(await (await fetch(origin+'/api/v1/files')).json()).files[0];assert.equal(moved.id,files[0].id);assert.equal(moved.parentId,'root');
 const rejected=p.waitForEvent('dialog').then(dialog=>dialog.dismiss());await dialog.getByRole('button',{name:'Delete renamed.stl',exact:true}).click({noWaitAfter:true});await rejected;
 assert.equal((await (await fetch(origin+'/api/v1/files')).json()).files.length,1);
 const confirmed=p.waitForEvent('dialog').then(dialog=>dialog.accept());await dialog.getByRole('button',{name:'Delete renamed.stl',exact:true}).click({noWaitAfter:true});await confirmed;
 await dialog.getByText('No files in this folder.',{exact:true}).waitFor();
 assert.equal((await (await fetch(origin+'/api/v1/files')).json()).files.length,0);
 await dialog.getByRole('button',{name:'Folder Models',exact:true}).click();
 await dialog.getByLabel('Folder name',{exact:true}).fill('Nested');await dialog.getByRole('button',{name:'Create folder',exact:true}).click();
 await dialog.getByRole('button',{name:'Folder Nested',exact:true}).waitFor();await dialog.getByRole('button',{name:'Home',exact:true}).click();
 const nonempty=p.waitForEvent('dialog').then(dialog=>dialog.accept());await dialog.getByRole('button',{name:'Delete Models',exact:true}).click();await nonempty;
 await dialog.getByRole('alert').filter({hasText:/move or delete its children first/i}).waitFor();
 await dialog.getByRole('button',{name:'Folder Models',exact:true}).waitFor();
 await dialog.getByRole('button',{name:'Close',exact:true}).click();
 }finally{await b.close();await fixture.close()}
});

test('drops choose destination and names before a durable batch, cancellation leaves no upload',async()=>{
 const fixture=await startHost(),origin=fixture.origin,b=await launch();
 try{
 const context=await localContext(b,origin),p=await context.newPage();
 await p.route('**/orcaslicer.js',async route=>{await p.evaluate(()=>{Module.noInitialRun=true;Module.onRuntimeInitialized=()=>{Module.testReady=true}});await route.continue()});
 await p.goto(origin+'/');await p.waitForFunction(()=>Module.testReady);
 await p.evaluate(()=>{window.importInvocations=0;Module.wxRunning=()=>true;Module.wxPage={gl:{},post(packet){if(packet.t==='keydown')importInvocations++}};Module.print('Running app')});
 const drop=names=>p.evaluate(names=>{const transfer=new DataTransfer();names.forEach(name=>transfer.items.add(new File(['mesh'],name)));window.dispatchEvent(new DragEvent('drop',{dataTransfer:transfer,bubbles:true}))},names);
 await drop(['cancel.stl']);let dialog=p.getByRole('dialog',{name:'Server files'});await dialog.waitFor();
 assert.equal((await (await fetch(origin+'/api/v1/files')).json()).files.length,0);
 await dialog.getByRole('button',{name:'Cancel',exact:true}).click();await p.waitForFunction(()=>Module.serverWorkspace.imports.length===0);
 assert.equal((await (await fetch(origin+'/api/v1/files')).json()).files.length,0);
 await drop(['one.stl','two.stl']);await dialog.waitFor();await drop(['third.stl']);await dialog.getByRole('region',{name:'Queued uploads'}).getByText('third.stl',{exact:true}).waitFor();
 await dialog.getByLabel('Folder name',{exact:true}).fill('Drop folder');await dialog.getByRole('button',{name:'Create folder',exact:true}).click();await dialog.getByRole('button',{name:'Folder Drop folder',exact:true}).click();
 await dialog.getByLabel('Upload filename 1',{exact:true}).fill('edited.stl');
 await dialog.getByRole('button',{name:'Upload and open',exact:true}).click();
 await p.waitForFunction(()=>document.querySelector('.server-staged input')?.value==='third.stl');assert.equal(await dialog.getByLabel('Upload filename 1',{exact:true}).inputValue(),'third.stl');await dialog.getByText('edited.stl',{exact:true}).waitFor();await dialog.getByText('two.stl',{exact:true}).waitFor();
 const files=(await (await fetch(origin+'/api/v1/files')).json()).files;assert.deepEqual(files.map(f=>f.name).sort(),['edited.stl','two.stl']);assert.equal(files[0].parentId,files[1].parentId);assert.notEqual(files[0].parentId,'root');
 assert.equal(await p.evaluate(()=>importInvocations),0,'finish queued destination choices before automatic native open');
 await dialog.getByRole('button',{name:'Cancel',exact:true}).click();
 await p.waitForFunction(()=>importInvocations===1);assert.equal(await p.evaluate(()=>Module.serverWorkspace.imports.length),1);
 }finally{await b.close();await fixture.close()}
});

test('unknown project URL stays visible and reports an actionable error without opening a different project',async()=>{
 const fixture=await startHost(),origin=fixture.origin,b=await launch();
 try{
 const context=await localContext(b,origin),p=await context.newPage();
 await p.route('**/orcaslicer.js',async route=>{await p.evaluate(()=>{Module.noInitialRun=true;Module.onRuntimeInitialized=()=>{Module.testReady=true}});await route.continue()});
 await p.goto(origin+'/#project=f_missing');await p.waitForFunction(()=>Module.testReady);
 await p.evaluate(()=>{window.importInvocations=0;Module.wxRunning=()=>true;Module.wxPage={gl:{},post(){importInvocations++}};Module.print('Running app')});
 await p.getByRole('alert').filter({hasText:/project is missing or deleted/i}).waitFor();
 assert.equal(new URL(p.url()).hash,'#project=f_missing');assert.equal(await p.evaluate(()=>Module.serverWorkspace.projectId),null);assert.equal(await p.evaluate(()=>importInvocations),0);
 await p.getByRole('button',{name:'Clear project link',exact:true}).click();assert.equal(new URL(p.url()).hash,'');
 }finally{await b.close();await fixture.close()}
});

test('Save As keeps prior project URL until the new server identity is acknowledged',async()=>{
 const fixture=await startHost(),origin=fixture.origin,b=await launch();let release;
 try{
 const context=await localContext(b,origin),p=await context.newPage();
 await p.route('**/orcaslicer.js',async route=>{await p.evaluate(()=>{Module.noInitialRun=true;Module.onRuntimeInitialized=()=>{Module.testReady=true}});await route.continue()});
 await p.goto(origin+'/');await p.waitForFunction(()=>Module.testReady);
 const form=new FormData();form.append('files',new File(['saved project'],'part - OrcaSlicer.3mf'));
 const metadata=(await (await fetch(origin+'/api/v1/files',{method:'POST',body:form})).json()).files[0];
 await p.evaluate(async file=>{
  const w=Module.serverWorkspace;const [selected]=await w.select([file]);window.selectedProjectPath=selected.serverPath;Module.print('Running app');
  w.projectReadClosed('/home/web_user/'+selectedProjectPath);document.title=selected.name.replace(/\.3mf$/i,'');
 },metadata);
 assert.equal(await p.evaluate(()=>Module.serverWorkspace.projectId),null,'a model 3MF source read/title alone does not establish a native project');
 await p.evaluate(async file=>{const path='/home/web_user/.OrcaSlicer/OrcaSlicer.conf';Module.FS.mkdirTree('/home/web_user/.OrcaSlicer');Module.FS.writeFile(path,new TextEncoder().encode(JSON.stringify({recent_projects:{'001':'/home/web_user/'+selectedProjectPath}})));await Module.serverWorkspace.flush();Module.serverWorkspace.projectSettled()},metadata);
 assert.equal(await p.evaluate(()=>Module.serverWorkspace.projectId),metadata.id,'a filename ending in the native application suffix still confirms its exact basename');
 let started;const request=new Promise(resolve=>started=resolve),gate=new Promise(resolve=>release=resolve);
 await context.route('**/api/v1/files',async route=>{if(route.request().method()==='POST'){started();await gate;}await route.continue()});
 await p.evaluate(()=>{Module.serverWorkspace.output('Downloads/part - OrcaSlicer.3mf',new Uint8Array([9]));document.title='part - OrcaSlicer - OrcaSlicer'});await request;
 assert.equal(new URL(p.url()).hash,'#project='+metadata.id);
 release();await p.waitForFunction(id=>Module.serverWorkspace.projectId&&Module.serverWorkspace.projectId!==id,metadata.id);
 const next=(await (await fetch(origin+'/api/v1/files')).json()).files.find(file=>file.id!==metadata.id&&file.name==='part - OrcaSlicer.3mf');
 assert.equal(new URL(p.url()).hash,'#project='+next.id);
 }finally{release?.();await b.close();await fixture.close()}
});

test('project fetch failure preserves requested link and opens nothing',async()=>{
 const fixture=await startHost(),origin=fixture.origin,b=await launch();
 try{
 const form=new FormData();form.append('files',new File(['saved project'],'saved.3mf'));
 const meta=(await (await fetch(origin+'/api/v1/files',{method:'POST',body:form})).json()).files[0];
 const context=await localContext(b,origin),p=await context.newPage();
 await p.route('**/orcaslicer.js',async route=>{await p.evaluate(()=>{Module.noInitialRun=true;Module.onRuntimeInitialized=()=>{Module.testReady=true}});await route.continue()});
 let reads=0;
 await p.route('**/files/'+meta.id+'/content',route=>{reads++;return route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:{message:'project storage unavailable'}})})});
 await p.goto(origin+'/#project='+meta.id);await p.waitForFunction(()=>Module.testReady);
 await p.evaluate(()=>{
  window.nativeChanges=0;Module.wxRunning=()=>true;Module.wxPage={gl:{},post(packet){if(packet.t!=='keydown')return;const input=document.createElement('input');input.type='file';input.accept='.3mf';input.onchange=()=>nativeChanges++;queueMicrotask(()=>input.click())}};Module.print('Running app');
 });
 await p.getByRole('alert').filter({hasText:/project storage unavailable/}).waitFor();
 assert.equal(new URL(p.url()).hash,'#project='+meta.id);assert.equal(await p.evaluate(()=>nativeChanges),0);assert.equal(reads,1);
 const retried=p.waitForResponse(response=>response.url().endsWith('/files/'+meta.id+'/content')&&response.status()===503);
 await p.getByRole('button',{name:'Retry project',exact:true}).click();await retried;
 await p.waitForFunction(()=>Module.serverWorkspace.imports.length===0&&!Module.serverWorkspace.importing);
 assert.equal(reads,2);assert.equal(await p.evaluate(()=>nativeChanges),0);
 }finally{await b.close();await fixture.close()}
});

test('changing or clearing a project link cancels superseded native opens while blocked',async()=>{
 const fixture=await startHost(),origin=fixture.origin,b=await launch();
 try{
 const form=new FormData();form.append('files',new File(['A'],'A.3mf'));form.append('files',new File(['B'],'B.3mf'));
 const [a,z]=(await (await fetch(origin+'/api/v1/files',{method:'POST',body:form})).json()).files;
 const context=await localContext(b,origin),p=await context.newPage();
 await p.route('**/orcaslicer.js',async route=>{await p.evaluate(()=>{Module.noInitialRun=true;Module.onRuntimeInitialized=()=>{Module.testReady=true}});await route.continue()});
 await p.goto(origin+'/#project='+a.id);await p.waitForFunction(()=>Module.testReady);
 await p.evaluate(()=>{window.importInvocations=0;document.body.style.cursor='wait';Module.wxRunning=()=>true;Module.wxPage={gl:{},post(){importInvocations++}};Module.print('Running app')});
 await p.waitForFunction(id=>Module.serverWorkspace.imports.queue[0]?.files[0].id===id,a.id);
 await p.evaluate(id=>location.hash='project='+id,z.id);
 await p.waitForFunction(id=>Module.serverWorkspace.imports.queue.at(-1)?.files[0].id===id,z.id);
 assert.deepEqual(await p.evaluate(()=>Module.serverWorkspace.imports.queue.map(slot=>slot.files[0].id)),[z.id]);
 await p.evaluate(()=>new Promise(resolve=>{window.addEventListener('hashchange',()=>queueMicrotask(resolve),{once:true});location.hash=''}));
 assert.equal(await p.evaluate(()=>Module.serverWorkspace.imports.length),0);
 await p.evaluate(()=>{document.body.style.cursor=''});assert.equal(await p.evaluate(()=>importInvocations),0);
 }finally{await b.close();await fixture.close()}
});

test('Move refuses stale source names after another device renames files or folders',async()=>{
 const fixture=await startHost(),origin=fixture.origin,b=await launch();
 try{
 const context=await localContext(b,origin),p=await context.newPage();
 await p.route('**/orcaslicer.js',async route=>{await p.evaluate(()=>{Module.noInitialRun=true;Module.onRuntimeInitialized=()=>{Module.testReady=true}});await route.continue()});
 await p.goto(origin+'/');await p.waitForFunction(()=>Module.testReady);
 const entries=await p.evaluate(async()=>{const w=Module.serverWorkspace;let view=await w.folder();const folder=await w.mutate('folders',null,{parentId:'root',name:'Source'},view.etag);view=await w.folder();const [file]=await w.upload([new File(['mesh'],'source.stl')],{parentId:'root',etag:view.etag});return [{...folder,kind:'folders'},{...file,kind:'files'}]});
 for(const item of entries){
  await p.getByRole('button',{name:'Files',exact:true}).click();const dialog=p.getByRole('dialog',{name:'Server files'});await dialog.getByRole('button',{name:'Move '+item.name,exact:true}).waitFor();
  const listing=await (await fetch(origin+'/api/v1/folders/root')).json();const tag='"'+listing.revision+'"';
  const changed=await fetch(origin+'/api/v1/'+item.kind+'/'+item.id,{method:'PATCH',headers:{'Content-Type':'application/json','If-Match':tag},body:JSON.stringify({parentId:'root',name:'remote-'+item.name})});assert.equal(changed.status,200);
  await dialog.getByRole('button',{name:'Move '+item.name,exact:true}).click();const destination=p.getByRole('dialog',{name:'Choose destination folder'});await destination.getByRole('button',{name:'Move here',exact:true}).click();
  await dialog.getByRole('alert').filter({hasText:/changed|refresh/i}).waitFor();
  const current=await (await fetch(origin+'/api/v1/folders/root')).json();assert.equal(current[item.kind].find(entry=>entry.id===item.id).name,'remote-'+item.name);
  await dialog.getByRole('button',{name:'Close',exact:true}).click();
 }
 }finally{await b.close();await fixture.close()}
});

test('deleted native output offers explicit byte-preserving download recovery',async()=>{
 const fixture=await startHost(),origin=fixture.origin,b=await launch();
 try{
 const context=await localContext(b,origin),p=await context.newPage();
 await p.route('**/orcaslicer.js',async route=>{await p.evaluate(()=>{Module.noInitialRun=true;Module.onRuntimeInitialized=()=>{Module.testReady=true}});await route.continue()});
 await p.goto(origin+'/');await p.waitForFunction(()=>Module.testReady);
 await p.evaluate(()=>{const w=Module.serverWorkspace;w.deletedPaths.add('Downloads/deleted.3mf');w.output('Downloads/deleted.3mf',new Uint8Array([0,255,1]))});
 await p.waitForFunction(()=>Module.serverWorkspace.error?.status===412);
 const downloading=p.waitForEvent('download');await p.getByRole('button',{name:'Download pending files',exact:true}).click();const downloaded=await downloading;
 assert.equal(downloaded.suggestedFilename(),'deleted.3mf');assert.deepEqual([...require('node:fs').readFileSync(await downloaded.path())],[0,255,1]);
 assert.equal(await p.evaluate(()=>Module.serverWorkspace.error.status),412);assert.equal(await p.evaluate(()=>Module.serverWorkspace.outputs.length),1);
 }finally{await b.close();await fixture.close()}
});

test('superseded project fetch cannot feed an old input or delay the next native Open',async()=>{
 const fixture=await startHost(),origin=fixture.origin,b=await launch();let release;
 try{
 const form=new FormData();form.append('files',new File(['A'],'A.3mf'));form.append('files',new File(['B'],'B.3mf'));
 const [a,z]=(await (await fetch(origin+'/api/v1/files',{method:'POST',body:form})).json()).files;
 const context=await localContext(b,origin),p=await context.newPage();
 await p.route('**/orcaslicer.js',async route=>{await p.evaluate(()=>{Module.noInitialRun=true;Module.onRuntimeInitialized=()=>{Module.testReady=true}});await route.continue()});
 let started;const request=new Promise(resolve=>started=resolve),gate=new Promise(resolve=>release=resolve);
 await p.route('**/files/'+a.id+'/content',async route=>{started();await gate;await route.continue()});
 await p.goto(origin+'/#project='+a.id);await p.waitForFunction(()=>Module.testReady);
 await p.evaluate(()=>{window.opened=[];Module.wxRunning=()=>true;Module.wxPage={gl:{},post(packet){if(packet.t!=='keydown')return;const input=document.createElement('input');input.type='file';input.accept='.3mf';input.onchange=()=>opened.push(input.files[0].name);queueMicrotask(()=>input.click())}};Module.print('Running app')});
 await request;await p.evaluate(id=>location.hash='project='+id,z.id);
 await p.waitForFunction(id=>Module.serverWorkspace.imports.queue.at(-1)?.files[0].id===id,z.id);release();
 await p.waitForFunction(()=>opened.length===1);assert.deepEqual(await p.evaluate(()=>opened),['.server/'+z.id+'/'+z.name]);assert.equal(new URL(p.url()).hash,'#project='+z.id);
 }finally{release?.();await b.close();await fixture.close()}
});

test('Files management downloads a file and moves or deletes several selected entries at once',async()=>{
 const fixture=await startHost(),origin=fixture.origin,b=await launch();
 try{
 const context=await localContext(b,origin),p=await context.newPage();
 await p.route('**/orcaslicer.js',async route=>{await p.evaluate(()=>{Module.noInitialRun=true;Module.onRuntimeInitialized=()=>{Module.testReady=true}});await route.continue()});
 await p.goto(origin+'/');await p.waitForFunction(()=>Module.testReady);
 const form=new FormData();for(const name of ['a.gcode','b.gcode','c.gcode'])form.append('files',new File(['bytes of '+name],name));
 assert.equal((await fetch(origin+'/api/v1/files',{method:'POST',body:form})).status,201);
 const listed=async()=>(await (await fetch(origin+'/api/v1/files')).json()).files;
 await p.getByRole('button',{name:'Files',exact:true}).click();
 const dialog=p.getByRole('dialog',{name:'Server files'});await dialog.waitFor();
 await dialog.getByLabel('Folder name',{exact:true}).fill('Done');await dialog.getByRole('button',{name:'Create folder',exact:true}).click();
 await dialog.getByRole('button',{name:'Folder Done',exact:true}).waitFor();
 // download: the browser receives the stored bytes under the file's name, and nothing changes on the server
 const downloading=p.waitForEvent('download');await dialog.getByRole('button',{name:'Download b.gcode',exact:true}).click();
 const download=await downloading;assert.equal(download.suggestedFilename(),'b.gcode');
 const chunks=[];for await(const chunk of await download.createReadStream())chunks.push(chunk);
 assert.equal(Buffer.concat(chunks).toString(),'bytes of b.gcode');assert.equal((await listed()).length,3);
 assert.equal(await dialog.getByRole('button',{name:'Download Done',exact:true}).count(),0,'folders offer no download');
 // without select mode there are no checkboxes and no bulk actions
 assert.equal(await dialog.getByRole('checkbox').count(),0);assert.equal(await dialog.getByRole('button',{name:'Move selected',exact:true}).isVisible(),false);
 await dialog.getByRole('button',{name:'Select multiple',exact:true}).click();
 await dialog.getByRole('checkbox',{name:'Select a.gcode',exact:true}).waitFor();
 assert.equal(await dialog.getByRole('button',{name:'Move selected',exact:true}).isDisabled(),true);
 assert.equal(await dialog.getByRole('button',{name:'Delete selected',exact:true}).isDisabled(),true);
 await dialog.getByRole('checkbox',{name:'Select a.gcode',exact:true}).check();await dialog.getByRole('checkbox',{name:'Select c.gcode',exact:true}).check();
 await dialog.getByText('2 selected',{exact:true}).waitFor();
 await dialog.getByRole('button',{name:'Move selected',exact:true}).click();
 const destination=p.getByRole('dialog',{name:'Choose destination folder'});await destination.getByRole('button',{name:'Folder Done',exact:true}).click();
 await destination.getByRole('button',{name:'Move here',exact:true}).click();await destination.waitFor({state:'detached'});
 await dialog.getByText('0 selected',{exact:true}).waitFor();
 let files=await listed();const folder=files.find(file=>file.name==='a.gcode').parentId;assert.notEqual(folder,'root');
 assert.deepEqual(files.map(file=>[file.name,file.parentId]).sort(),[['a.gcode',folder],['b.gcode','root'],['c.gcode',folder]]);
 assert.equal(await dialog.getByRole('checkbox',{name:'Select a.gcode',exact:true}).count(),0,'moved files left this folder');
 // a refused confirmation deletes nothing
 await dialog.getByRole('button',{name:'Folder Done',exact:true}).click();await dialog.getByRole('checkbox',{name:'Select a.gcode',exact:true}).waitFor();
 await dialog.getByRole('button',{name:'Select all',exact:true}).click();await dialog.getByText('2 selected',{exact:true}).waitFor();
 const rejected=p.waitForEvent('dialog').then(d=>{assert.match(d.message(),/2 items/);return d.dismiss()});await dialog.getByRole('button',{name:'Delete selected',exact:true}).click({noWaitAfter:true});await rejected;
 assert.equal((await listed()).length,3);
 const confirmed=p.waitForEvent('dialog').then(d=>d.accept());await dialog.getByRole('button',{name:'Delete selected',exact:true}).click({noWaitAfter:true});await confirmed;
 await dialog.getByText('No files in this folder.',{exact:true}).waitFor();
 files=await listed();assert.deepEqual(files.map(file=>file.name),['b.gcode']);
 // a folder and a file together; a folder that is not empty stops the batch and says how far it got
 await dialog.getByRole('button',{name:'Home',exact:true}).click();await dialog.getByRole('checkbox',{name:'Select Done',exact:true}).waitFor();
 await p.evaluate(async()=>{const w=Module.serverWorkspace;const view=await w.folder();const done=view.folders.find(folder=>folder.name==='Done');await w.mutate('folders',null,{parentId:done.id,name:'Inner'},view.etag)});
 await dialog.getByRole('button',{name:'Select all',exact:true}).click();await dialog.getByText('2 selected',{exact:true}).waitFor();
 const partial=p.waitForEvent('dialog').then(d=>d.accept());await dialog.getByRole('button',{name:'Delete selected',exact:true}).click({noWaitAfter:true});await partial;
 await dialog.getByRole('alert').filter({hasText:/Deleted 1 of 2/}).waitFor();
 assert.equal((await listed()).length,0);await dialog.getByRole('checkbox',{name:'Select Done',exact:true}).waitFor();
 await dialog.getByRole('button',{name:'Stop selecting',exact:true}).click();
 await dialog.getByRole('button',{name:'Delete Done',exact:true}).waitFor();assert.equal(await dialog.getByRole('checkbox').count(),0);
 await dialog.getByRole('button',{name:'Close',exact:true}).click();
 }finally{await b.close();await fixture.close()}
});
