import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { MessageChannel } from 'node:worker_threads';

// Local test backend. Only this fixture creates HTTP requests. It ignores redirects.
export async function collector(t, status = 204) {
  const received = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    received.push({ method: req.method, path: req.url, body: JSON.parse(raw) });
    res.writeHead(status).end();
  });
  const host = '127.0.0.1';
  server.listen(0, host);
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const port = server.address().port;
  const collect = event => new Promise((resolve, reject) => {
    const req = request({
      host, port, path: '/test-events', method: 'POST', agent: false,
      signal: AbortSignal.timeout(1500), headers: { 'Content-Type': 'application/json' },
    }, res => {
      res.resume();
      resolve(res.statusCode === 204 ? 'accepted' : 'failed');
    });
    req.on('error', reject);
    req.end(JSON.stringify(event));
  });
  return { received, collect };
}

// Emulate one host request per port pair. This is a test adapter, not an MCP implementation.
export function crossBoundary(receive) {
  return message => new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    const timer = setTimeout(() => finish('timeout'), 3000);
    function finish(status) {
      clearTimeout(timer);
      port1.close();
      port2.close();
      resolve(status);
    }
    port1.once('message', finish);
    port2.once('message', async request => {
      try { port2.postMessage(await receive(request)); }
      catch { finish('failed'); }
    });
    try { port1.postMessage(message); }
    catch (error) {
      clearTimeout(timer);
      port1.close();
      port2.close();
      reject(error);
    }
  });
}
