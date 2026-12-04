const {test}=require('node:test');
const assert=require('node:assert/strict');
const {startHost,launch,localContext}=require('./browser-helper.cjs');

async function shell(browser,origin,options={}){
 const context=await localContext(browser,origin,{viewport:{width:1000,height:700},...options});
 const page=await context.newPage();
 await page.addInitScript(()=>{
  window.addEventListener('pointerdown',event=>{window.badgePointerId=event.pointerId},true);
 });
 // Exercise the real host shell and API without starting the native runtime.
 await page.route('**/install-and-lazy-load.js',route=>route.fulfill({contentType:'text/javascript',body:''}));
 await page.goto(origin+'/');
 await page.evaluate(async()=>{
  await Module.serverWorkspace.hydrate(()=>{});
  Module.serverStartup.hydrated();Module.print('Running app');
  Module.serverWorkspace.status('saved','Saved on server');
 });
 await atCorner(page,true,false);return page;
}
async function bounds(page){return page.locator('#server-workspace').boundingBox()}
async function pressText(page){
 const text=await page.locator('#server-status').boundingBox();
 const point={x:text.x+text.width/2,y:text.y+text.height/2};
 await page.mouse.move(point.x,point.y);await page.mouse.down();return point;
}
async function settled(page){
 await page.locator('#server-workspace').evaluate(async panel=>{
  // Content/viewport changes intentionally cancel a snap to clamp immediately.
  while(panel.getAnimations().length)await Promise.all(panel.getAnimations().map(animation=>animation.finished.catch(error=>{if(error.name!=='AbortError')throw error})));
 });
}
async function atCorner(page,right,bottom){
 await page.waitForFunction(({right,bottom})=>{
  const r=document.getElementById('server-workspace').getBoundingClientRect();
  return Math.abs((right?innerWidth-r.right:r.left)-8)<1 && Math.abs((bottom?innerHeight-r.bottom:r.top)-4)<1;
 },{right,bottom});
}
async function inside(page){
 await page.waitForFunction(()=>{
  const panel=document.getElementById('server-workspace'),r=panel.getBoundingClientRect();
  return r.left>=0 && r.top>=0 && r.right<=innerWidth && r.bottom<=innerHeight && panel.scrollWidth<=panel.clientWidth;
 });
}
async function buttonDoesNotDrag(page,button){
 const before=await bounds(page),rect=await button.boundingBox();
 await page.mouse.move(rect.x+rect.width/2,rect.y+rect.height/2);await page.mouse.down();
 await page.mouse.move(500,350);assert.deepEqual(await bounds(page),before);
 await page.mouse.up();assert.deepEqual(await bounds(page),before);
}

