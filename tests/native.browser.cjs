const {test}=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');
const {startHost,launch,localContext,proxyBrowserLocation}=require('./browser-helper.cjs');
const entry='/';
const stl=`solid tetra
facet normal 0 0 -1
 outer loop
  vertex 0 0 0
  vertex 0 10 0
  vertex 10 0 0
 endloop
endfacet
facet normal 0 -1 0
 outer loop
  vertex 0 0 0
  vertex 10 0 0
  vertex 0 0 10
 endloop
endfacet
facet normal -1 0 0
 outer loop
  vertex 0 0 0
  vertex 0 0 10
  vertex 0 10 0
 endloop
endfacet
facet normal 1 1 1
 outer loop
  vertex 10 0 0
  vertex 0 10 0
  vertex 0 0 10
 endloop
endfacet
endsolid tetra
`;
async function frameAt(page,path){
 await page.waitForFunction(path=>[...document.querySelectorAll('iframe')].some(f=>{try{return f.contentDocument?.URL.includes(path)}catch{return false}}),path);
 return page.frames().find(frame=>frame.url().includes(path));
}
async function shortcut(page,key,code,keyCode,mods=1){
 if(key==='s'){await page.keyboard.press((mods&8?'Meta':'Control')+(mods&2?'+Shift':'')+'+s');return;}
 await page.evaluate(({key,code,keyCode,mods})=>{const now=performance.timeOrigin+performance.now();const packet={wx:'in',key,code,keyCode,which:keyCode,charCode:0,location:0,repeat:false,mods,ts:now,now};Module.wxPage.post({...packet,t:'keydown'});Module.wxPage.post({...packet,t:'keyup'})},{key,code,keyCode,mods});
}
test('native setup, Import mesh, durable drop and saved project work across independent devices',async()=>{
 const fixture=await startHost(),origin=fixture.origin,browser=await launch();const log=[];let releasePending;
 try{
 const context=await localContext(browser,origin,{viewport:{width:1440,height:1000}});await proxyBrowserLocation(context);const page=await context.newPage();
 const unexpectedDialogs=[];page.on('dialog',async dialog=>{unexpectedDialogs.push(dialog.type());await dialog.dismiss()});
 await page.addInitScript(()=>{window.unloadAttempts=0;window.addEventListener('beforeunload',()=>unloadAttempts++);window.saveEvents=[];window.addEventListener('keydown',e=>{if(e.code==='KeyS')saveEvents.push(e)},true)});
 page.on('console',message=>log.push(message.type()+': '+message.text()));page.on('pageerror',error=>log.push('PAGEERROR '+error.stack));
 await page.goto(origin+entry);await page.waitForFunction(()=>Module.serverWorkspace?.nativeReady);
 const navigation=await context.newCDPSession(page);await navigation.send('Page.enable');
 const mainFrame=(await navigation.send('Page.getFrameTree')).frameTree.frame.id,topNavigations=[];
 navigation.on('Page.frameRequestedNavigation',event=>{if(event.frameId===mainFrame)topNavigations.push({url:event.url,reason:event.reason})});
 const home=await frameAt(page,'/homepage/');
 await home.getByText('New Project',{exact:true}).waitFor({state:'visible'});
 fs.writeFileSync('.runtime/native-drop.stl',stl);
 const drag=await context.newCDPSession(page),homeBox=await home.getByText('New Project',{exact:true}).boundingBox();
 for(const type of ['dragEnter','dragOver','drop'])await drag.send('Input.dispatchDragEvent',{type,x:homeBox.x+homeBox.width/2,y:homeBox.y+homeBox.height/2,data:{items:[],files:[require('node:path').resolve('.runtime/native-drop.stl')],dragOperationsMask:1}});
 await page.getByRole('dialog',{name:'Server files'}).getByLabel('Upload filename 1',{exact:true}).waitFor();
 assert.equal((await (await fetch(origin+'/api/v1/files')).json()).files.length,0);
 await page.getByRole('button',{name:'Cancel',exact:true}).click();
 await home.getByText('New Project',{exact:true}).click();
 const welcome=await frameAt(page,'/guide/1/');await welcome.getByText('Get Started',{exact:true}).click();
 const region=await frameAt(page,'/guide/11/');await region.getByText('Europe',{exact:true}).click();await region.getByText('Next',{exact:true}).click();
 const printers=await frameAt(page,'/guide/21/');await printers.locator('[model="Bambu Lab A1"]').click();await printers.getByText('Next',{exact:true}).click();
 const filaments=await frameAt(page,'/guide/22/');await filaments.getByLabel('Generic PLA',{exact:true}).check();
 const nativeConfigSaved=page.waitForResponse(response=>response.url().endsWith('/api/v1/config')&&response.request().method()==='PUT'&&response.status()===200&&response.request().postDataJSON().files.some(file=>file.path.endsWith('OrcaSlicer.conf')&&Buffer.from(file.dataBase64,'base64').toString().includes('Bambu Lab A1')));
 await filaments.getByText('Finish',{exact:true}).click();await nativeConfigSaved;
 await page.waitForFunction(()=>![...document.querySelectorAll('.window.decorated')].some(e=>e.style.display!=='none'));
 await page.evaluate(()=>Module.serverWorkspace.flush());console.log('Native setup acknowledged');
 // Confirm a trusted drop on Home before any model/project has been opened.
 await page.mouse.click(20,52);await home.getByText('New Project',{exact:true}).waitFor({state:'visible'});
 fs.writeFileSync('.runtime/home-tetra.stl',stl);
 const emptyHomeBox=await home.getByText('New Project',{exact:true}).boundingBox();
 for(const type of ['dragEnter','dragOver','drop'])await drag.send('Input.dispatchDragEvent',{type,x:emptyHomeBox.x+emptyHomeBox.width/2,y:emptyHomeBox.y+emptyHomeBox.height/2,data:{items:[],files:[require('node:path').resolve('.runtime/home-tetra.stl')],dragOperationsMask:1}});
 await page.getByRole('button',{name:'Upload and open',exact:true}).click();await page.waitForFunction(()=>Module.serverWorkspace.imports.length===0&&Module.serverWorkspace.nativeIdle);
 const homeFile=(await (await fetch(origin+'/api/v1/files')).json()).files.find(file=>file.name==='home-tetra.stl');assert.ok(homeFile);
 await page.waitForFunction(name=>document.title.includes(name),homeFile.name.replace(/\.stl$/,''));console.log('Empty Home drop loaded first native mesh');
 const form=new FormData();form.append('files',new File([stl],'native-tetra.stl'));const upload=await fetch(origin+'/api/v1/files',{method:'POST',body:form});assert.equal(upload.status,201);const meta=(await upload.json()).files[0];
 await page.mouse.click(1000,800);await shortcut(page,'i','KeyI',73);await page.getByRole('dialog',{name:'Server files'}).waitFor();
 await page.locator(`input[data-file-id="${meta.id}"]`).check();await page.getByRole('button',{name:'Open selected'}).click();
 await page.waitForFunction(name=>document.title.includes(name),homeFile.name.replace(/\.stl$/,''));
 await page.waitForFunction(()=>Module.serverWorkspace.nativeIdle);
 assert.equal(new URL(page.url()).hash,'');assert.equal(await page.evaluate(()=>Module.serverWorkspace.projectId),null);
 console.log('Native Import title',await page.title());await page.screenshot({path:'.runtime/native-mesh.png'});
 // Save while the real native home webview holds browser and native focus.
 await page.mouse.click(20,52);await home.getByText('New Project',{exact:true}).waitFor({state:'visible'});
 await home.locator('body').click({position:{x:700,y:100}});
 await page.evaluate(()=>{window.saveKeys=0;const post=Module.wxPage.post;Module.wxPage.post=function(packet,...args){if(packet.t==='keydown'&&packet.code==='KeyS')saveKeys++;return post.call(this,packet,...args)}});
 const firstSaveWrites=[];const countFirstSave=request=>{if(request.method()==='POST'&&request.url().endsWith('/api/v1/files'))firstSaveWrites.push(request)};page.on('request',countFirstSave);
 await shortcut(page,'s','KeyS',83);
 await page.waitForFunction(()=>Object.keys(Module.serverWorkspace.bindings).some(path=>path.startsWith('Downloads/'))&&!Module.serverWorkspace.pending);
 const outputs=(await (await fetch(origin+'/api/v1/files')).json()).files.filter(file=>file.name.endsWith('.3mf'));
 assert.equal(outputs.length,1);assert.equal(outputs[0].name,'home-tetra.3mf');
 assert.equal(new URL(page.url()).hash,'#project='+outputs[0].id);
 page.off('request',countFirstSave);assert.equal(firstSaveWrites.length,1);
 assert.deepEqual(unexpectedDialogs,[]);assert.deepEqual(topNavigations,[]);
 assert.equal(await home.evaluate(()=>saveEvents.at(-1)?.defaultPrevented),true);assert.equal(await page.evaluate(()=>saveKeys),1);assert.equal(await page.evaluate(()=>unloadAttempts),0);assert.deepEqual(unexpectedDialogs,[]);
 await page.mouse.click(110,52);await page.waitForFunction(()=>Module.serverWorkspace.nativeIdle);
 console.log('Native project saved',outputs[0].name,outputs[0].size);
 const project=Buffer.from(await (await fetch(origin+'/api/v1/files/'+outputs[0].id+'/content')).arrayBuffer());
 function meshCounts(bytes){
  const {spawnSync}=require('node:child_process');
  const parsed=spawnSync('python3',['-c',`import io,sys,zipfile,json,xml.etree.ElementTree as ET
z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))
models=[ET.fromstring(z.read(n)) for n in z.namelist() if n.endswith('.model')]
print(json.dumps({'triangles':sum(len(m.findall('.//{*}triangle')) for m in models),'meshes':sum(len(m.findall('.//{*}mesh')) for m in models)}))`],{input:bytes,encoding:'utf8'});
  assert.equal(parsed.status,0,parsed.stderr);return JSON.parse(parsed.stdout);
 }
 function objectNames(bytes){
  const {spawnSync}=require('node:child_process');
  const result=spawnSync('python3',['-c',`import io,sys,zipfile,json,xml.etree.ElementTree as ET
z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))
root=ET.fromstring(z.read('Metadata/model_settings.config'))
print(json.dumps(sorted(m.attrib['value'] for m in root.findall('./object/metadata') if m.attrib.get('key')=='name')))`],{input:bytes,encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout);
 }
 assert.deepEqual(meshCounts(project),{triangles:8,meshes:2});
 assert.deepEqual(objectNames(project),['home-tetra.stl','native-tetra.stl']);console.log('Native mesh and readable object names verified from saved 3MF');
 let downloads=0;page.on('download',()=>downloads++);
 let releaseUpload,uploadStarted;const uploadGate=new Promise(resolve=>releaseUpload=resolve),started=new Promise(resolve=>uploadStarted=resolve);
 await context.route('**/api/v1/files*',async route=>{
  if(route.request().method()==='POST'){uploadStarted();await uploadGate;}await route.continue();
 });
 await page.evaluate(()=>{
  const style=document.body.style;let held=true,seenBusy=false,pending;
  Object.defineProperty(style,'cursor',{configurable:true,get(){return style.getPropertyValue('cursor')},set(value){
   if(value==='wait'){seenBusy=true;style.setProperty('cursor',value);}
   else if(held&&seenBusy){pending=value;window.nativeBusyClearRequested=true;}
   else style.setProperty('cursor',value);
  }});
  window.releaseNativeBusy=()=>{held=false;if(pending!==undefined)style.setProperty('cursor',pending)};
 });
 fs.writeFileSync('.runtime/dropped-tetra.stl',stl);
 for(const type of ['dragEnter','dragOver','drop'])await drag.send('Input.dispatchDragEvent',{type,x:1000,y:800,data:{items:[],files:[require('node:path').resolve('.runtime/dropped-tetra.stl')],dragOperationsMask:1}});
 await page.getByRole('button',{name:'Upload and open',exact:true}).click();
 await started;console.log('Drop upload held before acknowledgement');
 assert.equal(await page.evaluate(()=>Module.serverWorkspace.imports.armed),null);
 assert.equal(await page.evaluate(()=>Module.serverWorkspace.imports.queue[0].files),null);
 releaseUpload();
 await page.waitForFunction(()=>window.nativeBusyClearRequested);
 assert.equal(await page.evaluate(()=>Module.serverWorkspace.imports.length),1,'native import must stay pending through its busy lifecycle');
 await page.evaluate(()=>releaseNativeBusy());
 await page.waitForFunction(()=>Module.serverWorkspace.imports.length===0);
 const dropped=(await (await fetch(origin+'/api/v1/files?accept=.stl')).json()).files.find(file=>file.name==='dropped-tetra.stl');assert.ok(dropped);
 const replaced=page.waitForResponse(response=>response.url().endsWith('/files/'+outputs[0].id+'/content')&&response.request().method()==='PUT'&&response.status()===200);
 await page.waitForFunction(()=>document.title.startsWith('*'));
 await shortcut(page,'s','KeyS',83,8);await replaced;await page.evaluate(()=>Module.serverWorkspace.flush());
 let saved=Buffer.from(await (await fetch(origin+'/api/v1/files/'+outputs[0].id+'/content')).arrayBuffer());
 assert.deepEqual(meshCounts(saved),{triangles:12,meshes:3});assert.equal(new URL(page.url()).hash,'#project='+outputs[0].id);assert.equal(downloads,0);assert.equal(await page.evaluate(()=>saveKeys),2);assert.equal(await page.evaluate(()=>unloadAttempts),0);assert.deepEqual(unexpectedDialogs,[]);console.log('Durable drop loaded third native mesh; project replaced under original ID');
 const config=(await (await fetch(origin+'/api/v1/config')).json());
 const conf=Buffer.from(config.files.find(file=>file.path.endsWith('/OrcaSlicer.conf')).dataBase64,'base64').toString();

 assert.match(conf,/Bambu Lab A1/);assert.ok(conf.includes(outputs[0].name));
 assert.equal(config.fileBindings['Downloads/'+outputs[0].name],outputs[0].id);
 await page.evaluate(async id=>{const w=Module.serverWorkspace;let view=await w.folder();const folder=await w.mutate('folders',null,{parentId:'root',name:'Projects'},view.etag);view=await w.folder();await w.mutate('files',id,{parentId:folder.id,name:'Moved project.backup'},view.etag)},outputs[0].id);
 assert.equal(new URL(page.url()).hash,'#project='+outputs[0].id);
 await context.close();
 const fresh=await localContext(browser,origin,{viewport:{width:1440,height:1000}});await proxyBrowserLocation(fresh);const other=await fresh.newPage();other.on('console',message=>log.push('second '+message.type()+': '+message.text()));other.on('pageerror',error=>log.push('second PAGEERROR '+error.stack));
 let checkingReload=false;other.on('dialog',async dialog=>{if(checkingReload)return;unexpectedDialogs.push(dialog.type());await dialog.dismiss()});
 await other.addInitScript(()=>{window.unloadAttempts=0;window.addEventListener('beforeunload',()=>unloadAttempts++);window.saveEvents=[];window.addEventListener('keydown',e=>{if(e.code==='KeyS')saveEvents.push(e)},true)});
 await other.goto(origin+entry+'#project='+outputs[0].id);await other.waitForFunction(()=>Module.serverWorkspace?.nativeReady);
 assert.equal(await other.evaluate(path=>Module.FS.readFile('/home/web_user/'+path).length,'Downloads/'+outputs[0].name),saved.length);
 await other.waitForFunction(()=>document.title==='Moved project');
 await other.waitForFunction(()=>Module.serverWorkspace.nativeIdle);
 await other.mouse.click(1000,800);await shortcut(other,'i','KeyI',73);
 await other.getByRole('dialog',{name:'Server files'}).waitFor();await other.locator(`input[data-file-id="${dropped.id}"]`).check();await other.getByRole('button',{name:'Open selected'}).click();
 // Native writes the project's dirty title after it has loaded the added object.
 await other.waitForFunction(()=>!Module.serverWorkspace.importing&&document.title.startsWith('*'));
 const openedSaveWrites=[];const countOpenedSave=request=>{if(request.method()==='PUT'&&request.url().endsWith('/files/'+outputs[0].id+'/content'))openedSaveWrites.push(request)};other.on('request',countOpenedSave);
 const thirdSave=other.waitForResponse(response=>response.url().endsWith('/files/'+outputs[0].id+'/content')&&response.request().method()==='PUT'&&response.status()===200);
 await other.waitForFunction(()=>Module.serverWorkspace.nativeIdle);
 await other.mouse.click(138,18);await thirdSave;await other.evaluate(()=>Module.serverWorkspace.flush());
 await other.waitForFunction(()=>Module.serverWorkspace.nativeIdle&&!document.title.startsWith('*'));other.off('request',countOpenedSave);assert.equal(openedSaveWrites.length,1);
 saved=Buffer.from(await (await fetch(origin+'/api/v1/files/'+outputs[0].id+'/content')).arrayBuffer());
 assert.deepEqual(meshCounts(saved),{triangles:16,meshes:4});console.log('Fresh device restored moved project URL and imported server drop; four native meshes verified');
 await other.mouse.click(40,18);await other.waitForFunction(()=>[...document.querySelectorAll('.window.menu,.window.popup')].some(e=>e.style.display!=='none'));
 await other.mouse.move(130,201);await other.waitForFunction(()=>[...document.querySelectorAll('.window.menu,.window.popup')].filter(e=>e.style.display!=='none'&&e.getBoundingClientRect().width>0).length>1);
 const exported=other.waitForResponse(response=>response.url().endsWith('/api/v1/files')&&response.request().method()==='POST'&&response.status()===201);
 await other.mouse.click(360,205);const exportResponse=await exported;const exportMeta=(await exportResponse.json()).files[0];
 await other.evaluate(()=>Module.serverWorkspace.flush());assert.match(exportMeta.name,/\.stl$/i);
 const exportBytes=Buffer.from(await (await fetch(origin+'/api/v1/files/'+exportMeta.id+'/content')).arrayBuffer());
 assert.equal(exportBytes.readUInt32LE(80),16);assert.equal(exportBytes.length,84+16*50);
 assert.equal((await (await fetch(origin+'/api/v1/config')).json()).fileBindings['Downloads/'+exportMeta.name],exportMeta.id);
 console.log('Native Export produced durable binary STL with all 16 triangles');
 assert.equal(await other.evaluate(()=>Module.serverWorkspace.projectId),outputs[0].id);
 assert.equal(new URL(other.url()).hash,'#project='+outputs[0].id);
 await other.waitForFunction(()=>Module.serverWorkspace.nativeIdle);
 await other.evaluate(()=>{const w=Module.serverWorkspace,output=w.output.bind(w);w.output=(path,bytes)=>{if(/\.3mf$/i.test(path))window.nativeSaveAsOutput=path;return output(path,bytes)}});
 // Unlike Home's own shortcut handler, this pinned application document
 // relies on wx's generic frame forwarding. It must cancel the original event.
 await other.mouse.click(20,52);const saveFrame=await frameAt(other,'/homepage/');await saveFrame.getByText('New Project',{exact:true}).waitFor({state:'visible'});
 await saveFrame.goto(origin+'/orca/resources/web/model/index.html');await saveFrame.locator('body').evaluate(body=>{body.tabIndex=0;body.focus()});
 const saveAsWrites=[];const countSaveAs=request=>{if(request.method()==='POST'&&request.url().endsWith('/api/v1/files')||request.method()==='PUT'&&/\/files\/[^/]+\/content$/.test(request.url()))saveAsWrites.push(request)};other.on('request',countSaveAs);
 await shortcut(other,'s','KeyS',83,3);
 await other.waitForFunction(()=>window.nativeSaveAsOutput);
 await other.evaluate(()=>Module.serverWorkspace.flush());await other.waitForFunction(()=>Module.serverWorkspace.nativeIdle);
 other.off('request',countSaveAs);assert.equal(saveAsWrites.length,1);
 const saveAsId=await other.evaluate(()=>Module.serverWorkspace.bindings[window.nativeSaveAsOutput]);
 assert.equal(new URL(other.url()).hash,'#project='+saveAsId);
 assert.equal(await saveFrame.evaluate(()=>saveEvents.at(-1)?.defaultPrevented),true);await other.mouse.click(110,52);
 console.log('Native Save As acknowledged',await other.evaluate(()=>window.nativeSaveAsOutput));
 await other.mouse.click(40,18);
 await other.waitForFunction(()=>[...document.querySelectorAll('.window.menu,.window.popup')].some(e=>e.style.display!=='none'&&e.getBoundingClientRect().width>0));
 await other.mouse.click(90,44);
 await other.waitForFunction(()=>document.title.startsWith('Untitled')&&Module.serverWorkspace.projectId===null);
 assert.equal(new URL(other.url()).hash,'');console.log('Native New cleared project identity');
 await other.evaluate(async id=>{const w=Module.serverWorkspace;const files=await w.list();const file=files.find(file=>file.id===id);const view=await w.folder(file.parentId);await w.mutate('files',id,{parentId:file.parentId,name:'Moved project.3mf'},view.etag)},outputs[0].id);
 await other.waitForFunction(()=>Module.serverWorkspace.nativeIdle);await other.mouse.click(1000,800);await shortcut(other,'o','KeyO',79);
 await other.getByRole('dialog',{name:'Server files'}).waitFor();await other.getByRole('button',{name:'Folder Projects',exact:true}).click();await other.locator(`input[data-file-id="${outputs[0].id}"]`).check();await other.getByRole('button',{name:'Open selected'}).click();
 await other.waitForFunction(id=>Module.serverWorkspace.projectId===id,outputs[0].id);
 assert.equal(new URL(other.url()).hash,'#project='+outputs[0].id);console.log('Native Open set canonical project identity');
 // Real reload and close still warn while a server write awaits acknowledgement.
 let pendingStarted;const pendingRequest=new Promise(resolve=>pendingStarted=resolve),pendingGate=new Promise(resolve=>releasePending=resolve);
 await fresh.route('**/api/v1/config',async route=>{if(route.request().method()==='PUT'){pendingStarted();await pendingGate;}await route.continue()});
 await other.evaluate(()=>localStorage.setItem('pending-unload-check','unsaved'));await pendingRequest;
 assert.equal(await other.evaluate(()=>Module.serverWorkspace.pending),true);
 assert.equal(await other.evaluate(()=>unloadAttempts),0);assert.deepEqual(unexpectedDialogs,[]);checkingReload=true;
 const warning=other.waitForEvent('dialog').then(async dialog=>{assert.equal(dialog.type(),'beforeunload');await dialog.dismiss()});await Promise.all([warning,other.evaluate(()=>location.reload())]);
 const closeWarning=other.waitForEvent('dialog').then(async dialog=>{assert.equal(dialog.type(),'beforeunload');await dialog.dismiss()});await Promise.all([closeWarning,other.close({runBeforeUnload:true})]);
 assert.equal(other.isClosed(),false);assert.equal(await other.evaluate(()=>Module.serverWorkspace.pending),true);
 checkingReload=false;
 releasePending();await other.evaluate(()=>Module.serverWorkspace.flush());
 // The pinned save dialog has a flat Downloads namespace. Duplicate native
 // basenames need readable reservations as well as private import directories.
 const twins=await other.evaluate(async bytes=>{
  const w=Module.serverWorkspace, result=[];
  for(const name of ['Left','Right']){
   let view=await w.folder();const folder=await w.mutate('folders',null,{parentId:'root',name},view.etag);
   view=await w.folder(folder.id);
   const [model]=await w.upload([new File([bytes],'twin.stl')],{parentId:folder.id,etag:view.etag});
   result.push({folder,model});
  }
  await w.imports.enqueue(result.map(item=>item.model),{committed:true});return result;
 },stl);
 // Native asks whether a multi-file import should become one multipart object.
 // Wait for that dialog above its progress window, then choose separate objects.
 await other.waitForFunction(()=>[...document.querySelectorAll('.window.decorated')].filter(e=>e.style.display!=='none'&&e.getBoundingClientRect().width>0).length===2);
 await other.mouse.click(902,591);
 await other.waitForFunction(()=>Module.serverWorkspace.nativeIdle);
 await other.mouse.click(1000,800);
 const twinBatchWrite=other.waitForResponse(response=>response.url().endsWith('/files/'+outputs[0].id+'/content')&&response.request().method()==='PUT'&&response.status()===200);
 await shortcut(other,'s','KeyS',83);await twinBatchWrite;
 await other.waitForFunction(()=>!document.title.startsWith('*')&&!Module.serverWorkspace.pending);
 await other.evaluate(()=>Module.serverWorkspace.flush());
 const twinSaved=Buffer.from(await (await fetch(origin+'/api/v1/files/'+outputs[0].id+'/content')).arrayBuffer());
 assert.deepEqual(meshCounts(twinSaved),{triangles:24,meshes:6});
 assert.deepEqual(objectNames(twinSaved).filter(name=>name.startsWith('twin')),['twin (2).stl','twin.stl']);
 const twinPaths=await other.evaluate(ids=>Object.entries(Module.serverWorkspace.bindings).filter(([path,id])=>ids.includes(id)&&path.startsWith('Uploads/.server/')),twins.map(item=>item.model.id));
 assert.equal(twinPaths.length,2);assert.deepEqual(twinPaths.map(([path])=>path.split('/').at(-1)),['twin.stl','twin (2).stl']);
 const projects=await other.evaluate(async({twins,bytes})=>{
  const w=Module.serverWorkspace,result=[];
  for(const item of twins){const view=await w.folder(item.folder.id);const [project]=await w.upload([new File([new Uint8Array(bytes)],'Twin.3mf')],{parentId:item.folder.id,etag:view.etag});result.push(project)}
  return result;
 },{twins,bytes:[...twinSaved]});
 async function openTwin(file){
  await other.evaluate(file=>Module.serverWorkspace.imports.enqueue([file],{committed:true,project:true}),file);
  await other.waitForFunction(id=>Module.serverWorkspace.nativeIdle&&Module.serverWorkspace.projectId===id,file.id);
 }
 await openTwin(projects[0]);assert.equal((await other.title()).replace(/ - OrcaSlicer$/,''),'Twin');
 await openTwin(projects[1]);assert.equal((await other.title()).replace(/ - OrcaSlicer$/,''),'Twin (2)');
 assert.equal(new URL(other.url()).hash,'#project='+projects[1].id);
 const beforeFirst=Buffer.from(await (await fetch(origin+'/api/v1/files/'+projects[0].id+'/content')).arrayBuffer());
 await other.evaluate(file=>Module.serverWorkspace.imports.enqueue([file],{committed:true}),twins[0].model);
 await other.waitForFunction(()=>Module.serverWorkspace.nativeIdle&&document.title.startsWith('*'));
 const twinWrite=other.waitForResponse(response=>response.url().endsWith('/files/'+projects[1].id+'/content')&&response.request().method()==='PUT'&&response.status()===200);
 await other.mouse.click(1000,800);await shortcut(other,'s','KeyS',83);await twinWrite;await other.evaluate(()=>Module.serverWorkspace.flush());
 assert.deepEqual(Buffer.from(await (await fetch(origin+'/api/v1/files/'+projects[0].id+'/content')).arrayBuffer()),beforeFirst);
 assert.deepEqual(meshCounts(Buffer.from(await (await fetch(origin+'/api/v1/files/'+projects[1].id+'/content')).arrayBuffer())),{triangles:28,meshes:7});
 assert.equal(await other.evaluate(()=>unloadAttempts),2);assert.deepEqual(unexpectedDialogs,[]);
 await fresh.close();
 const last=await localContext(browser,origin,{viewport:{width:1440,height:1000}});await proxyBrowserLocation(last);const reloaded=await last.newPage();
 reloaded.on('dialog',async dialog=>{unexpectedDialogs.push(dialog.type());await dialog.dismiss()});
 await reloaded.addInitScript(()=>{window.unloadAttempts=0;window.addEventListener('beforeunload',()=>unloadAttempts++)});
 await reloaded.goto(origin+entry+'#project='+projects[1].id);
 await reloaded.waitForFunction(id=>Module.serverWorkspace?.nativeIdle&&Module.serverWorkspace.projectId===id,projects[1].id);
 assert.equal((await reloaded.title()).replace(/ - OrcaSlicer$/,''),'Twin (2)');
 await reloaded.evaluate(file=>Module.serverWorkspace.imports.enqueue([file],{committed:true}),twins[1].model);
 await reloaded.waitForFunction(()=>Module.serverWorkspace.nativeIdle&&document.title.startsWith('*'));
 const reloadedWrite=reloaded.waitForResponse(response=>response.url().endsWith('/files/'+projects[1].id+'/content')&&response.request().method()==='PUT'&&response.status()===200);
 await reloaded.mouse.click(1000,800);await shortcut(reloaded,'s','KeyS',83);await reloadedWrite;await reloaded.evaluate(()=>Module.serverWorkspace.flush());
 assert.deepEqual(Buffer.from(await (await fetch(origin+'/api/v1/files/'+projects[0].id+'/content')).arrayBuffer()),beforeFirst);
 assert.deepEqual(meshCounts(Buffer.from(await (await fetch(origin+'/api/v1/files/'+projects[1].id+'/content')).arrayBuffer())),{triangles:32,meshes:8});
 assert.equal(new URL(reloaded.url()).hash,'#project='+projects[1].id);
 assert.equal(await reloaded.evaluate(()=>unloadAttempts),0);assert.deepEqual(unexpectedDialogs,[]);
 console.log('Duplicate native selections and sequential same-name project opens retain canonical IDs through fresh-context Save');
 await last.close();

 }finally{releasePending?.();if(browser.contexts()[0]?.pages()[0])await browser.contexts()[0].pages()[0].screenshot({path:'.runtime/native-final.png'});fs.writeFileSync('.runtime/native-flow.log',log.join('\n'));await browser.close();await fixture.close();}
});
