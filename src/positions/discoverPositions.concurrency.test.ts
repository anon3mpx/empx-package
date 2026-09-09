import assert from "node:assert/strict";
import { runPositionDetectorTasks } from "./discoverPositions.js";

async function main(): Promise<void> {
  let active = 0;
  let maxActive = 0;
  const tasks = Array.from({ length: 5 }, (_, index) => async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
    active--;
    return [index];
  });

  const results = await runPositionDetectorTasks(tasks, 2);
  assert.equal(maxActive, 2);
  assert.deepEqual(results, [[0], [1], [2], [3], [4]]);
  await assert.rejects(
    runPositionDetectorTasks(tasks, 0),
    /adapterConcurrency must be a positive integer/,
  );
  console.log("position detector concurrency: 3 assertions passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