test('status text captures drag across application frames and snaps smoothly to each nearest corner',async()=>{
 const fixture=await startHost(),browser=await launch();
 try{
  const page=await shell(browser,fixture.origin);
  await atCorner(page,true,false);
  await page.getByRole('button',{name:'Files',exact:true}).evaluate(button=>{const label=document.createElement('span');label.textContent=button.textContent;button.replaceChildren(label)});
  await buttonDoesNotDrag(page,page.getByRole('button',{name:'Files',exact:true}));
  await page.evaluate(()=>{
   const frame=document.createElement('iframe');frame.srcdoc='<body style="margin:0"><canvas width="1000" height="700"></canvas></body>';
   frame.style='position:fixed;inset:0;width:100%;height:100%;border:0';document.body.append(frame);
   window.nativeInputs=[];
   // Register after the overlay, like the native document input bridge.
   for(const type of ['pointerdown','pointermove','pointerup','pointercancel','mousedown','mouseup','mousemove','touchstart','touchend','touchmove','touchcancel'])window.addEventListener(type,e=>nativeInputs.push(e.type),true);
  });
  await page.frameLocator('iframe').locator('canvas').waitFor();
  assert.equal(await page.locator('#server-status').evaluate(e=>getComputedStyle(e).cursor),'grab');
  assert.equal(await page.locator('#server-status').evaluate(e=>getComputedStyle(e).userSelect),'none');
  await page.locator('#server-status').click();
  await page.locator('#server-status').dispatchEvent('touchcancel');
  assert.equal(await page.evaluate(()=>getSelection().toString()),'');
  assert.deepEqual(await page.evaluate(()=>nativeInputs),[]);
  for(const [right,bottom,x,y] of [[false,true,180,510],[false,false,240,150],[true,true,750,500],[true,false,710,180]]){
   const before=await bounds(page),start=await pressText(page);
   assert.equal(await page.locator('#server-workspace').evaluate(e=>e.hasPointerCapture(badgePointerId)),true);
   assert.equal(await page.locator('#server-status').evaluate(e=>getComputedStyle(e).cursor),'grabbing');
   await page.mouse.move(x,y);
   const moved=await bounds(page);
   assert.ok(Math.abs(moved.x-(before.x+x-start.x))<1);
   assert.ok(Math.abs(moved.y-(before.y+y-start.y))<1);
   await page.evaluate(()=>{
    const panel=document.getElementById('server-workspace'),animate=Element.prototype.animate;
    panel.animate=function(...args){
     const animation=animate.apply(this,args);window.snapAnimations=[animation];animation.pause();return animation;
    };
   });
   await page.mouse.up();
   assert.equal(await page.evaluate(()=>snapAnimations.length),1,'release must animate instead of teleporting');
   const paused=await bounds(page);
   assert.ok(Math.abs(paused.x-moved.x)<1 && Math.abs(paused.y-moved.y)<1);
   await page.evaluate(async()=>{snapAnimations.forEach(animation=>animation.play());await Promise.all(snapAnimations.map(animation=>animation.finished))});
   await atCorner(page,right,bottom);
   assert.equal(await page.locator('#server-workspace').evaluate(e=>e.hasPointerCapture(badgePointerId)),false);
  }
  // Captured legacy motion must not leak into the native bridge or select text.
  assert.deepEqual(await page.evaluate(()=>nativeInputs),[]);
  assert.equal(await page.evaluate(()=>getSelection().toString()),'');
  await page.reload();await atCorner(page,true,false);
 }finally{await browser.close();await fixture.close()}
});

test('measured badge stays in the viewport during drag, resizing and wrapped error growth',async()=>{
 const fixture=await startHost(),browser=await launch();
 try{
  const page=await shell(browser,fixture.origin);
  await pressText(page);await page.mouse.move(-200,-200);await inside(page);
  await page.mouse.move(1400,1100);await inside(page);await page.mouse.up();await settled(page);await atCorner(page,true,true);
  for(const [width,height] of [[390,600],[220,260],[1000,700]]){
   await page.setViewportSize({width,height});
   await page.evaluate(()=>Module.serverWorkspace.status('error','Server save failed: '+'VeryLongUnbrokenError'.repeat(12)));
   await inside(page);await atCorner(page,true,true);
   const before=await bounds(page);
   await page.evaluate(()=>Module.serverWorkspace.status('saved','Saved on server'));
   await inside(page);await atCorner(page,true,true);
   assert.ok((await bounds(page)).height<before.height,'shrinking content keeps the selected corner');
  }
  await pressText(page);await page.mouse.move(460,360);
  await page.setViewportSize({width:320,height:240});await inside(page);
  await page.mouse.up();await settled(page);await inside(page);
 }finally{await browser.close();await fixture.close()}
});

