// Compatibility for checkouts that start the private AI Server with this path.
if (process.argv.some(arg=>arg==='--share' || arg==='--qr'))
  throw Error('ใช้ runpod/bootstrap.sh --share --qr qwen4 บน RunPod');
await import('./server.mjs');
