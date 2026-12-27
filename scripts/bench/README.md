# scripts/bench

三条手动复现脚本，用来验证 P0 修复前后的可观察行为。都是**自包含**的：各自建临时
`WB_BRIDGE_HOME`、起本地假上游、跑完即退，不读也不写 `~/.workbuddy-bridge`。

这些不是 `node --test` 用例——它们要的是"改动前后各跑一次、对比输出"，而 CI 里没有
"改动前"。数值会随机器浮动，看的是**形状**：

## backpressure-frame-limit.mjs

一个超大 SSE 帧（正文 400 KB → 1.1 MB）经 `/v1/messages` 流回客户端，逐档打印
`complete` 与收到的字节数。

- 修复前：500 KB 完整；515 KB 起中断；1 030 KB 收到 `event: error`；
  2 MB 直接 502 `SSE event exceeded`。
- 修复后：1 020 KB 全部完整送达；1 030 KB 起仍在 `hardBytes`（1 MiB）处优雅失败。

## writer-overflow.mjs

直接影响 `createHttpEventWriter`，用内存假 `res` 把 200 KB → 520 KB 单帧逐档写入，
打印 `ok` / `destroyedWith` / `peakWritableLength`。

- 修复前：515 KB 起 `destroyedWith: "client stream paused beyond the hard send limit"`。
- 修复后：520 KB 仍然 `ok: true`。

## concurrency-admission.mjs

3 个账号、各 `maxConcurrency: 1`、上游固定 1.5 s，按 1 / 3 / 6 并发发请求。

- 修复前：6 并发 → 3 个 200 + 3 个 `503 POOL_EMPTY`（6–8 ms 内返回）。
- 修复后：6 并发 → 6 个 200；后 3 个耗时约 3.3 s（等了第一轮租约释放）。

用法：

```sh
node scripts/bench/backpressure-frame-limit.mjs
node scripts/bench/writer-overflow.mjs
node scripts/bench/concurrency-admission.mjs
```
