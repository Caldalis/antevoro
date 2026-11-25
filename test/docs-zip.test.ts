import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { ZipFile } from '../src/daemon/readers/zip.ts';

test('zip 读取器：deflate 与 stored 都能读，缺的条目是 null，坏文件抛错', () => {
  const dir = tmp('zip');
  const src = join(dir, 'src');
  mkdirSync(join(src, 'a'), { recursive: true });
  writeFileSync(join(src, 'a', 'big.xml'), `<r>${'x'.repeat(5000)}</r>`);
  writeFileSync(join(src, 'small.txt'), '你好');
  const deflated = join(dir, 'd.zip'), stored = join(dir, 's.zip');
  execFileSync('zip', ['-q', '-r', deflated, '.'], { cwd: src });
  execFileSync('zip', ['-q', '-r', '-0', stored, '.'], { cwd: src });
  for (const path of [deflated, stored]) {
    const z = ZipFile.open(path);
    assert.equal(z.text('small.txt'), '你好');
    assert.equal(z.text('a/big.xml'), `<r>${'x'.repeat(5000)}</r>`);
    assert.equal(z.read('nope.txt'), null);
    assert.ok(z.has('a/big.xml') && z.names().includes('small.txt'));
  }
  const bad = join(dir, 'bad.zip');
  writeFileSync(bad, 'not a zip at all, only text padding padding');
  assert.throws(() => ZipFile.open(bad), /不是 zip/);
});
