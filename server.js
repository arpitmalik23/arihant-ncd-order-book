import http from 'node:http';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Book, Fault, check } from './book.js';
import { metrics, observe } from './metrics.js';
import { WriteQueue } from './write-queue.js';

const dir = process.env.DATA_DIR || 'data';
mkdirSync(dir,{recursive:true});
function secret(name) {
  if (process.env[name]) return process.env[name];
  const path = join(dir,name.toLowerCase());
  try { writeFileSync(path,randomBytes(32).toString('hex'),{flag:'wx',mode:0o600}); }
  catch (err) { if (err.code !== 'EEXIST') throw err; }
  const value = readFileSync(path,'utf8').trim();
  if (!value) throw new Error(`Empty credential file: ${path}`);
  return value;
}
const admin = secret('ADMIN_KEY'), signing = secret('TOKEN_SECRET');
const dbPath = join(dir,'book.sqlite');
const book = new Book(dbPath);
const writes = new WriteQueue(book);
const eq = (a,b) => {
  const x = Buffer.from(a || ''), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x,y);
};
const sign = data => createHmac('sha256',signing).update(data).digest('base64url');
const jwtHeader = Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url');
function token(client) {
  const payload = Buffer.from(JSON.stringify({sub:client,exp:Math.floor(Date.now()/1000)+86400})).toString('base64url');
  return jwtHeader+'.'+payload+'.'+sign(jwtHeader+'.'+payload);
}
function investor(req) {
  const match = /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/i.exec(req.headers.authorization || '');
  if (match && match[1] === jwtHeader && eq(match[3],sign(match[1]+'.'+match[2]))) {
    let payload;
    try { payload = JSON.parse(Buffer.from(match[2],'base64url')); }
    catch { throw new Fault(401,'unauthorized'); }
    if (typeof payload?.sub === 'string' && Number.isSafeInteger(payload.exp) && payload.exp > Date.now()/1000) {
      const client = book.client(payload.sub);
      if (client) return client;
    }
  }
  throw new Fault(401,'unauthorized');
}
async function json(req) {
  const limit = 65536;
  if (Number(req.headers['content-length']) > limit) throw new Fault(413,'body_too_large');
  const chunks = [];
  let size = 0;
  // Keep the socket writable so the caller receives the 413 even mid-upload.
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    size += chunk.length;
    if (size > limit) throw new Fault(413,'body_too_large');
    chunks.push(chunk);
  }
  let value;
  try { value = JSON.parse(Buffer.concat(chunks)); } catch { throw new Fault(422,'invalid_json'); }
  check(value && typeof value === 'object' && !Array.isArray(value));
  return value;
}
const routes = [
  ['GET','/healthz',() => ({status:'live'})],
  ['GET','/readyz',() => {
    statSync(dbPath);
    book.sql('SELECT id FROM issues LIMIT 1').get();
    return {status:'ready'};
  }],
  ['GET','/metrics',() => book.tx(() => metrics(book),false)],
  ['POST','/clients',async c => {
    const body = await json(c.req);
    return writes.submit(() => book.seed(body));
  },'admin'],
  ['POST','/auth/token',async c => {
    const {client_code} = await json(c.req);
    check(typeof client_code === 'string');
    if (!book.client(client_code)) throw new Fault(404,'client_not_found');
    return {token:token(client_code),token_type:'Bearer'};
  },'admin'],
  ['POST','/issues',async c => {
    const body = await json(c.req);
    return writes.submit(() => book.create(body));
  },'admin'],
  ['GET','/issues/:id',c => book.tx(() => book.state(c.id),false)],
  ['POST','/issues/:id/close',c => writes.submit(() => book.close(c.id)),'admin'],
  ['POST','/issues/:id/applications',async c => {
    const body = await json(c.req);
    return writes.submit(() => book.apply(c.id,c.user,c.req.headers['idempotency-key'],body));
  },'investor'],
  ['POST','/applications/:id/withdraw',c => writes.submit(() => book.withdraw(c.id,c.user)),'investor']
].map(([method,path,handle,auth]) => ({method,path,handle,auth,re:new RegExp('^'+path.replace(':id','([a-zA-Z0-9_-]+)')+'$')}));
const server = http.createServer(async (req,res) => {
  const start = performance.now(), request_id = randomUUID();
  const path = req.url.split('?')[0];
  const route = routes.find(r => r.method === req.method && r.re.test(path));
  const ctx = {req,id:route?.re.exec(path)?.[1]};
  let status = 200, body, replay;
  try {
    if (!route) throw new Fault(404,'not_found');
    if (route.auth === 'admin' && !eq(req.headers['x-admin-key'],admin)) throw new Fault(401,'unauthorized');
    if (route.auth === 'investor') ctx.user = investor(req);
    const value = await route.handle(ctx);
    if (typeof value?.status === 'number') ({status,body,replay} = value);
    else body = value;
  } catch (err) {
    status = err instanceof Fault ? err.status : 503;
    body = { reason:err instanceof Fault ? err.reason : 'service_unavailable', ...err.extra };
    if (!(err instanceof Fault)) console.error(JSON.stringify({request_id,error:err.code || err.name}));
  }
  const plain = typeof body === 'string';
  res.setHeader('X-Request-Id',request_id);
  res.setHeader('Cache-Control','no-store');
  if (status === 413) res.setHeader('Connection','close');
  res.setHeader('Content-Type',plain ? 'text/plain; version=0.0.4' : 'application/json');
  if (replay) res.setHeader('Idempotent-Replay','true');
  res.statusCode = status;
  res.end(plain ? body : JSON.stringify(body));
  const elapsed = performance.now()-start;
  observe(route?.path || 'unmatched',status,elapsed/1000);
  console.log(JSON.stringify({request_id,route:route?.path || 'unmatched',status,client_code:ctx.user?.client.replace(/[A-Z]{5}\d{4}[A-Z]/g,'[masked]'),outcome:replay ? 'idempotent_replay' : body?.reason || body?.status || 'ok',duration_ms:Math.round(elapsed)}));
});
server.listen({port:Number(process.env.PORT || 8080),host:process.env.HOST || '0.0.0.0',backlog:32768},() => console.log(JSON.stringify({event:'listening',port:server.address().port})));
process.on('SIGTERM',() => server.close(() => { book.db.close(); process.exit(0); }));
