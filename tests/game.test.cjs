'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { spawn } = require('node:child_process');
const http = require('node:http');

let browser;
let server;
let baseUrl;
let serverOutput = '';

before(async () => {
  server = spawn(process.execPath, ['-e', `
    const http = require('node:http');
    const fs = require('node:fs');
    const path = require('node:path');
    const root = process.cwd();
    const types = {'.html':'text/html; charset=utf-8','.png':'image/png','.css':'text/css','.js':'text/javascript; charset=utf-8'};
    http.createServer((req,res) => {
      let pathname = decodeURIComponent(new URL(req.url,'http://localhost').pathname);
      if (pathname === '/') pathname = '/index.html';
      const file = path.resolve(root, '.' + pathname);
      if (!file.startsWith(root + path.sep)) { res.writeHead(403).end(); return; }
      fs.readFile(file, (err,data) => {
        if (err) { res.writeHead(404).end('Not found'); return; }
        res.writeHead(200, {'content-type':types[path.extname(file)] || 'application/octet-stream'});
        res.end(data);
      });
    }).listen(0,'127.0.0.1',function(){process.stdout.write('PORT '+this.address().port + String.fromCharCode(10));});
  `], { stdio: ['ignore','pipe','pipe'] });
  const port = await new Promise((resolve,reject) => {
    const timer = setTimeout(() => reject(new Error('Local test server did not start')), 10000);
    let buffer = '';
    server.stdout.on('data', chunk => {
      buffer += chunk;
      const match = buffer.match(/PORT ([0-9]+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    server.on('error', reject);
  });
  baseUrl = 'http://127.0.0.1:' + port;
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  if (browser) await browser.close();
  if (server) server.kill();
});

// Keep tests offline and deterministic: stub the external visit-counting
// beacon and the crash-report endpoint so network failures in the test
// environment do not pollute the game's console-error checks.
async function stubExternal(target) {
  await target.route('https://static.cloudflareinsights.com/**', route => route.fulfill({ status: 200, contentType: 'text/javascript', body: '' }));
  await target.route('https://frog-jumper-multiplayer-runner.teodorc2000.workers.dev/crash', route => route.fulfill({ status: 201, contentType: 'application/json', body: '{"ok":true}' }));
}

async function exposeGameForTest(context, members) {
  const html=fs.readFileSync(path.join(__dirname,'..','index-game.html'),'utf8');
  const start=/(  setupLevel\(0\);\r?\n  showOverlay\('menu'\);\r?\n  render\(\);)/;
  assert.match(html,start);
  await context.route('**/index-game.html',route=>route.fulfill({
    contentType:'text/html',
    body:html.replace(start,'  window.testGame={'+members+'};\n$1')
  }));
}

async function freshPage() {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await stubExternal(page);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.goto(baseUrl, { waitUntil: 'load' });
  return { page, errors };
}

test('page loads with correct title, canvas, and visible main menu', async () => {
  const {page,errors}=await freshPage();
  assert.match(await page.title(), /Frog Jumper/i);
  assert.equal(await page.locator('#game').count(), 1);
  assert.equal(await page.locator('#game').getAttribute('width'), '960');
  assert.equal(await page.locator('#game').getAttribute('height'), '600');
  await assertVisibleText(page, 'FROG JUMPER');
  assert.deepEqual(errors, []);
  await page.close();
});

test('all four main-menu actions work', async () => {
  const {page}=await freshPage();
  await page.getByRole('button',{name:'HOW TO PLAY'}).click();
  await assertVisibleText(page,'HOW TO HOP');
  await page.getByRole('button',{name:'BACK TO MENU'}).click();
  await page.getByRole('button',{name:'COIN SHOP'}).click();
  await assertVisibleText(page,'FROGGY SHOP');
  await page.getByRole('button',{name:'BACK TO MENU'}).click();
  await page.getByRole('button',{name:'PLAY LEVEL ADVENTURE'}).click();
  await assertHidden(page,'#overlay');
  await page.keyboard.press('p');
  await assertVisibleText(page,'PAUSED');
  await page.close();
});

test('modal popups expose dialog semantics and trap keyboard focus', async () => {
  const {page,errors}=await freshPage();
  const overlay=page.locator('#overlay');
  assert.equal(await overlay.getAttribute('role'),'dialog');
  assert.equal(await overlay.getAttribute('aria-modal'),'true');
  assert.equal(await page.evaluate(()=>document.activeElement?.dataset?.action),'0');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await page.evaluate(()=>document.activeElement?.textContent?.trim()),'Watch Frog Jumper Ad');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(()=>document.activeElement?.dataset?.action),'0');
  await page.getByRole('button',{name:'COIN SHOP'}).click();
  assert.equal(await overlay.getAttribute('role'),'dialog');
  assert.ok(await page.evaluate(()=>document.activeElement?.dataset?.shopItem),'shop should focus a shop item');
  await page.keyboard.press('Tab');
  assert.ok(await page.evaluate(()=>document.getElementById('overlay').contains(document.activeElement)),'Tab should stay inside the shop dialog');
  await page.getByRole('button',{name:'BACK TO MENU'}).click();
  await page.getByRole('button',{name:'ACHIEVEMENTS'}).click();
  assert.equal(await page.evaluate(()=>document.activeElement?.id),'achievements-back');
  assert.deepEqual(errors,[]);
  await page.close();
});

test('platform achievements count distinct platforms, not repeated jumps on one platform', async () => {
  const {page,errors}=await freshPage();
  await page.getByRole('button',{name:'PLAY LEVEL ADVENTURE'}).click();
  await page.waitForTimeout(150);
  const readPlatformProgress=()=>page.evaluate(()=>{
    const saved=JSON.parse(localStorage.getItem('frogJumperAchievements')||'{}');
    return {count:saved.platformsLanded||0,visited:saved.visitedPlatforms||[]};
  });
  const before=await readPlatformProgress();
  assert.equal(before.count,0,'spawning on the starting platform must not count as a landing');
  assert.equal(before.visited.length,0,'the starting platform should not be recorded as a landing');
  await page.keyboard.press('Space');
  await page.waitForTimeout(1100);
  const afterFirstLanding=await readPlatformProgress();
  assert.equal(afterFirstLanding.count,1,'the first real landing on the starting platform should count once');
  assert.equal(afterFirstLanding.visited.length,1);

  await page.keyboard.press('Space');
  await page.waitForTimeout(1100);
  const afterRepeat=await readPlatformProgress();
  assert.equal(afterRepeat.count,1,'landing on the same starting platform again must not increase unique-platform progress');
  assert.deepEqual(afterRepeat.visited,afterFirstLanding.visited);

  await page.keyboard.down('ArrowRight');
  await page.waitForTimeout(400);
  await page.keyboard.down('Space');
  await page.waitForTimeout(750);
  await page.keyboard.up('Space');
  await page.keyboard.up('ArrowRight');
  await page.waitForTimeout(150);
  const afterNextPlatform=await readPlatformProgress();
  assert.equal(afterNextPlatform.count,2,'landing on the next distinct platform should increase progress once');
  assert.equal(afterNextPlatform.visited.length,2);
  assert.deepEqual(errors,[]);
  await page.close();
});

test('pausing freezes the rendered game state', async () => {
  const {page,errors}=await freshPage();
  await page.getByRole('button',{name:'PLAY LEVEL ADVENTURE'}).click();
  await page.keyboard.down('ArrowRight');
  await page.waitForTimeout(350);
  await page.keyboard.press('p');
  await page.keyboard.up('ArrowRight');
  await assertVisibleText(page,'PAUSED');
  const pausedFrame=await page.locator('#game').evaluate(canvas=>canvas.toDataURL());
  await page.waitForTimeout(500);
  const stillPausedFrame=await page.locator('#game').evaluate(canvas=>canvas.toDataURL());
  assert.equal(stillPausedFrame,pausedFrame,'the rendered game world should remain unchanged while paused');
  assert.deepEqual(errors,[]);
  await page.close();
});

test('canceling a touch on jump does not trigger a buffered jump', async () => {
  const context=await browser.newContext({viewport:{width:390,height:844},hasTouch:true});
  await stubExternal(context);
  const page=await context.newPage();
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(baseUrl,{waitUntil:'load'});
  await page.getByRole('button',{name:'PLAY LEVEL ADVENTURE'}).click();
  await assertHidden(page,'#overlay');
  const frogCenterY=()=>page.evaluate(()=>{
    const data=document.getElementById('game').getContext('2d').getImageData(0,0,960,600).data;
    let sum=0,count=0;
    for(let y=450;y<540;y++){
      for(let x=35;x<130;x++){
        const i=(y*960+x)*4;
        if(data[i]>120&&data[i+1]<100&&data[i+2]<120){sum+=y;count++;}
      }
    }
    return count>10?sum/count:null;
  });
  await page.waitForTimeout(100);
  const before=await frogCenterY();
  assert.ok(before!==null,'the frog should be visible on the starting platform');
  await page.locator('#jump-control').evaluate(button=>{
    const rect=button.getBoundingClientRect();
    const options={bubbles:true,cancelable:true,pointerId:77,pointerType:'touch',clientX:rect.left+rect.width/2,clientY:rect.top+rect.height/2};
    button.dispatchEvent(new PointerEvent('pointerdown',options));
    button.dispatchEvent(new PointerEvent('pointercancel',options));
  });
  await page.waitForTimeout(150);
  const after=await frogCenterY();
  assert.ok(after!==null&&Math.abs(after-before)<12,'canceling the touch should clear its pending jump request');
  assert.deepEqual(errors,[]);
  await context.close();
});

test('a completed touch tap still triggers a jump', async () => {
  const context=await browser.newContext({viewport:{width:390,height:844},hasTouch:true});
  await stubExternal(context);
  const page=await context.newPage();
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(baseUrl,{waitUntil:'load'});
  await page.getByRole('button',{name:'PLAY LEVEL ADVENTURE'}).click();
  await assertHidden(page,'#overlay');
  const frogCenterY=()=>page.evaluate(()=>{
    const data=document.getElementById('game').getContext('2d').getImageData(0,0,960,600).data;
    let sum=0,count=0;
    for(let y=350;y<540;y++){
      for(let x=35;x<130;x++){
        const i=(y*960+x)*4;
        if(data[i]>120&&data[i+1]<100&&data[i+2]<120){sum+=y;count++;}
      }
    }
    return count>10?sum/count:null;
  });
  await page.waitForTimeout(100);
  const before=await frogCenterY();
  assert.ok(before!==null,'the frog should be visible before the tap');
  const jumpButton=page.locator('#jump-control');
  await jumpButton.evaluate(button=>{
    window.__jumpPointerTrace=[];
    for(const type of ['pointerdown','pointerup','pointercancel','lostpointercapture','touchstart','touchend','click']){
      button.addEventListener(type,event=>window.__jumpPointerTrace.push(type+':'+(event.pointerType||'')+':'+(event.pointerId??'')),true);
    }
  });
  // Use a real touch gesture and allow the fixed-step game loop to render the jump.
  await jumpButton.tap();
  let after=null;
  for(let attempt=0;attempt<10;attempt++){
    await page.waitForTimeout(50);
    after=await frogCenterY();
    if(after!==null&&after<before-25)break;
  }
  const pointerTrace=await page.evaluate(()=>window.__jumpPointerTrace);
  assert.ok(after!==null&&after<before-25,'a completed tap should still make the frog jump (before='+before+', after='+after+', events='+pointerTrace.join(' -> ')+')');
  assert.deepEqual(errors,[]);
  await context.close();
});

test('robot race starts and can be paused and resumed', async () => {
  const {page}=await freshPage();
  await page.getByRole('button',{name:'ROBOT RACE'}).click();
  await assertHidden(page,'#overlay');
  await page.keyboard.press('Escape');
  await assertVisibleText(page,'PAUSED');
  await page.getByRole('button',{name:/RESUME/}).click();
  await assertHidden(page,'#overlay');
  await page.close();
});

test('pause menu can safely return to the title menu', async () => {
  const {page}=await freshPage();
  await page.getByRole('button',{name:'PLAY LEVEL ADVENTURE'}).click();
  await page.keyboard.press('p');
  await page.getByRole('button',{name:'MENU',exact:true}).click();
  await assertVisibleText(page,'FROG JUMPER');
  await page.close();
});

test('shop displays all cosmetics, including original class-inspired skins, and prevents unaffordable purchases', async () => {
  const {page}=await freshPage();
  await page.getByRole('button',{name:'COIN SHOP'}).click();
  for (const item of [
    'Black Hat','Jupiter Skin','Tiny TV Hat',
    'Red Quill','Longneck Pal','Sky Glider','Fishbone','Big-Eye Buddy',
    'Little Mouse','Bear Buddy','Wacky Beak','Bunny Hop','Box Buddy',
    'Whiskers','Tiny Chick','Little Alien'
  ]) await assertVisibleText(page,item);
  for (const id of [
    'spiky','longneck','glider','fishbone','bigeyes','mouse','bear',
    'longbeak','bunny','boxbot','kitty','chick','alien'
  ]) {
    const item=page.locator('[data-shop-item="'+id+'"]');
    assert.equal(await item.count(),1,'shop should contain the '+id+' skin exactly once');
    assert.equal(await item.isDisabled(),true,'new skins should not be purchasable without coins');
  }
  const jupiter=page.locator('[data-shop-item="jupiter"]');
  assert.equal(await jupiter.isDisabled(), true);
  assert.doesNotMatch(await page.locator('.shop-grid').innerText(), /Mario|Pikachu/i);
  await page.close();
});

test('Wacky Beak skin can be equipped and its transparent PNG decodes in gameplay', async () => {
  const {page,errors}=await freshPage();
  await page.evaluate(() => localStorage.setItem('frogJumperShop', JSON.stringify({
    ownedSkins:['red','longbeak'],
    ownedHats:[],
    equippedSkin:'longbeak',
    equippedHat:'none'
  })));
  await page.reload({waitUntil:'load'});
  const savedShop=await page.evaluate(()=>JSON.parse(localStorage.getItem('frogJumperShop')||'{}'));
  assert.equal(savedShop.equippedSkin,'longbeak');
  await page.getByRole('button',{name:'PLAY LEVEL ADVENTURE'}).click();
  await assertHidden(page,'#overlay');
  const response=await page.request.get(baseUrl+'/assets/wacky-beak.png');
  assert.equal(response.status(),200,'Wacky Beak PNG must load successfully');
  assert.match(response.headers()['content-type']||'',/image\/png/i);
  const pngInfo=await page.evaluate(async (src)=>{
    const image=new Image();
    image.src=src;
    await image.decode();
    return {width:image.naturalWidth,height:image.naturalHeight};
  },baseUrl+'/assets/wacky-beak.png');
  assert.deepEqual(pngInfo,{width:96,height:96});
  assert.deepEqual(errors,[]);
  await page.close();
});

test('December 2026 skins appear in the shop and the Galaxy skin equips from saved data', async () => {
  const {page,errors}=await freshPage();
  await page.getByRole('button',{name:'COIN SHOP'}).click();
  for (const item of [
    'Galaxy Frog','Snow Frog','Lava Frog','Axolotl Frog','Panda Frog','Robo Ribbit'
  ]) await assertVisibleText(page,item);
  for (const id of ['galaxy','snow','lava','axolotl','panda','robot']) {
    const item=page.locator('[data-shop-item="'+id+'"]');
    assert.equal(await item.count(),1,'shop should contain the '+id+' skin exactly once');
    assert.equal(await item.isDisabled(),true,'new skins should not be purchasable without coins');
  }
  await page.evaluate(() => localStorage.setItem('frogJumperShop', JSON.stringify({
    ownedSkins:['red','galaxy','snow','lava','axolotl','panda','robot'],
    ownedHats:[],
    equippedSkin:'galaxy',
    equippedHat:'none'
  })));
  await page.reload({waitUntil:'load'});
  const savedShop=await page.evaluate(()=>JSON.parse(localStorage.getItem('frogJumperShop')||'{}'));
  assert.equal(savedShop.equippedSkin,'galaxy');
  await page.getByRole('button',{name:'PLAY LEVEL ADVENTURE'}).click();
  await assertHidden(page,'#overlay');
  assert.deepEqual(errors,[]);
  await page.close();
});

test('malformed saved shop data does not crash the game', async () => {
  const {page,errors}=await freshPage();
  await page.evaluate(() => localStorage.setItem('frogJumperShop','{ definitely not json'));
  await page.reload({waitUntil:'load'});
  await assertVisibleText(page,'FROG JUMPER');
  await page.getByRole('button',{name:'COIN SHOP'}).click();
  await assertVisibleText(page,'FROGGY SHOP');
  assert.deepEqual(errors, []);
  await page.close();
});

test('the game remains playable when browser storage is unavailable', async () => {
  const context=await browser.newContext({viewport:{width:1280,height:800}});
  await stubExternal(context);
  await context.addInitScript(() => {
    Storage.prototype.getItem=function(){throw new Error('Storage blocked');};
    Storage.prototype.setItem=function(){throw new Error('Storage blocked');};
    Storage.prototype.removeItem=function(){throw new Error('Storage blocked');};
  });
  const page=await context.newPage();
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(baseUrl,{waitUntil:'load'});
  await assertVisibleText(page,'FROG JUMPER');
  await page.getByRole('button',{name:'COIN SHOP'}).click();
  await assertVisibleText(page,'FROGGY SHOP');
  await page.getByRole('button',{name:'BACK TO MENU'}).click();
  await page.getByRole('button',{name:'PLAY LEVEL ADVENTURE'}).click();
  await assertHidden(page,'#overlay');
  await page.keyboard.press('p');
  await assertVisibleText(page,'PAUSED');
  assert.deepEqual(errors,[]);
  await context.close();
});

test('invalid and unsafe wallet values are safely handled', async () => {
  const {page,errors}=await freshPage();
  await page.evaluate(() => localStorage.setItem('frogJumperWalletCoins','999999999999999999999999999999'));
  await page.reload({waitUntil:'load'});
  await page.getByRole('button',{name:'COIN SHOP'}).click();
  await assertVisibleText(page,'FROGGY SHOP');
  assert.equal(await page.locator('.wallet-line strong').innerText(), '0');
  assert.deepEqual(errors, []);
  await page.close();
});

test('achievements screen opens, lists all achievements, and returns to menu', async () => {
  const {page,errors}=await freshPage();
  await page.getByRole('button',{name:'ACHIEVEMENTS'}).click();
  await assertVisibleText(page,'ACHIEVEMENTS');
  await assertVisibleText(page,'0 of 5 unlocked');
  for (const name of ['First Jump','Coin Collector','Platform Hopper','Platform Master','Halloween Explorer']) {
    await assertVisibleText(page,name);
  }
  await page.getByRole('button',{name:'BACK TO MENU'}).click();
  await assertVisibleText(page,'FROG JUMPER');
  assert.deepEqual(errors,[]);
  await page.close();
});

test('Infinite Explore can start, pause, resume, and return to the menu', async () => {
  const {page,errors}=await freshPage();
  await page.getByRole('button',{name:'INFINITE EXPLORE'}).click();
  await assertHidden(page,'#overlay');
  await page.keyboard.press('Escape');
  await assertVisibleText(page,'PAUSED');
  await page.getByRole('button',{name:/RESUME/}).click();
  await assertHidden(page,'#overlay');
  await page.keyboard.press('p');
  await assertVisibleText(page,'PAUSED');
  await page.getByRole('button',{name:'MENU',exact:true}).click();
  await assertVisibleText(page,'FROG JUMPER');
  assert.deepEqual(errors,[]);
  await page.close();
});

test('shop purchases are charged once and remain owned after reload', async () => {
  const {page,errors}=await freshPage();
  await page.evaluate(() => localStorage.setItem('frogJumperWalletCoins','60'));
  await page.reload({waitUntil:'load'});
  await page.getByRole('button',{name:'COIN SHOP'}).click();
  const blackHat=page.locator('[data-shop-item="black"]');
  assert.match(await blackHat.innerText(),/BUY/);
  await blackHat.click();
  await page.waitForFunction(()=>{
    const button=document.querySelector('[data-shop-item="black"]');
    const balance=document.querySelector('.wallet-line strong');
    return button?.textContent.trim()==='UNEQUIP'&&balance?.textContent.trim()==='0';
  });
  assert.equal((await page.locator('.wallet-line strong').innerText()).trim(),'0');
  assert.equal((await blackHat.innerText()).trim(),'UNEQUIP');
  assert.equal(await page.evaluate(()=>document.activeElement?.dataset?.shopItem),'black','focus should stay on the purchased shop item');
  await page.reload({waitUntil:'load'});
  await page.getByRole('button',{name:'COIN SHOP'}).click();
  const savedBlackHat=page.locator('[data-shop-item="black"]');
  await page.waitForFunction(()=>document.querySelector('[data-shop-item="black"]')?.textContent.trim()==='UNEQUIP');
  assert.equal((await savedBlackHat.innerText()).trim(),'UNEQUIP');
  assert.equal((await page.locator('.wallet-line strong').innerText()).trim(),'0');
  await savedBlackHat.click();
  await page.waitForFunction(()=>document.querySelector('[data-shop-item="black"]')?.textContent.trim()==='EQUIP');
  assert.equal((await savedBlackHat.innerText()).trim(),'EQUIP');
  assert.equal(await page.evaluate(()=>document.activeElement?.dataset?.shopItem),'black','focus should stay on the shop item after unequipping');
  assert.deepEqual(errors,[]);
  await page.close();
});

test('malformed achievement saves are sanitized without crashing the menu', async () => {
  const {page,errors}=await freshPage();
  await page.evaluate(() => localStorage.setItem('frogJumperAchievements',JSON.stringify({
    earned:['first_jump','not-a-real-achievement','first_jump'],
    coinsCollected:-4,
    platformsLanded:'lots'
  })));
  await page.reload({waitUntil:'load'});
  await page.getByRole('button',{name:'ACHIEVEMENTS'}).click();
  await assertVisibleText(page,'1 of 5 unlocked');
  await assertVisibleText(page,'First Jump');
  await assertVisibleText(page,'LOCKED');
  assert.deepEqual(errors,[]);
  await page.close();
});

test('R restarts from the pause dialog even while its button has focus', async () => {
  const {page,errors}=await freshPage();
  await page.getByRole('button',{name:'PLAY LEVEL ADVENTURE'}).click();
  await page.keyboard.press('p');
  await assertVisibleText(page,'PAUSED');
  await page.keyboard.press('r');
  await assertHidden(page,'#overlay');
  assert.deepEqual(errors,[]);
  await page.close();
});

test('the R key does not accidentally start a game from the title menu', async () => {
  const {page,errors}=await freshPage();
  await page.keyboard.press('r');
  await assertVisibleText(page,'FROG JUMPER');
  assert.equal(await page.locator('#overlay').isVisible(),true);
  await page.close();
});

test('Halloween Explorer unlocks only during October', async () => {
  async function runInfiniteExploreAt(dateString) {
    const context=await browser.newContext({viewport:{width:1280,height:800}});
  await stubExternal(context);
    await context.addInitScript(iso => {
      const NativeDate=Date;
      const frozenTime=NativeDate.parse(iso);
      class FrozenDate extends NativeDate {
        constructor(...args) { super(...(args.length ? args : [frozenTime])); }
        static now() { return frozenTime; }
      }
      window.Date=FrozenDate;
    },dateString);
    const page=await context.newPage();
    await page.goto(baseUrl,{waitUntil:'load'});
    await page.getByRole('button',{name:'INFINITE EXPLORE'}).click();
    if(dateString.includes('-10-')){
      await page.waitForFunction(()=>(
        JSON.parse(localStorage.getItem('frogJumperAchievements')||'{}').earned||[]
      ).includes('halloween_explorer'),null,{timeout:7000});
    }
    const earned=await page.evaluate(() => JSON.parse(localStorage.getItem('frogJumperAchievements')||'{}').earned||[]);
    await context.close();
    return earned.includes('halloween_explorer');
  }
  assert.equal(await runInfiniteExploreAt('2026-09-30T12:00:00'),false,'September should not unlock the seasonal achievement');
  assert.equal(await runInfiniteExploreAt('2026-10-15T12:00:00'),true,'October should unlock the seasonal achievement');
});


test('multiplayer buttons are re-enabled when the WebSocket fails before opening', async () => {
  const context=await browser.newContext({viewport:{width:1280,height:800}});
  await stubExternal(context);
  await context.addInitScript(() => {
    window.__frogJumperTestSockets=[];
    class FailingWebSocket extends EventTarget {
      constructor(url) {
        super();
        this.url=url;
        this.readyState=0;
        window.__frogJumperTestSockets.push(this);
      }
      close(code=1000,reason='') {
        if(this.readyState===3)return;
        this.readyState=3;
        this.dispatchEvent(new CloseEvent('close',{code,reason}));
      }
      failBeforeOpen(withError=true) {
        if(withError)this.dispatchEvent(new Event('error'));
        this.close(1006,'Simulated connection failure');
      }
    }
    window.WebSocket=FailingWebSocket;
    const nativeFetch=window.fetch.bind(window);
    window.fetch=async(input,init)=>{
      const url=String(input);
      if(url.includes('/api/rooms/')&&url.includes('/join')) {
        return new Response(JSON.stringify({token:'test-token'}),{status:200,headers:{'content-type':'application/json'}});
      }
      if(url.endsWith('/api/rooms')) {
        return new Response(JSON.stringify({code:'ABC234',mode:'level',capacity:10}),{status:201,headers:{'content-type':'application/json'}});
      }
      return nativeFetch(input,init);
    };
  });
  const page=await context.newPage();
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.on('console',message=>{if(message.type()==='error')errors.push(message.text());});
  await page.goto(baseUrl,{waitUntil:'load'});
  await page.getByRole('button',{name:'MULTIPLAYER'}).click();

  await page.locator('#mp-create').click();
  await page.waitForFunction(()=>window.__frogJumperTestSockets.length===1);
  await page.evaluate(()=>window.__frogJumperTestSockets[0].failBeforeOpen());
  await page.waitForFunction(()=>!document.querySelector('#mp-create').disabled&&!document.querySelector('#mp-join').disabled);
  assert.match(await page.locator('#mp-status').textContent(),/Connection failed/i);

  await page.locator('#mp-code').fill('ABC234');
  await page.locator('#mp-join').click();
  await page.waitForFunction(()=>window.__frogJumperTestSockets.length===2);
  await page.evaluate(()=>window.__frogJumperTestSockets[1].failBeforeOpen(false));
  await page.waitForFunction(()=>!document.querySelector('#mp-create').disabled&&!document.querySelector('#mp-join').disabled);
  assert.match(await page.locator('#mp-status').textContent(),/Connection failed/i);
  assert.deepEqual(errors,[]);
  await context.close();
});


test('achievement progress is merged when two tabs collect coins at the same time', async () => {
  const context=await browser.newContext({viewport:{width:1280,height:800},serviceWorkers:'block'});
  await stubExternal(context);
  await exposeGameForTest(context,`collectFirstCoin:()=>{
    const coin=coins[0];
    player.x=coin.x-player.w/2;player.y=coin.y-player.h/2;
    update(FIXED_DT);
  }`);
  const pageA=await context.newPage();
  const pageB=await context.newPage();
  const errors=[];
  for(const page of [pageA,pageB]){
    page.on('pageerror',error=>errors.push(error.message));
    page.on('console',message=>{if(message.type()==='error')errors.push(message.text());});
  }
  await pageA.goto(baseUrl,{waitUntil:'load'});
  await pageA.evaluate(()=>localStorage.setItem('frogJumperAchievements',JSON.stringify({
    earned:[],coinsCollected:0,platformsLanded:0,visitedPlatforms:[]
  })));
  await pageA.reload({waitUntil:'load'});
  await pageB.goto(baseUrl,{waitUntil:'load'});
  await pageA.getByRole('button',{name:'PLAY LEVEL ADVENTURE'}).click();
  await pageB.getByRole('button',{name:'PLAY LEVEL ADVENTURE'}).click();

  await Promise.all([pageA,pageB].map(page=>page.evaluate(()=>window.testGame.collectFirstCoin())));
  await pageA.waitForFunction(()=>JSON.parse(localStorage.getItem('frogJumperAchievements')||'{}').coinsCollected>=2,null,{timeout:7000}).catch(async error=>{
    const save=await pageA.evaluate(()=>localStorage.getItem('frogJumperAchievements'));
    assert.fail(error.message+' '+JSON.stringify({errors,save}));
  });
  await pageB.waitForFunction(()=>JSON.parse(localStorage.getItem('frogJumperAchievements')||'{}').coinsCollected>=2,null,{timeout:7000});
  const saved=await pageA.evaluate(()=>JSON.parse(localStorage.getItem('frogJumperAchievements')||'{}'));
  assert.equal(saved.coinsCollected,2,'both tabs should retain their separate coin pickup progress');
  assert.deepEqual(errors,[]);
  await context.close();
});

test('achievement screen refreshes when another tab unlocks an achievement', async () => {
  const context=await browser.newContext({viewport:{width:1280,height:800}});
  await stubExternal(context);
  const pageA=await context.newPage();
  const pageB=await context.newPage();
  const errors=[];
  for(const page of [pageA,pageB]){
    page.on('pageerror',error=>errors.push(error.message));
    page.on('console',message=>{if(message.type()==='error')errors.push(message.text());});
  }
  await pageA.goto(baseUrl,{waitUntil:'load'});
  await pageB.goto(baseUrl,{waitUntil:'load'});
  await pageB.getByRole('button',{name:'ACHIEVEMENTS'}).click();
  await assertVisibleText(pageB,'0 of 5 unlocked');

  await pageA.getByRole('button',{name:'PLAY LEVEL ADVENTURE'}).click();
  await pageA.keyboard.press('Space');
  await pageB.waitForFunction(()=>document.querySelector('#overlay p')?.textContent.includes('1 of 5 unlocked'));
  await assertVisibleText(pageB,'First Jump');
  await assertVisibleText(pageB,'UNLOCKED');
  assert.deepEqual(errors,[]);
  await context.close();
});

test('best-coin label refreshes across tabs when the label is present', async () => {
  const context=await browser.newContext({viewport:{width:1280,height:800}});
  await stubExternal(context);
  const pageA=await context.newPage();
  const pageB=await context.newPage();
  await pageA.goto(baseUrl,{waitUntil:'load'});
  await pageB.goto(baseUrl,{waitUntil:'load'});
  await pageB.evaluate(()=>{
    const label=document.createElement('strong');
    label.id='best-label';
    document.body.appendChild(label);
  });
  await pageA.evaluate(()=>localStorage.setItem('frogJumperBestCoins','67'));
  await pageB.waitForFunction(()=>document.querySelector('#best-label')?.textContent==='67');
  assert.equal(await pageB.locator('#best-label').textContent(),'67');
  await context.close();
});

test('a connected multiplayer disconnect shows recovery options and preserves room details', async () => {
  const context=await browser.newContext({viewport:{width:1280,height:800}});
  await stubExternal(context);
  await context.addInitScript(()=>{
    window.__frogJumperTestSockets=[];
    class MockWebSocket extends EventTarget {
      constructor(url){super();this.url=url;this.readyState=0;window.__frogJumperTestSockets.push(this);}
      openConnection(){this.readyState=1;this.dispatchEvent(new Event('open'));}
      close(code=1000,reason=''){
        if(this.readyState===3)return;
        this.readyState=3;
        this.dispatchEvent(new CloseEvent('close',{code,reason}));
      }
    }
    window.WebSocket=MockWebSocket;
    const nativeFetch=window.fetch.bind(window);
    window.fetch=async(input,init)=>{
      const url=String(input);
      if(url.includes('/api/rooms/')&&url.includes('/join')){
        return new Response(JSON.stringify({token:'test-token'}),{status:200,headers:{'content-type':'application/json'}});
      }
      if(url.endsWith('/api/rooms')){
        return new Response(JSON.stringify({code:'ABC234',mode:'race',capacity:10}),{status:201,headers:{'content-type':'application/json'}});
      }
      return nativeFetch(input,init);
    };
  });
  const page=await context.newPage();
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.on('console',message=>{if(message.type()==='error')errors.push(message.text());});
  await page.goto(baseUrl,{waitUntil:'load'});
  await page.getByRole('button',{name:'MULTIPLAYER'}).click();
  await page.locator('#mp-name').fill('Frog Racer');
  await page.locator('#mp-mode').selectOption('race');
  await page.locator('#mp-create').click();
  await page.waitForFunction(()=>window.__frogJumperTestSockets.length===1);
  await page.evaluate(()=>window.__frogJumperTestSockets[0].openConnection());
  await assertHidden(page,'#overlay');

  await page.evaluate(()=>window.__frogJumperTestSockets[0].close(1006,'Simulated network loss'));
  await assertVisibleText(page,'MULTIPLAYER CONNECTION LOST');
  await page.getByRole('button',{name:'BACK TO MULTIPLAYER'}).click();
  assert.equal(await page.locator('#mp-name').inputValue(),'Frog Racer');
  assert.equal(await page.locator('#mp-mode').inputValue(),'race');
  assert.equal(await page.locator('#mp-code').inputValue(),'ABC234');
  assert.deepEqual(errors,[]);
  await context.close();
});

test('browser without a 2D canvas context gets a helpful fallback instead of crashing', async () => {
  const context=await browser.newContext();
  await stubExternal(context);
  await context.addInitScript(() => {
    const nativeGetContext=HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext=function(type,...args) {
      if(type==='2d') return null;
      return nativeGetContext.call(this,type,...args);
    };
  });
  const page=await context.newPage();
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.on('console',message=>{if(message.type()==='error')errors.push(message.text());});
  await page.goto(baseUrl,{waitUntil:'load'});
  await assertVisibleText(page,'CANVAS NOT SUPPORTED');
  assert.deepEqual(errors,[]);
  await context.close();
});

test('all game artwork files are served successfully', async () => {
  const {page}=await freshPage();
  const files=fs.readdirSync(path.join(__dirname,'..','assets')).filter(file=>file.endsWith('.png'));
  assert.ok(files.length>=7);
  for (const file of files) {
    const asset='/assets/'+encodeURIComponent(file);
    const response=await page.request.get(baseUrl+asset);
    assert.equal(response.status(),200,asset+' must load');
    assert.ok((await response.body()).length > 0,asset+' must not be empty');
  }
  await page.close();
});

test('mobile-sized viewport centers the game, popup, and touch controls', async () => {
  const context=await browser.newContext({viewport:{width:390,height:844},hasTouch:true});
  await stubExternal(context);
  const page=await context.newPage();
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.on('console',message=>{if(message.type()==='error')errors.push(message.text());});
  await page.goto(baseUrl,{waitUntil:'load'});
  const stage=await page.locator('#stage').boundingBox();
  const cabinet=await page.locator('.cabinet').boundingBox();
  const menuCard=await page.locator('#overlay .overlay-card').boundingBox();
  assert.ok(Math.abs((stage.x+stage.width/2)-(cabinet.x+cabinet.width/2))<3,'game stage should be horizontally centered');
  assert.ok(Math.abs((menuCard.x+menuCard.width/2)-(stage.x+stage.width/2))<3,'menu popup should be centered over the game');
  assert.equal(await page.locator('#jump-control').isVisible(),true);
  assert.equal(await page.locator('#move-stick').isVisible(),true);
  await page.getByRole('button',{name:'PLAY LEVEL ADVENTURE'}).click();
  const bottomBar=await page.locator('#bottom-bar').boundingBox();
  const controls=await page.locator('.controls').boundingBox();
  assert.ok(Math.abs((controls.x+controls.width/2)-(bottomBar.x+bottomBar.width/2))<3,'touch controls should be centered below the game');
  assert.equal(await page.locator('#pause-control').isVisible(),true);
  await page.locator('#pause-control').click();
  await assertVisibleText(page,'PAUSED');
  await page.getByRole('button',{name:/RESUME/}).click();
  await assertHidden(page,'#overlay');
  assert.deepEqual(errors,[]);
  await context.close();
});


test('Level Adventure coins are not banked until the level is completed', async () => {
  const {page,errors}=await freshPage();
  await page.evaluate(()=>localStorage.setItem('frogJumperWalletCoins','34'));
  await page.reload({waitUntil:'load'});
  await page.getByRole('button',{name:'PLAY LEVEL ADVENTURE'}).click();

  // Walk to the first platform edge, then jump through the first coin's path.
  await page.keyboard.down('ArrowRight');
  await page.waitForTimeout(650);
  await page.keyboard.up('ArrowRight');
  await page.keyboard.down('Space');
  await page.keyboard.down('ArrowRight');
  await page.waitForTimeout(450);
  await page.keyboard.up('ArrowRight');
  await page.waitForTimeout(260);
  await page.keyboard.up('Space');

  await page.waitForFunction(()=>{
    const saved=JSON.parse(localStorage.getItem('frogJumperAchievements')||'{}');
    return saved.coinsCollected>=1;
  },null,{timeout:7000});
  assert.equal(await page.evaluate(()=>localStorage.getItem('frogJumperWalletCoins')),'34',
    'a collected coin in an unfinished level must remain unbanked');
  await page.reload({waitUntil:'load'});
  assert.equal(await page.evaluate(()=>localStorage.getItem('frogJumperWalletCoins')),'34',
    'reloading before completing the level must not increase the wallet');
  assert.deepEqual(errors,[]);
  await page.close();
});

test('shop purchases stay synchronized across tabs and preserve both purchases', async () => {
  const context=await browser.newContext({viewport:{width:1280,height:800}});
  await stubExternal(context);
  const pageA=await context.newPage();
  await pageA.goto(baseUrl,{waitUntil:'load'});
  await pageA.evaluate(()=>localStorage.setItem('frogJumperWalletCoins','360'));
  await pageA.reload({waitUntil:'load'});
  await pageA.getByRole('button',{name:'COIN SHOP'}).click();

  const pageB=await context.newPage();
  await pageB.goto(baseUrl,{waitUntil:'load'});
  await pageB.getByRole('button',{name:'COIN SHOP'}).click();

  await pageA.locator('[data-shop-item="gold"]').click();
  await pageB.waitForFunction(()=>document.querySelector('.wallet-line strong')?.textContent==='60');
  assert.equal(await pageB.locator('[data-shop-item="black"]').isDisabled(),false,
    'the second tab should see the remaining 60-coin balance');
  await pageB.locator('[data-shop-item="black"]').click();

  await pageB.waitForFunction(()=>{
    const wallet=Number(localStorage.getItem('frogJumperWalletCoins'));
    const shop=JSON.parse(localStorage.getItem('frogJumperShop')||'{}');
    return wallet===0&&shop.ownedSkins?.includes('gold')&&shop.ownedHats?.includes('black');
  });
  const saved=await pageA.evaluate(()=>({
    wallet:localStorage.getItem('frogJumperWalletCoins'),
    shop:JSON.parse(localStorage.getItem('frogJumperShop')||'{}')
  }));
  assert.equal(saved.wallet,'0','both legitimate purchases should use exactly 360 coins');
  assert.ok(saved.shop.ownedSkins.includes('gold'),'the first tab purchase must not be erased');
  assert.ok(saved.shop.ownedHats.includes('black'),'the second tab purchase must be preserved');
  assert.deepEqual(saved.shop.ownedSkins.sort(),['gold','red']);
  await context.close();
});

// REGRESSION TEST: 2026-11-13 — Verify a connected gamepad can resume after its Menu button pauses the game.
test('gamepad menu button can pause and resume gameplay', async () => {
  const context=await browser.newContext({viewport:{width:1280,height:800}});
  await stubExternal(context);
  const page=await context.newPage();
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.on('console',message=>{if(message.type()==='error')errors.push(message.text());});
  await page.goto(baseUrl,{waitUntil:'load'});
  await page.evaluate(()=>{
    const pad={connected:true,axes:[0,0],buttons:Array.from({length:10},()=>({pressed:false}))};
    window.__frogJumperTestGamepad=pad;
    Object.defineProperty(navigator,'getGamepads',{configurable:true,value:()=>[window.__frogJumperTestGamepad]});
  });
  const mockStatus=await page.evaluate(()=>({
    method:typeof navigator.getGamepads,
    count:navigator.getGamepads().length,
    connected:navigator.getGamepads()[0]?.connected
  }));
  assert.deepEqual(mockStatus,{method:'function',count:1,connected:true});
  await page.getByRole('button',{name:'PLAY LEVEL ADVENTURE'}).click();
  await assertHidden(page,'#overlay');
  await page.waitForTimeout(100);

  await page.evaluate(()=>{window.__frogJumperTestGamepad.buttons[9].pressed=true;});
  await page.waitForFunction(()=>document.querySelector('#overlay')?.textContent.includes('PAUSED'),null,{timeout:1000});

  await page.evaluate(()=>{window.__frogJumperTestGamepad.buttons[9].pressed=false;});
  await page.waitForTimeout(120);
  await page.evaluate(()=>{window.__frogJumperTestGamepad.buttons[9].pressed=true;});
  await page.locator('#overlay').waitFor({state:'hidden',timeout:1000});

  assert.deepEqual(errors,[]);
  await context.close();
});

async function assertVisibleText(page,text) {
  const matches=page.locator('#overlay').getByText(text,{exact:true});
  await matches.first().waitFor({state:'visible'});
  assert.ok(await matches.count()>0,'Expected visible text: '+text);
}
async function assertHidden(page,selector) {
  await page.locator(selector).waitFor({state:'hidden'});
}

// Regression: skips are limited per run, including on touch-sized screens.
for (const viewport of [{width:1280,height:800},{width:390,height:844}]) {
  test('boss skips are limited to three per run at '+viewport.width, async () => {
    const context=await browser.newContext({viewport});
  await stubExternal(context);
    const page=await context.newPage();
    await page.goto(baseUrl,{waitUntil:'load'});
    await page.getByRole('button',{name:'BOSS FIGHT'}).click();
    const skip=page.locator('#boss-skip');
    for(let remaining=3;remaining>0;remaining--){
      assert.match(await skip.textContent(),new RegExp('\\('+remaining+'\\)'));
      await skip.click();
    }
    assert.equal(await skip.isDisabled(),true);
    await page.keyboard.press('p');
    await page.getByRole('button',{name:'MENU',exact:true}).click();
    await page.getByRole('button',{name:'BOSS FIGHT'}).click();
    assert.equal(await skip.isEnabled(),true);
    assert.match(await skip.textContent(),/3/);
    await context.close();
  });
}

for (const viewport of [{width:1280,height:800},{width:390,height:844}]) {
  test('menu, shop, and boss buttons have comfortable tap targets at '+viewport.width,async()=>{
    const page=await browser.newPage({viewport});
    try {
      await stubExternal(page);
      await page.goto(baseUrl,{waitUntil:'load'});
      const checkTargets=async(selector)=>{
        const sizes=await page.locator(selector).evaluateAll(buttons=>buttons.filter(b=>b.getClientRects().length).map(b=>({text:b.textContent.trim(),width:b.getBoundingClientRect().width,height:b.getBoundingClientRect().height})));
        assert.ok(sizes.length>0);
        for(const size of sizes) assert.ok(size.width>=44&&size.height>=44,JSON.stringify(size));
      };
      await checkTargets('#overlay button');
      await page.getByRole('button',{name:'COIN SHOP'}).click();
      await checkTargets('#overlay button');
      await page.getByRole('button',{name:'BACK TO MENU'}).click();
      await page.getByRole('button',{name:'BOSS FIGHT',exact:true}).click();
      await checkTargets('.boss-tool');
    } finally { await page.close(); }
  });
}
test('bottom bar stays visible while a keyboard button has focus',async()=>{
  const {page}=await freshPage();
  try {
    await page.getByRole('button',{name:'PLAY LEVEL ADVENTURE'}).click();
    await page.locator('#bar-fullscreen').focus();
    await page.evaluate(()=>document.querySelector('#bottom-bar').classList.add('is-hidden'));
    await page.waitForFunction(()=>getComputedStyle(document.querySelector('#bottom-bar')).opacity==='1');
    assert.equal(await page.locator('#bar-fullscreen').evaluate(b=>b===document.activeElement),true);
    assert.equal(await page.locator('#bottom-bar').evaluate(b=>getComputedStyle(b).pointerEvents),'auto');
    await page.keyboard.press('Tab');
    assert.equal(await page.locator('#bar-exit').evaluate(b=>b.matches(':focus-visible')),true);
    assert.equal(await page.locator('#bar-exit').evaluate(b=>getComputedStyle(b).outlineStyle),'solid');
  } finally { await page.close(); }
});

test('desktop and touch tablet controls fit below an undistorted centered canvas',async()=>{
  for(const options of [{width:1366,height:768},{width:800,height:1200},{width:1024,height:1366,hasTouch:true}]){
    const {width,height,hasTouch}=options;
    const context=await browser.newContext({viewport:{width,height},hasTouch});
    try{
      await stubExternal(context);
      const page=await context.newPage();
      await page.goto(baseUrl);
      await page.getByRole('button',{name:'PLAY LEVEL ADVENTURE'}).click();
      const stage=await page.locator('#stage').boundingBox();
      const canvas=await page.locator('#game').boundingBox();
      const toolbar=await page.locator('#bottom-bar').boundingBox();
      assert.ok(Math.abs(canvas.width/canvas.height-1.6)<0.01);
      assert.ok(Math.abs(stage.height-canvas.height)<1);
      assert.ok(toolbar.y+toolbar.height<=height);
      assert.ok(Math.abs(stage.y-(height-toolbar.y-toolbar.height))<2);
      assert.ok(await page.locator(hasTouch?'#jump-control':'#bar-fullscreen').isVisible());
    }finally{await context.close();}
  }
});

test('Boss Fight room code fits below wrapped tools on phones and small desktop windows',async()=>{
  for (const [width,height] of [[390,844],[667,375],[844,390],[800,600],[320,568]]) {
    const context=await browser.newContext({viewport:{width,height},hasTouch:true});
    try{
      await stubExternal(context);
      await context.addInitScript(()=>{
        window.WebSocket=class extends EventTarget{
          static OPEN=1;
          constructor(){super();this.readyState=0;setTimeout(()=>{this.readyState=1;this.dispatchEvent(new Event('open'));},10);}
          send(){}
        };
      });
      await context.route('**/api/rooms/ABC234/join',route=>route.fulfill({json:{token:'fixture'}}));
      const page=await context.newPage();
      await page.goto(baseUrl);
      await page.getByRole('button',{name:'MULTIPLAYER'}).click();
      await page.locator('#mp-mode').selectOption('boss');
      await page.locator('#mp-code').fill('ABC234');
      await page.locator('#mp-join').click();
      const room=page.locator('#room-hud');
      await room.waitFor({state:'visible'});
      assert.match(await room.textContent(),/ABC234/);
      assert.equal(await room.evaluate(el=>getComputedStyle(el).userSelect),'text');
      const label=await room.boundingBox();
      const tools=await page.locator('#boss-tools').boundingBox();
      assert.ok(label.y>=tools.y+tools.height,`${width}×${height}: room label should clear all tool rows`);
    }finally{await context.close();}
  }
});

test('queued duplicate Buy clicks equip once and a delayed purchase cannot reopen the shop',async()=>{
  const {page}=await freshPage();
  try{
    await page.evaluate(()=>localStorage.setItem('frogJumperWalletCoins','100'));
    await page.reload({waitUntil:'load'});
    await page.evaluate(()=>{
      window.holdShopLock=()=>new Promise(ready=>{
        navigator.locks.request('frog-jumper-shop-economy',()=>new Promise(release=>{
          window.releaseShopLock=release;
          ready();
        }));
      });
    });
    await page.getByRole('button',{name:'COIN SHOP'}).click();
    await page.evaluate(async()=>{
      await window.holdShopLock();
      const buy=document.querySelector('[data-shop-item=black]');
      buy.click();buy.click();
      window.releaseShopLock();
    });
    await page.waitForFunction(()=>document.querySelector('[data-shop-item=black]').textContent==='UNEQUIP');
    assert.equal(await page.locator('.wallet-line strong').innerText(),'40');
    await page.evaluate(async()=>{
      await window.holdShopLock();
      document.querySelector('[data-shop-item=poppy]').click();
      document.querySelector('#shop-back').click();
      window.releaseShopLock();
    });
    await page.waitForFunction(()=>JSON.parse(localStorage.getItem('frogJumperShop'))?.equippedSkin==='poppy');
    await assertVisibleText(page,'FROG JUMPER');
  }finally{await page.close();}
});

test('using a shop item leaves the changed action focused and visible',async()=>{
  const context=await browser.newContext({viewport:{width:390,height:844},hasTouch:true});
  try{
    await stubExternal(context);
    const page=await context.newPage();
    await page.goto(baseUrl);
    await page.getByRole('button',{name:'COIN SHOP'}).click();
    const poppy=page.locator('[data-shop-item=poppy]');
    await poppy.click();
    await page.waitForFunction(()=>document.querySelector('[data-shop-item=poppy]').textContent==='UNEQUIP');
    assert.equal(await poppy.evaluate(button=>button===document.activeElement),true);
    assert.match(await poppy.getAttribute('aria-label'),/Poppy Skin/);
    const item=await poppy.boundingBox();
    const card=await page.locator('.shop-card').boundingBox();
    assert.ok(item.y>=card.y&&item.y+item.height<=card.y+card.height);
  }finally{await context.close();}
});

test('wallet and achievements retain concurrent progress without Web Locks',async()=>{
  const context=await browser.newContext({serviceWorkers:'block'});
  try{
    await stubExternal(context);
    await context.addInitScript(()=>{
      Object.defineProperty(navigator,'locks',{value:undefined,configurable:true});
    });
    await exposeGameForTest(context,'bankWalletCoins,recordCoinAchievement');
    const pages=[await context.newPage(),await context.newPage()];
    await Promise.all(pages.map(page=>page.goto(baseUrl)));
    await Promise.all(pages.map(page=>page.evaluate(async()=>{
      const deposits=[];
      for(let i=0;i<24;i++){
        deposits.push(window.testGame.bankWalletCoins(1));
        window.testGame.recordCoinAchievement();
      }
      if(!(await Promise.all(deposits)).every(Boolean))throw new Error('A deposit failed');
    })));
    await pages[0].waitForFunction(()=>JSON.parse(localStorage.getItem('frogJumperAchievements'))?.coinsCollected===48
      &&localStorage.getItem('frogJumperWalletCoins')==='48',null,{timeout:5000}).catch(async error=>{
      const saves=await Promise.all(pages.map(page=>page.evaluate(()=>({
        achievements:localStorage.getItem('frogJumperAchievements'),wallet:localStorage.getItem('frogJumperWalletCoins')
      }))));
      assert.fail(error.message+' '+JSON.stringify(saves));
    });
    assert.equal(await pages[0].evaluate(()=>localStorage.getItem('frogJumperWalletCoins')),'48');
  }finally{await context.close();}
});

test('a stalled room request times out, restores the form, and keeps a pasted room code intact',async()=>{
  const context=await browser.newContext({serviceWorkers:'block'});
  try{
    await stubExternal(context);
    await context.addInitScript(()=>{
      const request=window.fetch.bind(window);
      window.fetch=(input,options)=>{
        if(!String(input).includes('/api/rooms/ABC234/join'))return request(input,options);
        return new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>{
          window.roomRequestAborted=true;
          reject(options.signal.reason);
        },{once:true}));
      };
    });
    const page=await context.newPage();
    await page.clock.install();
    await page.goto(baseUrl);
    await page.getByRole('button',{name:'MULTIPLAYER'}).click();
    assert.equal(await page.locator('#mp-code').getAttribute('placeholder'),'ABC234');
    await page.locator('#mp-code').fill(' ABC234 ');
    assert.equal(await page.locator('#mp-code').inputValue(),'ABC234');
    await page.locator('#mp-join').click();
    for(const id of ['#mp-name','#mp-mode','#mp-code','#mp-create','#mp-join']){
      assert.equal(await page.locator(id).isDisabled(),true);
    }
    await page.clock.fastForward(12001);
    assert.match(await page.locator('#mp-status').textContent(),/timed out/i);
    assert.equal(await page.evaluate(()=>window.roomRequestAborted),true);
    assert.equal(await page.locator('#mp-join').isEnabled(),true);
    assert.equal(await page.locator('#mp-mode').isEnabled(),true);
    assert.equal(await page.locator('#room-hud').isVisible(),false);
  }finally{await context.close();}
});

