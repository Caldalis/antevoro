import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redactSecrets } from '../src/daemon/scrub.ts';

test('redactSecrets：常见密钥形状被洗掉，普通文字不动', () => {
  const t = redactSecrets([
    'export ANTEVORO_MODELBEST_API_KEY=sk-3531234567890abcdefXYZ',
    'gh auth token ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456',
    'aws_access_key_id = AKIAIOSFODNN7EXAMPLE',
    'Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123',
    'password: hunter2hunter2hunter2',
    '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----',
    'git commit -m "升级 typescript 到 5.9.3"',
  ].join('\n'));
  assert.doesNotMatch(t, /sk-3531234567890/);
  assert.doesNotMatch(t, /ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ/);
  assert.doesNotMatch(t, /AKIAIOSFODNN7EXAMPLE/);
  assert.doesNotMatch(t, /abcdefghijklmnopqrstuvwxyz0123/);
  assert.doesNotMatch(t, /hunter2hunter2/);
  assert.doesNotMatch(t, /\nabc\n/);
  assert.match(t, /ANTEVORO_MODELBEST_API_KEY=sk-\[已隐去\]/);
  assert.match(t, /升级 typescript 到 5\.9\.3/);
});
