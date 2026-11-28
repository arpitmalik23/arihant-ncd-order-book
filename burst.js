import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';

const base = (process.argv[2] || 'http://127.0.0.1:8080').replace(/\/$/,'');
const key = process.env.ADMIN_KEY;
if (!key) throw Error('Set ADMIN_KEY to the target service admin key.');
const count = Number(process.env.CLIENTS || 20000);
const concurrency = Number(process.env.CONCURRENCY || 256);
assert(Number.isSafeInteger(count) && count >= 20 && count <= 250000);
assert(Number.isSafeInteger(concurrency) && concurrency > 0);
const run = randomUUID();
async function request(path,body,headers = {}) {
  const res = await fetch(base+path,{method:body === undefined ? 'GET' : 'POST',redirect:'manual',
    headers:{'content-type':'application/json',...headers},body:JSON.stringify(body)});
  const text = await res.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { /* Preserve the status of non-JSON gateway responses. */ }
  return {status:res.status,body:parsed,replay:res.headers.get('idempotent-replay')};
}
async function admin(path,body) {
  const r = await request(path,body,{'x-admin-key':key});
  assert(r.status < 300 && r.body, `${path} returned HTTP ${r.status} (${r.body?.reason || 'invalid response'})`);
  return r.body;
}
// Client registration is idempotent, and minting a replacement token is safe.
// Only these setup calls retry a failed connection. Every measured attempt is counted once.
let setupConnectionRetries = 0;
async function setupRequest(path,body) {
  for (let attempt = 0; ; attempt++) {
    try { return await admin(path,body); }
    catch (error) {
      if (error.cause?.code !== 'UND_ERR_CONNECT_TIMEOUT' || attempt >= 3) throw error;
      setupConnectionRetries++;
      await new Promise(resolve => setTimeout(resolve,250 * (2 ** attempt)));
    }
  }
}
async function pool(length,work) {
  let next = 0;
  await Promise.all(Array.from({length:Math.min(length,concurrency)},async () => {
    while (next < length) await work(next++);
  }));
}
const tokens = Array(count);
const panIndexFor = i => i < 80 ? Math.floor(i/2) : i;
await pool(count,async i => {
  const client_code = run+'-'+i;
  const panIndex = panIndexFor(i);
  const prefix = String.fromCharCode(65+Math.floor(panIndex/10000)%26);
  const pan = 'TEST'+prefix+String(panIndex%10000).padStart(4,'0')+'Z';
  await setupRequest('/clients',{client_code,pan,category:'IV'});
  tokens[i] = (await setupRequest('/auth/token',{client_code})).token;
  assert(typeof tokens[i] === 'string' && tokens[i].length > 0, 'Token missing from successful response');
});
console.error(`Seeded ${count} clients with ${setupConnectionRetries} connection retries. Starting application burst.`);
const quota = Math.floor(count*0.25)*12;
const issue = await admin('/issues',{name:'burst-'+run,face_value_paise:100000,min_units:10,
  categories:[{code:'IV',quota_units:quota,per_pan_limit_paise:1200000}],
  series:['S1','S2','S3'].map(code => ({code,cap_units:quota,tenor_months:24,coupon_bps:910,frequency:'annual'}))});
