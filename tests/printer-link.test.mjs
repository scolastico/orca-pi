import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import net from 'node:net';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {startBridge} from '../printer-link/run.mjs';
import {wsConnect} from '../printer-link/upstream/bambu-home/ws.mjs';
import moonraker from '../printer-link/upstream/drivers/moonraker.mjs';

const origin = 'http://orca-host.internal';
const secret = 'fixture-private-key';
async function fixture(t, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orca-link-'));
  t.after(async () => {
    if (!path.isAbsolute(root) || root === os.tmpdir() || !root.startsWith(os.tmpdir() + '/orca-link-')) throw Error('unsafe cleanup');
    await rm(root, {recursive:true, force:true});
  });
  const bridge = await startBridge({file:path.join(root, 'printer-link.json'), secret, discover:false, ...options});
  t.after(() => bridge.stop());
  return {...bridge, root};
}
async function line(port, query = '', headers = {}) {
  return wsConnect(`ws://127.0.0.1:${port}/${query}`, {headers:{Origin:origin, Authorization:`Bearer ${secret}`, ...headers}});
}
function inbox(ws) {
  const queued=[], waiting=[];
  ws.onText = text => {const value=JSON.parse(text); if(waiting.length)waiting.shift()(value);else queued.push(value)};
  return {next:() => queued.length ? Promise.resolve(queued.shift()) : new Promise(resolve=>waiting.push(resolve)), send:value=>ws.sendText(JSON.stringify(value))};
}

test('real helper pairing, permissions, printer list, search errors, and identity survive restart', async t => {
  const bridge = await fixture(t);
  const ws = await line(bridge.port); t.after(()=>ws.end()); const messages=inbox(ws);
  messages.send({op:'hello',camera_acks:true});
  const hello=await messages.next();
  assert.equal(hello.ev,'helper'); assert.equal(hello.paired,true); assert.equal(hello.version,'11'); assert.match(hello.id,/^[a-f0-9]{32}$/);
  messages.send({op:'printers',id:1}); assert.deepEqual(await messages.next(),{id:1,ev:'printers',printers:[]});
  messages.send({op:'search',id:2,ip:'8.8.8.8'});
  const refusal=await messages.next(); assert.equal(refusal.ok,false); assert.match(refusal.error,/local network/i);
  messages.send({op:'connect',dev_id:'fixture',ip:'8.8.8.8',code:'never-log-this'});
  const connection=await messages.next(); assert.equal(connection.status,1); assert.match(connection.msg,/local network/i);
  for(const op of ['detect','verify','upload','print']){
    messages.send({op,id:op,dev_id:'fixture',ip:'8.8.8.8'});
    const result=await messages.next();assert.equal(result.id,op);assert.match(result.error,/local network/i);
  }
  messages.send({op:'send',dev_id:'fixture',msg:'{"system":{"command":"fixture"}}'});
  assert.equal((await messages.next()).ev,'needs');
  messages.send({op:'allow',what:'control'}); assert.equal((await messages.next()).ok,true);
  ws.end(); await bridge.stop();
  const state=JSON.parse(await readFile(path.join(bridge.root,'printer-link.json'),'utf8'));
  assert.equal((await stat(path.join(bridge.root,'printer-link.json'))).mode&0o777,0o600);
  assert.equal(state.paired.length,1); assert.ok(state.paired[0].may.includes('control'));
  const second=await startBridge({file:path.join(bridge.root,'printer-link.json'),secret,discover:false}); t.after(()=>second.stop());
  const next=await line(second.port); t.after(()=>next.end()); const again=inbox(next); again.send({op:'hello'});
  assert.equal((await again.next()).id,hello.id);
});

test('private helper door refuses callers without the server credential',async t=>{
  const bridge=await fixture(t);
  await assert.rejects(line(bridge.port,'',{Authorization:''}),{status:403});
  await assert.rejects(line(bridge.port,'',{Origin:'https://foreign.example'}),{status:403});
});

