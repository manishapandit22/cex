import { loadConfig } from '@cex/config';
import { Persistence, recoverState } from './persistence/index.js';

const command = process.argv[2];
const config = loadConfig();

if (command === 'verify') {
  const { state, report } = recoverState(config.ENGINE_DATA_DIR);
  console.log(JSON.stringify({ ...report, seq: state.seq.toString(), markets: state.markets.size }, null, 2));
} else if (command === 'snapshot-now') {
  const { persistence, state, report } = await Persistence.open({ dir: config.ENGINE_DATA_DIR, fsync: 'always' });
  persistence.snapshotNow(state);
  persistence.close();
  console.log(JSON.stringify({ snapshotAt: report.n, stateHash: report.stateHash }, null, 2));
} else {
  console.error('Usage: cli.ts verify | snapshot-now');
  process.exit(2);
}
