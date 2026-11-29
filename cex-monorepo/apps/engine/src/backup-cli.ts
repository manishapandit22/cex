import { backupEngineData, listBackups, restoreEngineData, uploadBackup, verifyBackup } from './persistence/backup.js';

/**
 * Engine data backups.
 *
 *   backup-cli backup  <engine-data-dir> <backup-root> [--keep N]     copy the data, write a manifest, prune old copies,
 *                                                                     then run $BACKUP_UPLOAD_COMMAND (BACKUP_PATH is set) if there is one
 *   backup-cli verify  <backup>                                       check every file against the manifest
 *   backup-cli restore <backup> <engine-data-dir> [--force]           verify, restore, recover and check the invariants
 *   backup-cli list    <backup-root>
 *
 * Exit code 0 on success, 1 on any problem.
 */
async function main(): Promise<void> {
  const [command, first, second] = process.argv.slice(2);
  const flag = (name: string): string | undefined => { const at = process.argv.indexOf(`--${name}`); return at === -1 ? undefined : process.argv[at + 1]; };
  switch (command) {
    case 'backup': {
      if (!first || !second) throw new Error('Usage: backup-cli backup <engine-data-dir> <backup-root> [--keep N]');
      const keep = flag('keep') === undefined ? undefined : Number(flag('keep'));
      const result = backupEngineData(first, second, keep === undefined ? {} : { keep });
      console.log(`Backed up ${result.manifest.files.length} files to ${result.path} (newest snapshot ${result.manifest.newestSnapshot ?? 'none'}, ${result.manifest.journalSegments} journal segments).`);
      if (process.env.BACKUP_UPLOAD_COMMAND) {
        await uploadBackup(result.path, process.env.BACKUP_UPLOAD_COMMAND);
        console.log('Uploaded.');
      }
      return;
    }
    case 'verify': {
      if (!first) throw new Error('Usage: backup-cli verify <backup>');
      const manifest = verifyBackup(first);
      console.log(`OK: ${manifest.files.length} files match their checksums (created ${manifest.createdAt}).`);
      return;
    }
    case 'restore': {
      if (!first || !second) throw new Error('Usage: backup-cli restore <backup> <engine-data-dir> [--force]');
      const { report } = restoreEngineData(first, second, { force: process.argv.includes('--force') });
      console.log(JSON.stringify({ restored: true, snapshotN: report.snapshotN, replayed: report.replayed, journaled: report.n, truncatedBytes: report.truncatedBytes, stateHash: report.stateHash }, null, 2));
      return;
    }
    case 'list': {
      if (!first) throw new Error('Usage: backup-cli list <backup-root>');
      for (const backup of listBackups(first)) console.log(backup);
      return;
    }
    default:
      throw new Error('Usage: backup-cli backup|verify|restore|list ...');
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
