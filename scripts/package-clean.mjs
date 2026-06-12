import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const root = process.cwd();
const zipName = 'ZaliBot-clean.zip';
const parentDir = path.dirname(root);
const zipPath = path.join(parentDir, zipName);

if (existsSync(zipPath)) {
  execFileSync('/bin/rm', ['-f', zipPath], {
    stdio: 'inherit',
  });
}

execFileSync(
  'zip',
  [
    '-r',
    zipName,
    'ZaliBot',
    '-x',
    'ZaliBot/node_modules/*',
    'ZaliBot/.tools/*',
    'ZaliBot/__MACOSX/*',
    'ZaliBot/.env',
    'ZaliBot/dist/*',
    'ZaliBot/tmp/*',
    '*/.DS_Store',
    '*/._*',
  ],
  {
    cwd: parentDir,
    stdio: 'inherit',
  },
);

console.log(`Created ${zipName}`);