test('pointer cancellation, lost capture, secondary buttons and reduced motion leave badge usable',async()=>{
 const fixture=await startHost(),browser=await launch();
 try{
  const page=await shell(browser,fixture.origin,{reducedMotion:'reduce'});
  for(const cancel of ['pointercancel','lostpointercapture']){
   await pressText(page);await page.mouse.move(200,510);
   await page.locator('#server-workspace').evaluate((panel,cancel)=>{
    if(cancel==='pointercancel')panel.dispatchEvent(new PointerEvent(cancel,{pointerId:badgePointerId,bubbles:true}));
    else panel.releasePointerCapture(badgePointerId);
   },cancel);
   await atCorner(page,false,true);await page.mouse.up();
   assert.equal(await page.locator('#server-status').evaluate(e=>getComputedStyle(e).cursor),'grab');
   assert.equal(await page.locator('#server-workspace').evaluate(e=>e.getAnimations().length),0);
   await pressText(page);await page.mouse.move(750,140);await page.mouse.up();await atCorner(page,true,false);
  }
  const before=await bounds(page),text=await page.locator('#server-status').boundingBox();
  await page.mouse.move(text.x+10,text.y+5);await page.mouse.down({button:'right'});await page.mouse.move(150,500);await page.mouse.up({button:'right'});
  assert.deepEqual(await bounds(page),before);
  await page.locator('#server-status').dispatchEvent('pointerdown',{pointerId:99,pointerType:'touch',isPrimary:false,button:0});
  assert.equal(await page.locator('#server-workspace').getAttribute('data-dragging'),null);
  const cdp=await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',x:text.x+10,y:text.y+5,button:'left',buttons:1,clickCount:1,pointerType:'pen'});
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:160,y:510,buttons:1,pointerType:'pen'});
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:160,y:510,button:'left',buttons:0,clickCount:1,pointerType:'pen'});
  await atCorner(page,false,true);
  await page.getByRole('button',{name:'Files',exact:true}).click();await page.getByRole('dialog',{name:'Server files'}).waitFor();
 }finally{await browser.close();await fixture.close()}
});

test('trusted touch drag uses capture without scrolling or activating Files',async()=>{
 const fixture=await startHost(),browser=await launch();
 try{
  const page=await shell(browser,fixture.origin,{hasTouch:true,reducedMotion:'reduce'});
  const cdp=await page.context().newCDPSession(page),text=await page.locator('#server-status').boundingBox();
  // Give the gesture a fixed input timeline. Instant CDP drags otherwise invoke
  // Chromium's fling/tap suppression and eat the next unrelated button tap.
  await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',timestamp:1,touchPoints:[{x:text.x+10,y:text.y+5}]});
  await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',timestamp:2,touchPoints:[{x:160,y:510}]});
  await page.waitForFunction(()=>{const r=document.getElementById('server-workspace').getBoundingClientRect();return r.x<500 && r.y>300});
  const moved=await bounds(page);assert.ok(moved.x<500 && moved.y>300);
  await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',timestamp:3,touchPoints:[]});await atCorner(page,false,true);
  assert.equal(await page.getByRole('dialog').count(),0);assert.equal(await page.evaluate(()=>scrollY),0);
  const files=await page.getByRole('button',{name:'Files',exact:true}).boundingBox();
  await page.touchscreen.tap(files.x+files.width/2,files.y+files.height/2);
  await page.getByRole('dialog',{name:'Server files'}).waitFor();
 }finally{await browser.close();await fixture.close()}
});

