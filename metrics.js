const bounds = [0.001,0.005,0.01,0.05,0.1,0.5,1,5,15];
const latencies = new Map();
export function observe(route,status,seconds) {
  const labels = `route="${route}",status="${status}"`;
  if (!latencies.has(labels)) latencies.set(labels,{count:0,sum:0,buckets:bounds.map(() => 0)});
  const h = latencies.get(labels);
  h.count++; h.sum += seconds;
  bounds.forEach((bound,i) => { if (seconds <= bound) h.buckets[i]++; });
}
export function metrics(book) {
  const out = [];
  const family = (name,type,rows,format) => {
    out.push(`# TYPE ${name} ${type}`);
    for (const row of rows) out.push(name + format(row));
  };
  const events = book.sql('SELECT * FROM events').all();
  family('ncd_applications_accepted_total','counter',events.filter(e => e.outcome === 'accepted'),e => `{issue="${e.issue}",category="${e.category}"} ${e.n}`);
  family('ncd_applications_declined_total','counter',book.sql("SELECT issue,outcome,sum(n) n FROM events WHERE outcome NOT IN ('accepted','withdrawn') GROUP BY issue,outcome").all(),e => `{issue="${e.issue}",reason="${e.outcome}"} ${e.n}`);
  family('ncd_withdrawals_total','counter',book.sql("SELECT issue,sum(n) n FROM events WHERE outcome='withdrawn' GROUP BY issue").all(),e => `{issue="${e.issue}"} ${e.n}`);
  family('ncd_units_available','gauge',book.sql('SELECT issue,code,quota-used n FROM cats').all(),e => `{issue="${e.issue}",category="${e.code}"} ${e.n}`);
  family('ncd_series_units_available','gauge',book.sql('SELECT issue,code,cap-used n FROM series').all(),e => `{issue="${e.issue}",series="${e.code}"} ${e.n}`);
  const name = 'ncd_http_request_duration_seconds';
  out.push('# TYPE '+name+' histogram');
  for (const [labels,h] of latencies) {
    bounds.forEach((b,i) => out.push(`${name}_bucket{${labels},le="${b}"} ${h.buckets[i]}`));
    out.push(`${name}_bucket{${labels},le="+Inf"} ${h.count}`,`${name}_sum{${labels}} ${h.sum}`,`${name}_count{${labels}} ${h.count}`);
  }
  return out.join('\n')+'\n';
}
