// 上线闸门回归：可读记忆备份必须覆盖 0.4.26 新增账本与核心文件，缺文件时跳过。
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assert, makeHome, suite } from './_testkit.mjs';
import { backupReadable } from './release-gate.mjs';

const t = suite('上线闸门备份');
const home = await makeHome('dsh-gate-');
const memory = join(home.dir, 'memory');
await mkdir(memory, { recursive: true });
for (const name of ['ALIASES.json', 'SENSITIVE_REVIEWS.jsonl', 'MEMORY.md', 'LESSONS.jsonl']) {
  await writeFile(join(memory, name), name + '\n', 'utf8');
}

await t.test('备份覆盖新增账本与核心文件', async () => {
  const dst = join(home.dir, 'backup');
  await mkdir(join(dst, 'memory'), { recursive: true });
  const files = await backupReadable(home.dir, dst);
  const paths = files.map((f) => f.path);
  for (const want of ['memory/ALIASES.json', 'memory/SENSITIVE_REVIEWS.jsonl', 'memory/MEMORY.md', 'memory/LESSONS.jsonl']) {
    assert.ok(paths.includes(want), JSON.stringify(paths));
    assert.ok(existsSync(join(dst, want)), want);
  }
  assert.ok(files.every((f) => f.sha256 && f.bytes > 0), JSON.stringify(files));
});

await t.test('缺文件跳过，不报错', async () => {
  const dst = join(home.dir, 'backup2');
  await mkdir(join(dst, 'memory'), { recursive: true });
  const files = await backupReadable(home.dir, dst);
  assert.equal(files.some((f) => f.path.includes('PERSONA.md')), false);
  assert.equal(files.some((f) => f.path.includes('CODING.md')), false);
});

await home.cleanup();
t.finish();
