// Admission closes before the first await; every admitted promise stays owned.
function createDrainGate() {
  const active = new Set();
  let stopping = false;
  return {
    get stopping() { return stopping; },
    get activeCount() { return active.size; },
    run(handler) {
      if (stopping) return Promise.resolve(false);
      const task = Promise.resolve().then(handler);
      active.add(task);
      return task.finally(() => active.delete(task));
    },
    async drain() {
      stopping = true;
      await Promise.allSettled([...active]);
    }
  };
}
module.exports = { createDrainGate };