test('controller A edits and confirms the multiplayer mode without leaving the selector',async()=>{
  const context=await browser.newContext({serviceWorkers:'block'});
  try{
    await stubExternal(context);
    await exposeGameForTest(context,'pollGamepad');
    await context.addInitScript(()=>{
      const buttons=Array.from({length:16},()=>({pressed:false}));
      navigator.getGamepads=()=>[{connected:true,axes:[0,0],buttons}];
      window.pressPad=index=>{
        buttons[index].pressed=true;window.testGame.pollGamepad();
        buttons[index].pressed=false;window.testGame.pollGamepad();
      };
    });
    const page=await context.newPage();
    await page.goto(baseUrl);
    await page.getByRole('button',{name:'MULTIPLAYER'}).click();
    const press=index=>page.evaluate(button=>window.pressPad(button),index);
    await press(13);
    assert.equal(await page.evaluate(()=>document.activeElement.id),'mp-mode');
    await press(0);
    assert.equal(await page.locator('#mp-mode-controller-hint').isVisible(),true);
    for(const expected of ['race','boss','infinite','level','race']){
      await press(13);
      assert.equal(await page.locator('#mp-mode').inputValue(),expected);
      assert.equal(await page.evaluate(()=>document.activeElement.id),'mp-mode');
    }
    await press(0);
    assert.equal(await page.locator('#mp-mode-controller-hint').isVisible(),false);
    await press(13);
    assert.equal(await page.evaluate(()=>document.activeElement.id),'mp-code');
    assert.equal(await page.locator('#mp-mode').inputValue(),'race');
  }finally{await context.close();}
});