test('dynamic recovery, project and import buttons keep click and keyboard actions without dragging',async()=>{
 const fixture=await startHost(),browser=await launch();
 try{
  const page=await shell(browser,fixture.origin,{reducedMotion:'reduce'});
  await pressText(page);await page.mouse.move(180,510);await page.mouse.up();await atCorner(page,false,true);
  await page.route('**/api/v1/files',route=>route.request().method()==='POST'?route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:{message:'Offline'}})}):route.continue());
  await page.evaluate(async()=>{Module.serverWorkspace.output('Downloads/recovery.stl',new TextEncoder().encode('recover me'));await Module.serverWorkspace.flush().catch(error=>{if(error.message!=='Offline')throw error})});
  await page.getByRole('button',{name:'Download pending files',exact:true}).waitFor();await inside(page);await atCorner(page,false,true);
  for(const name of ['Retry','Download pending files'])await buttonDoesNotDrag(page,page.getByRole('button',{name,exact:true}));
  const download=page.waitForEvent('download');await page.getByRole('button',{name:'Download pending files',exact:true}).click();assert.equal((await download).suggestedFilename(),'recovery.stl');
  await page.unroute('**/api/v1/files');
  const saved=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/api/v1/files')&&r.status()===201);
  await page.getByRole('button',{name:'Retry',exact:true}).focus();await page.keyboard.press('Enter');await saved;
  await page.waitForFunction(()=>!Module.serverWorkspace.pending);await atCorner(page,false,true);
  assert.equal((await (await fetch(fixture.origin+'/api/v1/files')).json()).files[0].name,'recovery.stl');
  await page.evaluate(()=>{location.hash='project=missing-project';});
  await page.getByRole('button',{name:'Clear project link',exact:true}).waitFor();await atCorner(page,false,true);
  for(const name of ['Retry project','Clear project link'])await buttonDoesNotDrag(page,page.getByRole('button',{name,exact:true}));
  await page.getByRole('button',{name:'Retry project',exact:true}).click();
  await page.getByRole('button',{name:'Clear project link',exact:true}).focus();await page.keyboard.press('Space');
  await page.waitForFunction(()=>!location.hash);await atCorner(page,false,true);
  // Park the native invocation at its packet boundary; the import queue and
  // dynamic Cancel/Open/Skip controls remain real.
  await page.evaluate(async()=>{Module.wxRunning=()=>true;Module.wxPage={post(){}};await Module.serverWorkspace.imports.enqueue(await Module.serverWorkspace.list(),{committed:true})});
  const cancel=page.getByRole('button',{name:'Cancel automatic open',exact:true});await cancel.waitFor();await atCorner(page,false,true);
  await buttonDoesNotDrag(page,cancel);await cancel.click();
  const resume=page.getByRole('button',{name:'Open uploaded files',exact:true});await resume.waitFor();await atCorner(page,false,true);
  await buttonDoesNotDrag(page,resume);await resume.click();await cancel.waitFor();
  await page.evaluate(()=>{Module.serverWorkspace.imports.claim('.3mf',false);Module.serverWorkspace.browserClosed()});
  await atCorner(page,false,true);await buttonDoesNotDrag(page,page.getByRole('button',{name:'Skip automatic open',exact:true}));
  await page.getByRole('button',{name:'Skip automatic open',exact:true}).click();
  await page.waitForFunction(()=>Module.serverWorkspace.imports.length===0);await atCorner(page,false,true);
  await page.getByRole('button',{name:'Files',exact:true}).focus();await page.keyboard.press('Enter');await page.getByRole('dialog',{name:'Server files'}).waitFor();
 }finally{await browser.close();await fixture.close()}
});

test('zoomed visual viewport keeps wrapped error controls inside its measured bounds',async()=>{
 const fixture=await startHost(),browser=await launch();
 try{
  const page=await shell(browser,fixture.origin,{reducedMotion:'reduce'});
  await page.evaluate(()=>Module.serverWorkspace.status('error','Save failed: '+'VeryLongUnbrokenError'.repeat(12)));
  const cdp=await page.context().newCDPSession(page);
  await cdp.send('Emulation.setPageScaleFactor',{pageScaleFactor:4});
  await page.waitForFunction(()=>visualViewport.scale===4);
  await page.waitForFunction(()=>{
   const r=document.getElementById('server-workspace').getBoundingClientRect(),v=visualViewport;
   return r.left>=v.offsetLeft && r.top>=v.offsetTop && r.right<=v.offsetLeft+v.width && r.bottom<=v.offsetTop+v.height;
  });
  for(const name of ['Retry','Files']){
   const visible=await page.getByRole('button',{name,exact:true}).evaluate(button=>{
    const r=button.getBoundingClientRect(),p=document.getElementById('server-workspace').getBoundingClientRect(),v=visualViewport;
    return r.top>=p.top && r.bottom<=p.bottom && r.left>=v.offsetLeft && r.right<=v.offsetLeft+v.width;
   });
   assert.equal(visible,true,name+' must remain visible beside wrapped status text');
  }
 }finally{await browser.close();await fixture.close()}
});

