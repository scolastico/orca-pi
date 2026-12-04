const {test}=require('node:test');const assert=require('node:assert/strict');
const {startHost,launch,localContext}=require('./browser-helper.cjs');
const entry='/orca/2.3.2-oto34s4/';
for(const scenario of [
 {name:'auto stripped root',prefix:'/mounted',configured:'',preserve:'',visible:'/'},
 {name:'auto stripped versioned',prefix:'/mounted',configured:'',preserve:'',visible:entry},
 {name:'explicit stripped independent visible root',prefix:'/apps/orca',configured:'apps/orca/',preserve:'',visibleRoot:true},
 {name:'explicit preserved nested orca',prefix:'/orca/apps/orca',configured:'/orca/apps/orca',preserve:'1',visible:'/'},
])test(scenario.name+': metadata, API/config/files, runtime and webviews stay mounted',async()=>{
 const fixture=await startHost({ORCA_BASE_PATH:scenario.prefix,ORCA_PATH_PREFIX:scenario.configured,ORCA_PROXY_PRESERVE:scenario.preserve,ORCA_TEST_ROOT_SHELL:scenario.visibleRoot?'1':''}),browser=await launch();
 try{
  const origin=new URL(fixture.origin).origin,context=await localContext(browser,origin),page=await context.newPage(),requested=[],errors=[];
  page.on('request',r=>requested.push(r.url()));page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/orcaslicer.js',async route=>{await page.evaluate(()=>{Module.noInitialRun=true;Module.onRuntimeInitialized=()=>{Module.prefixReady=true}});await route.continue()});
  const shell=scenario.visibleRoot?origin+'/':fixture.origin+scenario.visible;
  await page.goto(shell);await page.waitForFunction(()=>Module.prefixReady&&Module.serverWorkspace.hydrated);
  for(const path of ['/orca/','/orca/2.3.2-oto34s4','/orca/2.3.2-oto34']){const redirect=await fetch(fixture.origin+path+'?view=1');assert.equal(redirect.status,200);assert.equal(redirect.url,fixture.origin+entry+'?view=1')}
  await page.evaluate(async()=>{_wxpage_wv_setup();await Module.wxwvReady});
  assert.equal(await page.evaluate(()=>Module.wxwvResolve('http://127.0.0.1:7125/nested/path?x=1#view')),origin+scenario.prefix+'/orca/__lan/127.0.0.1/7125/nested/path?x=1#view');
  assert.equal(page.url(),shell);assert.equal(await page.evaluate(()=>ORCA_HOST_PREFIX),scenario.prefix);
  assert.equal(await page.evaluate(()=>Module.locateFile('orcaslicer.wasm')),scenario.prefix+entry+'orcaslicer.wasm');
  await page.evaluate(async()=>{localStorage.setItem('mounted-state','saved');Module.FS.mkdirTree('/home/web_user/.config');Module.FS.writeFile('/home/web_user/.config/mount','prefix');await Module.serverWorkspace.flush();await Module.serverWorkspace.upload([new File(['mesh'],'mounted.stl')])});
  const config=await (await fetch(fixture.origin+'/api/v1/config')).json();assert.equal(config.storage['mounted-state'],'saved');
  const file=(await (await fetch(fixture.origin+'/api/v1/files')).json()).files[0];assert.equal(await (await fetch(fixture.origin+'/api/v1/files/'+file.id+'/content')).text(),'mesh');
  assert.ok(requested.some(url=>url===origin+scenario.prefix+entry+'files.js'));
  assert.deepEqual(requested.filter(url=>url.startsWith(origin+'/')&&url!==shell&&!new URL(url).pathname.startsWith(scenario.prefix+'/')),[]);
  assert.deepEqual(errors,[]);await context.close();
 }finally{await browser.close();await fixture.close()}
});

test('mounted config failure stays visible and never falls back to embedding root API',async()=>{
 const prefix='/apps/orca',fixture=await startHost({ORCA_BASE_PATH:prefix,ORCA_PATH_PREFIX:prefix}),browser=await launch();
 try{
  const context=await localContext(browser,new URL(fixture.origin).origin),page=await context.newPage(),roots=[];
  page.on('request',r=>{if(new URL(r.url()).pathname.startsWith('/api/'))roots.push(r.url())});
  await page.route('**/orcaslicer.js',async route=>{await page.evaluate(()=>{Module.noInitialRun=true;Module.onRuntimeInitialized=()=>{Module.prefixReady=true}});await route.continue()});
  await page.route('**'+prefix+'/api/v1/config',route=>route.fulfill({status:502,contentType:'application/json',body:JSON.stringify({error:{message:'mounted API unavailable'}})}));
  await page.goto(fixture.origin+'/');await page.locator('#startup-stage').filter({hasText:'Startup blocked'}).waitFor();
  assert.match(await page.locator('#server-startup').textContent(),/mounted API unavailable/);assert.equal(await page.evaluate(()=>Module.serverWorkspace.hydrated),false);assert.deepEqual(roots,[]);
  await context.close();
 }finally{await browser.close();await fixture.close()}
});

