const {test}=require('node:test');const assert=require('node:assert/strict');const {startHost,launch,localContext}=require('./browser-helper.cjs');
test('filesystem snapshot follows completed rename, permissions and deletion without traversing resource symlinks',async()=>{
 const fixture=await startHost(),origin=fixture.origin,browser=await launch();
 try{
 const context=await localContext(browser,origin),page=await context.newPage();
 await page.route('**/orcaslicer.js',async route=>{await page.evaluate(()=>{Module.noInitialRun=true;Module.onRuntimeInitialized=()=>{Module.testReady=true}});await route.continue()});
 await page.goto(origin+'/orca/2.3.2-oto34s4/');await page.waitForFunction(()=>Module.testReady);
 await page.evaluate(async()=>{
  const FS=Module.FS;FS.mkdirTree('/home/web_user/.OrcaSlicer/user/default/machine');
  FS.writeFile('/home/web_user/.OrcaSlicer/user/default/machine/example.json.tmp',new Uint8Array([0,255,1]));
  FS.rename('/home/web_user/.OrcaSlicer/user/default/machine/example.json.tmp','/home/web_user/.OrcaSlicer/user/default/machine/example.json');
  FS.chmod('/home/web_user/.OrcaSlicer/user/default/machine/example.json',384);FS.utime('/home/web_user/.OrcaSlicer/user/default/machine/example.json',1000,1000);
  FS.symlink('/orca/resources','/home/web_user/.OrcaSlicer/resource-link');
  await Module.serverWorkspace.flush();
 });
 let config=await (await fetch(origin+'/api/v1/config')).json();assert.deepEqual(config.files,[{path:'.OrcaSlicer/user/default/machine/example.json',dataBase64:'AP8B',mode:384,mtimeMs:1000}]);
 await page.evaluate(async()=>{Module.FS.unlink('/home/web_user/.OrcaSlicer/user/default/machine/example.json');await Module.serverWorkspace.flush()});
 config=await (await fetch(origin+'/api/v1/config')).json();assert.deepEqual(config.files,[]);
 }finally{await browser.close();await fixture.close();}
});

