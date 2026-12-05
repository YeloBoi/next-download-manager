import test from 'node:test';
import assert from 'node:assert/strict';

for (const namespace of ['chrome','browser']) test(`${namespace} background serializes selections, preserves failed sends and survives suspension`,async()=>{
  let stored={};let fail=true;const sent=[];let events={};let background;
  const boot=async(index)=>{
    background?.connection.stop();
    events={};
    const event=name=>({addListener:listener=>{events[name]=listener;}});
    globalThis[namespace]={
      runtime:{id:'ndm-test',getURL:path=>'chrome-extension://ndm-test/'+path,
        onInstalled:event('installed'),onStartup:event('startup'),onMessage:event('message'),
        sendNativeMessage:async(_host,message)=>{if(fail)throw new Error('offline');sent.push(message);return {version:1,request_id:message.request_id,accepted:true};}},
      storage:{local:{get:async key=>typeof key==='string'?{[key]:structuredClone(stored[key])}:structuredClone(stored),set:async value=>{stored={...stored,...structuredClone(value)};}},onChanged:event('storage')},
      contextMenus:{removeAll:async()=>{},create:()=>{},onClicked:event('context')},
      action:{setBadgeText:async()=>{},setBadgeBackgroundColor:async()=>{}},
      alarms:{create:async()=>{},onAlarm:event('alarm')},
    };
    background=await import(`../extensions/chromium/background.js?test=${namespace}-${index}`);
  };
  const call=(operation,values={})=>new Promise(resolve=>events.message({type:'selection',operation,...values},{id:'ndm-test',url:'chrome-extension://ndm-test/popup.html'},resolve));
  await boot(1);
  await Promise.all([call('add',{urls:['https://a.test/']}),call('add',{urls:['https://b.test/']})]);
  assert.deepEqual((await call('get')).urls,['https://a.test/','https://b.test/']);
  assert.equal((await call('send',{start:true})).ok,false);
  assert.deepEqual(stored.selection,['https://a.test/','https://b.test/']);
  await boot(2); // New service-worker module, same persistent storage.
  assert.deepEqual((await call('get')).urls,['https://a.test/','https://b.test/']);
  fail=false;
  assert.equal((await call('send',{start:false})).ok,true);
  assert.deepEqual(sent[0].urls,['https://a.test/','https://b.test/']);
  assert.equal(sent[0].start,false);
  assert.deepEqual(stored.selection,[]);
  events.context({menuItemId:'ndm-select',linkUrl:'https://c.test/'});
  assert.deepEqual((await call('get')).urls,['https://c.test/']);
  assert.equal(sent.length,1,'selection alone must not start a download');
  events.context({menuItemId:'ndm-link',linkUrl:'https://d.test/'});
  await call('get');
  assert.deepEqual(sent[1].urls,['https://d.test/']);
  assert.equal(sent[1].start,true);
  assert.deepEqual(stored.selection,['https://c.test/'],'only acknowledged URLs are removed');
  let replied=false;
  events.message({type:'selection',operation:'clear'},{id:'ndm-test',url:'https://untrusted.test/'},()=>{replied=true;});
  assert.equal(replied,false);
  background.connection.stop();
  delete globalThis[namespace];
});

import { createBrowserHandoff } from '../extensions/chromium/browser-handoff.js';

function chromeDownloadFixture(deliver) {
  const listeners = {};
  const operations = [];
  let saved = {};
  const event = name => ({ addListener(listener) { listeners[name] = listener; } });
  const api = {
    storage: {
      session: { get: async () => structuredClone(saved), set: async value => { saved = structuredClone(value); } },
    },
    webNavigation: {
      onBeforeNavigate: event('navigate'),
      onCommitted: event('commit'),
      onErrorOccurred: event('abort'),
    },
    tabs: {
      onRemoved: event('remove'),
      create: async options => { operations.push(['create', options]); return { id: 20 }; },
      update: async (id, options) => { operations.push(['update', id, options]); },
    },
    downloads: {
      onDeterminingFilename: event('download'),
      cancel: async id => { operations.push(['cancel', id]); },
    },
  };
  const restart = () => createBrowserHandoff(api, async (...args) => {
    operations.push(['send', ...args]);
    return deliver(...args);
  });
  const open = restart();
  const nav = (event, url, tabId = 20) => listeners[event]({ tabId, frameId: 0, url, error: 'net::ERR_ABORTED' });
  const download = (url, finalUrl, extras) => new Promise(resolve => {
    const result = listeners.download({ id: 31, url, finalUrl, totalBytes: 123, ...extras }, resolve);
    if (result !== true) resolve();
  });
  return { open, nav, download, operations, restart };
}

test('Chrome follows a landing page and passes the actual redirected file to NDM', async () => {
  const fixture = chromeDownloadFixture(async () => true);
  const landing = 'https://portal.test/wait';
  const link = 'https://portal.test/file';
  const final = 'https://cdn.test/actual.zip?token=example';
  await fixture.open(landing, 10);
  fixture.nav('navigate', landing);
  fixture.nav('commit', landing);
  fixture.nav('navigate', link);
  // A service worker restart retains enough information to finish the handoff.
  await new Promise(resolve => setImmediate(resolve));
  fixture.restart();
  const completion = fixture.download(landing, final, { referrer: landing });
  fixture.nav('abort', final);
  await completion;
  assert.deepEqual(fixture.operations, [
    ['create', { url: 'about:blank', openerTabId: 10 }],
    ['update', 20, { url: landing }],
    ['send', final, 123],
    ['cancel', 31],
  ]);
  await fixture.download(link, final);
  assert.equal(fixture.operations.length, 4, 'a menu click hands off at most one file');
});

test('Chrome keeps downloads when the desktop refuses the transfer or attribution is ambiguous', async () => {
  const start = 'https://portal.test/';
  const final = 'https://cdn.test/real.bin';
  for (const mode of ['unrelated', 'ambiguous', 'rejected']) {
    const fixture = chromeDownloadFixture(async () => false);
    if (mode !== 'unrelated') {
      await fixture.open(start);
      fixture.nav('navigate', start);
      if (mode === 'ambiguous') fixture.nav('navigate', start, 99);
      fixture.nav('abort', final);
    }
    await fixture.download(start, final);
    assert.equal(fixture.operations.some(([operation]) => operation === 'cancel'), false);
    assert.equal(fixture.operations.some(([operation]) => operation === 'send'), mode === 'rejected');
  }
});