const stl='solid tetra\nfacet normal 0 0 -1\nouter loop\nvertex 0 0 0\nvertex 0 10 0\nvertex 10 0 0\nendloop\nendfacet\nfacet normal 0 -1 0\nouter loop\nvertex 0 0 0\nvertex 10 0 0\nvertex 0 0 10\nendloop\nendfacet\nfacet normal -1 0 0\nouter loop\nvertex 0 0 0\nvertex 0 0 10\nvertex 0 10 0\nendloop\nendfacet\nfacet normal 1 1 1\nouter loop\nvertex 10 0 0\nvertex 0 10 0\nvertex 0 0 10\nendloop\nendfacet\nendsolid tetra\n';
async function frameAt(page,path){await page.waitForFunction(path=>[...document.querySelectorAll('iframe')].some(f=>{try{return f.contentDocument?.URL.includes(path)}catch{return false}}),path);return page.frames().find(frame=>frame.url().includes(path))}
for(const preserve of ['', '1'])test('native startup, project Save and independent reload with '+(preserve?'preserved':'stripped')+' configured mount',async()=>{
 const prefix='/orca/apps/orca',fixture=await startHost({ORCA_BASE_PATH:prefix,ORCA_PATH_PREFIX:prefix+'/',ORCA_PROXY_PRESERVE:preserve}),browser=await launch();
 try{
  const origin=new URL(fixture.origin).origin,context=await localContext(browser,origin,{viewport:{width:1440,height:1000}}),page=await context.newPage();
  await page.goto(fixture.origin+'/');await page.waitForFunction(()=>Module.serverWorkspace?.nativeReady);
  assert.equal(await page.evaluate(()=>Module.wxwvResolve('file:///orca/resources/web/homepage/index.html')),origin+prefix+'/orca/resources/web/homepage/index.html');
  const home=await frameAt(page,'/homepage/');await home.getByText('New Project',{exact:true}).click();
  const welcome=await frameAt(page,'/guide/1/');await welcome.getByText('Get Started',{exact:true}).click();
  const region=await frameAt(page,'/guide/11/');await region.getByText('Europe',{exact:true}).click();await region.getByText('Next',{exact:true}).click();
  const printers=await frameAt(page,'/guide/21/');await printers.locator('[model="Bambu Lab A1"]').click();await printers.getByText('Next',{exact:true}).click();
  const filaments=await frameAt(page,'/guide/22/');await filaments.getByLabel('Generic PLA',{exact:true}).check();
  const configSaved=page.waitForResponse(r=>r.url().endsWith('/api/v1/config')&&r.request().method()==='PUT'&&r.status()===200&&r.request().postDataJSON().files.some(f=>f.path.endsWith('OrcaSlicer.conf')&&Buffer.from(f.dataBase64,'base64').toString().includes('Bambu Lab A1')));
  await filaments.getByText('Finish',{exact:true}).click();await configSaved;
  await page.waitForFunction(()=>![...document.querySelectorAll('.window.decorated')].some(e=>e.style.display!=='none'));
  const form=new FormData();form.append('files',new File([stl],'mounted-tetra.stl'));const response=await fetch(fixture.origin+'/api/v1/files',{method:'POST',body:form});assert.equal(response.status,201);const mesh=(await response.json()).files[0];
  await page.waitForFunction(()=>Module.serverWorkspace.nativeIdle);await page.mouse.click(1000,800);
  await page.evaluate(()=>{const now=performance.timeOrigin+performance.now(),packet={wx:'in',key:'i',code:'KeyI',keyCode:73,which:73,charCode:0,location:0,repeat:false,mods:1,ts:now,now};Module.wxPage.post({...packet,t:'keydown'});Module.wxPage.post({...packet,t:'keyup'})});
  await page.getByRole('dialog',{name:'Server files'}).waitFor();await page.locator(`input[data-file-id="${mesh.id}"]`).check();await page.getByRole('button',{name:'Open selected'}).click();
  await page.waitForFunction(()=>document.title.includes('mounted-tetra')&&Module.serverWorkspace.nativeIdle);
  // Focus the real embedded application document: its save shortcut must remain eligible.
  await page.mouse.click(20,52);await home.getByText('New Project',{exact:true}).waitFor();await home.locator('body').click({position:{x:700,y:100}});
  await page.keyboard.press('Control+s');await page.waitForFunction(()=>Module.serverWorkspace.projectId&&!Module.serverWorkspace.pending);
  const id=await page.evaluate(()=>Module.serverWorkspace.projectId),savedURL=page.url();assert.equal(new URL(savedURL).pathname,prefix+'/');assert.equal(new URL(savedURL).hash,'#project='+id);
  const project=await fetch(fixture.origin+'/api/v1/files/'+id+'/content');assert.equal(project.status,200);assert.equal(Buffer.from(await project.arrayBuffer()).subarray(0,2).toString(),'PK');
  await page.evaluate(()=>Module.serverWorkspace.flush());await context.close();
  const fresh=await localContext(browser,origin,{viewport:{width:1440,height:1000}}),other=await fresh.newPage();await other.goto(savedURL);
  await other.waitForFunction(id=>Module.serverWorkspace?.projectId===id&&Module.serverWorkspace.nativeIdle&&document.title.includes('mounted-tetra'),id);
  assert.equal(other.url(),savedURL);assert.equal(await other.evaluate(()=>ORCA_HOST_PREFIX),prefix);await fresh.close();
 }finally{await browser.close();await fixture.close()}
});
