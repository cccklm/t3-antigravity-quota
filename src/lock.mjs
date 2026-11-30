// 简易异步锁：CLI 运行与 ACL 收紧要串行，避免「复制到一半被 icacls 改权限」或
// 「ACL 改到一半有进程在跑」。
// 注意：进程崩溃时锁随进程消失，不需要文件锁；dir 参数只是给致命错误留痕用的。

export function createLock({ name = "lock" } = {}) {
  let current = Promise.resolve();
  let depth = 0;

  /** run(fn)：排队执行 fn()，返回它的结果。fn 抛错时锁照样释放。 */
  function run(fn) {
    const previous = current;
    let release;
    current = new Promise((resolve) => {
      release = resolve;
    });
    depth++;
    return previous
      .then(() => fn())
      .finally(() => {
        depth--;
        release();
      });
  }

  return {
    run,
    get busy() {
      return depth > 0;
    },
    name,
  };
}

export const __internal = { createLock };
