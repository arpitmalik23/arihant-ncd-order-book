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
  const categories = book.sql(`
    SELECT c.issue,c.code,c.quota-c.used available,coalesce(e.n,0) accepted
    FROM cats c LEFT JOIN events e
      ON e.issue=c.issue AND e.category=c.code AND e.outcome='accepted'
  `).all();
  family('ncd_applications_accepted_total','counter',categories,e => `{issue="${e.issue}",category="${e.code}"} ${e.accepted}`);
  family('ncd_applications_declined_total','counter',book.sql("SELECT issue,outcome,sum(n) n FROM events WHERE outcome NOT IN ('accepted','withdrawn') GROUP BY issue,outcome").all(),e => `{issue="${e.issue}",reason="${e.outcome}"} ${e.n}`);
  const withdrawals = book.sql(`
    SELECT i.id issue,coalesce(sum(e.n),0) n FROM issues i
    LEFT JOIN events e ON e.issue=i.id AND e.outcome='withdrawn' GROUP BY i.id
  `).all();
  family('ncd_withdrawals_total','counter',withdrawals,e => `{issue="${e.issue}"} ${e.n}`);
  family('ncd_units_available','gauge',categories,e => `{issue="${e.issue}",category="${e.code}"} ${e.available}`);
  family('ncd_series_units_available','gauge',book.sql('SELECT issue,code,cap-used n FROM series').all(),e => `{issue="${e.issue}",series="${e.code}"} ${e.n}`);
  const name = 'ncd_http_request_duration_seconds';
  out.push('# TYPE '+name+' histogram');
  for (const [labels,h] of latencies) {
    bounds.forEach((b,i) => out.push(`${name}_bucket{${labels},le="${b}"} ${h.buckets[i]}`));
    out.push(`${name}_bucket{${labels},le="+Inf"} ${h.count}`,`${name}_sum{${labels}} ${h.sum}`,`${name}_count{${labels}} ${h.count}`);
  }
  return out.join('\n')+'\n';
}
