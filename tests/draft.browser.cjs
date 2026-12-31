const {test}=require('node:test');const assert=require('node:assert/strict');
const {startHost,launch,localContext}=require('./browser-helper.cjs');

// A 20 mm cube as text STL.
function cube(){
 const v=[[0,0,0],[20,0,0],[20,20,0],[0,20,0],[0,0,20],[20,0,20],[20,20,20],[0,20,20]],f=[[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,1,5],[0,5,4],[1,2,6],[1,6,5],[2,3,7],[2,7,6],[3,0,4],[3,4,7]];
 return 'solid cube\n'+f.map(t=>'facet normal 0 0 0\nouter loop\n'+t.map(i=>'vertex '+v[i].join(' ')).join('\n')+'\nendloop\nendfacet').join('\n')+'\nendsolid cube\n';
}
// An application configuration that has finished the setup wizard with a stock printer.
const CONF={app:{language:'en_US',region:'Europe'},filaments:['Anycubic Generic PLA'],firstguide:{finish:true},header:'OrcaSlicer 2.3.2',models:[{model:'Anycubic i3 Mega S',nozzle_diameter:'0.4',vendor:'Anycubic'}]};

test('an unsaved project survives a reload: it is saved as a hidden draft, linked in the address and offered by the program again',async()=>{
 const fixture=await startHost();const browser=await launch();
 try{
  const origin=fixture.origin,base=new URL(origin),api=origin+'/api/v1';
  const before=await fetch(api+'/config');const config=await before.json();
  const seeded=await fetch(api+'/config',{method:'PUT',headers:{'Content-Type':'application/json','If-Match':before.headers.get('etag')},
   body:JSON.stringify({files:[{path:'.OrcaSlicer/OrcaSlicer.conf',dataBase64:Buffer.from(JSON.stringify(CONF)).toString('base64'),mode:0o644,mtimeMs:Date.now()}],storage:config.storage||{},fileBindings:config.fileBindings||{}})});
  assert.equal(seeded.status,200);
  const context=await localContext(browser,base.origin,{viewport:{width:1400,height:900}});const page=await context.newPage();
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  const ready=()=>page.waitForFunction(()=>Module.serverWorkspace?.nativeReady,null,{timeout:180000});
  await page.goto(origin+'/');await ready();
  assert.equal(new URL(page.url()).hash,'');
  await page.evaluate(async stl=>{const w=Module.serverWorkspace;const files=await w.upload([new File([stl],'cube.stl')]);await w.imports.enqueue(files,{committed:true})},cube());
  await page.waitForFunction(()=>document.title.startsWith('*'),null,{timeout:120000});
  // The program writes its backup on its own schedule; the draft follows it.
  await page.waitForFunction(()=>new URLSearchParams(location.hash.slice(1)).get('draft'),null,{timeout:120000});
  const id=await page.evaluate(()=>new URLSearchParams(location.hash.slice(1)).get('draft'));
  assert.match(id,/^d_[a-f0-9]{32}$/);
  assert.equal((await fetch(api+'/drafts/'+id)).status,200);
  // Hidden: neither the flat list nor the folder view of the file browser shows it.
  const listed=JSON.stringify([await (await fetch(api+'/files')).json(),await (await fetch(api+'/folders/root')).json()]);
  assert.ok(!listed.includes(id)&&!/orcaslicer_model|\.3mf/.test(listed),listed);
  await page.reload();await ready();
  assert.equal(await page.evaluate(()=>new URLSearchParams(location.hash.slice(1)).get('draft')),id,'the link survives the reload');
  // The program's own question; answering Yes loads the unsaved project.
  // (The program draws its dialogs itself: its window is found by its frame, and Yes is the first of the two
  // buttons at the lower right.)
  const dialog=page.locator('.window.decorated').last();await dialog.waitFor({state:'visible',timeout:120000});
  const box=await dialog.boundingBox();await page.mouse.click(box.x+box.width-181,box.y+box.height-27);
  await page.waitForFunction(()=>document.title.startsWith('*'),null,{timeout:120000});
  // The restored project is backed up by the program again, with its object, and goes on under the same draft.
  await page.waitForFunction(()=>{
   const FS=Module.FS,found=[];const walk=path=>{let stat;try{stat=FS.lstat(path)}catch(e){return}if(FS.isDir(stat.mode)){for(const name of FS.readdir(path))if(name!=='.'&&name!=='..')walk(path+'/'+name)}else found.push(path)};
   const text=new TextDecoder().decode(FS.readFile('/home/web_user/.OrcaSlicer/OrcaSlicer.conf')).replace(/\n#[^\n]*\n?$/,'');
   const folder=JSON.parse(text).app.last_backup_path;walk(folder);
   return found.some(path=>path===folder+'/.3mf')&&found.some(path=>/\/3D\/Objects\/.+\.model$/.test(path));
  },null,{timeout:120000});
  assert.equal(await page.evaluate(()=>Module.serverWorkspace.draft.id),id);
  assert.deepEqual(errors,[]);
  await context.close();
 }finally{await browser.close();await fixture.close()}
});
