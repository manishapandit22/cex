import { describe, expect, it } from 'vitest';
import { runFuzz } from './fuzz.js';

/** Fixed seeds, so a failure is the same failure every time. FUZZ_COMMANDS scales every run (the nightly job sets it high). */
const COMMANDS = Number(process.env.FUZZ_COMMANDS ?? 30_000);
const SEEDS = [20260101, 7, 424242, 99];

describe('engine fuzz: Section 3.5 invariants after every command', () => {
  it.each(SEEDS)('holds across %i', (seed) => {
    const report = runFuzz({ seed, commands: COMMANDS, fullCheckEvery: 250, idempotencyProbeEvery: 499 });
    // The run has to have done real work, or passing means nothing.
    expect(report.trades).toBeGreaterThan(COMMANDS / 40);
    expect(report.rejected).toBeGreaterThan(COMMANDS / 100);
    expect(report.replayed).toBeGreaterThan(0);
    expect(report.maxOpenOrders).toBeGreaterThan(5);
    expect(report.fullChecks).toBeGreaterThan(COMMANDS / 300);
  }, 600_000);

  it('is deterministic: the same seed gives the same final state, and a different seed does not', () => {
    const a = runFuzz({ seed: 11, commands: 8_000, fullCheckEvery: 1000 });
    const b = runFuzz({ seed: 11, commands: 8_000, fullCheckEvery: 4000, idempotencyProbeEvery: 0 }); // checks must not change behaviour
    const c = runFuzz({ seed: 12, commands: 8_000, fullCheckEvery: 1000 });
    expect(b.fingerprint).toBe(a.fingerprint);
    expect(b.events).toBe(a.events);
    expect(c.fingerprint).not.toBe(a.fingerprint);
  });

  it('reports where it failed, by seed and command, when an invariant breaks', async () => {
    // Break conservation on purpose, from inside the run, to prove the checks can fail.
    const { Ledger } = await import('../engine/index.js');
    const original = Ledger.prototype.checkConservation;
    let calls = 0;
    Ledger.prototype.checkConservation = function patched(this: InstanceType<typeof Ledger>) {
      calls += 1;
      if (calls === 500) throw new Error('Conservation broken for USDT: injected.');
      return original.call(this);
    };
    try {
      expect(() => runFuzz({ seed: 5, commands: 3_000 })).toThrow(/Fuzz seed 5, command \d+: Conservation broken for USDT: injected\. \(Invariant 2\)/);
    } finally {
      Ledger.prototype.checkConservation = original;
    }
  });
});