test('actual upstream discovery probes a Moonraker HTTP fixture and returns its slicer address',async t=>{
  const requests=[];
  const printer=http.createServer((req,res)=>{
    requests.push(req.url);res.setHeader('content-type','application/json');
    res.end(JSON.stringify({result:req.url==='/server/info'?{moonraker_version:'fixture',klippy_state:'ready'}:{hostname:'Fixture Voron'}}));
  });
  printer.listen(0,'127.0.0.1');await once(printer,'listening');t.after(()=>new Promise(r=>printer.close(r)));
  const port=printer.address().port;
  const bridge=await fixture(t,{drivers:[{...moonraker,ports:[port]}]});
  const ws=await line(bridge.port);t.after(()=>ws.end());const messages=inbox(ws);
  messages.send({op:'search',id:1,ip:'127.0.0.1'});const search=await messages.next();assert.equal(search.ev,'searched');assert.equal(search.found,1);
  messages.send({op:'printers',id:2});const result=await messages.next();
  assert.equal(result.printers[0].kind,'moonraker');assert.equal(result.printers[0].name,'Fixture Voron');
  assert.equal(result.printers[0].slicerHost,`127.0.0.1:${port}`);assert.deepEqual(requests,['/server/info','/printer/info']);
});

test('native binary tunnel preserves bytes and refuses internet destinations',async t=>{
  const printer=net.createServer(socket=>socket.pipe(socket));printer.listen(0,'127.0.0.1');await once(printer,'listening');
  t.after(()=>new Promise(r=>printer.close(r)));
  const bridge=await fixture(t);const ws=await line(bridge.port,`?to=127.0.0.1:${printer.address().port}`);
  const data=Buffer.from([0,255,1,2,13,10]);const reply=new Promise(r=>{ws.onBinary=r});ws.sendBinary(data);assert.deepEqual(await reply,data);ws.end();
  const denied=await line(bridge.port,'?to=8.8.8.8:53');await new Promise(r=>{denied.onClose=r});
});

test('native connect and detect failures report actual local fixture errors',async t=>{
  const printer=net.createServer(socket=>socket.destroy());printer.listen(0,'127.0.0.1');await once(printer,'listening');
  t.after(()=>new Promise(r=>printer.close(r)));
  const bridge=await fixture(t);await bridge.stop();
  await writeFile(path.join(bridge.root,'printer-link.json'),JSON.stringify({mqttPort:printer.address().port}));
  const configured=await startBridge({file:path.join(bridge.root,'printer-link.json'),secret,discover:false});t.after(()=>configured.stop());
  const ws=await line(configured.port);t.after(()=>ws.end());const messages=inbox(ws);
  messages.send({op:'connect',dev_id:'fixture',ip:'127.0.0.1',code:'fixture-code'});
  const failed=await messages.next();assert.equal(failed.ev,'connect');assert.equal(failed.status,1);assert.ok(failed.msg);
  messages.send({op:'detect',id:10,ip:'127.0.0.1'});assert.deepEqual(await messages.next(),{id:10,ok:false});
});

test('bad settings and public configured destinations fail before readiness',async t=>{
  const bridge=await fixture(t);await bridge.stop();
  const file=path.join(bridge.root,'printer-link.json');
  for(const settings of ['{broken',JSON.stringify({added:[{kind:'moonraker',host:'8.8.8.8'}]})]){
    await writeFile(file,settings);
    await assert.rejects(startBridge({file,secret,discover:false}));
  }
});

test('adapter exits when the owning host pipe closes during startup',{timeout:10000},async t=>{
  const bridge=await fixture(t);await bridge.stop();
  const file=path.join(bridge.root,'printer-link.json');
  const state=JSON.parse(await readFile(file,'utf8'));state.searchHosts=['localhost'];state.discovery=false;state.search=false;await writeFile(file,JSON.stringify(state));
  // Hold startup's local DNS result until the owning pipe has ended. This
  // proves EOF precedes readiness without a sleep or scheduler assumption.
  const preload=`import dns from 'node:dns/promises';const ended=new Promise(r=>process.stdin.once('end',r));const lookup=dns.lookup;dns.lookup=async(...args)=>{await ended;return lookup(...args)};`;
  const child=spawn('node',['--import','data:text/javascript,'+encodeURIComponent(preload),'printer-link/run.mjs',file],{stdio:['pipe','ignore','pipe']});
  const closed=once(child,'close');t.after(async()=>{if(child.exitCode===null)child.kill('SIGKILL');await closed});
  child.stdin.end(JSON.stringify({secret:'fixture-private-credential-32-characters'})+'\n');
  const [code]=await closed;assert.equal(code,0);
});
