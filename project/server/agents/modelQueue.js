// One queue in front of every model client: at most `max` requests are in flight at once, the rest wait their
// turn in order. Without it, many agents waking together all hit the model endpoint in the same moment, the
// endpoint slows down, and requests time out in bulk. A request's own timeout starts when it is actually sent,
// so waiting in the queue never counts against it.
export function createModelQueue({ max = 4 } = {}) {
  const limit = Math.max(1, Math.floor(Number(max) || 1));
  let active = 0;
  const waiting = [];
  let peak = 0;

  function next() {
    while (active < limit && waiting.length) {
      const { task, resolve, reject } = waiting.shift();
      active++;
      peak = Math.max(peak, active);
      Promise.resolve()
        .then(task)
        .then(resolve, reject)
        .finally(() => { active--; next(); });
    }
  }

  function run(task) {
    return new Promise((resolve, reject) => {
      waiting.push({ task, resolve, reject });
      next();
    });
  }

  // The same client, with complete() going through the queue. Other fields (model, backupModel...) pass through.
  function wrap(client) {
    if (!client || typeof client.complete !== 'function') return client;
    return { ...client, complete: (...args) => run(() => client.complete(...args)) };
  }

  return { run, wrap, stats: () => ({ limit, active, waiting: waiting.length, peak }) };
}
