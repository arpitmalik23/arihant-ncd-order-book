import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

function launch(t, adminKey) {
  const dir = mkdtempSync(join(tmpdir(), 'ncd-http-'));
  if (!adminKey) writeFileSync(join(dir, 'admin_key'), '');
  const proc = spawn(process.execPath, ['server.js'], {
    env: {...process.env, DATA_DIR:dir, ADMIN_KEY:adminKey, TOKEN_SECRET:'test-only', HOST:'127.0.0.1', PORT:'0'},
    stdio:['ignore', 'pipe', 'pipe']
  });
  const exited = once(proc, 'exit');
  t.after(async () => {
    proc.kill();
    await exited;
    rmSync(dir, {recursive:true, force:true});
  });
  return {proc, exited};
}

test('startup requires a usable persisted admin credential', {timeout:10000}, async t => {
  const {proc, exited} = launch(t, '');
  let stderr = '';
  proc.stderr.on('data', chunk => { stderr += chunk; });
  const [status] = await exited;
  assert.notEqual(status, 0);
  assert.match(stderr, /Empty credential file:/);
});

test('HTTP returns size errors mid-upload and exposes initial issue counters', {timeout:15000}, async t => {
  const {proc} = launch(t, 'test-admin');
  const lines = createInterface({input:proc.stdout});
  const [line] = await once(lines, 'line');
  const base = 'http://127.0.0.1:' + JSON.parse(line).port;
  const headers = {'x-admin-key':'test-admin'};

  // Leave the chunked upload open until the server makes its size decision.
  const upload = request(base + '/clients', {method:'POST', headers});
  try {
    const response = once(upload, 'response');
    upload.write(Buffer.alloc(65537));
    const [res] = await response;
    assert.equal(res.statusCode, 413);
    assert.equal(res.headers.connection, 'close');
    assert.ok(res.headers['x-request-id']);
    let body = '';
    for await (const chunk of res) body += chunk;
    assert.deepEqual(JSON.parse(body), {reason:'body_too_large'});
  } finally { upload.destroy(); }

  const issue = await fetch(base + '/issues', {
    method:'POST', headers, body:JSON.stringify({
      name:'Idle issue', face_value_paise:100000, min_units:10,
      categories:[{code:'IV',quota_units:100}],
      series:[{code:'S1',cap_units:100,tenor_months:12,coupon_bps:900,frequency:'annual'}]
    })
  });
  assert.equal(issue.status, 201);
  const {id} = await issue.json();
  const scrape = await fetch(base + '/metrics');
  assert.equal(scrape.headers.get('cache-control'), 'no-store');
  const samples = (await scrape.text()).split('\n');
  assert.ok(samples.includes(`ncd_applications_accepted_total{issue="${id}",category="IV"} 0`));
  assert.ok(samples.includes(`ncd_withdrawals_total{issue="${id}"} 0`));
});
