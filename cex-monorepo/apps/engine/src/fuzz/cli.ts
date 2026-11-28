import { runFuzz } from './fuzz.js';

/**
 * The long fuzz run for the nightly job.
 *   npm run fuzz -w @cex/engine -- [--commands 1000000] [--seeds 20260101,7,424242,99] [--full-check-every 500]
 * `--commands` is the total, split evenly across the seeds. Exit code 1 and the seed and command number on a violation.
 */
function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? fallback : (process.argv[at + 1] ?? fallback);
}

const total = Number(arg('commands', '1000000'));
const seeds = arg('seeds', '20260101,7,424242,99').split(',').map(Number);
const fullCheckEvery = Number(arg('full-check-every', '500'));
if (!Number.isInteger(total) || total <= 0 || seeds.some((seed) => !Number.isInteger(seed))) {
  console.error('Usage: fuzz [--commands N] [--seeds a,b,c] [--full-check-every N]');
  process.exit(2);
}

const each = Math.floor(total / seeds.length);
const started = Date.now();
let done = 0;
try {
  for (const seed of seeds) {
    const report = runFuzz({ seed, commands: each, fullCheckEvery, onProgress: (n) => console.log(`seed ${seed}: ${n.toLocaleString()} / ${each.toLocaleString()}`) });
    done += each;
    console.log(JSON.stringify({ ...report, seconds: (Date.now() - started) / 1000 }));
  }
  console.log(`OK: ${done.toLocaleString()} commands across ${seeds.length} seeds, all invariants held, in ${((Date.now() - started) / 1000).toFixed(1)} s.`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
