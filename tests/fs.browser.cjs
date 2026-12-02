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
