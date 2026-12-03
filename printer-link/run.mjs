// Private container adapter around the pinned, unmodified MIT helper.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns/promises';
import {timingSafeEqual} from 'node:crypto';
import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';
import {startHelper} from './upstream/bambu-home/helper.mjs';
import {wsAccept, wsConnect} from './upstream/bambu-home/ws.mjs';
import {onHouseNetwork} from './upstream/bambu-home/tunnel.mjs';

const INTERNAL_ORIGIN = 'http://orca-host.internal';
const LOCAL_ONLY = 'Printer Link permits only destinations on the local network.';

async function localAddress(host) {
  if (typeof host !== 'string' || !host || /[\s/@?#]/.test(host)) throw Error(LOCAL_ONLY);
  const addresses = net.isIP(host) ? [{address:host}] : await dns.lookup(host, {all:true});
  const found = addresses.find(a=>onHouseNetwork(a.address));
  if (!found) throw Error(LOCAL_ONLY);
  return found.address;
}

// Pin DNS results before passing control destinations to upstream too. Its TCP
// tunnel already resolves and connects only to concrete local-network addresses.
async function guard(text) {
  const message = JSON.parse(text);
  if (['connect','detect','verify','upload','print'].includes(message.op)) message.ip = await localAddress(message.ip);
  if (message.op === 'search' && message.ip) {
    if (!net.isIPv4(message.ip) || !onHouseNetwork(message.ip)) throw Error(LOCAL_ONLY);
  }
  return JSON.stringify(message);
}
function refused(line, text) {
  let m; try {m=JSON.parse(text)} catch {return}
  const error = LOCAL_ONLY;
  if (m.op === 'connect') line.sendText(JSON.stringify({ev:'connect',dev_id:m.dev_id,status:1,msg:error}));
  else if (m.op === 'detect') line.sendText(JSON.stringify({id:m.id,ok:false,error}));
  else if (m.op === 'search') line.sendText(JSON.stringify({id:m.id,ev:'searched',ok:false,found:0,error}));
  else line.sendText(JSON.stringify({id:m.id,stage:'error',code:-1,error}));
}

export async function startBridge({file, secret, discover=true, drivers}) {
  let state={};
  try {state=JSON.parse(fs.readFileSync(file,'utf8'))} catch(error) {if(error.code!=='ENOENT')throw Error('Invalid printer-link settings')}
  // This deployment uses the native LAN side only, never the upstream cloud
  // account/box relay. Administrator settings cannot enable cloud callbacks.
  if (!state || typeof state!=='object' || Array.isArray(state)) throw Error('Invalid printer-link settings');
  for (const host of state.searchHosts ?? []) await localAddress(host);
  for (const printer of state.added ?? []) await localAddress(printer.host);
  const save = patch => {
    Object.assign(state,patch);
    fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
    const fd=fs.openSync(file+'.pending','w',0o600);
    try {fs.fchmodSync(fd,0o600);fs.writeFileSync(fd,JSON.stringify(state,null,2));fs.fsyncSync(fd)} finally {fs.closeSync(fd)}
    fs.renameSync(file+'.pending',file);
    const directory=fs.openSync(path.dirname(file),'r');try {fs.fsyncSync(directory)} finally {fs.closeSync(directory)}
  };
  const helper=startHelper({
    identity:state.identity,paired:state.paired,origins:[INTERNAL_ORIGIN],tabPort:0,tabHost:'127.0.0.1',name:'Server Printer Link',
    added:state.added,searchHosts:state.searchHosts,search:state.search,
    mqttPort:state.mqttPort,ftpPort:state.ftpPort,ssdpPort:state.ssdpPort,drivers,
  },{save,say:()=>{},discover:discover && state.discovery!==false,loop:false});
  const helperPort=await helper.tabPort;
  await helper.webPort;
  let token=state.bridgeToken;
  if (!helper.pairing.verify(token)) {
    token=helper.pairing.pair(helper.pairing.code,{origin:INTERNAL_ORIGIN,name:'Server workspace'});
    save({bridgeToken:token});
  }
  const sockets=new Set();
  const server=http.createServer((req,res)=>{res.writeHead(404);res.end()});
  server.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket))});
  server.on('upgrade',async(req,socket,head)=>{
    const actual=Buffer.from(req.headers.authorization || ''), expected=Buffer.from('Bearer '+secret);
    if (actual.length!==expected.length || !timingSafeEqual(actual,expected) || req.headers.origin!==INTERNAL_ORIGIN) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');return;
    }
    let remote;
    try {
      const requested=new URL(req.url,'http://internal'), target=new URL(`http://127.0.0.1:${helperPort}/`);
      if(requested.searchParams.has('to'))target.searchParams.set('to',requested.searchParams.get('to'));
      target.searchParams.set('token',token);
      remote=await wsConnect(target,{headers:{Origin:INTERNAL_ORIGIN,...(req.headers['sec-websocket-protocol']?{'Sec-WebSocket-Protocol':req.headers['sec-websocket-protocol']}:{})}});
      if(socket.destroyed){remote.end();return}
      const client=wsAccept(req,socket,head);if(!client){remote.end();return}
      remote.onText=text=>client.sendText(text);remote.onBinary=bytes=>client.sendBinary(bytes);
      remote.onClose=()=>client.end();client.onClose=()=>remote.end();
      // Serialize validation with binary files; asynchronous DNS must never let a
      // print's bytes overtake its control message.
      let queue=Promise.resolve();
      client.onText=text=>{queue=queue.then(async()=>{
        if(requested.searchParams.has('to'))return;
        try {remote.sendText(await guard(text))} catch {refused(client,text)}
      }).catch(()=>client.end())};
      client.onBinary=bytes=>{queue=queue.then(()=>remote.sendBinary(bytes)).catch(()=>client.end())};
    } catch {remote?.end();socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')}
  });
  const port=await new Promise((resolve,reject)=>{
    server.once('error',reject);server.listen(0,'127.0.0.1',()=>resolve(server.address().port));
  });
  let stopped;
  return {port,stop(){
    if(!stopped)stopped=new Promise(resolve=>{helper.stop();for(const socket of sockets)socket.destroy();server.close(resolve)});
    return stopped;
  }};
}

async function main() {
  const input=createInterface({input:process.stdin});
  let bridge, parentClosed=false;
  const stop=()=>{parentClosed=true;if(bridge)bridge.stop().finally(()=>process.exit(0))};
  input.on('close',stop);
  process.on('SIGTERM',stop);process.on('SIGINT',stop);
  const first=await new Promise((resolve,reject)=>{
    input.once('line',resolve);input.once('close',()=>reject(Error('Host pipe closed before startup')));
  });
  const {secret}=JSON.parse(first);
  if(typeof secret!=='string' || secret.length<32)throw Error('Missing private bridge credential');
  bridge=await startBridge({file:process.argv[2],secret});
  if(parentClosed){stop();return}
  process.stdout.write(JSON.stringify({port:bridge.port})+'\n');
}
if(import.meta.url===pathToFileURL(process.argv[1]||'').href) {
  // Upstream diagnostics can contain pairing codes. Never forward them to logs.
  process.on('uncaughtException',()=>{process.stderr.write('Printer Link helper failed\n');process.exit(1)});
  process.on('unhandledRejection',()=>{process.stderr.write('Printer Link helper failed\n');process.exit(1)});
  main().catch(()=>{process.stderr.write('Printer Link startup failed\n');process.exit(1)});
}