test('touch users can scroll every dynamic action beside long errors in a short viewport',async()=>{
 const fixture=await startHost(),browser=await launch();
 try{
  const page=await shell(browser,fixture.origin,{viewport:{width:250,height:175},hasTouch:true,reducedMotion:'reduce'});
  await page.evaluate(async()=>{
   const w=Module.serverWorkspace;Module.wxRunning=()=>true;Module.wxPage={post(){}};
   await w.imports.enqueue(await w.upload([new File(['mesh'],'queued.stl')]),{committed:true});
  });
  await page.getByRole('button',{name:'Cancel automatic open',exact:true}).click();
  await page.getByRole('button',{name:'Open uploaded files',exact:true}).waitFor();
  await page.route('**/api/v1/files',route=>route.request().method()==='POST'?route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:{message:'Offline'}})}):route.continue());
  await page.evaluate(async()=>{
   const w=Module.serverWorkspace;w.output('Downloads/recovery.stl',new TextEncoder().encode('recover me'));
   await w.flush().catch(error=>{if(error.message!=='Offline')throw error});
   w.status('error','Save failed: '+'VeryLongUnbrokenError'.repeat(12));location.hash='project=missing-project';
  });
  await page.getByRole('button',{name:'Clear project link',exact:true}).waitFor();await inside(page);await atCorner(page,true,false);
  const actions=page.locator('.server-workspace-actions');
  assert.equal(await actions.evaluate(e=>e.scrollHeight>e.clientHeight),true);
  await page.screenshot({path:'.runtime/badge-touch-actions-before.png'});
  await page.evaluate(()=>{
   window.nativeTouchInputs=[];
   for(const type of ['pointerdown','pointermove','pointerup','pointercancel','touchstart','touchmove','touchend','touchcancel'])window.addEventListener(type,event=>nativeTouchInputs.push(event.type),true);
  });
  const rect=await actions.boundingBox(),cdp=await page.context().newCDPSession(page),x=rect.x+rect.width/2;
  let timestamp=10;
  while(!await actions.evaluate(e=>e.scrollTop+e.clientHeight>=e.scrollHeight-1)){
   const before=await actions.evaluate(e=>e.scrollTop);
   await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',timestamp:timestamp++,touchPoints:[{x,y:rect.y+rect.height-8}]});
   await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',timestamp:timestamp++,touchPoints:[{x,y:rect.y+8}]});
   await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',timestamp:timestamp++,touchPoints:[]});
   await page.waitForFunction(before=>document.querySelector('.server-workspace-actions').scrollTop>before,before);
  }
  assert.equal(await page.locator('#server-workspace').getAttribute('data-dragging'),null);
  await atCorner(page,true,false);
  const clear=page.getByRole('button',{name:'Clear project link',exact:true});
  assert.equal(await clear.evaluate(button=>{const r=button.getBoundingClientRect(),p=button.parentElement.getBoundingClientRect();return r.top>=p.top&&r.bottom<=p.bottom}),true);
  await page.screenshot({path:'.runtime/badge-touch-actions-after.png'});
  const clearRect=await clear.boundingBox();await page.touchscreen.tap(clearRect.x+clearRect.width/2,clearRect.y+clearRect.height/2);
  await page.waitForFunction(()=>!location.hash);assert.deepEqual(await page.evaluate(()=>nativeTouchInputs),[]);
  // Keyboard focus must bring every remaining action wholly into view too.
  for(const name of ['Retry','Download pending files','Files','Open uploaded files']){
   const button=page.getByRole('button',{name,exact:true});await button.focus();
   assert.equal(await button.evaluate(button=>{const r=button.getBoundingClientRect(),p=button.parentElement.getBoundingClientRect();return r.top>=p.top&&r.bottom<=p.bottom&&r.left>=p.left&&r.right<=p.right}),true,name+' remains reachable');
  }
 }finally{await browser.close();await fixture.close()}
});

