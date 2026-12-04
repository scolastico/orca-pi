const {startHost,localContext}=require('./browser-helper.cjs');
const {firefox}=require('playwright');
const {test}=require('node:test');
const assert=require('node:assert/strict');

// Playwright's pinned Firefox carries the transferred-canvas getContext defect,
// so native startup here covers the window canvases which resize after creation.
test('native startup completes in Firefox',async()=>{
 const fixture=await startHost(),origin=fixture.origin;const browser=await firefox.launch({executablePath:process.env.FIREFOX||undefined,headless:true});
 try {
  const context=await localContext(browser,origin);const page=await context.newPage();
  const errors=[];page.on('pageerror',error=>errors.push(String(error)));
  await page.goto(origin+'/');
  // Both outcomes are terminal: the native app runs, or startup offers Retry.
  await page.waitForFunction(()=>document.getElementById('server-startup').hidden||!document.getElementById('startup-retry').hidden,null,{timeout:0});
  assert.deepEqual(errors,[]);
  assert.equal(await page.locator('#server-startup').isVisible(),false,await page.locator('#progress-text').textContent());
  assert.equal(await page.locator('.window-canvas').count()>1,true,'native windows have canvases');
 } finally {await browser.close();await fixture.close();}
});
