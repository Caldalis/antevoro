# 下一步：修复 Codex 启动

## 问题

当前 `src/codex/client.ts` 使用：
```typescript
spawn('codex', ['app-server', 'daemon', 'start'])
```

但 architecture-v3.md 说的是 `codex app-server --listen unix://…`，而实验中用的是 `codex exec`。

## 三种方式对比

1. **daemon start**（当前使用）
   - 启动后台 daemon
   - 需要通过 socket 通信
   - 适合长期运行

2. **exec**（实验使用）
   - 一次性执行，stdin/stdout 通信
   - ephemeral thread
   - 适合批量测试

3. **--listen unix://...**（架构文档）
   - 启动监听 socket 的服务
   - 需要实现 JSON-RPC 客户端

## 建议

**阶段 1 最简单的路径**：参考实验，每次唤醒用 `codex exec`：

```typescript
// 不用 spawn daemon，直接 exec
function wakeChief(digest) {
  const result = await execCodex(['exec', '-', '--json', '--ephemeral'], renderPrompt(digest));
  // 解析 result，执行决定
}
```

**优点**：
- 不需要管理 daemon 进程
- 每次唤醒独立，容错性好
- 与实验代码一致

**缺点**：
- 没有 persistent thread（但 chief 默认就是 ephemeral）
- 每次启动有固定开销

## 待确认

用户希望：
- A. 用 `codex exec`（简单，与实验一致）
- B. 用 `codex app-server daemon` + socket（复杂，符合架构图）
- C. 先用 exec，之后再改 daemon

推荐 **A 或 C**。
