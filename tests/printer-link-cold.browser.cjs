const {test}=require('node:test');const assert=require('node:assert/strict');
const {startHost,launch,localContext}=require('./browser-helper.cjs');
const {startPrinter}=require('./printer-fixture.cjs');

// The slicer's own requests to a printer (upload and print after slicing) must work in a fresh page: before
// any web view (Device tab) exists and before anybody asked for the helper.
test('the slicer reaches a printer before any web view was opened',async()=>{
 const fixture=process.env.ORCA_TEST_ORIGIN?{origin:process.env.ORCA_TEST_ORIGIN,close:async()=>{}}:await startHost();
 const printer=await startPrinter(process.env.ORCA_TEST_CONTAINER);const browser=await launch();
 try{
  const origin=fixture.origin,base=new URL(origin);
  const context=await localContext(browser,base.origin);const page=await context.newPage();
  const sockets=[],errors=[];page.on('websocket',ws=>sockets.push(ws.url()));page.on('pageerror',error=>errors.push(error.message));
  await page.route('**/orcaslicer.js',async route=>{await page.evaluate(()=>{Module.noInitialRun=true;Module.onRuntimeInitialized=()=>{Module.printerFixtureReady=true}});await route.continue()});
  await page.goto(origin+'/');await page.waitForFunction(()=>Module.printerFixtureReady&&Module.serverWorkspace.hydrated);
  const native=await page.evaluate(async port=>new Promise(resolve=>{
    const socket=SOCKFS.createSocket(2,1,6);let response='';
    Module.websocket.on('open',opened=>{if(opened===socket.stream.fd){const request=new TextEncoder().encode('GET /server/info HTTP/1.1\r\nHost: fixture\r\nConnection: close\r\n\r\n');SOCKFS.websocket_sock_ops.sendmsg(socket,request,0,request.length)}});
    Module.websocket.on('message',received=>{if(received!==socket.stream.fd)return;const message=SOCKFS.websocket_sock_ops.recvmsg(socket,65536);if(message)response+=new TextDecoder().decode(message.buffer)});
    Module.websocket.on('close',closed=>{if(closed===socket.stream.fd)resolve(response||'closed without an answer')});
    Module.websocket.on('error',event=>{if(event[0]===socket.stream.fd)resolve('native tunnel failed: '+JSON.stringify(event))});
    try{SOCKFS.websocket_sock_ops.connect(socket,'127.0.0.1',port)}catch(e){resolve('connect threw '+e+' errno '+e.errno)}
   }),printer.port);
  assert.match(native,/fixture-v1/);
  // asking for the helper is put off until the printer socket exists: it then links by the page's own socket
  await page.waitForFunction(()=>B3DLan.helper()?.paired===true);
  const bridge=base.origin.replace(/^http/,'ws')+base.pathname.replace(/\/$/,'')+'/api/v1/printer-link';
  assert.ok(sockets.includes(bridge),JSON.stringify(sockets));
  assert.ok(sockets.every(url=>!/to=localhost/.test(url)),'the helper line must not go through the printer tunnel: '+JSON.stringify(sockets));
  assert.deepEqual(errors,[]);
  await context.close();
 }finally{await browser.close();await printer.close();await fixture.close()}
});
