import http from 'node:http';
import { Transform, pipeline } from 'node:stream';
import { createGzip } from 'node:zlib';

// Per stream, in KiB/s. Use backpressure instead of buffering uploads in RAM.
function throttle(rate) {
  let next = Date.now();
  return new Transform({transform(chunk, enc, done) {
    const now = Date.now();
    next = Math.max(next, now) + chunk.length * 1000 / (rate * 1024);
    setTimeout(done, next - now, null, chunk);
  }});
}
function clean(headers) {
  const result = { ...headers };
  for (const key of Object.keys(result)) {
    if (/^(?:connection|keep-alive|upgrade|te|trailer|transfer-encoding|forwarded|proxy-.*|x-forwarded-.*|x-real-ip)$/i.test(key)) delete result[key];
  }
  return result;
}
export function forward(req, res, socketPath, config, count) {
  const headers = clean(req.headers);
  headers['x-forwarded-proto'] = config.tunnel === 'local' ? 'http' : 'https';
  headers['x-forwarded-for'] = req.headers['cf-connecting-ip'] || '127.0.0.1';
  const upstream = http.request({socketPath, path:req.url, method:req.method, headers}, response => {
    const out = clean(response.headers);
    const compress = /^(?:application\/javascript|text\/(?:css|javascript|html))/.test(out['content-type']) &&
      Number(out['content-length']) > 2048 && !out['content-encoding'] && !out['content-range'] &&
      /\bgzip\b/.test(req.headers['accept-encoding']) && req.method === 'GET';
    if (compress) {
      delete out['content-length'];
      out['content-encoding'] = 'gzip';
      out.vary = 'Accept-Encoding';
    }
    res.writeHead(response.statusCode, out);
    const streams = [response];
    if (compress) streams.push(createGzip({level:1}));
    if (config.download) streams.push(throttle(config.download));
    streams.at(-1).on('data', chunk => count(0, chunk.length));
    pipeline(...streams, res, () => {});
  });
  upstream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(503, {'content-type':'application/json', 'retry-after':'5'});
      res.end(JSON.stringify({error:'กำลังกู้คืนเซิร์ฟเวอร์ ตรวจสอบสถานะงานก่อนส่งซ้ำ'}));
    } else res.destroy();
  });
  res.on('close', () => { if (!res.writableFinished) upstream.destroy(); });
  const streams = [req];
  if (config.upload) streams.push(throttle(config.upload));
  req.on('data', chunk => count(chunk.length, 0));
  pipeline(...streams, upstream, () => {});
}
