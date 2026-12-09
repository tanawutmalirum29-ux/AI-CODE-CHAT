import { spawn } from 'node:child_process';

async function completesWithin(promise, milliseconds) {
  let timer;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise(resolve => { timer = setTimeout(() => resolve(false), milliseconds); })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// npx, Wrangler and workerd form a process tree. Killing only npx leaves its
// descendants holding our output pipes open, so the test never exits.
export function spawnWorkerTestProcess(command, args, options = {}) {
  if (process.platform === 'win32') {
    throw new Error('The local Worker integration test requires POSIX process groups (Linux, macOS or WSL).');
  }
  const child = spawn(command, args, { ...options, detached: true });
  let spawnError;
  child.on('error', error => { spawnError = error; });
  const closed = new Promise(resolve => { child.once('close', resolve); });
  let stopping;

  function signalGroup(signal) {
    if (!child.pid) return false;
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch (error) {
      if (error.code === 'ESRCH') return false;
      throw error;
    }
  }

  return {
    child,
    get error() { return spawnError; },
    stop({ graceMs = 3000, killMs = 2000 } = {}) {
      return stopping ||= (async () => {
        // A leader can exit before its descendants. Always address the owned
        // group, even when child.exitCode has already been set.
        signalGroup('SIGTERM');
        const finished = await completesWithin(closed, graceMs);
        if (!finished || signalGroup(0)) signalGroup('SIGKILL');
        if (!await completesWithin(closed, killMs)) {
          // Report failed cleanup without leaving this test hung on pipes.
          child.stdout?.destroy();
          child.stderr?.destroy();
          child.unref();
          throw new Error('Worker test process tree did not close after SIGKILL.');
        }
      })();
    }
  };
}
