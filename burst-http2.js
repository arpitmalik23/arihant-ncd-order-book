// Use Node's HTTP/2 client for a multiplexed public HTTPS burst.
import { connect } from 'node:http2';
import { once } from 'node:events';
const origin = new URL(process.argv[2]).origin;
if (!origin.startsWith('https://')) throw Error('Specify the HTTPS deployment URL');
const sessions = Array.from({length:4}, () => connect(origin));
let next = 0;
try {
  await Promise.all(sessions.map(session => once(session, 'remoteSettings')));
  console.error('HTTP/2 connected on four TLS sessions.');
  globalThis.fetch = async (url, options = {}) => {
    const target = new URL(url);
    if (target.origin !== origin) throw Error('Unexpected target origin');
    const session = sessions[next++ % sessions.length];
    return new Promise((resolve,reject) => {
      const stream = session.request({':method':options.method || 'GET', ':path':target.pathname+target.search, ...options.headers});
      const chunks = [];
      let headers;
      stream.on('response', h => { headers = h; });
      stream.on('data', chunk => chunks.push(chunk));
      stream.on('error', reject);
      stream.on('aborted', () => reject(Error('HTTP/2 stream aborted')));
      stream.on('end', () => {
        if (!headers) return reject(Error('Missing HTTP/2 response'));
        const {':status':status,...fields} = headers;
        resolve(new Response(Buffer.concat(chunks),{status,headers:Object.entries(fields)}));
      });
      stream.end(options.body);
    });
  };
  await import('./burst.js');
} finally {
  for (const session of sessions) session.close();
}
