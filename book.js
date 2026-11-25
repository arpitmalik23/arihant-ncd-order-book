import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

export class Fault extends Error {
  constructor(status, reason, extra = {}) { super(reason); Object.assign(this, { status, reason, extra }); }
}
export function check(condition, message = 'invalid_input') {
  if (!condition) throw new Fault(422, message);
}
const integer = n => Number.isSafeInteger(n) && n > 0;
const code = s => typeof s === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(s);
const categories = ['I', 'II', 'III', 'IV'];
const mask = pan => pan.slice(0, 3) + 'XXXX' + pan.slice(-3);
const result = (status, body, replay = false) => ({ status, body, replay });
export class Book {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS clients(client TEXT PRIMARY KEY, pan TEXT NOT NULL, category TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS issues(id TEXT PRIMARY KEY, name TEXT, face INTEGER, minimum INTEGER, status TEXT, seq INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS cats(issue TEXT, code TEXT, quota INTEGER, lim INTEGER, used INTEGER DEFAULT 0 CHECK(used BETWEEN 0 AND quota), PRIMARY KEY(issue,code));
      CREATE TABLE IF NOT EXISTS series(issue TEXT, code TEXT, cap INTEGER, spec TEXT, used INTEGER DEFAULT 0 CHECK(used BETWEEN 0 AND cap), PRIMARY KEY(issue,code));
      CREATE TABLE IF NOT EXISTS exposure(issue TEXT, category TEXT, pan TEXT, amount INTEGER CHECK(amount>=0), PRIMARY KEY(issue,category,pan));
      CREATE TABLE IF NOT EXISTS apps(id TEXT PRIMARY KEY, issue TEXT, client TEXT, idem TEXT, request TEXT, receipt TEXT, withdrawn INTEGER DEFAULT 0, UNIQUE(client,idem));
      CREATE TABLE IF NOT EXISTS events(issue TEXT, category TEXT, outcome TEXT, n INTEGER, PRIMARY KEY(issue,category,outcome));
    `);
    this.cache = new Map();
    this.inBatch = false;
  }
  sql(query) {
    if (!this.cache.has(query)) this.cache.set(query, this.db.prepare(query));
    return this.cache.get(query);
  }
  tx(fn, write = true) {
    // Each operation already owns a savepoint inside the batch's write transaction.
    if (this.inBatch) return fn();
    this.db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try { const value = fn(); this.db.exec('COMMIT'); return value; }
    catch (err) {
      // SQLite can roll back automatically on storage errors.
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw err;
    }
  }
  batch(operations) {
    return this.tx(() => {
      this.inBatch = true;
      try {
        const results = [];
        for (const operation of operations) {
          this.db.exec('SAVEPOINT booking');
          try {
            results.push({ value: operation() });
          } catch (error) {
            if (!(error instanceof Fault)) throw error;
            this.db.exec('ROLLBACK TO booking');
            results.push({ error });
          }
          this.db.exec('RELEASE booking');
        }
        return results;
      } finally {
        this.inBatch = false;
      }
    });
  }
  client(id) { return this.sql('SELECT * FROM clients WHERE client=?').get(id); }
  seed({ client_code, pan, category }) {
    check(code(client_code) && typeof pan === 'string' && /^[A-Z]{5}\d{4}[A-Z]$/.test(pan) && categories.includes(category));
    const inserted = this.sql('INSERT INTO clients VALUES(?,?,?) ON CONFLICT DO NOTHING').run(client_code, pan, category).changes;
    if (!inserted) {
      const prior = this.client(client_code);
      if (prior.pan !== pan || prior.category !== category) throw new Fault(409, 'client_conflict');
    }
    return result(inserted ? 201 : 200, { client_code, category, pan_masked: mask(pan) });
  }
  create({ name, face_value_paise: face, min_units: min, series, categories: cats }) {
    check(typeof name === 'string' && name.trim().length && name.length <= 160 && integer(face) && integer(min));
    for (const items of [series, cats]) check(Array.isArray(items) && items.length && items.every(x => x && code(x.code)) && new Set(items.map(x => x.code)).size === items.length);
    const id = randomUUID();
    return this.tx(() => {
      this.sql("INSERT INTO issues(id,name,face,minimum,status) VALUES(?,?,?,?,'open')").run(id,name,face,min);
      for (const c of cats) {
        const limit = c.per_pan_limit_paise ?? (c.code === 'IV' ? 100000000 : null);
        check(categories.includes(c.code) && integer(c.quota_units) && integer(c.quota_units * face) && (limit === null || integer(limit)));
        this.sql('INSERT INTO cats(issue,code,quota,lim) VALUES(?,?,?,?)').run(id,c.code,c.quota_units,limit);
      }
      for (const s of series) {
        check(integer(s.cap_units) && integer(s.tenor_months) && Number.isSafeInteger(s.coupon_bps) && s.coupon_bps >= 0 && code(s.frequency));
        const spec = { tenor_months:s.tenor_months, coupon_bps:s.coupon_bps, frequency:s.frequency };
        this.sql('INSERT INTO series(issue,code,cap,spec) VALUES(?,?,?,?)').run(id,s.code,s.cap_units,JSON.stringify(spec));
      }
      return result(201, this.state(id));
    });
  }
  issue(id) {
    const issue = this.sql('SELECT * FROM issues WHERE id=?').get(id);
    if (!issue) throw new Fault(404,'issue_not_found');
    return issue;
  }
  state(id) {
    const i = this.issue(id);
    return { id, name:i.name, status:i.status, face_value_paise:i.face, min_units:i.minimum,
      categories:this.sql('SELECT code,quota AS quota_units,lim AS per_pan_limit_paise,used AS accepted_units,quota-used AS available_units FROM cats WHERE issue=? ORDER BY code').all(id),
      series:this.sql('SELECT code,cap AS cap_units,used AS accepted_units,cap-used AS available_units,spec FROM series WHERE issue=? ORDER BY code').all(id).map(({spec,...s}) => ({...s,...JSON.parse(spec)})) };
  }
  event(issue, category, outcome) {
    this.sql('INSERT INTO events VALUES(?,?,?,1) ON CONFLICT(issue,category,outcome) DO UPDATE SET n=n+1').run(issue,category,outcome);
  }
  apply(id, user, key, body) {
    check(typeof key === 'string' && key.length > 0 && key.length <= 256,'invalid_idempotency_key');
    check(Array.isArray(body.lines) && body.lines.length && body.lines.every(l => l && code(l.series) && integer(l.units)));
    const lines = body.lines.map(({series,units}) => ({series,units}));
    check(new Set(lines.map(l => l.series)).size === lines.length,'duplicate_series');
    const total = lines.reduce((sum,l) => sum+l.units,0);
    const normalized = JSON.stringify([id,[...lines].sort((a,b) => a.series < b.series ? -1 : 1)]);
    const {client, pan, category} = user;
    return this.tx(() => {
      const issue = this.issue(id);
      const decline = (reason, extra = {}) => {
        this.event(id,category,reason);
        return result(409,{reason,...extra});
      };
      const old = this.sql('SELECT request,receipt FROM apps WHERE client=? AND idem=?').get(client,key);
      if (old) {
        if (old.request !== normalized) return decline('idempotency_conflict');
        this.event(id,category,'idempotent_replay');
        return result(200,JSON.parse(old.receipt),true);
      }
      if (issue.status !== 'open') return decline('issue_closed');
      const amount = total * issue.face;
      check(total >= issue.minimum && integer(amount));
      const stocks = lines.map(l => this.sql('SELECT cap-used AS left FROM series WHERE issue=? AND code=?').get(id,l.series));
      check(stocks.every(Boolean),'unknown_series');
      const cat = this.sql('SELECT * FROM cats WHERE issue=? AND code=?').get(id,category);
      if (!cat || total > cat.quota-cat.used) return decline('category_exhausted');
      const short = stocks.findIndex((s,j) => s.left < lines[j].units);
      if (short >= 0) return decline('series_exhausted',{series:lines[short].series});
      // Reserve the PAN balance with one indexed upsert. Check the first
      // reservation as well as the update path for a PAN with existing bookings.
      if (cat.lim !== null && amount > cat.lim) return decline('pan_limit_exceeded');
      const reserved = this.sql(`
        INSERT INTO exposure(issue,category,pan,amount) VALUES(?,?,?,?)
        ON CONFLICT(issue,category,pan) DO UPDATE SET amount=amount+excluded.amount
        WHERE ? IS NULL OR amount<=?-excluded.amount
      `).run(id,category,pan,amount,cat.lim,cat.lim).changes;
      if (!reserved) return decline('pan_limit_exceeded');
      this.sql('UPDATE cats SET used=used+? WHERE issue=? AND code=?').run(total,id,category);
      for (const l of lines) this.sql('UPDATE series SET used=used+? WHERE issue=? AND code=?').run(l.units,id,l.series);
      this.sql('UPDATE issues SET seq=seq+1 WHERE id=?').run(id);
      const receipt = {application_id:randomUUID(),issue_id:id,client_code:client,pan_masked:mask(pan),category,lines,total_units:total,amount_paise:amount,sequence_no:issue.seq+1,status:'accepted'};
      this.sql('INSERT INTO apps(id,issue,client,idem,request,receipt) VALUES(?,?,?,?,?,?)').run(receipt.application_id,id,client,key,normalized,JSON.stringify(receipt));
      this.event(id,category,'accepted');
      return result(201,receipt);
    });
  }
  withdraw(id,user) {
    return this.tx(() => {
      const app = this.sql('SELECT * FROM apps WHERE id=? AND client=?').get(id,user.client);
      if (!app) throw new Fault(404,'application_not_found');
      if (this.issue(app.issue).status !== 'open') throw new Fault(409,'issue_closed');
      if (app.withdrawn) throw new Fault(409,'already_withdrawn');
      const r = JSON.parse(app.receipt);
      this.sql('UPDATE apps SET withdrawn=1 WHERE id=?').run(id);
      this.sql('UPDATE cats SET used=used-? WHERE issue=? AND code=?').run(r.total_units,app.issue,user.category);
      for (const l of r.lines) this.sql('UPDATE series SET used=used-? WHERE issue=? AND code=?').run(l.units,app.issue,l.series);
      this.sql('UPDATE exposure SET amount=amount-? WHERE issue=? AND category=? AND pan=?').run(r.amount_paise,app.issue,user.category,user.pan);
      this.event(app.issue,user.category,'withdrawn');
      return result(200,{...r,status:'withdrawn'});
    });
  }
  close(id) {
    return this.tx(() => {
      this.issue(id);
      this.sql("UPDATE issues SET status='closed' WHERE id=?").run(id);
      return result(200,this.state(id));
    });
  }
}
