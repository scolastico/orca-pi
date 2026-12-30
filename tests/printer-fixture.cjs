const {spawn}=require('node:child_process');
const {createInterface}=require('node:readline');
const {once}=require('node:events');

// Read-only Moonraker/Mainsail-like fixture. No printer action endpoints exist.
const source=`
import http from 'node:http';
import {createHash} from 'node:crypto';
import {wsAccept} from './printer-link/upstream/bambu-home/ws.mjs';
const sockets=new Set();
const server=http.createServer((req,res)=>{
 if(req.url==='/disconnect'){req.socket.destroy();return}
 // answers what arrived, so a test can tell that a large request body came through complete and in order
 if(req.url==='/received'&&req.method==='POST'){const hash=createHash('sha256');let bytes=0;req.on('data',d=>{bytes+=d.length;hash.update(d)});req.on('end',()=>{res.setHeader('content-type','application/json');res.end(JSON.stringify({bytes,sha256:hash.digest('hex')}))});return}
 if(req.url==='/server/info'){res.setHeader('content-type','application/json');return res.end(JSON.stringify({result:{moonraker_version:'fixture-v1',klippy_state:'ready'}}))}
 if(req.url==='/assets/app.js'){
  res.setHeader('content-type','text/javascript');return res.end(\`fetch('/server/info').then(r=>r.json()).then(j=>document.querySelector('#http').textContent=j.result.moonraker_version);
   const ws=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/websocket');
   ws.onopen=()=>ws.send(JSON.stringify({jsonrpc:'2.0',id:1,method:'server.info'}));
   ws.onmessage=e=>{document.querySelector('#socket').textContent=JSON.parse(e.data).result.moonraker_version;ws.close()};
   const worker=new Worker('/assets/worker.js');worker.onmessage=e=>{document.querySelector('#worker').textContent=e.data;worker.terminate()};\`)
 }
 if(req.url==='/assets/worker.js'){res.setHeader('content-type','text/javascript');return res.end("fetch(location.origin+'/server/info').then(r=>r.json()).then(j=>postMessage(j.result.moonraker_version))")}
 if(req.url==='/'){res.setHeader('content-type','text/html');return res.end('<!doctype html><head><title>Printer fixture</title></head><body><output id=http></output><output id=socket></output><output id=worker></output><script src=/assets/app.js></script>')}
 res.writeHead(404);res.end('fixture: unknown path');
});
server.on('connection',s=>{sockets.add(s);s.on('close',()=>sockets.delete(s))});
server.on('upgrade',(req,socket,head)=>{
 if(req.url!=='/websocket'){socket.destroy();return}
 const ws=wsAccept(req,socket,head);
 ws.onText=text=>{const m=JSON.parse(text);ws.sendText(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{moonraker_version:'fixture-v1'}}))};
});
server.listen(0,'0.0.0.0',()=>console.log(JSON.stringify({port:server.address().port})));
process.stdin.resume();process.stdin.on('end',()=>{for(const socket of sockets)socket.destroy();server.close(()=>process.exit(0))});
`;
async function startPrinter(container){
 const executable=container?'docker':'node';const args=container?['exec','-i',container,'node','--input-type=module','-e',source]:['--input-type=module','-e',source];
 const child=spawn(executable,args,{stdio:['pipe','pipe','inherit']});const closed=once(child,'close');const lines=createInterface({input:child.stdout});
 const port=await Promise.race([once(lines,'line').then(([line])=>JSON.parse(line).port),closed.then(([code])=>{throw Error('printer fixture exited '+code)})]);lines.close();
 return {port,async close(){child.stdin.end();const [code]=await closed;if(code!==0)throw Error('printer fixture exited '+code)}};
}
module.exports={startPrinter};
