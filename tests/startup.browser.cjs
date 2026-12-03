const {startHost,launch,localContext}=require('./browser-helper.cjs');
const {test}=require('node:test');
const assert=require('node:assert/strict');


test('preRun holds native startup until full server hydration and fresh contexts see acknowledged state',async()=>{
 const fixture=await startHost(),origin=fixture.origin;const browser=await launch();
 try {
  const context=await localContext(browser,origin);
  const page=await context.newPage();
  let release; const gate=new Promise(r=>release=r);let requested;const request=new Promise(r=>requested=r);
  await page.route('**/api/v1/config',async route=>{
   if(route.request().method()==='GET') {requested();await gate;}
   await route.continue();
  });
  // The host creates Module itself. Set noInitialRun immediately before the program is injected.
  await page.route('**/orcaslicer.js',async route=>{await page.evaluate(()=>{Module.noInitialRun=true;const original=Module.onRuntimeInitialized;Module.onRuntimeInitialized=()=>{original?.();Module.serverTestRuntimeReady=true}});await route.continue();});
  await page.goto(origin+'/');
  assert.equal(new URL(page.url()).pathname,new URL(origin+'/').pathname);
  assert.equal(await page.evaluate(()=>typeof Module.serverWorkspace),'object');
  await request;
  assert.equal(await page.locator('#server-startup').isVisible(),true);
  assert.match(await page.locator('#startup-stage').textContent(),/server workspace/);
  assert.equal(await page.getByRole('progressbar').getAttribute('aria-valuenow'),null);
  assert.equal(await page.evaluate(()=>!!Module.serverTestRuntimeReady),false);
  const disabled=await page.getByRole('button',{name:'Files',exact:true}).isDisabled();
  release();assert.equal(disabled,true,'file management waits for config/binding hydration');
  await page.waitForFunction(()=>Module.serverWorkspace?.hydrated && Module.serverTestRuntimeReady);
  assert.equal(await page.locator('#server-startup').isVisible(),true,'runtime initialization is earlier than native readiness');
  await page.evaluate(()=>Module.print('Running app'));
  assert.equal(await page.locator('#server-startup').isVisible(),false);
  await page.evaluate(()=>{Module.setStatus('All downloads complete.');SLICER_CREDIT.show(.1,'Downloading OrcaSlicer')});
  assert.equal(await page.locator('#server-startup').isVisible(),false,'late loader updates cannot cover native home');
  assert.equal(await page.getByRole('button',{name:'Files',exact:true}).isDisabled(),false);
  let releaseSave, saving;
  const saveGate=new Promise(r=>releaseSave=r),saveRequested=new Promise(r=>saving=r);
  await page.route('**/api/v1/config',async route=>{
   if(route.request().method()==='PUT'){saving();await saveGate;}
   await route.continue();
  });
  const save=page.evaluate(async()=>{
   localStorage.setItem('save-progress-test','kept');
   await Module.serverWorkspace.flush();
  });
  await saveRequested;
  assert.equal(await page.locator('#server-startup').isVisible(),false);
  assert.match(await page.locator('#server-status').textContent(),/Saving to server/);
  releaseSave();await save;
  await page.unroute('**/api/v1/config');
  await page.evaluate(async()=>{
   Module.FS.mkdirTree('/home/web_user/.config');
   Module.FS.writeFile('/home/web_user/.config/server-test',new TextEncoder().encode('from-first-context'));
   localStorage.setItem('wx/server-test','first');
   await Module.serverWorkspace.flush();
  });
  const second=await localContext(browser,origin);const other=await second.newPage();
  await other.route('**/orcaslicer.js',async route=>{await other.evaluate(()=>{Module.noInitialRun=true;const original=Module.onRuntimeInitialized;Module.onRuntimeInitialized=()=>{original?.();Module.serverTestRuntimeReady=true}});await route.continue();});
  await other.goto(origin+'/');
  await other.waitForFunction(()=>Module.serverWorkspace?.hydrated && Module.serverTestRuntimeReady);
  assert.equal(await other.evaluate(()=>new TextDecoder().decode(Module.FS.readFile('/home/web_user/.config/server-test'))),'from-first-context');
  assert.equal(await other.evaluate(()=>localStorage.getItem('wx/server-test')),'first');
  await second.close();await context.close();
 } finally {await browser.close();await fixture.close();}
});

test('failed API holds startup until explicit retry succeeds without browser defaults',async()=>{
 const fixture=await startHost(),origin=fixture.origin,browser=await launch();
 try{
 const context=await localContext(browser,origin),page=await context.newPage();let failed=false;
 await page.route('**/orcaslicer.js',async route=>{await page.evaluate(()=>{Module.noInitialRun=true;Module.onRuntimeInitialized=()=>{Module.testReady=true}});await route.continue()});
 await page.route('**/api/v1/config',async route=>{
  if(!failed&&route.request().method()==='GET'){failed=true;await route.fulfill({status:500,contentType:'application/json',body:JSON.stringify({error:{message:'unavailable'}})});}else await route.continue();
 });
 await page.goto(origin+'/');await page.locator('#startup-stage').filter({hasText:'Startup blocked'}).waitFor();
 assert.equal(await page.evaluate(()=>!!Module.testReady),false);assert.equal(await page.evaluate(()=>Module.serverWorkspace.hydrated),false);
 assert.match(await page.locator('#server-startup').textContent(),/unavailable/);
 const retry=page.locator('#startup-retry');await retry.focus();await page.keyboard.press('Enter');
 await page.waitForFunction(()=>Module.testReady&&Module.serverWorkspace.hydrated);
 assert.equal(await page.locator('#server-startup').isVisible(),true);
 await page.evaluate(()=>Module.print('Running app'));
 assert.equal(await page.locator('#server-startup').isVisible(),false);
 assert.equal(await page.evaluate(()=>localStorage.length),0);
 }finally{await browser.close();await fixture.close();}
});
