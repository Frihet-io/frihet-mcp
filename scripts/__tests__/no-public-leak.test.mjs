import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const scanner = fileURLToPath(new URL('../no-public-leak.sh', import.meta.url));

function scanTrackedFile(content, file = 'credential.txt') {
  const directory = mkdtempSync(path.join(tmpdir(), 'frihet-secret-tripwire-'));
  try {
    execFileSync('git', ['init', '--quiet', directory]);
    mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
    writeFileSync(path.join(directory, file), content);
    execFileSync('git', ['-C', directory, 'add', file]);
    return spawnSync('bash', [scanner], { cwd: directory, encoding: 'utf8' });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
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

function assertBrandRejected(file) {
  const result = scanTrackedFile(`marker=${restrictedBrand}\n`, file);
  const output = `${result.stdout}${result.stderr}`;
  assert.equal(result.status, 1, `${file} must be scanned`);
  assert.ok(output.split('\n').includes(file), `output must name ${file}`);
  assert.match(output, /Restricted brand found on a public surface/);
  assert.equal(output.includes('marker='), false, 'matching line must stay out of logs');
  assert.equal(output.includes(restrictedBrand), false, 'brand must stay out of logs');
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

for (const file of ['src/__tests__/guard.test.ts', 'dist/__tests__/guard.test.js']) {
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
