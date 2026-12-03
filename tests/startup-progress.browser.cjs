const {startHost,launch,localContext}=require('./browser-helper.cjs');
const {test}=require('node:test');
const assert=require('node:assert/strict');

test('startup progress uses real loader fractions, keeps stage announcements quiet and waits for native readiness',async()=>{
 const fixture=await startHost(),browser=await launch();
 try {
  const context=await localContext(browser,fixture.origin),page=await context.newPage();
  // Keep the host shell and hooks real; drive the upstream callback boundary without downloading the runtime.
  await page.route('**/install-and-lazy-load.js',route=>route.fulfill({contentType:'text/javascript',body:''}));
  await page.goto(fixture.origin+'/');
  const card=page.locator('#server-startup'),bar=page.getByRole('progressbar');
  await card.waitFor();
  await page.evaluate(()=>SLICER_CREDIT.show(.25,'Downloading OrcaSlicer, 28 of 112 MB'));
  assert.equal(await bar.getAttribute('aria-valuenow'),'25');
  assert.equal(await bar.evaluate(e=>Math.round(e.firstElementChild.getBoundingClientRect().width/e.getBoundingClientRect().width*100)),25);
  assert.match(await card.textContent(),/25%/);
  assert.match(await card.textContent(),/28 of 112 MB/);
  const announcement=await page.locator('#startup-stage').textContent();
  await page.evaluate(()=>SLICER_CREDIT.show(.5,'Downloading OrcaSlicer, 56 of 112 MB'));
  assert.equal(await page.locator('#startup-stage').textContent(),announcement);
  assert.equal(await bar.getAttribute('aria-valuenow'),'50');
  await page.evaluate(()=>SLICER_CREDIT.show(null,'Waiting for the network to finish downloading OrcaSlicer…'));
  assert.match(await page.locator('#startup-stage').textContent(),/Waiting for connection/);
  assert.equal(await page.locator('#startup-retry').isVisible(),true);
  await page.evaluate(()=>SLICER_CREDIT.show(.5,'Downloading OrcaSlicer, 56 of 112 MB'));
  assert.match(await page.locator('#startup-stage').textContent(),/Waiting for connection/,'unchanged upstream timer must not erase the connection warning');
  await page.evaluate(()=>SLICER_CREDIT.show(.6,'Downloading OrcaSlicer, 67 of 112 MB'));
  assert.equal(await page.locator('#startup-retry').isVisible(),false);
  assert.equal(await bar.getAttribute('aria-valuenow'),'60');
  for(const share of [null,NaN,Infinity,-1,1.1]) {
   await page.evaluate(share=>SLICER_CREDIT.show(share,'Downloading OrcaSlicer…'),share);
   assert.equal(await bar.getAttribute('aria-valuenow'),null);
  }
  await page.evaluate(()=>Module.setStatus('Preparing... (2/8)'));
  assert.equal(await bar.getAttribute('aria-valuenow'),'25');
  await page.evaluate(()=>Module.setStatus('Preparing... (2/0)'));
  assert.equal(await bar.getAttribute('aria-valuenow'),null);
  await page.evaluate(()=>Module.setStatus('All downloads complete.'));
  assert.equal(await card.isVisible(),true);
  assert.equal(await bar.getAttribute('aria-valuenow'),null);
  assert.match(await card.textContent(),/Starting OrcaSlicer/);
  await page.evaluate(()=>{createCanvas();Module.onRuntimeInitialized();});
  assert.equal(await card.isVisible(),true);
  // Even a native marker cannot bypass the server hydration barrier.
  await page.evaluate(()=>Module.print('Running app'));
  assert.equal(await card.isVisible(),true);
  await context.close();
 } finally {await browser.close();await fixture.close();}
});