test('real native input stays shielded and dragging reveals the covered Calibration menu on narrow screens',async()=>{
 const fixture=await startHost(),browser=await launch();
 try{
  const context=await localContext(browser,fixture.origin,{viewport:{width:1440,height:1000}}),page=await context.newPage();
  await page.goto(fixture.origin+'/');await page.waitForFunction(()=>Module.serverWorkspace?.nativeReady);
  async function frameAt(path){
   await page.waitForFunction(path=>[...document.querySelectorAll('iframe')].some(frame=>{try{return frame.contentDocument?.URL.includes(path)}catch{return false}}),path);
   return page.frames().find(frame=>frame.url().includes(path));
  }
  const home=await frameAt('/homepage/');await home.getByText('New Project',{exact:true}).click();
  const welcome=await frameAt('/guide/1/');await welcome.getByText('Get Started',{exact:true}).click();
  const region=await frameAt('/guide/11/');await region.getByText('Europe',{exact:true}).click();await region.getByText('Next',{exact:true}).click();
  const printers=await frameAt('/guide/21/');await printers.locator('[model="Bambu Lab A1"]').click();await printers.getByText('Next',{exact:true}).click();
  const filaments=await frameAt('/guide/22/');await filaments.getByLabel('Generic PLA',{exact:true}).check();
  const configSaved=page.waitForResponse(response=>response.url().endsWith('/api/v1/config')&&response.request().method()==='PUT'&&response.status()===200&&response.request().postDataJSON().files.some(file=>file.path.endsWith('OrcaSlicer.conf')&&Buffer.from(file.dataBase64,'base64').toString().includes('Bambu Lab A1')));
  await filaments.getByText('Finish',{exact:true}).click();await configSaved;
  await page.waitForFunction(()=>![...document.querySelectorAll('.window.decorated')].some(e=>e.style.display!=='none'));
  await page.evaluate(()=>Module.serverWorkspace.flush());
  await page.waitForFunction(()=>document.getElementById('server-status').textContent==='Saved on server');
  await atCorner(page,true,false);
  await page.evaluate(()=>{
   window.nativeBadgeInputs=[];window.nativeBadgeResizes=[];const post=Module.wxPage.post;
   const gestures=new Set(['mousedown','mouseup','mousemove','touchstart','touchend','touchmove','touchcancel','keydown','keyup']);
   Module.wxPage.post=function(packet){
    if(packet.wx==='in'&&gestures.has(packet.t))nativeBadgeInputs.push(packet);
    if(packet.wx==='in'&&packet.t==='resize')nativeBadgeResizes.push(packet);
    return post.apply(this,arguments);
   };
  });
  await page.locator('#server-status').click();assert.deepEqual(await page.evaluate(()=>nativeBadgeInputs),[]);
  await page.screenshot({path:'.runtime/badge-desktop-before.png'});
  await pressText(page);await page.mouse.move(450,650,{steps:10});
  await page.screenshot({path:'.runtime/badge-desktop-drag.png'});await page.mouse.up();
  await atCorner(page,false,true);await settled(page);
  await page.screenshot({path:'.runtime/badge-desktop-after.png'});
  assert.deepEqual(await page.evaluate(()=>nativeBadgeInputs),[]);
  await page.setViewportSize({width:390,height:700});await atCorner(page,false,true);
  await page.waitForFunction(()=>nativeBadgeResizes.some(packet=>packet.w===390&&packet.h===700));
  await pressText(page);await page.mouse.move(350,25);await page.mouse.up();await atCorner(page,true,false);await settled(page);
  await page.screenshot({path:'.runtime/badge-narrow-before.png'});
  // The pinned native Calibration menu occupies x=240..320 in the top row.
  assert.equal(await page.evaluate(()=>document.elementFromPoint(270,20).closest('#server-workspace')!==null),true);
  await page.mouse.click(270,20);assert.deepEqual(await page.evaluate(()=>nativeBadgeInputs),[]);
  await pressText(page);await page.mouse.move(100,510,{steps:10});await page.mouse.up();await atCorner(page,false,true);await settled(page);
  assert.equal(await page.evaluate(()=>document.elementFromPoint(270,20).closest('#server-workspace')===null),true);
  assert.deepEqual(await page.evaluate(()=>nativeBadgeInputs),[]);
  await page.mouse.click(270,20);
  await page.waitForFunction(()=>[...document.querySelectorAll('.window.menu')].some(e=>e.getBoundingClientRect().width>0&&e.style.display!=='none'));
  assert.deepEqual(await page.evaluate(()=>nativeBadgeInputs.filter(packet=>['mousedown','mouseup'].includes(packet.t)).map(packet=>packet.t)),['mousedown','mouseup']);
  await page.screenshot({path:'.runtime/badge-narrow-revealed.png'});
 }finally{await browser.close();await fixture.close()}
});
