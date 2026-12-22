// Like Promise.all over items.map(worker), but with at most `limit` workers
// running at once. After the first failure nothing new is started; the ones
// already running are left to finish before that first error is thrown, so
// their results aren't lost. Results keep the order of `items`.
// No imports, so it can be tested in plain Node.
export async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  let failed = false;
  let firstError;

  const run = async () => {
    while (!failed && next < items.length) {
      const index = next++;
      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  if (failed) throw firstError;
  return results;
}