test('startup animation respects reduced motion and fits a narrow viewport',async()=>{
 const fixture=await startHost(),browser=await launch();
 try {
  const context=await localContext(browser,fixture.origin,{viewport:{width:320,height:640}}),page=await context.newPage();
  await page.route('**/install-and-lazy-load.js',route=>route.fulfill({contentType:'text/javascript',body:''}));
  await page.goto(fixture.origin+'/');
  const indicator=page.locator('#startup-indicator');
  assert.notEqual(await indicator.evaluate(e=>getComputedStyle(e).animationName),'none');
  await page.emulateMedia({reducedMotion:'reduce'});
  assert.equal(await indicator.evaluate(e=>getComputedStyle(e).animationName),'none');
  assert.equal(await page.locator('#progress-bar-position').evaluate(e=>getComputedStyle(e).animationName),'none');
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  const bounds=await page.locator('.startup-card').boundingBox();
  assert.ok(bounds.x>=0&&bounds.x+bounds.width<=320);
  await context.close();
 } finally {await browser.close();await fixture.close();}
});

test('runtime abort stays blocked across late progress and offers keyboard Retry',async()=>{
 const fixture=await startHost(),browser=await launch();
 try {
  const context=await localContext(browser,fixture.origin),page=await context.newPage();
  await page.route('**/install-and-lazy-load.js',route=>route.fulfill({contentType:'text/javascript',body:''}));
  await page.goto(fixture.origin+'/');
  await page.evaluate(()=>{Module.onAbort('WASM could not start');Module.setStatus('All downloads complete.');SLICER_CREDIT.show(1,'Starting OrcaSlicer…');Module.serverStartup.hydrated();Module.print('Running app')});
  assert.match(await page.locator('#server-startup').textContent(),/WASM could not start/);
  assert.equal(await page.getByRole('progressbar').getAttribute('aria-valuenow'),null);
  await page.emulateMedia({reducedMotion:'reduce'});
  assert.equal(await page.locator('#progress-bar-position').evaluate(e=>e.getBoundingClientRect().width),0,'blocked startup cannot look like progress');
  const retry=page.locator('#startup-retry');await retry.focus();
  const navigation=page.waitForNavigation();await page.keyboard.press('Enter');await navigation;
  assert.equal(await page.locator('#startup-retry').isVisible(),false);
  assert.equal(await page.locator('#server-startup').isVisible(),true);
  await context.close();
 } finally {await browser.close();await fixture.close();}
});

test('uncaught startup errors retain their useful failure reason',async()=>{
 const fixture=await startHost(),browser=await launch();
 try {
  const context=await localContext(browser,fixture.origin),page=await context.newPage();
  await page.route('**/install-and-lazy-load.js',route=>route.fulfill({contentType:'text/javascript',body:''}));
  await page.goto(fixture.origin+'/');
  await page.evaluate(()=>{const script=document.createElement('script');script.textContent='throw new Error("Unsupported runtime capability")';document.body.append(script)});
  assert.match(await page.locator('#server-startup').textContent(),/Unsupported runtime capability/);
  assert.equal(await page.locator('#startup-retry').isVisible(),true);
  await context.close();
 } finally {await browser.close();await fixture.close();}
});

test('real native home dismisses startup and Files remains usable',async()=>{
 const fixture=await startHost(),browser=await launch();
 try {
  const context=await localContext(browser,fixture.origin,{viewport:{width:1280,height:900}}),page=await context.newPage();
  await page.goto(fixture.origin+'/');
  await page.waitForFunction(()=>Module.serverWorkspace?.nativeReady);
  assert.equal(await page.locator('#server-startup').isVisible(),false);
  const home=page.frameLocator('iframe[src*="/homepage/"]');
  await home.getByText('New Project',{exact:true}).waitFor();
  await page.getByRole('button',{name:'Files',exact:true}).click();
  await page.getByRole('dialog',{name:'Server files'}).waitFor();
  await page.getByRole('button',{name:'Close',exact:true}).click();
  await home.getByText('New Project',{exact:true}).click();
  // The native webview navigates an existing iframe without changing its src attribute.
  await page.waitForFunction(()=>[...document.querySelectorAll('iframe')].some(f=>{try{return f.contentDocument?.URL.includes('/guide/1/')}catch{return false}}));
  await page.frames().find(f=>f.url().includes('/guide/1/')).getByText('Get Started',{exact:true}).waitFor();
  await context.close();
 } finally {await browser.close();await fixture.close();}
});
