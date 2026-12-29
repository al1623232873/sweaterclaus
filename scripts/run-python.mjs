import { spawnSync } from 'node:child_process';

const scriptArgs = process.argv.slice(2);
if (scriptArgs.length === 0) {
  console.error('Usage: node scripts/run-python.mjs <script.py> [...args]');
  process.exit(2);
}

const candidates =
  process.platform === 'win32'
    ? [
        ['py', ['-3', ...scriptArgs]],
        ['python', scriptArgs],
        ['python3', scriptArgs],
      ]
    : [
        ['python3', scriptArgs],
        ['python', scriptArgs],
      ];

for (const [cmd, args] of candidates) {
  const res = spawnSync(cmd, args, { stdio: 'inherit' });
  if (!res.error) {
    process.exit(res.status ?? 1);
  }
}

console.error('Could not find a Python 3 interpreter (tried python3, python, py -3).');
process.exit(1);
