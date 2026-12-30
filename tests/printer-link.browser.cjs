const {test}=require('node:test');const assert=require('node:assert/strict');
const {startHost,launch,localContext}=require('./browser-helper.cjs');
const {startPrinter}=require('./printer-fixture.cjs');

test('pristine native helper and webview route control, TCP, HTTP, WebSockets and workers through the server bridge',async()=>{
 const fixture=process.env.ORCA_TEST_ORIGIN?{origin:process.env.ORCA_TEST_ORIGIN,close:async()=>{}}:await startHost();
 const printer=await startPrinter(process.env.ORCA_TEST_CONTAINER);const browser=await launch();
 try{
  const origin=fixture.origin,base=new URL(origin),prefix=base.pathname.replace(/\/$/,'');
  const context=await localContext(browser,base.origin);const page=await context.newPage();
  const sockets=[],errors=[];page.on('websocket',ws=>sockets.push(ws.url()));page.on('pageerror',error=>errors.push(error.message));
  // Initialize the actual unmodified runtime without starting the native wizard.
  await page.route('**/orcaslicer.js',async route=>{await page.evaluate(()=>{Module.noInitialRun=true;Module.onRuntimeInitialized=()=>{Module.printerFixtureReady=true}});await route.continue()});
  await page.goto(process.env.ORCA_TEST_ROOT_SHELL==='1'?base.origin+'/':origin+'/');await page.waitForFunction(()=>Module.printerFixtureReady&&Module.serverWorkspace.hydrated);
  await page.evaluate(async()=>{_wxpage_wv_setup();await Module.wxwvReady});
  const printerURL=await page.evaluate(port=>Module.wxwvResolve('http://127.0.0.1:'+port+'/'),printer.port);
  assert.equal(printerURL,base.origin+prefix+'/orca/__lan/127.0.0.1/'+printer.port+'/');
  assert.equal(await page.evaluate(url=>Module.wxwvResolve(url),printerURL),printerURL);
  const bridge=base.origin.replace(/^http/,'ws')+prefix+'/api/v1/printer-link';
  assert.equal(await page.evaluate(()=>Module.lanBridge),bridge);
  await page.evaluate(()=>B3DLan.askHelper());await page.waitForFunction(()=>B3DLan.helper()?.paired===true);
  assert.equal(await page.evaluate(()=>B3DLan.helper().version),'11');
  assert.ok(sockets.includes(bridge),JSON.stringify(sockets));
  // Browser's actual network worker (SOCKFS) uses Module.lanBridge. Exchange an
  // HTTP request through it, not just a page-created socket.
  const native=await page.evaluate(async port=>{
   return new Promise((resolve,reject)=>{
    // The pinned net worker installs SOCKFS.websocket_sock_ops.createPeer.
    const socket=SOCKFS.createSocket(2,1,6);
    let response='';
    Module.websocket.on('open',opened=>{if(opened===socket.stream.fd){const request=new TextEncoder().encode('GET /server/info HTTP/1.1\r\nHost: fixture\r\nConnection: close\r\n\r\n');SOCKFS.websocket_sock_ops.sendmsg(socket,request,0,request.length)}});
    Module.websocket.on('message',received=>{
     if(received!==socket.stream.fd)return;
     const message=SOCKFS.websocket_sock_ops.recvmsg(socket,65536);if(message)response+=new TextDecoder().decode(message.buffer);
    });
    Module.websocket.on('close',closed=>{if(closed===socket.stream.fd){Module.FS.close(socket.stream);resolve(response)}});
    Module.websocket.on('error',event=>{if(event[0]===socket.stream.fd)reject(Error('native tunnel failed'))});
    SOCKFS.websocket_sock_ops.connect(socket,'127.0.0.1',port);
   });
  },printer.port);
  assert.match(native,/fixture-v1/);
  const workerSession=await context.newCDPSession(page),versions=new Map(),waiters=[];
  workerSession.on('ServiceWorker.workerVersionUpdated',({versions:updates})=>{
   for(const version of updates)versions.set(version.versionId,version);
   for(const waiter of [...waiters]){const value=[...versions.values()].find(waiter.match);if(value){waiters.splice(waiters.indexOf(waiter),1);waiter.resolve(value)}}
  });
  const workerState=match=>{const value=[...versions.values()].find(match);return value?Promise.resolve(value):new Promise(resolve=>waiters.push({match,resolve}))};
  await workerSession.send('ServiceWorker.enable');
  await page.evaluate(async({prefix,port})=>{
   const registration=await navigator.serviceWorker.register(prefix+'/orca/wxwebview-sw.js',{scope:prefix+'/orca/'});
   const worker=registration.installing||registration.waiting||registration.active;
   if(worker.state!=='activated')await new Promise(resolve=>worker.addEventListener('statechange',()=>{if(worker.state==='activated')resolve()}));
   const frame=document.createElement('iframe');frame.name='printer-fixture';frame.src=Module.wxwvResolve('http://127.0.0.1:'+port+'/');document.body.append(frame);
  },{prefix,port:printer.port});
  const frame=page.frameLocator('iframe[name="printer-fixture"]');
  await frame.locator('#http').filter({hasText:'fixture-v1'}).waitFor();
  await frame.locator('#socket').filter({hasText:'fixture-v1'}).waitFor();
  await frame.locator('#worker').filter({hasText:'fixture-v1'}).waitFor();
  assert.equal(await frame.locator('body').evaluate(()=>window.__wxwvLan.host),'127.0.0.1');
  // Stop the actual browser worker, then navigate to wake a fresh instance.
  // Its bridge must come from host configuration before any legacy page message.
  const active=await workerState(v=>v.scriptURL===base.origin+prefix+'/orca/wxwebview-sw.js'&&v.status==='activated'&&v.runningStatus==='running');
  const stopped=workerState(v=>v.versionId===active.versionId&&v.runningStatus==='stopped');
  await workerSession.send('ServiceWorker.stopWorker',{versionId:active.versionId});await stopped;
  const printerFrame=page.frames().find(f=>f.name()==='printer-fixture');await printerFrame.goto(printerURL);
  await frame.locator('#http').filter({hasText:'fixture-v1'}).waitFor();
  await frame.locator('#socket').filter({hasText:'fixture-v1'}).waitFor();
  await frame.locator('#worker').filter({hasText:'fixture-v1'}).waitFor();
  const status=await frame.locator('body').evaluate(()=>fetch('/missing').then(r=>r.status));assert.equal(status,404);
  const failure=await frame.locator('body').evaluate(async()=>{const r=await fetch('/disconnect');return {status:r.status,body:await r.text()}});
  assert.equal(failure.status,502);assert.match(failure.body,/printer did not answer/i);
  // A file upload is one request with a large body. The worker sends it in pieces (a proxy in front of the
  // host may refuse one large message); the printer must receive the same bytes in the same order.
  const upload=await frame.locator('body').evaluate(async()=>{
   const body=new Uint8Array(6*1024*1024+321);for(let i=0;i<body.length;i++)body[i]=(i*31+(i>>>11))&255;
   const digest=[...new Uint8Array(await crypto.subtle.digest('SHA-256',body))].map(b=>b.toString(16).padStart(2,'0')).join('');
   const r=await fetch('/received',{method:'POST',body});return {status:r.status,sent:body.length,digest,...await r.json()};
  });
  assert.equal(upload.status,200);assert.equal(upload.bytes,upload.sent);assert.equal(upload.sha256,upload.digest);
  assert.deepEqual(errors,[]);
  assert.ok(sockets.every(url=>url.startsWith(bridge)),JSON.stringify(sockets));
  await context.close();
 }finally{await browser.close();await printer.close();await fixture.close()}
});