test('hydration rebases only bound native recents, retains legacy files and acknowledges readable aliases before startup',async()=>{
 const fixture=await startHost(),origin=fixture.origin,browser=await launch();let releaseAliasWrite;
 try{
 const form=new FormData();form.append('files',new File([new Uint8Array([0,255,42])],'legacy.3mf'));
 const [file]=(await (await fetch(origin+'/api/v1/files',{method:'POST',body:form})).json()).files;
 const old='Uploads/'+file.runtimeName;
 const configResponse=await fetch(origin+'/api/v1/config');
 const config=await configResponse.json();config.fileBindings={[old]:file.id};
 const conf={recent_projects:{'001':'/home/web_user/'+old,'002':'/home/web_user/Downloads/unrelated.3mf'},keep:'opaque prefix-like text '+file.runtimeName};
 config.files=[{path:'.OrcaSlicer/OrcaSlicer.conf',dataBase64:Buffer.from(JSON.stringify(conf)).toString('base64'),mode:384,mtimeMs:1234}];
 assert.equal((await fetch(origin+'/api/v1/config',{method:'PUT',headers:{'Content-Type':'application/json','If-Match':configResponse.headers.get('ETag')},body:JSON.stringify(config)})).status,200);
 const context=await localContext(browser,origin),page=await context.newPage();
 await page.route('**/orcaslicer.js',async route=>{await page.evaluate(()=>{Module.noInitialRun=true;Module.onRuntimeInitialized=()=>{Module.testReady=true}});await route.continue()});
 let failMigration=true;
 await page.route('**/api/v1/config',route=>{
  if(route.request().method()==='PUT'&&failMigration){failMigration=false;return route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:{message:'migration write unavailable'}})})}
  return route.continue();
 });
 await page.goto(origin+'/');await page.getByRole('status').filter({hasText:'Startup blocked'}).waitFor();
 assert.equal(await page.evaluate(()=>!!Module.testReady),false);assert.equal(await page.evaluate(()=>Module.serverWorkspace.pending),true);
 await page.getByRole('button',{name:'Retry',exact:true}).click();await page.waitForFunction(()=>Module.testReady);
 const saved=await (await fetch(origin+'/api/v1/config')).json();
 const migrated=JSON.parse(Buffer.from(saved.files[0].dataBase64,'base64'));
 assert.equal(migrated.recent_projects['001'],'/home/web_user/Uploads/.server/'+file.id+'/legacy.3mf');
 assert.equal(migrated.recent_projects['002'],conf.recent_projects['002']);assert.equal(migrated.keep,conf.keep);
 assert.equal(saved.fileBindings[old],file.id);assert.equal(saved.fileBindings['Uploads/.server/'+file.id+'/legacy.3mf'],file.id);
 assert.deepEqual(await page.evaluate(path=>[...Module.FS.readFile('/home/web_user/'+path)],old),[0,255,42]);
 assert.deepEqual([...new Uint8Array(await (await fetch(origin+'/api/v1/files/'+file.id+'/content')).arrayBuffer())],[0,255,42]);
 assert.equal(await page.evaluate(()=>Module.serverWorkspace.pending),false);
 let aliasWrites=0;page.on('request',request=>{if(request.method()==='PUT'&&request.url().endsWith('/files/'+file.id+'/content'))aliasWrites++});
 const readable='Uploads/.server/'+file.id+'/legacy.3mf';
 const aliasBytes=await page.evaluate(async({readable,old})=>{
  const w=Module.serverWorkspace;Module.FS.writeFile('/home/web_user/'+readable,new Uint8Array([9,8,7]));
  await w.flush();return [...Module.FS.readFile('/home/web_user/'+old)];
 },{readable,old});
 assert.deepEqual(aliasBytes,[9,8,7],'a prior native recent alias must see the latest saved bytes before any reload');
 let started;const writing=new Promise(resolve=>started=resolve),gate=new Promise(resolve=>releaseAliasWrite=resolve);let held=false;
 await page.route('**/files/'+file.id+'/content',async route=>{
  if(route.request().method()==='PUT'&&!held){held=true;started();await gate}
  await route.continue();
 });
 await page.evaluate(readable=>Module.FS.writeFile('/home/web_user/'+readable,new Uint8Array([2])),readable);await writing;
 assert.deepEqual(await page.evaluate(old=>[...Module.FS.readFile('/home/web_user/'+old)],old),[2],'pending native bytes are coherent before durable acknowledgement');
 await page.evaluate(old=>Module.FS.writeFile('/home/web_user/'+old,new Uint8Array([3])),old);
 assert.deepEqual(await page.evaluate(readable=>[...Module.FS.readFile('/home/web_user/'+readable)],readable),[3]);
 releaseAliasWrite();await page.evaluate(()=>Module.serverWorkspace.flush());
 assert.deepEqual(await page.evaluate(readable=>[...Module.FS.readFile('/home/web_user/'+readable)],readable),[3],'an older acknowledgement cannot revert the newer local alias');
 const response=await fetch(origin+'/api/v1/files/'+file.id+'/content');
 assert.deepEqual([...new Uint8Array(await response.arrayBuffer())],[3]);
 assert.equal((await fetch(origin+'/api/v1/files/'+file.id+'/content',{method:'PUT',headers:{'Content-Type':'application/octet-stream','If-Match':response.headers.get('ETag')},body:new Uint8Array([4,5,6])})).status,200);
 const refreshed=await page.evaluate(async({file,old,readable})=>{
  const w=Module.serverWorkspace,view=await w.folder(file.parentId);
  await w.mutate('files',file.id,{parentId:file.parentId,name:'renamed.3mf'},view.etag);
  const [selected]=await w.select([file]);
  return {name:selected.name,legacy:[...Module.FS.readFile('/home/web_user/'+old)],prior:[...Module.FS.readFile('/home/web_user/'+readable)],selected:[...new Uint8Array(await selected.arrayBuffer())]};
 },{file,old,readable});
 assert.deepEqual(refreshed,{name:'renamed.3mf',legacy:[4,5,6],prior:[4,5,6],selected:[4,5,6]});
 assert.equal(aliasWrites,3,'each native write persists once; synchronizing aliases never creates more writes');
 }finally{releaseAliasWrite?.();await browser.close();await fixture.close()}
});
