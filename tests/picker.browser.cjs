const {startHost,launch,localContext}=require('./browser-helper.cjs');
const {test}=require('node:test');const assert=require('node:assert/strict');
test('native picker seam offers server files, honors cancel, and returns canonical Files without re-upload',async()=>{
 const fixture=await startHost(),origin=fixture.origin;const b=await launch();
 try{
 const context=await localContext(b,origin);const p=await context.newPage();
 await p.route('**/orcaslicer.js',async route=>{await p.evaluate(()=>{Module.noInitialRun=true;Module.onRuntimeInitialized=()=>{Module.testReady=true}});await route.continue()});
 await p.goto(origin+'/orca/2.3.2-oto34s4/');await p.waitForFunction(()=>Module.testReady);
 const form=new FormData();form.append('files',new File(['mesh bytes'],'picker-check.STL'));const uploaded=await fetch(origin+'/api/v1/files',{method:'POST',body:form});assert.equal(uploaded.status,201);const meta=(await uploaded.json()).files[0];
 let uploads=0;p.on('request',r=>{if(r.method()==='POST'&&r.url().endsWith('/api/v1/files'))uploads++});
 await p.evaluate(()=>{
  const input=document.createElement('input');input.type='file';input.accept='.stl';input.multiple=true;document.body.appendChild(input);
  window.pickerResult=new Promise(resolve=>{input.onchange=async()=>resolve({name:input.files[0].name,text:await input.files[0].text()});input.oncancel=()=>resolve('cancel')});input.click();
 });
 await p.getByRole('dialog',{name:'Server files'}).waitFor();
 await p.locator(`input[data-file-id="${meta.id}"]`).check();await p.getByRole('button',{name:'Open selected'}).click();
 assert.deepEqual(await p.evaluate(()=>pickerResult),{name:meta.runtimeName,text:'mesh bytes'});assert.equal(uploads,0);
 await p.evaluate(()=>{const input=document.createElement('input');input.type='file';input.accept='.3mf';window.pickerCancel=new Promise(r=>input.oncancel=()=>r(true));input.click()});
 await p.getByRole('dialog',{name:'Server files'}).waitFor();await p.getByRole('button',{name:'Cancel',exact:true}).click();assert.equal(await p.evaluate(()=>pickerCancel),true);
 }finally{await b.close();await fixture.close()}
});

test('incompatible committed drop cancels once, stays recoverable, and does not block a later batch after Skip',async()=>{
 const fixture=await startHost(),origin=fixture.origin;const b=await launch();
 try{
 const context=await localContext(b,origin);const p=await context.newPage();
 await p.route('**/orcaslicer.js',async route=>{await p.evaluate(()=>{Module.noInitialRun=true;Module.onRuntimeInitialized=()=>{Module.testReady=true}});await route.continue()});
 await p.goto(origin+'/orca/2.3.2-oto34s4/');await p.waitForFunction(()=>Module.testReady);
 // Isolate the browser adapter: the native UI/mesh path has its own real-WASM test.
 await p.evaluate(()=>{
  window.importInvocations=0;window.receivedFile=new Promise(resolve=>window.fileReceived=resolve);
  Module.wxRunning=()=>true;Module.wxPage={gl:{},post(packet){if(packet.t!=='keydown')return;importInvocations++;
   const input=document.createElement('input');input.type='file';input.accept='.stl';input.multiple=true;
   input.onchange=()=>fileReceived(input.files[0].name);queueMicrotask(()=>input.click());
  }};Module.print('Running app');
  const transfer=new DataTransfer();transfer.items.add(new File(['mesh'],'part.stl'));transfer.items.add(new File(['text'],'notes.txt'));
  window.dispatchEvent(new DragEvent('drop',{bubbles:true,dataTransfer:transfer}));
 });
 await p.getByRole('dialog',{name:'Server files'}).waitFor();await p.getByRole('button',{name:'Cancel',exact:true}).click();
 await p.waitForFunction(()=>Module.serverWorkspace.imports.blocked&&!document.querySelector('dialog'));
 assert.equal(await p.evaluate(()=>importInvocations),1);
 await p.getByRole('button',{name:'Skip automatic open',exact:true}).click();
 await p.evaluate(()=>{const transfer=new DataTransfer();transfer.items.add(new File(['mesh'],'next.stl'));window.dispatchEvent(new DragEvent('drop',{bubbles:true,dataTransfer:transfer}))});
 assert.match(await p.evaluate(()=>receivedFile),/^f_[a-f0-9]+__next\.stl$/);
 assert.equal(await p.evaluate(()=>importInvocations),2);
 const files=(await (await fetch(origin+'/api/v1/files')).json()).files;assert.equal(files.length,3,'skipping opening must keep all committed bytes');
 }finally{await b.close();await fixture.close()}
});

test('Retry acknowledges pending config then dispatches a queued drop without native DOM changes',async()=>{
 const fixture=await startHost(),origin=fixture.origin;const b=await launch();
 try{
 const context=await localContext(b,origin);const p=await context.newPage();
 await p.route('**/orcaslicer.js',async route=>{await p.evaluate(()=>{Module.noInitialRun=true;Module.onRuntimeInitialized=()=>{Module.testReady=true}});await route.continue()});
 let fail=true;await context.route('**/api/v1/config',route=>route.request().method()==='PUT'&&fail?route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:{message:'unavailable'}})}):route.continue());
 await p.goto(origin+'/orca/2.3.2-oto34s4/');await p.waitForFunction(()=>Module.testReady);
 await p.evaluate(()=>{window.importInvocations=0;Module.wxRunning=()=>true;Module.wxPage={gl:{},post(packet){if(packet.t==='keydown')importInvocations++}};Module.print('Running app');localStorage.setItem('retry-check','pending')});
 await p.waitForFunction(()=>Module.serverWorkspace.error?.status===503);
 await p.evaluate(()=>{const transfer=new DataTransfer();transfer.items.add(new File(['mesh'],'retry.stl'));window.dispatchEvent(new DragEvent('drop',{bubbles:true,dataTransfer:transfer}))});
 await p.waitForFunction(()=>Module.serverWorkspace.imports.queue[0]?.files);
 assert.equal(await p.evaluate(()=>importInvocations),0);
 fail=false;await p.getByRole('button',{name:'Retry',exact:true}).click();await p.waitForFunction(()=>importInvocations===1);
 assert.equal((await (await fetch(origin+'/api/v1/config')).json()).storage['retry-check'],'pending');
 }finally{await b.close();await fixture.close()}
});
