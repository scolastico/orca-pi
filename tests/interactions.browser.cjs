const {test}=require('node:test');
const assert=require('node:assert/strict');
const {startHost,launch,localContext}=require('./browser-helper.cjs');
async function earlyPage(browser,origin){
 const context=await localContext(browser,origin),page=await context.newPage();
 await page.addInitScript(()=>{window.keyResults=[];window.addEventListener('keydown',e=>{if(e.code==='KeyS')keyResults.push(e)},true)});
 await page.route('**/orcaslicer.js',async route=>{await page.evaluate(()=>{Module.noInitialRun=true;Module.onRuntimeInitialized=()=>{Module.testReady=true}});await route.continue()});
 await page.goto(origin+'/');await page.waitForFunction(()=>Module.testReady);return page;
}
async function drop(target,names){
 await target.evaluate(names=>{const transfer=new DataTransfer();names.forEach(name=>transfer.items.add(new File(['mesh'],name)));document.body.dispatchEvent(new DragEvent('drop',{dataTransfer:transfer,bubbles:true,cancelable:true}))},names);
}
test('local chooser cancel preserves current folder and staged names; nested Escape closes only destination',async()=>{
 const fixture=await startHost(),browser=await launch();
 try{
 const page=await earlyPage(browser,fixture.origin);
 await page.getByRole('button',{name:'Files',exact:true}).click();const dialog=page.getByRole('dialog',{name:'Server files'});
 await dialog.getByLabel('Folder name',{exact:true}).fill('Parts');await dialog.getByRole('button',{name:'Create folder',exact:true}).click();await dialog.getByRole('button',{name:'Folder Parts',exact:true}).click();
 const chooser=page.waitForEvent('filechooser');await dialog.getByRole('button',{name:'Upload',exact:true}).click();await (await chooser).setFiles({name:'one.stl',mimeType:'model/stl',buffer:Buffer.from('mesh')});
 await dialog.getByLabel('Upload filename 1',{exact:true}).fill('edited.stl');
 // Chromium's chooser emits this bubbling event when user dismisses it.
 await dialog.locator('input[type=file]').dispatchEvent('cancel',{bubbles:true});
 assert.equal(await dialog.isVisible(),true);assert.equal(await dialog.getByLabel('Upload filename 1',{exact:true}).inputValue(),'edited.stl');
 await dialog.getByRole('button',{name:'Upload files',exact:true}).click();await dialog.getByText('edited.stl',{exact:true}).waitFor();
 await dialog.getByRole('button',{name:'Move edited.stl',exact:true}).click();const destination=page.getByRole('dialog',{name:'Choose destination folder'});await destination.getByRole('button',{name:'Move here',exact:true}).waitFor();await page.waitForFunction(()=>document.querySelector('[aria-label="Choose destination folder"]').getAttribute('aria-busy')==='false');await page.keyboard.press('Escape');await destination.waitFor({state:'detached'});
 assert.equal(await dialog.isVisible(),true);await dialog.getByText('edited.stl',{exact:true}).waitFor();await page.waitForFunction(()=>document.querySelector('[aria-label="Server files"]').getAttribute('aria-busy')==='false');
 await page.keyboard.press('Escape');await dialog.waitFor({state:'detached'});
 }finally{await browser.close();await fixture.close()}
});
for(const mode of ['manage','picker'])test(`drops stage immediately in the current ${mode} browser, preserve names and refresh rows after commit`,async()=>{
 const fixture=await startHost(),browser=await launch();
 try{
 const page=await earlyPage(browser,fixture.origin);
 if(mode==='manage')await page.getByRole('button',{name:'Files',exact:true}).click();
 else await page.evaluate(()=>{const input=document.createElement('input');input.type='file';input.accept='.stl';input.multiple=true;input.click()});
 const dialog=page.getByRole('dialog',{name:'Server files'});await dialog.getByText('No files in this folder.',{exact:true}).waitFor();
 await drop(page,['first.stl']);await dialog.getByLabel('Upload filename 1',{exact:true}).waitFor();await dialog.getByLabel('Upload filename 1',{exact:true}).fill('edited.stl');await drop(page,['second.stl']);
 assert.equal(await dialog.getByLabel('Upload filename 1',{exact:true}).inputValue(),'edited.stl');assert.equal(await dialog.getByLabel('Upload filename 2',{exact:true}).inputValue(),'second.stl');
 assert.equal((await (await fetch(fixture.origin+'/api/v1/files')).json()).files.length,0);
 await dialog.getByRole('button',{name:'Upload files',exact:true}).click();await dialog.getByText('edited.stl',{exact:true}).waitFor();await dialog.getByText('second.stl',{exact:true}).waitFor();
 assert.equal(await page.evaluate(()=>Module.serverWorkspace.imports.length),0);
 }finally{await browser.close();await fixture.close()}
});
test('same-origin embedded application documents own file drops; printer and text drags keep their handlers',async()=>{
 const fixture=await startHost(),browser=await launch();
 try{
 const page=await earlyPage(browser,fixture.origin);
 await page.evaluate(()=>{const frame=document.createElement('iframe');frame.src=ORCA_HOST_PREFIX+'/orca/resources/web/homepage/index.html';document.body.append(frame)});
 const frame=page.frameLocator('iframe');await frame.locator('body').waitFor();const home=page.frames().find(frame=>frame!==page.mainFrame());await page.waitForFunction(()=>document.querySelector('iframe').contentDocument?.URL.includes('/homepage/index.html'));await home.waitForLoadState();
 await drop(home,['home.stl']);const dialog=page.getByRole('dialog',{name:'Server files'});await dialog.getByLabel('Upload filename 1',{exact:true}).waitFor();await dialog.getByRole('button',{name:'Cancel',exact:true}).click();
 assert.equal((await (await fetch(fixture.origin+'/api/v1/files')).json()).files.length,0);
 const prevented=await home.evaluate(()=>{const data=new DataTransfer();data.setData('text/plain','text');const event=new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:data});document.body.dispatchEvent(event);return event.defaultPrevented});assert.equal(prevented,false);
 // A newly loaded embedded document, and its same-origin srcdoc child, need
 // their own listeners; parent-window events cannot see either drop.
 await home.goto(fixture.origin+'/orca/resources/web/model/index.html');
 await home.evaluate(()=>{const child=document.createElement('iframe');child.srcdoc='<body>Nested application document</body>';document.body.append(child)});
 await home.frameLocator('iframe').getByText('Nested application document',{exact:true}).waitFor();const nested=home.childFrames()[0];await nested.waitForLoadState();await drop(nested,['nested.stl']);await dialog.getByLabel('Upload filename 1',{exact:true}).waitFor();await dialog.getByRole('button',{name:'Cancel',exact:true}).click();
 await page.evaluate(()=>{document.querySelector('iframe').src=ORCA_HOST_PREFIX+'/api/v1/printer-link/status'});await page.waitForFunction(()=>document.querySelector('iframe').contentDocument?.URL.includes('/api/v1/printer-link/'));
 const printer=page.frames().find(frame=>frame!==page.mainFrame());await drop(printer,['printer.stl']);assert.equal(await dialog.count(),0);
 }finally{await browser.close();await fixture.close()}
});
test('save shortcuts cancel the originating DOM event and deliver one native pair across focused app frames',async()=>{
 const fixture=await startHost(),browser=await launch();
 try{
 const page=await earlyPage(browser,fixture.origin);
 await page.evaluate(()=>{window.savePackets=[];Module.wxPage={post:p=>savePackets.push(p)};Module.wxRunning=()=>true;Module.print('Running app');const frame=document.createElement('iframe');frame.src=ORCA_HOST_PREFIX+'/orca/resources/web/homepage/index.html';document.body.append(frame)});
 const home=page.frameLocator('iframe');await home.locator('body').waitFor();await page.waitForFunction(()=>document.querySelector('iframe').contentDocument?.URL.includes('/homepage/index.html'));await page.frames().find(frame=>frame!==page.mainFrame()).waitForLoadState();
 await home.locator('body').evaluate(body=>{body.tabIndex=0;body.focus();});
 for(const keys of ['Control+s','Meta+s','Control+Shift+s','Meta+Shift+s']){
  await page.evaluate(()=>{savePackets.length=0});await page.keyboard.press(keys);
  const packets=await page.evaluate(()=>savePackets.filter(p=>p.code==='KeyS'));
  assert.deepEqual(packets.map(p=>p.t),['keydown','keyup']);assert.equal(packets[0].mods,keys.includes('Shift')?3:1);
 }
 assert.deepEqual(await home.locator('body').evaluate(()=>keyResults.map(e=>e.defaultPrevented)),[true,true,true,true]);
 await page.evaluate(()=>{document.body.tabIndex=0;document.body.focus();savePackets.length=0});await page.keyboard.press('Control+s');
 assert.deepEqual(await page.evaluate(()=>savePackets.filter(p=>p.code==='KeyS').map(p=>p.t)),['keydown','keyup']);assert.equal(await page.evaluate(()=>keyResults.at(-1).defaultPrevented),true);
 await page.getByRole('button',{name:'Files',exact:true}).click();await page.getByRole('dialog',{name:'Server files'}).waitFor();await page.evaluate(()=>{savePackets.length=0});await page.keyboard.press('Control+s');assert.equal(await page.evaluate(()=>savePackets.length),0);assert.equal(await page.evaluate(()=>keyResults.at(-1).defaultPrevented),true);
 }finally{await browser.close();await fixture.close()}
});
test('browser rows wrap long names, separate metadata and keep footer visible at desktop and narrow widths',async()=>{
 const fixture=await startHost(),browser=await launch();
 try{
 const page=await earlyPage(browser,fixture.origin);
 await page.evaluate(async()=>{const files=Array.from({length:25},(_,i)=>new File(['mesh'],i===0?'Long_'.repeat(30)+'模型.stl':i===1?'film door latch.stl':`part ${i}.stl`));await Module.serverWorkspace.upload(files);await Module.serverWorkspace.upload([new File(['other'],'film door latch.stl')])});
 await page.getByRole('button',{name:'Files',exact:true}).click();const dialog=page.getByRole('dialog',{name:'Server files'});await dialog.getByText('film door latch.stl',{exact:true}).first().waitFor();
 for(const width of [1440,390]){
  await page.setViewportSize({width,height:800});
  const issues=await dialog.evaluate(dialog=>{
   const issues=[],bounds=dialog.getBoundingClientRect();
   if(bounds.left<0||bounds.right>innerWidth||dialog.scrollWidth>dialog.clientWidth)issues.push('horizontal overflow');
   const footer=dialog.querySelector('footer').getBoundingClientRect();if(footer.bottom>innerHeight||footer.bottom>bounds.bottom)issues.push('footer clipped');
   for(const row of dialog.querySelectorAll('.server-file-row')){
    const name=row.querySelector('.server-entry-name');if(!name){issues.push('missing full-width filename');continue}
    const r=name.getBoundingClientRect();if(r.width<bounds.width*.4)issues.push('filename squeezed');
    const meta=row.querySelector('.server-entry-meta');if(!meta||/f_[a-f0-9]{32}/.test(meta.textContent))issues.push('opaque metadata');
    if(row.scrollWidth>row.clientWidth)issues.push('row overflow');
   }
   return issues;
  });assert.deepEqual(issues,[]);
  await page.screenshot({path:`.runtime/browser-${width}.png`});
 }
 assert.equal(await dialog.getByText(/Duplicate [12] of 2/).count(),2);
 await dialog.getByRole('button',{name:'Close',exact:true}).click();
 const deep=await page.evaluate(async()=>{const w=Module.serverWorkspace;let parentId='root';for(let i=0;i<16;i++){const view=await w.folder(parentId);const folder=await w.mutate('folders',null,{parentId,name:'Long folder name 模型 '.repeat(9)+i},view.etag);parentId=folder.id}return parentId});
 await page.setViewportSize({width:1440,height:800});await page.evaluate(parentId=>{Module.serverWorkspace.browse({mode:'destination',parentId})},deep);
 const destination=page.getByRole('dialog',{name:'Choose destination folder'});await destination.getByText('No subfolders. You can choose this folder.',{exact:true}).waitFor();
 assert.equal(await destination.locator('footer').evaluate(footer=>footer.getBoundingClientRect().bottom<=innerHeight),true);

 }finally{await browser.close();await fixture.close()}
});