test('holding Enter answers only one Math Mode question',async()=>{
  const context=await browser.newContext({serviceWorkers:'block'});
  try{
    await stubExternal(context);
    await exposeGameForTest(context,'beginMathQuiz');
    const page=await context.newPage();
    await page.goto(baseUrl);
    await page.getByRole('button',{name:'MATH MODE'}).click();
    await page.getByRole('button',{name:'Addition'}).click();
    await page.evaluate(()=>window.testGame.beginMathQuiz());
    const overlay=page.locator('#overlay');
    assert.match(await overlay.innerText(),/Question 1 of 2/);
    await page.keyboard.down('Enter');
    assert.match(await overlay.innerText(),/Question 2 of 2/);
    await page.keyboard.down('Enter');
    assert.match(await overlay.innerText(),/Question 2 of 2/);
    await page.keyboard.up('Enter');
    await page.keyboard.press('Enter');
    assert.match(await overlay.innerText(),/LEVEL 1 COMPLETE|TRY THE PORTAL AGAIN/);
  }finally{await context.close();}
});

test('a focused touch Jump button works with Enter and click while secondary joystick input is ignored',async()=>{
  const context=await browser.newContext({viewport:{width:390,height:844},hasTouch:true,serviceWorkers:'block'});
  try{
    await stubExternal(context);
    await exposeGameForTest(context,'readPlayer:()=>({x:player.x,jumped:player.jumpBuffer>0||player.y<479,right:input.right}),restartCurrentLevel');
    const page=await context.newPage();
    await page.goto(baseUrl);
    await page.getByRole('button',{name:'PLAY LEVEL ADVENTURE'}).click();
    const stick=await page.locator('#move-stick').boundingBox();
    await page.mouse.move(stick.x+stick.width-6,stick.y+stick.height/2);
    await page.mouse.down({button:'right'});
    assert.deepEqual(await page.evaluate(()=>window.testGame.readPlayer()),{x:54,jumped:false,right:false});
    await page.mouse.up({button:'right'});
    const jump=page.locator('#jump-control');
    await jump.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(()=>window.testGame.readPlayer().jumped);
    await page.evaluate(()=>window.testGame.restartCurrentLevel());
    await jump.evaluate(button=>button.click());
    await page.waitForFunction(()=>window.testGame.readPlayer().jumped);
  }finally{await context.close();}
});

