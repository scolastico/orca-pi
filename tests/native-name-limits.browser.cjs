const {test}=require('node:test');
const assert=require('node:assert/strict');
const {Workspace}=require('../internal/overlay/web/server-core.js');
const {startHost,launch,localContext}=require('./browser-helper.cjs');

// Real API guard: generated formats can replace OR extend an imported suffix.
// A bound native path must keep routing to its canonical ID after adaptation.
test('generated output names fit the real API while exact paths and byte recovery survive reload',async()=>{
 const host=await startHost();
 const makeWorkspace=()=>new Workspace({fetch:(url,init)=>fetch(host.origin+url,init)});
 try{
  const w=makeWorkspace();await w.hydrate(()=>{});
  const paths=['Downloads/'+'a'.repeat(240)+'.3mf','Downloads/'+'界'.repeat(78)+'.gcode',
   'Downloads/'+'界'.repeat(78)+'.gcode.3mf','Downloads/'+'a'.repeat(240)+'.3mf.copy.3mf',
   'Downloads/'+'a'.repeat(232)+' (2).gcode','Downloads/'+'界'.repeat(78)+' (10).gcode.3mf'];
  const expected=['a'.repeat(236)+'.3mf','界'.repeat(78)+'.gcode',
   '界'.repeat(76)+'.gcode.3mf','a'.repeat(236)+'.3mf',
   'a'.repeat(230)+' (2).gcode','界'.repeat(75)+' (10).gcode.3mf'];
  // The gcode name above is exactly 240 bytes. All others require truncation.
  const ids=[];
  for(let i=0;i<paths.length;i++){
   w.output(paths[i],new Uint8Array([0,255,i]));
   assert.deepEqual([...new Uint8Array(await w.pendingFiles()[0].arrayBuffer())],[0,255,i]);
   await w.flush();ids.push(w.bindings[paths[i]]);
  }
  assert.equal(new Set(ids).size,paths.length,'equal adapted display names never imply shared identity');
  const files=await w.list();
  for(let i=0;i<ids.length;i++){
   assert.equal(files.find(f=>f.id===ids[i]).name,expected[i]);
   assert.deepEqual([...w.contents.get(ids[i])],[0,255,i]);
  }
  const reloaded=makeWorkspace();let restored;
  await reloaded.hydrate((snapshot,contents)=>{restored=contents});
  for(let i=0;i<ids.length;i++){
   assert.equal(reloaded.bindings[paths[i]],ids[i]);
   assert.deepEqual([...restored.find(f=>f.path===paths[i]).bytes],[0,255,i]);
   reloaded.output(paths[i],new Uint8Array([i,128,255]));await reloaded.flush();
   const response=await fetch(host.origin+'/api/v1/files/'+ids[i]+'/content');
   assert.deepEqual([...new Uint8Array(await response.arrayBuffer())],[i,128,255]);
  }
  assert.equal((await reloaded.list()).length,paths.length);
 }finally{await host.close()}
});

const mesh=`solid tetra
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
async function setup(page){
 await page.waitForFunction(()=>Module.serverWorkspace?.nativeReady);
 const home=await frameAt(page,'/homepage/');await home.getByText('New Project',{exact:true}).click();
 const welcome=await frameAt(page,'/guide/1/');await welcome.getByText('Get Started',{exact:true}).click();
 const region=await frameAt(page,'/guide/11/');await region.getByText('Europe',{exact:true}).click();await region.getByText('Next',{exact:true}).click();
 const printers=await frameAt(page,'/guide/21/');await printers.locator('[model="Bambu Lab A1"]').click();await printers.getByText('Next',{exact:true}).click();
 const filaments=await frameAt(page,'/guide/22/');await filaments.getByLabel('Generic PLA',{exact:true}).check();
 const configured=page.waitForResponse(r=>r.url().endsWith('/api/v1/config')&&r.request().method()==='PUT'&&r.status()===200&&r.request().postDataJSON().files.some(f=>f.path.endsWith('OrcaSlicer.conf')&&Buffer.from(f.dataBase64,'base64').toString().includes('Bambu Lab A1')));
 await filaments.getByText('Finish',{exact:true}).click();await configured;
 await page.waitForFunction(()=>![...document.querySelectorAll('.window.decorated')].some(e=>e.style.display!=='none'));
 await page.evaluate(()=>Module.serverWorkspace.flush());
}
async function importModel(page,file){
 await page.mouse.click(1000,800);
 await page.keyboard.press('Control+i');
 await page.getByRole('dialog',{name:'Server files'}).waitFor();
 await page.getByRole('dialog',{name:'Server files'}).getByRole('button',{name:'Home',exact:true}).click();
 if(file.parentId!=='root')await page.locator(`[data-entry-id="${file.parentId}"] .server-folder`).click();
 await page.locator(`input[data-file-id="${file.id}"]`).check();
 await page.getByRole('button',{name:'Open selected'}).click();
 await page.waitForFunction(()=>Module.serverWorkspace.nativeIdle&&!Module.serverWorkspace.importing&&document.title.startsWith('*'));
 await page.evaluate(()=>Module.serverWorkspace.flush());
}
function triangleCount(bytes){
 const {spawnSync}=require('node:child_process');
 const parsed=spawnSync('python3',['-c',`import io,sys,zipfile,xml.etree.ElementTree as ET
