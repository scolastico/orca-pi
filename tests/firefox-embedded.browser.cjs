const {startHost,localContext}=require('./browser-helper.cjs');
const {firefox}=require('playwright');
const {test}=require('node:test');
const assert=require('node:assert/strict');

// Firefox has no Document-Isolation-Policy: inside an embedding application's iframe (e.g. a Home Assistant
// ingress panel) the app cannot be cross-origin isolated and the runtime would fail with
// "The WebAssembly.Memory object cannot be serialized". The page offers its own tab instead, where the
// app's COOP/COEP isolate it, and does not download the runtime in the frame.
test('Firefox in a non-isolated iframe offers the app in its own tab, which starts',async()=>{
 const fixture=await startHost(),origin=fixture.origin;const browser=await firefox.launch({executablePath:process.env.FIREFOX||undefined,headless:true});
 try {
  const context=await localContext(browser,origin);const page=await context.newPage();
  const errors=[];page.on('pageerror',error=>errors.push(String(error)));
  const runtimeRequests=[];page.on('request',request=>{if(/install-and-lazy-load\.js|\.wasm$/.test(request.url()))runtimeRequests.push(request.url())});
  await page.route(origin+'/embedding-parent.html',route=>route.fulfill({status:200,contentType:'text/html',body:'<iframe name="app" src="/" style="width:1280px;height:800px"></iframe>'}));
  await page.goto(origin+'/embedding-parent.html');
  const app=await (await page.waitForSelector('iframe[name="app"]')).contentFrame();
  const openTab=app.locator('#startup-open-tab');
  await openTab.waitFor({state:'visible'});
  assert.equal(await app.evaluate(()=>crossOriginIsolated),false);
  assert.equal(await openTab.getAttribute('href'),origin+'/');
  assert.equal(await app.locator('#startup-retry').isVisible(),false);
  assert.deepEqual(runtimeRequests,[]);
  assert.deepEqual(errors,[]);

  const [tab]=await Promise.all([context.waitForEvent('page'),openTab.click()]);
  const tabErrors=[];tab.on('pageerror',error=>tabErrors.push(String(error)));
  await tab.waitForLoadState('domcontentloaded');
  assert.equal(await tab.evaluate(()=>crossOriginIsolated),true);
  assert.equal(await tab.locator('#startup-open-tab').isVisible(),false);
  // Both outcomes are terminal: the native app runs, or startup offers Retry.
  await tab.waitForFunction(()=>document.getElementById('server-startup').hidden||!document.getElementById('startup-retry').hidden,null,{timeout:0});
  assert.deepEqual(tabErrors,[]);
  assert.equal(await tab.locator('#server-startup').isVisible(),false,await tab.locator('#progress-text').textContent());
 } finally {await browser.close();await fixture.close();}
});
