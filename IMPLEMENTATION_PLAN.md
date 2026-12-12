# cc-claude-translator 重构方案与实施计划（Codex 严格执行）

> 根目录：`cc-claude-translator/`。所有行号以当前版本为准。每个步骤做完都要跑 `node --test worker/lib/*.test.mjs test/*.test.mjs`，并对 hooks 做 TS 类型检查（`tsc -p .`），两者都通过再进入下一步。
> 术语说明：**输入翻译**指用户输入（中文）翻成英文后交给 Claude，这条始终开启，属于红线。**输出翻译**指 Claude 的英文输出翻成中文显示，由 `/tr` 控制。

---

## 0. 总体目标与范围

| # | 需求 | 结论 |
|---|---|---|
| R1 | 只管用户输入里的中文 | 保留现有的用户输入通道：composer、bridge、sdk 的 prompt，命令参数，`/compact` 指令，AskUserQuestion 回答，ExitPlanMode 和工具拒绝反馈。**不新增**对系统提示、技能、tool-result、附件的中文处理。 |
| R2 | `/tr` 仅显示给用户，降低插件被发现的可能 | 所有 `/tr` 返回值都带 `isTextDisplayOnly: true`，并清理其他痕迹（见 §3）。 |
| R3 | 删除启动器的 sandbox 和 deny 配置 | 启动器只保留 `exec claude "$@" --plugin-dir`。同时删掉 `prompt.attachment(sandbox_instructions)` 这个 hook。 |
| R4 | P1 问题全部合理解决 | 见 §5 |
| R5 | 去掉侧边面板，`/tr` 改为新语义 | 见 §2 |
| R6 | `/clear` 和 `/resume` 不死锁，每个 Claude 会话对应一个独立的 agy 会话，翻译结果本地持久化 | 见 §4 |
| R7 | agy 上下文增量投喂，减少重复消耗 token | 见 §6 |

---

## 1. 删除项（先做，降低后续改动面）