z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))
print(sum(len(ET.fromstring(z.read(n)).findall('.//{*}triangle')) for n in z.namelist() if n.endswith('.model')))`],{input:bytes,encoding:'utf8'});
 assert.equal(parsed.status,0,parsed.stderr);return Number(parsed.stdout.trim());
}
for(const scenario of ['rename','collision'])test(`real native Ctrl+S persists maximum-length ${scenario} names and fresh-device Save keeps canonical identity`,async()=>{
 const host=await startHost(),browser=await launch();
 try{
  const context=await localContext(browser,host.origin,{viewport:{width:1440,height:1000}}),page=await context.newPage();
  await page.goto(host.origin+'/');await setup(page);
  const source=await page.evaluate(async({scenario,mesh})=>{
   const w=Module.serverWorkspace;
   if(scenario==='rename'){
    const [model]=await w.upload([new File([mesh],'part.stl')]);const view=await w.folder();
    return w.mutate('files',model.id,{parentId:'root',name:'a'.repeat(240)},view.etag);
   }
   const name='b'.repeat(236)+'.stl';
   const [first]=await w.upload([new File([mesh],name)]);
   let view=await w.folder();const folder=await w.mutate('folders',null,{parentId:'root',name:'Other'},view.etag);
   view=await w.folder(folder.id);const [second]=await w.upload([new File([mesh],name)],{parentId:folder.id,etag:view.etag});
   await w.select([first]);return second;
  },{scenario,mesh});
  await importModel(page,source);
  const response=page.waitForResponse(r=>r.url().endsWith('/api/v1/files')&&r.request().method()==='POST');
  await page.mouse.click(1000,800);await page.keyboard.press('Control+s');
  const saved=await response;assert.equal(saved.status(),201,await saved.text());
  const project=(await saved.json()).files[0];
  assert.equal(project.name,scenario==='rename'?'a'.repeat(236)+'.3mf':'b'.repeat(232)+' (2).3mf');
  await page.waitForFunction(id=>!Module.serverWorkspace.pending&&Module.serverWorkspace.projectId===id,project.id);
  assert.equal(new URL(page.url()).hash,'#project='+project.id);
  const path=await page.evaluate(id=>Object.keys(Module.serverWorkspace.bindings).find(p=>p.startsWith('Downloads/')&&Module.serverWorkspace.bindings[p]===id),project.id);
  const durable=Buffer.from(await (await fetch(host.origin+'/api/v1/files/'+project.id+'/content')).arrayBuffer());
  const native=await page.evaluate(path=>[...Module.FS.readFile('/home/web_user/'+path)],path);
  assert.deepEqual([...durable],native);assert.equal(triangleCount(durable),4);
  const originals=(await (await fetch(host.origin+'/api/v1/files')).json()).files.filter(f=>f.id!==project.id);
  for(const file of originals)assert.equal(await (await fetch(host.origin+'/api/v1/files/'+file.id+'/content')).text(),mesh);
  await context.close();
  const fresh=await localContext(browser,host.origin,{viewport:{width:1440,height:1000}}),other=await fresh.newPage();
  await other.goto(host.origin+'/#project='+project.id);
  await other.waitForFunction(id=>Module.serverWorkspace?.nativeIdle&&Module.serverWorkspace.projectId===id,project.id);
  assert.deepEqual(await other.evaluate(path=>[...Module.FS.readFile('/home/web_user/'+path)],path),[...durable]);
  await importModel(other,source);
  const replaced=other.waitForResponse(r=>r.url().endsWith('/files/'+project.id+'/content')&&r.request().method()==='PUT');
  await other.mouse.click(1000,800);await other.keyboard.press('Control+s');
  assert.equal((await replaced).status(),200);
  await other.waitForFunction(()=>!Module.serverWorkspace.pending);
  assert.equal(new URL(other.url()).hash,'#project='+project.id);
  const updated=Buffer.from(await (await fetch(host.origin+'/api/v1/files/'+project.id+'/content')).arrayBuffer());
  assert.equal(triangleCount(updated),8);
  assert.equal((await (await fetch(host.origin+'/api/v1/files')).json()).files.length,originals.length+1);
  for(const file of originals)assert.equal(await (await fetch(host.origin+'/api/v1/files/'+file.id+'/content')).text(),mesh);
  await fresh.close();
 }finally{await browser.close();await host.close()}
});
