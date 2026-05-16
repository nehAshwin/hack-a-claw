const http = require('http');

const BACKEND = process.env.BACKEND_URL || 'http://localhost:4000';
const INCIDENT_ID = process.env.TEST_INCIDENT_ID || '44444444-4444-4444-4444-444444444444';

function req(path, method = 'GET', body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const opts = new URL(BACKEND + path);
    opts.method = method;
    opts.headers = { 'Content-Type': 'application/json' };
    const r = http.request(opts, (res) => {
      let buf = '';
      res.on('data', (c) => (buf += c));
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: buf ? JSON.parse(buf) : null }); }
        catch (e) { resolve({ status: res.statusCode, body: buf }); }
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

async function run() {
  console.log('Running workflow endpoint smoke tests against', BACKEND);
  // POST a new workflow run (will require authorization or ingestion secret if applicable)
  try {
    const post = await req(`/api/incidents/${INCIDENT_ID}/workflows`, 'POST', {
      workflow_name: 'smoke-test',
      status: 'completed',
      input: { foo: 'bar' },
      output: { ok: true }
    });
    console.log('POST response status:', post.status);

    const get = await req(`/api/incidents/${INCIDENT_ID}/workflows`, 'GET');
    console.log('GET response status:', get.status, 'items:', Array.isArray(get.body) ? get.body.length : 'n/a');

    if (get.status >= 200 && get.status < 300) process.exit(0);
    else process.exit(2);
  } catch (err) {
    console.error('Test run failed:', err.message || err);
    process.exit(3);
  }
}

run();