test('opening the game offline serves an equipped cosmetic that was never loaded during play',async()=>{
  const context=await browser.newContext();
  try{
    await stubExternal(context);
    const page=await context.newPage();
    await page.goto(baseUrl);
    await page.waitForFunction(()=>Boolean(navigator.serviceWorker.controller));
    await page.evaluate(()=>localStorage.setItem('frogJumperShop',JSON.stringify({
      ownedSkins:['red','poppy'],ownedHats:[],equippedSkin:'poppy',equippedHat:'none'
    })));
    await context.setOffline(true);
    const cosmetic=page.waitForResponse(response=>response.url().endsWith('/assets/poppy-skin.png')&&response.fromServiceWorker());
    await page.goto(baseUrl,{waitUntil:'domcontentloaded'});
    await assertVisibleText(page,'FROG JUMPER');
    const response=await cosmetic;
    assert.equal(response.status(),200);
    assert.equal((await response.body()).subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  }finally{await context.close();}
});

test('clearing the wallet in another tab resets displayed and newly deposited coins',async()=>{
  const context=await browser.newContext({serviceWorkers:'block'});
  try{
    await stubExternal(context);
    await exposeGameForTest(context,'bankWalletCoins');
    const a=await context.newPage();
    await a.goto(baseUrl);
    await a.evaluate(()=>localStorage.setItem('frogJumperWalletCoins','80'));
    const b=await context.newPage();
    await b.goto(baseUrl);
    await b.getByRole('button',{name:'COIN SHOP'}).click();
    assert.equal(await b.locator('.wallet-line strong').innerText(),'80');
    await a.evaluate(()=>localStorage.removeItem('frogJumperWalletCoins'));
    await b.waitForFunction(()=>document.querySelector('.wallet-line strong').textContent==='0');
    assert.equal(await b.evaluate(()=>window.testGame.bankWalletCoins(1)),true);
    assert.equal(await b.evaluate(()=>localStorage.getItem('frogJumperWalletCoins')),'1');
  }finally{await context.close();}
});

test('a failed portal save lets the player continue without crediting unsaved coins',async()=>{
  const context=await browser.newContext({hasTouch:true,viewport:{width:390,height:844},serviceWorkers:'block'});
  try{
    await stubExternal(context);
    await context.addInitScript(()=>{
      const write=Storage.prototype.setItem;
      Storage.prototype.setItem=function(key,value){
        if(key==='frogJumperWalletCoins')throw new Error('Wallet writes are blocked');
        return write.call(this,key,value);
      };
    });
    await exposeGameForTest(context,`reachPortal:()=>{
      const coin=coins[0];
      player.x=coin.x-player.w/2;player.y=coin.y-player.h/2;
      update(FIXED_DT);
      const end=platforms.at(-1);
      player.x=end.x+end.w*.68-player.w/2;player.y=end.y-player.h;
      return completeLevel();
    },coins:()=>totalCoins`);
    const page=await context.newPage();
    await page.goto(baseUrl);
    await page.getByRole('button',{name:'PLAY LEVEL ADVENTURE'}).click();
    await page.evaluate(()=>window.testGame.reachPortal());
    await assertVisibleText(page,'COINS NOT SAVED YET');
    await page.getByRole('button',{name:'TRY SAVING AGAIN'}).click();
    await assertVisibleText(page,'COINS NOT SAVED YET');
    await page.getByRole('button',{name:'CONTINUE WITHOUT SAVING'}).click();
    await assertVisibleText(page,'LEVEL 1 COMPLETE!');
    assert.equal(await page.evaluate(()=>window.testGame.coins()),0);
    assert.equal(await page.evaluate(()=>localStorage.getItem('frogJumperWalletCoins')),null);
    await page.getByRole('button',{name:'NEXT LEVEL'}).click();
    await assertHidden(page,'#overlay');
  }finally{await context.close();}
});
