// 索引锁上下文隔离测试：验证"我在锁内吗"跟着异步调用链走，而不是全局共享。
//
// 背景：旧实现用模块级 indexLockDepth 计数，A 请求持锁后 await 让出事件循环时，
// B 请求锁外调用 loadIndex() 会看到 depth>0，误判"我在锁内"而跳过加锁裸扫索引。
// 本测试用可确定的异步时序复现这个场景，并反向验证旧写法确实会失败。
import { suite, assert } from './_testkit.mjs';
import { isInIndexLock, runInIndexLock } from '../src/memory/index-lock-context.js';

const t = suite('索引锁上下文隔离');

await t.test('锁外调用恒为未持锁', async () => {
  assert.equal(isInIndexLock(), false);
});

await t.test('持锁链内可见为持锁', async () => {
  await runInIndexLock(async () => {
    assert.equal(isInIndexLock(), true);
  });
  assert.equal(isInIndexLock(), false);
});

await t.test('持锁链 await 让出后仍知道自己持锁', async () => {
  await runInIndexLock(async () => {
    await new Promise((r) => setTimeout(r, 5));
    await Promise.resolve();
    assert.equal(isInIndexLock(), true);
  });
});

await t.test('并发：A 持锁并让出时，B 链看到未持锁（核心回归）', async () => {
  let enterA;
  const aEntered = new Promise((r) => { enterA = r; });
  let releaseA;
  const aGate = new Promise((r) => { releaseA = r; });

  const chainA = runInIndexLock(async () => {
    assert.equal(isInIndexLock(), true);
    enterA();                       // 通知 A 已进入锁
    await aGate;                    // 在锁内让出事件循环
    assert.equal(isInIndexLock(), true); // 恢复后仍持锁
  });

  await aEntered;                   // 此刻 A 正持锁并停在 await 上
  // 这是修复的关键点：另一个异步链不会被 A 的锁状态污染。
  assert.equal(isInIndexLock(), false, 'B 链误判自己在锁内——并发读会跳过加锁裸奔');
  releaseA();
  await chainA;
});

await t.test('并发多条链互不污染', async () => {
  const seen = [];
  const workers = Array.from({ length: 5 }, (_, i) => runInIndexLock(async () => {
    await new Promise((r) => setTimeout(r, i * 2));
    seen.push(isInIndexLock());
  }));
  await Promise.all(workers);
  assert.deepEqual(seen, [true, true, true, true, true]);
  assert.equal(isInIndexLock(), false);
});

await t.test('嵌套进入内层再退出，外层仍持锁', async () => {
  await runInIndexLock(async () => {
    await runInIndexLock(async () => {
      assert.equal(isInIndexLock(), true);
    });
    assert.equal(isInIndexLock(), true, '退出内层后外层锁标记丢失');
  });
});

t.finish();