1. **启动器** [scripts/claude-translator](file:///Users/mac/Downloads/Project/Translator-tailored-to-Claude/cc-claude-translator/scripts/claude-translator)：整个文件改为
   ```sh
   #!/bin/sh
   set -eu
   plugin_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)
   exec claude "$@" --plugin-dir "$plugin_dir"
   ```
2. **translator.ts**：删除 [L137-157](file:///Users/mac/Downloads/Project/Translator-tailored-to-Claude/cc-claude-translator/hooks/core/translator.ts#L137-L157) 的 `prompt.attachment` hook；删除 `formatStatusText`（L83-101）。
3. **侧边面板**：
   - 删除 `TRANSLATOR_PANE_ID`、`renderTranslatorPane`（在 ui.ts 中）、`refreshStatus`、`setDisplayMode`、`switchBackend`（在 engine.ts 中）；
   - 删除 translator.ts 中 `ui.render { component: 'Pane' }` 里 `TRANSLATOR_PANE_ID` 的分支，**保留** `PREVIEW_PANE_ID`（确认发送用的预览不属于“侧边框”）；
   - 删除 `ctx.cachedStatus`。
4. **DisplayMode**：`types.ts` 改为 `'bilingual' | 'zh-only'`。`plugin.json` 中 `displayMode.options` 改为 `["bilingual","zh-only"]`，description 同步更新。`parseOptions` 的非法值回退到 `'bilingual'`。删掉所有 `ctx.displayMode === 'off'` 和 `=== 'pane'` 分支，包括 translator.ts L175 的 `ctx.displayMode === 'off' ||`，只保留 `englishPolicy === 'passthrough'` 判断。
5. **cjk.ts**：从 `LOCAL_NON_PROMPT_COMMANDS` 中删除 `codex`、`agy`。
6. **README**：同步删除 sandbox 和 Bash 限制的说明、`/tr` 的旧参数、pane 模式。

---

## 2. `/tr` 新语义

### 2.1 状态
`ctx.autoTranslate: boolean`，每次 `beginConversation` 都重置为 `false`，不持久化。

### 2.2 命令注册（只注册一次）
```ts
let commandRegistered = false   // 模块级
// session.start 中：
if (!commandRegistered) {
  commandRegistered = true
  await $.command.register({
    name: 'tr', description: 'Translate Claude output to Chinese',
    argumentHint: '[on|off|all|N]', immediate: true,
  }).catch(() => { commandRegistered = false })
}
```
- 去掉 `aliases: ['translator']`，减少暴露面。
- `immediate: true` 的作用是让 `/tr off` 在 turn 进行中也能立刻生效。因此 handler 不能假设当前 turn 的状态。

### 2.3 参数解析（`command.run`，`e.command === 'tr'`）
| 输入 | autoTranslate=false | autoTranslate=true |
|---|---|---|
| `/tr` | 翻译**最后 1 轮**输出 | toast `Auto translation is on.`，不执行 |
| `/tr N`（`^\d{1,3}$`，N≥1） | 翻译最后 N 轮 | 同上，拒绝 |
| `/tr all` | 翻译当前对话的全部输出 | 同上，拒绝 |
| `/tr on` | 开启自动翻译，投递上下文（§2.5） | toast `already on` |
| `/tr off` | toast `already off` | 强制关闭（§2.6） |
| 其他 | toast 显示用法 | 同左 |

**所有分支，包括异常 catch，都必须返回 `{ isTextDisplayOnly: true, ...(text ? { text } : {}) }`**，不能返回 `{}`。L320-344 中非 `tr` 命令的翻译失败分支也一样：返回 `{ text: '/<cmd> blocked: …', isTextDisplayOnly: true }`。

### 2.4 “轮”的定义与手动翻译 `translateRounds($, ctx, n | 'all')`
1. `rows = await $.session.messages()`（主会话）。
2. 判定“真实用户 prompt 行”的条件：`role==='user' && text.trim() && !(toolResults?.length)`。以这些行作为分界，切成若干轮。每一轮收集其后的 `role==='assistant' && text.trim()` 行，每一行算一个输出块。
3. 取最后 N 轮（或全部）的块，**跳过** `store.outputs.get(hashText(text))?.status === 'done'` 的块，然后按顺序批量提交到 `/translate-output-batch`（见 §6.4）。
4. 显示方式：
   - **全屏模式**（`ctx.knownFullscreen !== false`）：不等待结果。写入 `pending` 记录，然后 `invalidate('ui.render')`。命令立即返回 `{ isTextDisplayOnly: true }`，再 toast `Translating N blocks…`。
   - **经典模式**（`knownFullscreen === false`）：已经打印出去的行无法刷新，所以要 `await` 批量结果（总超时 180s），返回 `{ text: <按块拼接的中文, 块之间用 "\n\n---\n\n" 分隔>, isTextDisplayOnly: true }`，同时把结果写入 store。
5. 前置条件：Codex 必须先实测确认 CC 的 transcript 是“一行对应一个 text block”，即 `messages()` 返回的 `text` 和 `ui.render AssistantMessage` 的 `props.text` 的 hash 一致。如果不一致，退回到“在 render 时按 `record.english.includes(props.text)` 查找，并把译文挂在该行最后一个 block 下”的方案。

### 2.5 `/tr on`
1. `ctx.autoTranslate = true; ctx.outputEpoch++`。
2. 以非阻塞方式调用 `daemonPrime($, ctx)`，即 `POST /prime`，请求体为 `{ conversationId, context }`（context 的构造见 §6.2）。daemon 把还没投递过的上下文作为一个“只接收上下文”的 turn 发出，期望模型回复 `<ok/>`。
3. 从下一条输出开始，由 `turn.step` 自动翻译。**已有的历史输出不自动补翻**。
4. toast `Auto translation on.`

### 2.6 `/tr off`（强制关闭）
1. `ctx.autoTranslate = false; ctx.outputEpoch++`。
2. 本地清理：遍历 `store.outputs`，凡是 `status ∈ {pending, streaming}` 的记录一律 `delete`，并清空 `ctx.inFlightOutputs`。已有的 job 在回调中检查 `epoch !== ctx.outputEpoch` 后直接丢弃结果，见 §4.4。
3. daemon：`POST /cancel { scope: 'output' }`，用 fire-and-forget 方式发送，超时 2s。
4. `updateTranslationStatus`、`invalidate('ui.render')`，然后 toast `Auto translation off.`
5. **不影响**正在进行的输入翻译。

### 2.7 自动翻译的门控
- `turn.step` 中 L455 改为 `if (e.agentId || !ctx.autoTranslate) return yield* next(e)`。
- `finishBlock` 中记录当前 `epoch`，传给 `translateOutputBlock`。
- `renderAssistantMessage` 只在 `ctx.autoTranslate && liveBlockHashes.has(hash)` 时才发起翻译。**已有的 done 记录无论开关状态都显示**，这样 `/resume` 后的恢复能看到。
- `renderAskUserQuestion`：只在 `ctx.autoTranslate` 为 true 时发起问题翻译。已有记录照常显示。

---

## 3. 降低插件痕迹（R2）

1. §2.3 的 `isTextDisplayOnly`。**验证**：执行 `/tr status`（未知参数）和 `/tr off` 之后，在测试中挂一个 `session.append` 观察者，断言发往模型的行里不出现 `/tr` 或 `<command-name>`。如果仍然出现命令回显行，在 `session.append` 中找到该行（content 匹配 `^<command-name>/tr</command-name>`），尝试 `{ ...e, message: { ...e.message, isDisplayOnly: true } }`（可行性以类型定义为准）。
2. daemon 进程：在 [translator-daemon.mjs](file:///Users/mac/Downloads/Project/Translator-tailored-to-Claude/cc-claude-translator/worker/translator-daemon.mjs) 第一行可执行代码处加 `process.title = 'node'`。
3. socket 和 agy 工作目录改用中性名字，放在受保护的位置（§5.1）。
4. ACP `clientInfo.name` 保持 `cc-gemini-translator`（agy 合规要求如实标识客户端身份，Claude 看不到这个名字）。
5. README 说明剩余风险：`--plugin-dir` 路径和 `agy` 进程在 `ps` 中仍然可见。可选的规避方式是通过 marketplace 安装（`.claude-plugin/marketplace.json` 已存在），这样就不需要 `--plugin-dir`。

---

## 4. 会话生命周期（R6，修复 C1、C2、死锁）

### 4.1 ctx 新增字段
```ts
conversationId: string        // = Claude session id
generation: number            // 每次 begin/end 都 +1
outputEpoch: number           // /tr off、/tr on、begin 时 +1
autoTranslate: boolean
submitChain: Promise<unknown> // prompt.submit 串行锁（§5.5）
```

### 4.2 `beginConversation($, ctx, sessionId, { restore: boolean })`（engine.ts 新增）
- **幂等**：`sessionId === ctx.conversationId && ctx.store.sessionId === sessionId` 时直接 return。
- 执行顺序：
  1. 调用 `forceStopOutputs(ctx)`：执行 §2.6 第 1-2 步，不 toast；
  2. `ctx.generation++`；
  3. 新建 `BilingualStore`，重置 `inFlightOutputs`、`inFlightQuestions`、`liveBlockHashes`、`preview = undefined`、`inputStatus = undefined`；
  4. `submitChain = Promise.resolve()`；
  5. `autoTranslate = false`；
  6. `conversationId = sessionId`；
  7. `restore` 为 true 时 `await loadBilingualStore`（保留原有 `pruneToMessages` 逻辑），否则 `store.sessionId = sessionId`；
  8. `invalidate`。
- **不**主动连 daemon。daemon 在第一次请求时根据请求里的 `conversationId` 自动切换 agy 会话（§6.1），这样就不会在启动时额外拉起 agy。

### 4.3 hook 接线
- `session.start`：注册命令（§2.2），然后 `beginConversation(id, { restore: true })`。传 `restore: true` 是因为 `--resume` 或 `--continue` 启动时也会走这里，没有快照时 hydrate 为空，不影响。
- `session.load`：保留 `const loaded = await next(e)`，然后 `beginConversation(loaded.id, { restore: true })`。原 L350-370 的逻辑整合进 begin。原逻辑中“同一 id 且 `e.messages.length===0`”时不加载快照，这一点要保留，作为 restore=false 的特例。
- `session.end`：
  ```ts
  const permanent = !['clear', 'resume'].includes(String(e.reason))
  forceStopOutputs(ctx); ctx.generation++
  await Promise.race([saveBilingualStore($, ctx.store), sleep(budget*0.4)])
  if (permanent) await daemonShutdown($, ctx.daemon, budget*0.5).catch(()=>{})
  else void daemonCloseConversation($, ctx.daemon, ctx.conversationId)  // POST /conversation/close，超时 1s
  return next(e)
  ```
  其中 `budget = typeof next.budget === 'number' ? next.budget : 1000`。
- `daemonShutdown` 改为只在 permanent 时设置 `stopped = true`。另外新增 `daemonReset(daemon)`：清空 `socket`、`readyPromise`、`stream`，但**不**设置 `stopped`。
- Codex 需要实测 `/clear` 实际依次触发哪些事件（`session.end(clear)` → `session.start`？还是 `session.load`？）。begin 是幂等的，所以两种情况都能正确处理。

### 4.4 代际守卫（防止串话和死锁）
- `translateOutputBlock(…, { epoch })`：在流式回调、成功、失败三个出口都检查 `ctx.store !== store || epoch !== ctx.outputEpoch`，不一致则直接 return，不写任何记录。
- `translateToStrictEnglish`：先记录 `gen = ctx.generation`，返回后如果 `gen !== ctx.generation` 就抛出 `StaleError`，`prompt.submit` 收到后 `{ drop: 'The session changed. Send the prompt again.' }`。
- 所有发往 daemon 的翻译请求都带 `conversationId`。daemon 发现请求的 `conversationId` 和当前会话不一致，而且这个 id 是**之前已经关闭过的**（保存在一个 closedIds LRU 中，容量 32），就返回 `409 STALE_CONVERSATION`。如果是新的 id，就切换过去。
- `daemonEnsureStarted` 加 **15s 的 ready 超时**。当前代码中，如果 daemon 既不输出 ready 也不退出，`readyPromise` 会永远 pending，所有 prompt 都会卡住。超时后对 stream 调用 `.return()` 并 `daemonReset`。
- render hook **禁止无界 await**：经典模式下自动翻译的 `await job` 包一层 `Promise.race([job, sleep(20_000)])`；手动翻译的 render 不 await。

---

## 5. P1 问题修复（R4）

### 5.1 临时目录和 socket 路径（原 B3）
- hook 侧 `allocateSocketPath`：
  1. 候选 1：`${CLAUDE_CONFIG_DIR || HOME+'/.claude'}/.rt/${rand8}/s`，字节数不超过 103 时使用。
  2. 候选 2：`${os tmp}/${rand12}/s`，**名字中不能出现 cctr 或 translator**。

  daemon 负责 `mkdir -p` 父目录（权限 0700），退出时删除。
- agy 工作目录：由 init payload 传入 `agyCwd = ${CLAUDE_PLUGIN_DATA}/w/${rand8}`。CLAUDE_PLUGIN_DATA 由 hook 侧 `$.process.hookEnv()` 取得，取不到时退回 `os.tmpdir()/rand12`。[agy-backend.mjs:73-78](file:///Users/mac/Downloads/Project/Translator-tailored-to-Claude/cc-claude-translator/worker/lib/agy-backend.mjs#L73-L78) 改为优先使用 `config.agyCwd`。

### 5.2 输出翻译失败后永不重试（原 C4）
- engine.ts catch 分支：`errorCode === 'CANCELLED' || 'STALE_CONVERSATION'` 时直接 `store.outputs.delete(hash)`，其他错误写入 `{ status:'error', retryAt: Date.now()+30_000, attempts: (prev?.attempts??0)+1 }`。
- `renderAssistantMessage`：当 `record.status==='error' && ctx.autoTranslate && attempts<3 && Date.now()>retryAt` 时重新发起翻译。`OutputRecord` 类型增加 `retryAt?`、`attempts?` 两个字段。

### 5.3 取消只针对输出（原 C5）
- `daemonCancel($, daemon, scope: 'output' | 'all' = 'output')` 发送 body `{ scope }`。
- `TranslatorCoordinator.cancel(scope)`：
  - `scope==='output'`：只 reject 队列中 `!priority` 的任务；只有当 `this.activeItem` 也是 `!priority` 时才调用 `activeRequest()`。
  - `'all'`：保持现在的行为。

  为此要在 `drain` 里保存 `this.activeItem = item`。
- `session.stop` 改为 `daemonCancel(…, 'output')`，并且只在 `autoTranslate` 为 true 时调用。

### 5.4 输入翻译排在长输出后面（原 C6）
- 在 `enqueue` 中：如果新任务 `priority` 为 true，且当前 `activeItem` 存在、`!activeItem.priority`、`!activeItem.preempted`，则：
  1. 设 `activeItem.preempted = true`，把它的 `{task, resolve, reject, signal}` 克隆成新 item，放到第一个非 priority 位置之前（紧跟在新 priority 任务之后）；
  2. 中止当前运行（`controller.abort(preemption())`，并调用 `activeBackend.cancel()`）；
  3. 被中止的旧运行在 `drain` 的 catch 里如果识别出 `err.errorCode === 'PREEMPTED'`，就**不 reject** 原 promise，因为原 promise 由克隆 item 继续负责。
- 流式输出被抢占后重跑时要先发送 `reset` 事件（`onDelta(null)`）。
- 每个任务最多被抢占 2 次，之后不再抢占，避免饿死。

### 5.5 prompt 乱序与预览框覆盖（原 C7）
`prompt.submit` 主体包进串行链：
```ts
const gen = ctx.generation
const run = ctx.submitChain.then(() => handle(...))
ctx.submitChain = run.catch(() => undefined)
return run
```
- 链中的每个任务都受翻译超时（95s）约束。
- `beginConversation` 会重置链，旧链上的任务回来后由 §4.4 的代际检查丢弃。
- `.catch` handler 保持现有逻辑。

### 5.6 AskUserQuestion 回答被拒（原 C8）
在 [translator.ts:375-406](file:///Users/mac/Downloads/Project/Translator-tailored-to-Claude/cc-claude-translator/hooks/core/translator.ts#L375-L406) 中：
1. 在 `next(e)` 之前，用 `e.input.questions` 计算出和 ui.ts 相同的 `key`，取 `store.questions.get(key)`。
2. 如果记录状态是 done，构建反查表 `Map<localized, original>`，包含：
   - 本地化后的 question 字符串（ui.ts L184 的拼接结果）映射到原 question；
   - 每个 `option.description` 的本地化结果映射到原 description；
   - 每条 `optionsZh[i]` 映射到原 `label`。
3. `next` 之后对 `res.result` 做深度遍历：**对象 key 和字符串值**都先按反查表精确替换，剩下仍然含中文的再交给 `translateStringsDeep`。`translateStringsDeep` 也要翻译含中文的 key。
4. 抽出 `localizeQuestions(questions, record)` 纯函数，ui.ts 和 tool.call 共用，保证两边的拼接规则一致。
5. 补单元测试：用户选择了一个本地化后的选项、填写中文的 Other 答案，最终结果里不能有中文，key 必须与原英文 question 一致。

### 5.7 孤儿进程（原 C9）
在 translator-daemon.mjs 中，在 `ready` 之后加：
```js
const ppid0 = process.ppid
setInterval(() => {
  if (process.ppid !== ppid0) return void shutdown(0)
  try { process.kill(ppid0, 0) } catch { void shutdown(0) }
}, 5000).unref()
process.stdout.on('error', () => void shutdown(0))
```
`shutdown` 时删除 socket 目录和 agy 工作目录。AcpClient 子进程在 daemon 退出时由 `coordinator.close()` 关闭。另外在 `process.on('exit')` 中同步 `child.kill('SIGTERM')` 兜底。

### 5.8 顺带修复（原 P2）
- `saveBilingualStore` 首次写入前调用 `$.fs.mkdir(`${dir}/sessions`, { recursive: true })`（API 名称以类型定义为准），失败则忽略。
- `command.run` 对 `compact` 跳过参数翻译，交给 `session.compact` 统一处理，避免翻两次。
- `assertZeroChineseOrThrow` 在清洗之前先去掉开头的 `^(?:here is|here's)[^\n]*translation[^\n]*:\s*\n/i`。

---

## 6. agy 上下文与会话架构（R6 / R7）

### 6.1 现状问题
[agy-backend.mjs:235-246](file:///Users/mac/Downloads/Project/Translator-tailored-to-Claude/cc-claude-translator/worker/lib/agy-backend.mjs#L235-L246) 的 `startTask` 每次请求都会关闭旧会话，再新建会话（`session/new` + `set_model` + `set_mode`），并且每次都完整重发 `TRANSLATOR_SYSTEM_PROMPT` 和上下文（opening 2×1200、summary 2000、recent 6×1000，约 10k 字符）。结果是：
- 每次都要多出 3-4 次 RPC 的延迟；
- 系统提示和上下文每次重复计费；
- 前缀缓存完全用不上。

### 6.2 新架构：一个 Claude 会话对应一个 agy 会话，上下文增量投喂
**daemon 新增 `ConversationContext`**（新文件 `worker/lib/conversation.mjs`）：
```js
class ConversationContext {
  id; closed=false
  fed = new Set()        // 已经进入当前后端会话历史的条目 id
  ring = []              // 最近 40 条 {id, role, text(≤1500)}，用于换会话时重新播种
  summary = null; summaryId = null
  opening = []           // ≤2 条
  sessionChars = 0       // 当前后端会话累计的 prompt 与 response 字符数
}
```
**hook 侧上下文格式**（`readPromptContext` 改造）：每条带稳定 id，`{ id: hashText(text), role, text }`，取 opening ≤2、summary（`id = 's:' + hash`）、最近 8 条 user/assistant 文本行。hook 每次都发完整窗口，**只占本地 socket 带宽，不消耗 token**。去重由 daemon 完成。

**daemon 侧发给后端的内容**：
- 后端会话首次使用（新会话或换会话之后）的第一个 turn：
  ```
  ${SESSION_PRIMER}                      // 合并后的 TRANSLATOR_SYSTEM_PROMPT 与会话规则，整个会话只发一次
  <context kind="seed">summary + opening + ring 末尾 4 条（各自截断）</context>
  <task>…</task>
  ```
- 之后的每个 turn：
  ```
  <context kind="delta">只包含不在 fed 中的条目，最多 6 条，每条 ≤1500 字符（head 70% + tail 30%）；超出时写 "[k earlier messages omitted]"</context>   // 没有新内容就整块省略
  <task>…（短格式说明 + 正文）</task>
  ```
- 标记已投递：
  - 发送成功后，把 delta 中的条目 id 加入 `fed`；
  - **输出翻译任务**：`englishText` 本身就是 assistant 内容，成功后把 `hashText(englishText)` 加入 `fed`，这样以后不会再作为上下文重复发送；
  - **输入翻译任务**：成功后把 `hashText(english)` 加入 `fed`，因为 Claude 收到的英文 prompt 本来就是 agy 刚输出的内容；
  - 被取消或抢占的 turn **不**标记。
- worker 需要实现和 hooks `hashText` **逐位一致**的函数，可以放进 `worker/lib/cjk-guard.mjs` 或新建 `hash.mjs`。增加一个跨实现的对照测试：同一组 fixtures 在两边得到相同的 hash。

**会话切换与轮换**：
- 请求里的 `conversationId` 与当前不同时：取消全部任务（`scope: 'all'`），关闭旧的 ACP 会话（`session/close`；当 `canCloseSession` 为 false 时直接重启 agy 进程，以释放内存），新建 `ConversationContext`。新 agy 会话在第一个任务时懒创建。
- `/conversation/close`：同上处理，并把 id 加入 closedIds。
- **轮换条件**，满足任意一条就关闭当前后端会话，下一个任务以 seed 方式重新播种：
  - `sessionChars > 300_000`；
  - ACP 返回的 `usage.inputTokens > 120_000`；
  - hook 发来的 `summaryId` 与当前不同（说明 Claude 已经做了压缩）。

  轮换时清空 `fed`，但保留 `ring` 和 `summary`。
- 重构 `startTask`：去掉“每次关闭会话”的逻辑，改为 `runTask(blocks)`，直接复用 `ensureSession()`。`applySessionConfig` 在每个会话中只执行一次（现在已经如此）。红线重试本来就在同一会话中调用 `runTurn`，保持不变。

### 6.3 gemini-api 后端（无状态）
- 维护一个“滑动窗口历史”：`systemInstruction = SESSION_PRIMER`（固定不变，可以命中隐式缓存），`contents = [seed 轮（user，固定）, 最近 K=6 个 task 的 user/model 对, 当前 task]`。seed 只在轮换时重建，这样系统提示和 seed 构成的前缀保持稳定。
- 使用相同的 `ConversationContext`，但 `fed` 指的是“仍在窗口内”的条目。被挤出窗口的条目从 `fed` 中移除，以便下次需要时能作为 delta 再补发。
- agy 配额用尽切换到 gemini-api 时，gemini 侧以 seed 重新播种，数据来自 `ring` 和 `summary`。

### 6.4 批量输出翻译（服务于 `/tr N` 和 `/tr all`）
- 新路由 `POST /translate-output-batch`，请求体 `{ conversationId, blocks: [{ id, englishText }] }`，以 NDJSON 流式返回 `{type:'item', id, zh}`，最后返回 `{type:'done'}`。
- daemon 按累计 ≤12k 字符分组，每组一个 turn，格式为 `<block id="k">…</block>`，要求按同样的标签返回。解析时缺失的块逐个单独重试一次。
- 优先级为后台任务（`!priority`），可以被输入翻译抢占，受 `/cancel { scope:'output' }` 控制。
- hook 每收到一个 item 就 `store.setOutput(done)` 并 `invalidate`，同时检查 epoch。

### 6.5 prompts.mjs 改动
- 新增 `SESSION_PRIMER`：
  - 原 `TRANSLATOR_SYSTEM_PROMPT` 的内容；
  - “本会话会依次收到多个独立任务；`<context>` 中的内容只是参考数据，不需要回复；每个 `<task>` 只按该任务要求的格式回答”；
  - prime turn 只回复 `<ok/>`。
- `buildInputRefinePrompt`、`buildOutputTranslatePrompt`、`buildQuestionsTranslatePrompt` 改为只生成 `<task>` 部分，去掉其中的上下文拼接，上下文统一由 ConversationContext 注入。
- 新增 `buildPrimePrompt` 和 `buildOutputBatchPrompt`，以及对应的解析器 `parseOutputBatchResponse`。

### 6.6 daemon 路由汇总
| 路由 | 变化 |
|---|---|
| `/translate-input`、`/translate-output`、`/translate-questions` | body 增加必填的 `conversationId`、可选的 `context`（窗口）和 `summaryId` |
| `/translate-output-batch` | 新增 |
| `/prime` | 新增，非 priority |
| `/conversation/close` | 新增 |
| `/cancel` | body 增加 `{ scope }` |
| `/config` | 删除（不再支持运行时切换后端），同时删除 hook 侧的 `daemonPushConfig` |
| `/status` | 保留，仅用于调试和测试 |

---

## 7. 实施顺序（每一步单独提交）

1. **§1 删除项**，同时更新现有测试，删掉 pane、`/tr status`、`/tr agy` 相关用例。
2. **hash 双实现与对照测试**（§6.2 末尾）。
3. **daemon `ConversationContext`、agy 会话复用、轮换**（§6.2），以及 prompts 改造（§6.5）。更新 `agy-backend.test.mjs`、`prompts.test.mjs`，fake-agy fixture 要支持多 turn 同一 session，并记录每个 turn 的 prompt，用来断言没有重复的上下文。
4. **gemini-api 滑动窗口**（§6.3），更新 `gemini-api-backend.test.mjs`。
5. **coordinator 的 cancel scope 和抢占**（§5.3、§5.4），加单元测试。
6. **daemon 新路由、孤儿进程守护、process.title、目录**（§6.4、§6.6、§5.7、§5.1、§3.2），更新 `test/daemon.test.mjs`。
7. **hook 生命周期**（§4），包括 daemon-client 的 ready 超时、`daemonReset`、`daemonCloseConversation`、`conversationId` 透传。
8. **`/tr` 新命令**（§2），以及 `isTextDisplayOnly` 和非 tr 命令失败分支的修正。
9. **render 和 turn.step 门控、重试**（§2.7、§5.2）。
10. **prompt.submit 串行链**（§5.5），**AskUserQuestion 反查**（§5.6），**P2 顺带修复**（§5.8）。
11. **README 和 plugin.json** 同步，跑 `claude plugin validate --strict .` 与 `claude plugin test .`。

---

## 8. 验收清单（Codex 需逐条给出测试或手测证据）

- [ ] 启动器只剩 `exec claude "$@" --plugin-dir`。代码中不再有 `sandbox_instructions` 和 `permissions.deny`。
- [ ] `/tr`、`/tr 3`、`/tr all`、`/tr on`、`/tr off`、`/tr xyz` 执行后，发往模型的请求中没有任何 `/tr` 痕迹（用 session.append 观察者断言）。
- [ ] 新会话、`/clear`、`/resume` 之后 `autoTranslate === false`。`/tr on` 之后的下一条输出会被自动翻译。auto 开启期间，`/tr`、`/tr N`、`/tr all` 被拒绝。
- [ ] `/tr off` 发生在流式翻译过程中时：该块的 pending 状态被清除；在 daemon 的 fake backend 中能观察到取消；之后不会再有迟到的结果写入。
- [ ] 输出翻译进行中时执行 `/clear`：没有挂起，新会话第一条中文 prompt 在 ≤ 翻译耗时 + 1s 内发出；daemon 日志显示旧 ACP 会话已关闭，新会话已创建。
- [ ] `/resume` 一个已经翻译过的会话：已有译文直接显示，不调用 Gemini（fake backend 的调用计数为 0），且 `autoTranslate=false`。
- [ ] 同一会话中连续 5 次请求，fake-agy 只看到 **1 次** `session/new`，`SESSION_PRIMER` 只出现在第 1 个 turn，之后每个 turn 的 `<context>` 中没有重复条目。
- [ ] `sessionChars` 超过阈值或 `summaryId` 变化时触发轮换，新会话的首个 turn 带有 seed。
- [ ] 输入翻译请求能抢占正在进行的 `/tr all` 批量任务，并在 1 个 turn 内完成。批量任务之后继续执行，最终结果完整。
- [ ] daemon 在 15s 内没有输出 ready 时，`translateToStrictEnglish` 报错并丢弃中文 prompt，没有永久挂起。下一次请求会重新拉起 daemon。
- [ ] kill -9 Claude 进程后 ≤10s，daemon 和 agy 进程全部退出，socket 目录和工作目录被删除。
- [ ] AskUserQuestion：选择本地化选项、填写中文的 Other 答案，最终 result 中零中文且 key 与英文原文一致。
- [ ] 中文 prompt 的红线行为与原来一致：翻译失败就 drop，`!raw` 加中文被拦截。
