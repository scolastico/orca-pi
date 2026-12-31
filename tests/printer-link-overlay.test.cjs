const {test}=require('node:test');const assert=require('node:assert/strict');const {readFileSync}=require('node:fs');const vm=require('node:vm');
test('host bridge selects ws/wss with root, versioned and stripped proxy prefixes; native helper sockets keep their API route',()=>{
 for(const [origin,prefix] of [['http://localhost:8080',''],['https://slicer.example','/mounted'],['https://slicer.example','/orca'],['https://slicer.example','/orca/apps/orca']]){
  const opened=[];class WebSocket{static OPEN=1;constructor(url,...rest){opened.push([url,...rest])}}
  const context={Module:{},WebSocket,URL,URLSearchParams,ORCA_HOST_PREFIX:prefix,location:{origin,href:origin+prefix+'/',search:'?bridge=ws%3A%2F%2Fold-helper%3A8770'}};context.window=context;
  vm.createContext(context);vm.runInContext(readFileSync('internal/overlay/web/server-printer-link.js','utf8'),context);
  const bridge=origin.replace(/^http/,'ws')+prefix+'/api/v1/printer-link';
  assert.equal(context.Module.lanBridge,bridge);assert.equal(context.Module.relayUrl,bridge);
  new context.WebSocket('ws://localhost:8770/?token=old-browser-secret');
  new context.WebSocket('ws://old-helper:8770/?to=printer:80&token=old-browser-secret',['binary']);
  new context.WebSocket('wss://unrelated.example/socket');
  assert.equal(opened[0][0],bridge);assert.equal(opened[1][0],bridge+'?to=printer%3A80');assert.deepEqual(opened[1][1],['binary']);
  assert.equal(opened[2][0],'wss://unrelated.example/socket');assert.equal(context.WebSocket.OPEN,1);
 }
});

test('page sockets to a tunnel send a large body in pieces; the control socket and foreign sockets send it whole',()=>{
 const sent=[];class WebSocket{constructor(url){this.url=String(url)}send(data){sent.push([this.url,data])}}
 const context={Module:{},WebSocket,URL,URLSearchParams,Uint8Array,ArrayBuffer,ORCA_HOST_PREFIX:'/mounted',location:{origin:'https://slicer.example',href:'https://slicer.example/mounted/',search:''}};context.window=context;
 vm.createContext(context);vm.runInContext(readFileSync('internal/overlay/web/server-printer-link.js','utf8'),context);
 const body=new Uint8Array(3*1024*1024+7);for(let i=0;i<body.length;i++)body[i]=i%253;
 new context.WebSocket('ws://localhost:8770/?to=moonraker:7125').send(body);
 assert.ok(sent.length>1);assert.ok(sent.every(([url,piece])=>url==='wss://slicer.example/mounted/api/v1/printer-link?to=moonraker%3A7125'&&piece.byteLength<=1024*1024));
 assert.ok(Buffer.concat(sent.map(([,piece])=>Buffer.from(piece.buffer,piece.byteOffset,piece.byteLength))).equals(Buffer.from(body)));
 sent.length=0;new context.WebSocket('ws://localhost:8770/').send(body);new context.WebSocket('wss://unrelated.example/socket?to=a:1').send(body);
 assert.deepEqual(sent.map(([,data])=>data),[body,body]);
});

test('asking for the helper is put off until the printer socket exists, once per turn',()=>{
 // The pinned runtime calls B3DHelper.reaching() while it constructs a printer socket with window.WebSocket
 // swapped for its tunnel class. Opening the helper line right there goes through the tunnel and recurses.
 const timers=[];let asked=0;
 const context={Module:{preRun:[()=>{}]},WebSocket:class{},URL,URLSearchParams,ORCA_HOST_PREFIX:'',location:{origin:'http://localhost:8080',href:'http://localhost:8080/',search:''},setTimeout:fn=>timers.push(fn)};
 context.window=context;context.B3DHelper={reaching(){asked++}};
 vm.createContext(context);vm.runInContext(readFileSync('internal/overlay/web/server-printer-link.js','utf8'),context);
 assert.equal(context.Module.preRun.length,2);for(const run of context.Module.preRun)run();
 context.B3DHelper.reaching();context.B3DHelper.reaching();
 assert.equal(asked,0,'nothing opens inside the caller');assert.equal(timers.length,1);
 timers.shift()();assert.equal(asked,1);
 context.B3DHelper.reaching();assert.equal(timers.length,1);timers.shift()();assert.equal(asked,2);
});
