#!/usr/bin/env node
// Built-image fixture smoke. Only /data tmpfs is writable; no host data mounts.
const {execFileSync,spawn}=require('node:child_process');
const {once}=require('node:events');
const {createInterface}=require('node:readline');
const http=require('node:http');
const {randomUUID}=require('node:crypto');

const docker=(...args)=>execFileSync('docker',args,{encoding:'utf8'}).trim();
async function main(){
 const image=process.argv[2]||'orca-pi:local',name='orca-link-'+randomUUID();
 let created=false,forward,upstream,runFinished;
 const proxy=http.createServer((request,response)=>{
  if(!upstream){response.writeHead(503);return response.end()}
  const outgoing=http.request({...upstream,path:request.url.replace(/^\/mounted(?=\/|$)/,'')||'/',method:request.method,headers:request.headers},incoming=>{
   response.writeHead(incoming.statusCode,incoming.headers);incoming.pipe(response);
  });outgoing.on('error',()=>{response.writeHead(502);response.end()});request.pipe(outgoing);
 });
 const proxySockets=new Set();proxy.on('connection',socket=>{proxySockets.add(socket);socket.on('close',()=>proxySockets.delete(socket))});
 proxy.on('upgrade',(request,socket,head)=>{
  const outgoing=http.request({...upstream,path:request.url.replace(/^\/mounted(?=\/|$)/,'')||'/',headers:request.headers});
  outgoing.on('upgrade',(response,remote,received)=>{
   socket.write('HTTP/1.1 101 Switching Protocols\r\n'+Object.entries(response.headers).map(([k,v])=>k+': '+v+'\r\n').join('')+'\r\n');
   if(received.length)socket.write(received);if(head.length)remote.write(head);remote.pipe(socket);socket.pipe(remote);
   socket.on('error',()=>remote.destroy());remote.on('error',()=>socket.destroy());socket.on('close',()=>remote.destroy());remote.on('close',()=>socket.destroy());
  });outgoing.on('response',response=>{socket.end('HTTP/1.1 '+response.statusCode+' Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');response.resume()});outgoing.on('error',()=>socket.destroy());outgoing.end();
 });
 proxy.listen(0,'127.0.0.1');await once(proxy,'listening');
 try{
  if(process.argv.includes('--forward')){
   const result=JSON.parse(execFileSync('omo',['ai','proxy','add','--port',String(proxy.address().port),'--name','Printer Link fixture smoke','--strip-prefix','--json'],{encoding:'utf8'}));
   forward=result;console.log('Registered fixture forward:',JSON.stringify(result));
  }
  const config=JSON.parse(docker('image','inspect',image))[0].Config;
  // Keep the original attached run process: its exit is the exact completion
  // event even if --rm removes the container before a later docker wait call.
  const lifecycle=spawn('docker',['run','--rm','--name',name,'--read-only','--tmpfs','/data:rw,uid=10001,gid=10001,mode=0700','--publish','127.0.0.1::8080','--entrypoint','/bin/sh',image,'-c',
   `printf '%s\n' '{"discovery":false,"search":false}' > /data/printer-link.json\nexec "$@"`,'fixture',...config.Entrypoint,...config.Cmd],{stdio:['ignore','ignore','pipe']});
  runFinished=once(lifecycle,'close');
  created=true;
  const logs=createInterface({input:lifecycle.stderr});
  await Promise.race([new Promise(resolve=>logs.on('line',line=>{if(line.includes('serving '))resolve()})),runFinished.then(([code])=>{throw Error('container exited before readiness: '+code)})]);
  logs.close();lifecycle.stderr.resume();
  const inspect=JSON.parse(docker('inspect',name))[0];if(inspect.Mounts.length)throw Error('unexpected persistent mount');
  upstream={hostname:'127.0.0.1',port:Number(inspect.NetworkSettings.Ports['8080/tcp'][0].HostPort)};
  const direct='http://127.0.0.1:'+upstream.port;
  const deadline=Date.now()+60000;
  for(;;){
   try{const response=await fetch(direct+'/api/v1/printer-link/status');if(response.status!==200)throw Error('link readiness '+response.status);break}
   catch(error){if(Date.now()>=deadline||!JSON.parse(docker('inspect',name))[0].State.Running)throw error}
  }
  async function browser(origin){
   const child=spawn('node',['--test','tests/printer-link.browser.cjs'],{stdio:'inherit',env:{...process.env,ORCA_TEST_ORIGIN:origin,ORCA_TEST_CONTAINER:name}});
   const [code]=await once(child,'close');if(code!==0)throw Error('browser fixture failed');
  }
  await browser(direct);
  await browser('http://127.0.0.1:'+proxy.address().port+'/mounted');
  if(forward?.address)await browser(forward.address.replace(/\/$/,''));
  console.log('Root and mounted image fixtures passed.');
  // Prove helper is a child, and unexpected helper exit fails the container.
  const helperProcess=docker('exec',name,'/bin/sh','-c',"for p in /proc/[0-9]*/cmdline; do case \"$(tr '\\000' ' ' < \"$p\")\" in 'node printer-link/run.mjs '*) printf '%s\\n' \"$p\";; esac; done");
  const match=/^\/proc\/(\d+)\/cmdline$/.exec(helperProcess);if(!match)throw Error('supervised helper process missing');
  docker('exec',name,'kill','-KILL',match[1]);
  const [exit]=await runFinished;if(exit===0)throw Error('helper failure did not fail host');
  created=false;console.log('Unexpected helper exit stopped container with status '+exit+'.');
  let startup;
  try {docker('run','--rm','--read-only','--tmpfs','/data:rw,uid=10001,gid=10001,mode=0700',image,'-data','/data','-printer-link','/missing-helper.mjs')}
  catch(error){startup=error}
  if(startup?.status!==1 || !startup.stderr.includes('Printer Link startup failed'))throw Error('missing helper did not report startup failure');
  console.log('Missing helper fails startup visibly.');
 }finally{
  if(created){try{docker('stop',name)}catch{}if(runFinished)await runFinished}
  for(const socket of proxySockets)socket.destroy();proxy.closeAllConnections();await new Promise(resolve=>proxy.close(resolve));
  if(forward){
   // The exact returned id is used only for removing this run's own forward.
   const id=forward.forward?.id??forward.id;
   if(id)execFileSync('omo',['ai','proxy','remove',String(id)],{stdio:'inherit'});
  }
 }
}
main().catch(error=>{console.error(error);process.exitCode=1});