const path = '/issues/'+issue.id;
const delays = [], outcomes = { '5xx':0, transport_error:0 };
const sequences = new Set(), applicationIds = new Set(), acceptedPans = new Set();
const declineReasons = new Set(['category_exhausted','pan_limit_exceeded','issue_closed']);
let complete = 0, closedState, postCloseDeclines, receiptError, active = true, snapshots = 0;
function reconcile(state) {
  assert.equal(state.id,issue.id);
  assert.deepEqual(state.categories.map(c => c.code),['IV']);
  assert.deepEqual(state.series.map(s => s.code).sort(),['S1','S2','S3']);
  for (const row of [...state.categories,...state.series]) {
    assert(Number.isSafeInteger(row.available_units) && row.available_units >= 0);
    assert(Number.isSafeInteger(row.accepted_units) && row.accepted_units >= 0);
    assert.equal(row.quota_units ?? row.cap_units,quota);
    assert.equal(row.accepted_units+row.available_units,quota);
  }
  assert.equal(state.categories.reduce((n,c)=>n+c.accepted_units,0),state.series.reduce((n,s)=>n+s.accepted_units,0));
}
async function state() {
  const r = await request(path);
  assert.equal(r.status,200,'Issue snapshot failed');
  reconcile(r.body);
  return r.body;
}
async function poll() {
  while (active) {
    await state(); snapshots++;
    await new Promise(r => setTimeout(r,100));
  }
}
async function apply(i,lines) {
  const start = performance.now();
  let r;
  try { r = await request(path+'/applications',{lines},{authorization:'Bearer '+tokens[i],'idempotency-key':String(i)}); }
  catch { outcomes.transport_error++; return; }
  finally { delays.push(performance.now()-start); }
  let label = 'unexpected_http_'+r.status;
  if (r.status >= 500) label = '5xx';
  else if (r.status === 201 && r.body?.status === 'accepted') label = 'accepted';
  else if (r.status === 200 && r.replay === 'true') label = 'idempotent_replay';
  else if (r.status === 409 && declineReasons.has(r.body?.reason)) label = r.body.reason;
  outcomes[label] = (outcomes[label] || 0)+1;
  return {label,receipt:r.body};
}
function verifyReceipts(i,results) {
  const successes = results.filter(r => r?.label === 'accepted');
  const replays = results.filter(r => r?.label === 'idempotent_replay');
  if (!successes.length) {
    assert.equal(replays.length,0,'Replay without an original acceptance');
    return;
  }
  assert.equal(successes.length,1,'Same key accepted twice');
  const { receipt } = successes[0];
  for (const replay of replays) assert.deepEqual(replay.receipt,receipt);
  assert.equal(replays.length,results.length-1,'Successful duplicate did not replay its receipt');
  assert.equal(receipt.issue_id,issue.id);
  assert.equal(receipt.client_code,run+'-'+i);
  assert.equal(receipt.category,'IV');
  assert.equal(receipt.total_units,12);
  assert.equal(receipt.amount_paise,1200000);
  assert.deepEqual(receipt.lines.map(l => l.series).sort(),['S1','S2','S3']);
  assert(receipt.lines.every(l => l.units === 4),'Receipt units differ from the requested lines');
  assert(Number.isSafeInteger(receipt.sequence_no) && receipt.sequence_no > 0 && !sequences.has(receipt.sequence_no));
  assert(typeof receipt.application_id === 'string' && receipt.application_id.length && !applicationIds.has(receipt.application_id));
  assert(!acceptedPans.has(panIndexFor(i)),'Shared PAN exceeded its limit');
  sequences.add(receipt.sequence_no);
  applicationIds.add(receipt.application_id);
  acceptedPans.add(panIndexFor(i));
}
async function workflow(i) {
  const lines = (i%2 ? ['S1','S2','S3'] : ['S3','S2','S1']).map(series => ({series,units:4}));
  const attempts = i%10 === 0 ? 2 : 1;
  const results = await Promise.all(Array.from({length:attempts},() => apply(i,lines)));
  // Finish collecting the outcome distribution even when a receipt is incorrect.
  try { verifyReceipts(i,results); } catch (err) { receiptError ??= err; }
}
async function runApplications() {
  // Reserve a client so even small, fully parallel runs exercise the close boundary.
  await pool(count-1,async i => {
    await workflow(i);
    if (++complete === Math.ceil(count*0.7)) closedState = await admin(path+'/close',{});
  });
  const before = outcomes.issue_closed || 0;
  await workflow(count-1);
  postCloseDeclines = (outcomes.issue_closed || 0)-before;
}
await Promise.all([runApplications().finally(() => { active = false; }),poll()]);
const final = await state();
delays.sort((a,b) => a-b);
const percentile = p => Math.round(delays[Math.max(0,Math.ceil(delays.length*p)-1)]);
console.log(JSON.stringify({issue:issue.id,requests:delays.length,setupConnectionRetries,outcomes,p50_ms:percentile(.5),p99_ms:percentile(.99),snapshots,categories:final.categories,series:final.series},null,2));
assert.equal(final.status,'closed');
assert.deepEqual(final,closedState,'Book changed after close');
assert.equal(delays.length,count+Math.ceil(count/10));
assert.equal(outcomes['5xx'],0);
assert.equal(outcomes.transport_error,0);
assert(!Object.keys(outcomes).some(label => label.startsWith('unexpected_http_')),'Unexpected application response');
assert.equal(postCloseDeclines,(count-1)%10 === 0 ? 2 : 1,'Fresh post-close request should decline');
if (receiptError) throw receiptError;
assert.equal(final.categories[0].accepted_units,quota,'Expected category to sell out before close');
assert.equal(final.categories[0].accepted_units,applicationIds.size*12);
for (const s of final.series) assert.equal(s.accepted_units,applicationIds.size*4);

// Compare this issue's series regardless of the order of Prometheus labels.
const families = new Map([
  ['ncd_applications_accepted_total',{label:'category',expected:new Map([['IV',outcomes.accepted]])}],
  ['ncd_applications_declined_total',{label:'reason',expected:new Map(
    [...declineReasons,'idempotent_replay'].filter(reason => outcomes[reason]).map(reason => [reason,outcomes[reason]])
  )}],
  ['ncd_units_available',{label:'category',expected:new Map(final.categories.map(c => [c.code,c.available_units]))}],
  ['ncd_series_units_available',{label:'series',expected:new Map(final.series.map(s => [s.code,s.available_units]))}]
]);
const scrape = await fetch(base+'/metrics',{redirect:'manual'});
assert.equal(scrape.status,200,'Metrics scrape failed');
for (const line of (await scrape.text()).split(/\r?\n/)) {
  const match = /^(\w+)\{([^}]+)\}\s+(\S+)/.exec(line);
  if (!match) continue;
  const family = families.get(match[1]);
  if (!family) continue;
  const labels = Object.fromEntries([...match[2].matchAll(/(\w+)="([^"]*)"/g)].map(([,key,value]) => [key,value]));
  if (labels.issue !== issue.id) continue;
  const dimension = labels[family.label];
  const value = Number(match[3]);
  if (match[1].endsWith('_total') && value === 0 && !family.expected.has(dimension)) continue;
  assert.equal(value,family.expected.get(dimension),`Metric mismatch for ${match[1]} (${dimension})`);
  family.expected.delete(dimension);
}
for (const [name,{expected}] of families) assert.equal(expected.size,0,`Missing ${name}: ${[...expected.keys()].join(', ')}`);
