import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const scanner = fileURLToPath(new URL('../no-public-leak.sh', import.meta.url));

// dist/ is built and ignored by git, so its files are written but not tracked.
function scanFiles(files) {
  const directory = mkdtempSync(path.join(tmpdir(), 'frihet-secret-tripwire-'));
  try {
    execFileSync('git', ['init', '--quiet', directory]);
    writeFileSync(path.join(directory, '.git/info/exclude'), '/dist/\n');
    for (const [file, content] of files) {
      mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
      writeFileSync(path.join(directory, file), content);
    }
    execFileSync('git', ['-C', directory, '-c', 'core.excludesFile=/dev/null', 'add', '--all']);
    return spawnSync('bash', [scanner], { cwd: directory, encoding: 'utf8' });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function scanTrackedFile(content, file = 'credential.txt') {
  return scanFiles([[file, content]]);
}

for (const [name, secret] of [
  ['classic PAT', ['ghp', '_', 'A'.repeat(36)].join('')],
  ['fine-grained PAT', ['github', '_pat_', 'B'.repeat(82)].join('')],
  ['private key', ['BEGIN', 'OPENSSH', 'PRIVATE', 'KEY'].join(' ')],
]) {
  test(`credential tripwire rejects ${name} without printing its value`, () => {
    const result = scanTrackedFile(`credential=${secret}\n`);
    const output = `${result.stdout}${result.stderr}`;
    assert.equal(result.status, 1);
    assert.match(output, /credential\.txt/);
    assert.match(output, /High-entropy secret or private key pattern/);
    assert.equal(output.includes(secret), false, 'detected credential must stay out of logs');
    assert.equal(output.includes('credential='), false, 'matching line must stay out of logs');
  });
}

test('credential tripwire accepts a clean tracked file', () => {
  const result = scanTrackedFile('public documentation\n');
  assert.equal(result.status, 0);
  assert.match(result.stdout, /no-public-leak: clean/);
});

// Assembled so this file does not spell the restricted brand. Upper case also
// covers the case-insensitive match.
const restrictedBrand = ['HOL', 'DED'].join('');

function assertBrandHidden(output) {
  assert.equal(output.includes('marker='), false, 'matching line must stay out of logs');
  assert.equal(output.toLowerCase().includes(restrictedBrand.toLowerCase()), false, 'brand must stay out of logs');
}

function assertBrandRejected(file, message = /Restricted brand found on a public surface/) {
  const result = scanTrackedFile(`marker=${restrictedBrand}\n`, file);
  const output = `${result.stdout}${result.stderr}`;
  assert.equal(result.status, 1, `${file} must be scanned`);
  assert.ok(output.split('\n').includes(file), `output must name ${file}`);
  assert.match(output, message);
  assertBrandHidden(output);
}

for (const file of [
  'src/care-diagnostic.ts',
  'src/tools/__tests__/nested.ts', // only the root test directories are exempt
  'dist/care-diagnostic.js',
  'docs/guide.md',
  'README.md',
  'CHANGELOG.md',
  'USAGE_EXAMPLES.md',
  'SECURITY.md',
  'AGENTS.md',
  'CLAUDE.md',
  'REGISTRY-SUBMISSION-CHECKLIST.md',
  'CLAUDE_SUBMISSION_TECHNICAL_HANDOFF.md',
  'LICENSE',
  'package.json',
  'scripts/postinstall.js',
  'assets/banner.svg',
  'server.json',
  'glama.json',
  'smithery.yaml',
  'context7.json',
  'gemini-extension.json',
  'mcp_config.json',
  '.mcp.json',
  '.claude-plugin/marketplace.json',
  '.cursor-plugin/marketplace.json',
  '.antigravity-plugin/plugin.json',
  'marketplace/README.md',
  'plugins/frihet-erp/README.md',
  'skills/cobros/SKILL.md',
  'skill/SKILL.md',
  'rules/AGENTS.md',
  'examples/colab/README.md',
  'evals/README.md',
  '.github/workflows/ci.yml',
  'artifacts/report.json',
  'scripts/tool.mjs',
  'tsconfig.json',
]) {
  test(`restricted brand tripwire rejects ${file} without printing the line`, () => {
    assertBrandRejected(file);
  });
}

test('restricted brand tripwire covers every path in package.json "files"', () => {
  const { files } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  const shipped = files.filter((entry) => !entry.startsWith('!'));
  assert.ok(shipped.length > 0);
  for (const entry of shipped) {
    assertBrandRejected(path.extname(entry) || entry === 'LICENSE' ? entry : `${entry}/shipped.js`);
  }
});

for (const [file, message] of [
  ['workers/remote-mcp/src/index.ts', /Restricted brand found in workers\//],
  ['src/client.ts', /Unsupported payroll provider label/],
]) {
  test(`dedicated brand check on ${file} prints the file name only`, () => {
    assertBrandRejected(file, message);
  });
}

for (const [name, file] of [
  ['lower-case tracked', `docs/migrate-from-${restrictedBrand.toLowerCase()}.md`],
  ['upper-case tracked', `plugins/x/${restrictedBrand}.json`],
  ['dist/', `dist/${restrictedBrand.toLowerCase()}/index.js`],
]) {
  test(`restricted brand tripwire rejects a ${name} file name and masks it`, () => {
    const result = scanTrackedFile('clean\n', file);
    const output = `${result.stdout}${result.stderr}`;
    const masked = file.replace(new RegExp(restrictedBrand, 'i'), '[restricted brand]');
    assert.equal(result.status, 1);
    assert.ok(output.split('\n').includes(masked), output);
    assert.match(output, /Restricted brand found on a public surface/);
    assertBrandHidden(output);
  });
}

test('restricted brand tripwire exempts three root test folders and the gate, nothing else', () => {
  // Every path tracked in this repository, plus a __tests__ file in each of its directories.
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const tracked = execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
  const files = new Set([...tracked, 'dist/index.js', 'dist/__tests__/guard.js', 'dist/tools/__tests__/guard.js']);
  for (const file of tracked) {
    for (let dir = path.posix.dirname(file); ; dir = path.posix.dirname(dir)) {
      files.add(path.posix.join(dir, '__tests__/guard.js'));
      if (dir === '.') break;
    }
  }
  const exempt = /^(?:(?:src|dist|scripts)\/__tests__\/|scripts\/no-public-leak\.sh$)/;
  const result = scanFiles([...files].map((file) => [file, `marker=${restrictedBrand}\n`]));
  const named = new Set(result.stdout.split('\n').filter((line) => files.has(line)));
  assert.equal(result.status, 1);
  assert.deepEqual([...named].sort(), [...files].filter((file) => !exempt.test(file)).sort());
});

for (const file of [
  'src/__tests__/guard.test.ts',
  'dist/__tests__/guard.test.js',
  'scripts/__tests__/guard.test.mjs',
  'scripts/no-public-leak.sh',
]) {
  test(`restricted brand tripwire accepts a guard list in ${file}`, () => {
    const result = scanTrackedFile(`marker=${restrictedBrand}\n`, file);
    assert.equal(result.status, 0, result.stdout);
    assert.match(result.stdout, /no-public-leak: clean/);
  });
}

test('restricted brand tripwire accepts a clean public file', () => {
  const result = scanTrackedFile('public documentation\n', 'docs/guide.md');
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /no-public-leak: clean/);
});
