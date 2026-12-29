/**
 * Runs at most `running` jobs at once and lets `waiting` more wait their turn,
 * each for at most `patience` milliseconds. Any further job is refused with
 * `busy()` at once, so callers get an answer instead of a growing queue.
 */
export function createSlots(limits: {
  running: number;
  waiting: number;
  patience: number;
  busy: () => Error;
}) {
  let running = 0;
  const queue: Array<() => void> = [];
  function turn() {
    if (queue.length >= limits.waiting) throw limits.busy();
    return new Promise<void>((resolve, reject) => {
      const start = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        queue.splice(queue.indexOf(start), 1);
        reject(limits.busy());
      }, limits.patience);
      queue.push(start);
    });
  }
  return async function inSlot<T>(job: () => Promise<T>) {
    if (running < limits.running) running++;
    else await turn();
    try {
      return await job();
    } finally {
      // A finished job passes its slot to the one that waited longest.
      const next = queue.shift();
      if (next) next();
      else running--;
    }
  };
}
