import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';

const base = (process.argv[2] || 'http://127.0.0.1:8080').replace(/\/$/,'');
const key = process.env.ADMIN_KEY;
if (!key) throw Error('Set ADMIN_KEY to the target service admin key.');
const count = Number(process.env.CLIENTS || 20000);
const concurrency = Number(process.env.CONCURRENCY || 256);
assert(Number.isSafeInteger(count) && count >= 20 && count <= 250000);
assert(Number.isSafeInteger(concurrency) && concurrency > 0);
const run = randomUUID().slice(0,8);
async function request(path,body,headers = {}) {
  const res = await fetch(base+path,{method:body === undefined ? 'GET' : 'POST',
    headers:{'content-type':'application/json',...headers},body:JSON.stringify(body)});
  return {status:res.status,body:await res.json(),replay:res.headers.get('idempotent-replay')};
}
async function admin(path,body) {
  const r = await request(path,body,{'x-admin-key':key});
  assert(r.status < 300,JSON.stringify(r.body));
  return r.body;
}
async function pool(length,work) {
  let next = 0;
  await Promise.all(Array.from({length:Math.min(length,concurrency)},async () => {
    while (next < length) await work(next++);
  }));
}
const tokens = Array(count);
await pool(count,async i => {
  const client_code = run+'-'+i;
  const panIndex = i < 80 ? Math.floor(i/2) : i;
  const prefix = String.fromCharCode(65+Math.floor(panIndex/10000)%26);
  const pan = 'TEST'+prefix+String(panIndex%10000).padStart(4,'0')+'Z';
  await admin('/clients',{client_code,pan,category:'IV'});
  tokens[i] = (await admin('/auth/token',{client_code})).token;
});
const quota = Math.floor(count*0.25)*12;
const issue = await admin('/issues',{name:'burst-'+run,face_value_paise:100000,min_units:10,
  categories:[{code:'IV',quota_units:quota,per_pan_limit_paise:1200000}],
  series:['S1','S2','S3'].map(code => ({code,cap_units:quota,tenor_months:24,coupon_bps:910,frequency:'annual'}))});
const path = '/issues/'+issue.id;
const delays = [], outcomes = {}, accepted = new Map(), seq = new Set();
let complete = 0, closing, active = true, snapshots = 0;
function reconcile(state) {
  for (const c of state.categories) assert.equal(c.accepted_units+c.available_units,c.quota_units);
  for (const s of state.series) assert.equal(s.accepted_units+s.available_units,s.cap_units);
  assert.equal(state.categories.reduce((n,c)=>n+c.accepted_units,0),state.series.reduce((n,s)=>n+s.accepted_units,0));
}
const poll = (async () => {
  while (active) {
    reconcile((await request(path)).body); snapshots++;
    await new Promise(r => setTimeout(r,100));
  }
})();
async function apply(i) {
  const lines = (i%2 ? ['S1','S2','S3'] : ['S3','S2','S1']).map(series => ({series,units:4}));
  const start = performance.now();
  let r;
  try { r = await request(path+'/applications',{lines},{authorization:'Bearer '+tokens[i],'idempotency-key':String(i)}); }
  catch { outcomes.transport_error = (outcomes.transport_error || 0)+1; return; }
  delays.push(performance.now()-start);
  const label = r.status >= 500 ? '5xx' : r.status === 201 ? 'accepted' : r.replay ? 'idempotent_replay' : r.body.reason;
  outcomes[label] = (outcomes[label] || 0)+1;
  if (r.status === 201) {
    assert(!seq.has(r.body.sequence_no)); seq.add(r.body.sequence_no);
    assert(!accepted.has(i)); accepted.set(i,r.body);
  }
}
try {
  await pool(count,async i => {
    await Promise.all(i%10 ? [apply(i)] : [apply(i),apply(i)]);
    if (++complete === Math.ceil(count*0.7)) closing = admin(path+'/close',{});
  });
  await closing;
} finally { active = false; await poll; }
const final = (await request(path)).body;
reconcile(final);
delays.sort((a,b) => a-b);
const percentile = p => Math.round(delays[Math.max(0,Math.ceil(delays.length*p)-1)]);
console.log(JSON.stringify({issue:issue.id,outcomes:{'5xx':0,...outcomes},p50_ms:percentile(.5),p99_ms:percentile(.99),snapshots,categories:final.categories,series:final.series},null,2));
assert.equal(final.status,'closed');
assert.equal(outcomes['5xx'] || 0,0);
assert.equal(outcomes.transport_error || 0,0);
assert.equal(final.categories[0].accepted_units,accepted.size*12);
for (const s of final.series) assert.equal(s.accepted_units,accepted.size*4);
