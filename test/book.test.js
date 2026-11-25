import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';

test('HTTP order book survives concurrent retries, shared PANs, withdrawal, close and restart',async t => {
  const dir = mkdtempSync(join(tmpdir(),'ncd-test-'));
  let proc,base;
  async function start() {
    proc = spawn(process.execPath,['server.js'],{env:{...process.env,DATA_DIR:dir,ADMIN_KEY:'test-admin',PORT:'0',HOST:'127.0.0.1'},stdio:['ignore','pipe','inherit']});
    const lines = createInterface({input:proc.stdout});
    const [line] = await once(lines,'line');
    base = 'http://127.0.0.1:'+JSON.parse(line).port;
  }
  async function stop() { const done = once(proc,'exit'); proc.kill(); await done; }
  await start();
  t.after(async () => {await stop(); rmSync(dir,{recursive:true,force:true});});
  async function call(path,body,headers = {}) {
    const r = await fetch(base+path,{method:body === undefined ? 'GET':'POST',headers:{'x-admin-key':'test-admin',...headers},body:JSON.stringify(body)});
    return {s:r.status,b:await r.json(),replay:r.headers.get('idempotent-replay')};
  }
  const users = [];
  for (const client_code of ['A','B','C']) {
    assert.equal((await call('/clients',{client_code,pan:client_code === 'C'?'OTHER1234X':'ABCDE1234F',category:'IV'})).s,201);
    users.push({authorization:'Bearer '+(await call('/auth/token',{client_code})).b.token});
  }
  const spec = {name:'Test',face_value_paise:100000,min_units:10,categories:[{code:'IV',quota_units:1200}],series:['S1','S2'].map(code => ({code,cap_units:600,tenor_months:24,coupon_bps:910,frequency:'annual'}))};
  const path = '/issues/'+(await call('/issues',spec)).b.id;
  const lines = [{series:'S1',units:50},{series:'S2',units:50}];
  const apply = (key,user = 0,items = lines) => call(path+'/applications',{lines:items,client_code:'C',category:'I',pan:'OTHER1234X'},{...users[user],'idempotency-key':key});
  const race = await Promise.all(Array.from({length:50},() => apply('retry')));
  const first = race.find(r => r.s === 201).b;
  assert.equal(first.client_code,'A'); assert.equal(first.pan_masked,'ABCXXXX34F');
  assert.equal(race.filter(r => r.s===200 && r.replay === 'true').length,49);
  race.forEach(r=>assert.deepEqual(r.b,first));
  assert.equal((await apply('retry',0,[{series:'S1',units:10}])).b.reason,'idempotency_conflict');
  assert.equal((await apply('bad',0,[lines[0],lines[0]])).s,422);
  const rush = await Promise.all(Array.from({length:39},(_,i)=>apply('k'+i,i%2,i%2 ? lines : [...lines].reverse())));
  assert.equal(rush.filter(r=>r.s===201).length,9);
  assert.equal(rush.filter(r=>r.b.reason==='pan_limit_exceeded').length,30);
  const withdraw = '/applications/'+first.application_id+'/withdraw';
  assert.equal((await call(withdraw,{},users[1])).s,404);
  const ws = await Promise.all(Array.from({length:10},()=>call(withdraw,{},users[0])));
  assert.equal(ws.filter(r=>r.s===200).length,1);
  assert.equal((await apply('refill')).s,201);
  assert.equal((await apply('series',2,[{series:'S1',units:101}])).b.reason,'series_exhausted');
  assert.equal((await apply('last',2,[{series:'S1',units:100},{series:'S2',units:100}])).s,201);
  assert.equal((await apply('full',2)).b.reason,'category_exhausted');
  await call(path+'/close',{});
  assert.equal((await apply('closed')).b.reason,'issue_closed');
  assert.equal((await call(withdraw,{},users[0])).b.reason,'issue_closed');
  await stop(); await start();
  assert.deepEqual((await apply('retry')).b,first);
  const state = (await call(path)).b;
  assert.equal(state.status,'closed'); assert.equal(state.categories[0].available_units,0);
  assert.deepEqual(state.series.map(s=>s.accepted_units),[600,600]);
  assert.match(await (await fetch(base+'/metrics')).text(),/ncd_withdrawals_total\{issue="[^"]+"\} 1/);
  assert.equal((await call('/readyz')).s,200);
});
