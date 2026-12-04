const {test}=require('node:test');const assert=require('node:assert/strict');
const {startHost,launch,localContext}=require('./browser-helper.cjs');

// An embedding application (e.g. a Home Assistant ingress panel) shows the app in an iframe of its own page,
// which sends no COOP/COEP. Document-Isolation-Policy must isolate the app document there by itself.
test('the app starts inside a same-origin iframe of a page that is not cross-origin isolated',async()=>{
 const fixture=await startHost(),origin=fixture.origin,browser=await launch();
 try{
  const context=await localContext(browser,origin);const page=await context.newPage();
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  // The parent document is served without any isolation header, on the app's own origin.
  await page.route(origin+'/embedding-parent.html',route=>route.fulfill({status:200,contentType:'text/html',body:'<iframe name="app" src="/" style="width:1280px;height:800px"></iframe>'}));
  await page.goto(origin+'/embedding-parent.html');
  assert.equal(await page.evaluate(()=>crossOriginIsolated),false);
  const app=await (await page.waitForSelector('iframe[name="app"]')).contentFrame();
  await app.waitForFunction(()=>typeof Module==='object');
  assert.equal(await app.evaluate(()=>crossOriginIsolated),true);
  assert.equal(await app.evaluate(()=>typeof SharedArrayBuffer),'function');
  await app.waitForFunction(()=>Module.serverWorkspace?.nativeReady===true,null,{timeout:300000});
  assert.deepEqual(errors,[]);
  await context.close();
 }finally{await browser.close();await fixture.close()}
});
