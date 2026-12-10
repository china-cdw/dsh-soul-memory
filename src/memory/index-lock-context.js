// 索引锁的"我在锁内吗"上下文。
//
// 为什么不用模块级全局计数器：Node 是单线程 + 异步让出，请求 A 进入索引锁后一旦 await
// 就会把事件循环让给请求 B。此时全局计数器仍是 1，B 的 loadIndex()/rebuildIndex()
// 会误判"我已经在锁里"，于是跳过加锁、直接裸扫 notes/ 目录——正是"读-改-写必须同锁"
// 注释想防的事。改成 AsyncLocalStorage 后，这个标记跟着各自的异步调用链走：
// A 持锁只影响 A 这条链，B 看到的是 false，会老老实实去抢锁。
//
// 放在 src/memory/ 下：src/*.js 是上游镜像会被 sync-upstream 覆盖，这里是自建模块的安全区。
import { AsyncLocalStorage } from 'node:async_hooks';

const lockContext = new AsyncLocalStorage();

/** 在"我已持有索引锁"的上下文里执行 job；仅影响本条异步链及其 await 续体。 */
export function runInIndexLock(job) {
  return lockContext.run(true, job);
}

/** 当前异步链是否正持有索引锁。锁外的调用（含并发请求）恒为 false。 */
export function isInIndexLock() {
  return lockContext.getStore() === true;
}
