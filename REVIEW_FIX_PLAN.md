# cc-gemini-translator 审查结论与修复/优化实施方案

> 审查基线：`main@176eaf3`。只做了静态审查，没有运行测试。
> 本文按任务卡组织，每张卡都写明 **位置、问题、改法、验收**，可以直接逐张交给 Codex 实施。
> 优先级：**P0** = 正确性或屏蔽性缺陷，应先修；**P1** = 明显的效率或 token 浪费；**P2** = 质量与健壮性改进。
> 建议提交顺序：P0 → T 系列（token）→ P1 → P2。每张卡单独提交，并补充对应的单元测试（只在新增测试文件里跑，不依赖现有测试）。

---

## 0. 架构速览（Codex 上下文）

```
Claude Code host (hooks/core/*.ts, 运行在 host 沙箱)
  translator.ts  ── 注册所有 hook：prompt.submit / session.append / tool.call / turn.step / ui.render ...
  engine.ts      ── 输入翻译、输出块翻译、回合批量翻译、问题翻译、预览对话框
  daemon-client  ── 拉起 worker 守护进程，通过 Unix socket 走 HTTP/NDJSON
  store.ts       ── 双语缓存持久化到 CLAUDE_PLUGIN_DATA/sessions/<id>.json
  ui.ts          ── 渲染双语或纯中文视图
worker (node 子进程)
  translator-daemon.mjs ── 路由
  daemon-core.mjs       ── 队列/lane、优先级、故障转移、batch 拆分
  agy-backend.mjs       ── agy ACP 有状态会话（session 历史累积在 agy 端）
  gemini-api-backend.mjs── 无状态 REST，本地重放 history
  conversation.mjs      ── 上下文去重（fed 集合）、seed/delta、轮换判定
  prompts.mjs           ── 提示词与解析
```

---

## P0：正确性与屏蔽性

### P0-1 把 `agyModel` 留空时没有回退到 agy 默认模型
- **位置**：`hooks/core/translator.ts:175`、`worker/lib/agy-backend.mjs:58,160`、`worker/lib/daemon-core.mjs:24`
- **问题**：`plugin.json` 写的是“Leave blank to use its default”，但代码在三处把空串替换成了 `'gemini-4-hydrogen-medium'`（`applySessionConfig` 里用的是 `this.requestedModel || 'gemini-4-hydrogen-medium'`），所以用户留空也会被强制切到这个模型。
- **改法**：
  1. `translator.ts parseOptions`：`agyModel: typeof raw.agyModel === 'string' ? raw.agyModel.trim() : 'gemini-4-hydrogen-medium'`（仅在 key 缺失时用默认值，空串保持空串）。
  2. `agy-backend.mjs:160`：改为 `const requestedModel = assertCompliantAgyModel(this.requestedModel)`。值为空时直接跳过整个 `if (requestedModel)` 块。
  3. `daemon-core.mjs:24` 保持 `??`（空串不会被替换），确认无误即可。
- **验收**：新增单测，`new AgyBackend({ agyModel: '' })` 配合 fake client 时不发送 `session/set_model` / `set_config_option(model)`；`getStatus().model` 为 agy 返回的 `currentModelId`。

### P0-2 `outputs` 无上限，且每完成一个块就整文件重写
- **位置**：`hooks/core/store.ts:62-106`（`trim()` 不处理 `outputs`）、`:205-224`（save）、`engine.ts:271,352`、`translator.ts:578`
- **问题**：
  - `trim()` 只裁剪 `inputs` 和 `questions`，`outputs` 在自动模式下会无限增长，内存和磁盘都会受影响（`readSnapshot` 里专门写了 >4MB 分块读取的分支，侧面说明文件确实会变得很大）。
  - 每个块完成后都会 `void saveBilingualStore`，把整个 JSON 重新序列化并写盘，总写入量是 O(n²)。
  - `timeline` 只在 store.ts 内部读写，没有任何消费者，属于死数据，却一直被持久化。
- **改法**：
  1. `trim()` 增加：`while (this.outputs.size > MAX_RECORDS)` 时删除最旧的 key。Map 保持插入顺序，所以要保证 `setOutput` 在**状态变为 done 时**先 `delete` 再 `set`，让最近完成的记录排在后面。
  2. 删除 `timeline` 字段、`pushTimeline`，以及 `serialize/hydrate/pruneToMessages` 中与 timeline 相关的逻辑。`SerializedStore.version` 升到 `2`；`hydrate` 同时接受 1 和 2（v1 的 timeline 直接忽略）。
  3. 删除未使用的 `getOutputByText`。
  4. 新增 `scheduleSave($, store, delayMs = 800)`：用 trailing debounce 合并写入（底层用 `$.clock.sleep` 加一个可被覆盖的代际计数实现，不要用 `setTimeout`，因为 host 沙箱里不一定有）。`engine.ts:271,352,383`、`translator.ts:288,344,446` 改为调用 `scheduleSave`；`turn.complete` 和 `session.end` 仍然直接调用 `saveBilingualStore` 立即落盘。
- **验收**：单测中连续 `setOutput` 500 个 done 记录后 `outputs.size === 400`；mock `$.fs.write`，10 次 `scheduleSave` 在 800ms 内只触发 1 次写入。

### P0-3 非 clear/resume 的 `session.end` 之后守护进程永久不可用
- **位置**：`translator.ts:590-608`、`daemon-client.ts:99,399-408`
- **问题**：`permanent = !['clear','resume'].includes(reason)`，所以 `logout`、`other` 等原因也会让 `daemonShutdown` 把 `daemon.stopped` 置为 `true`。如果宿主进程没有退出，之后又触发了 `session.start`，后续所有请求都会抛出 `DAEMON_STOPPED`，插件失效，只能重启 Claude Code。
- **改法**：在 `session.start` handler 开头（`beginConversation` 之前）加上 `ctx.daemon.stopped = false`。`daemonEnsureStarted` 遇到 `stopped` 时照常抛错，只用于挡住关闭过程中的竞态请求。
- **验收**：单测依次执行 session.end(reason:'logout') → session.start → 调用一次 `translateToStrictEnglish`，守护进程会被重新拉起，不会抛出 `DAEMON_STOPPED`。

### P0-4 定界符/标签可被内容注入，导致截断或串块
- **位置**：`worker/lib/prompts.mjs:96`（`<<<INPUT`）、`:119`（`CLAUDE_OUTPUT`）、`:87,189`（`<translated_prompt>`）、`:118,249,263-342`（`<zh_translation>` 与 `StreamingTagExtractor`）、`:158,163`（`<block id>`）、`:141-147,347`（`<questions_zh>`）
- **问题**：Claude 的输出经常包含 XML、HTML 或本插件自己的源码。只要原文里出现 `</zh_translation>` 或 `</block>`，非贪婪正则就会在第一个闭合标签处截断，batch 也可能把内容串到别的块里；用户输入里如果包含 `INPUT>>>`，同样会破坏定界。
- **改法**：
  1. 新增 `export function makeNonce()`，返回 6 位 `[a-z0-9]`，使用 `crypto.randomBytes`。
  2. 所有 build* 函数增加 `nonce` 参数，标签全部带上 nonce：`<zh_${nonce}>`、`<en_${nonce}>`、`<meta_${nonce}>`、`<b_${nonce} id="0">`、`<<<INPUT_${nonce}` / `INPUT_${nonce}>>>`、`CLAUDE_OUTPUT_${nonce}`、`<q_${nonce}>`。
  3. 所有 parse* 函数和 `StreamingTagExtractor` 的构造参数接收同一个 nonce。正则统一用 `new RegExp(escapeRe(open) + '([\\s\\S]*)' + escapeRe(close))`：单块场景用**贪婪**匹配并取最后一个闭合标签；batch 按 `<b_${nonce} id="(\d+)">` 逐个切分。
  4. 后端（agy 和 gemini）在 `translateInput/translateOutput/translateQuestions/translateBatch` 入口生成 nonce，并沿 build → parse 一路传递。redline 重试的 prompt 沿用同一个 nonce。
  5. 兼容：解析时如果找不到带 nonce 的标签，再回退到旧的无 nonce 标签。
- **验收**：单测中 englishText 包含 `</zh_translation>` 和 `</block>` 字面量时，解析结果完整；batch 含 3 块且第 2 块内嵌 `</b_xxx>`（xxx 与本次 nonce 不同）时不串块。

### P0-5 部分 hook 没有 `.catch`，异常可能暴露插件身份
- **位置**：`translator.ts` 中没有 `.catch` 的 handler：`session.start`(210)、`session.load`(431)、`session.append{door:'response'}`(524)、`turn.step`(534)、`turn.complete`(576)、`session.stop`(583)、`session.end`(590)，以及 4 个 `ui.render`(610-627)
- **问题**：宿主可能把 hook 异常写进 transcript 或系统消息，内容里会带插件名 `cc-gemini-translator`，模型因此可能察觉到插件存在。
- **改法**：每个 handler 都追加 `.catch(($, e, next) => next.called ? undefined : next(e))`（按各事件的返回类型调整；`turn.step` 是生成器，catch 中返回 `next(e)` 的委托，或参照宿主 API 文档的生成器 catch 写法）。`session.end` 的 catch 必须调用 `next(e)`，否则会阻塞退出。
- **验收**：用 fake `$` 让 `$.session.id()` 抛错，`session.start` 仍然调用 `next(e)`，宿主侧不会收到 error。

---

## T：Token 与模型调用效率（收益最大）

### T-1 agy 会话轮换阈值过高，每轮输入 token 线性膨胀（**最大的浪费源**）
- **位置**：`worker/lib/conversation.mjs:87-90`
- **问题**：agy ACP 会话是有状态的，每个翻译 turn 都会把整段 session 历史作为输入。目前到 `sessionChars > 300_000` 或单轮 `inputTokens > 120_000` 才轮换。自动模式下每个输出块各占一个 turn，到会话后期，单块翻译可能消耗 5 万到 12 万输入 token，而重新 seed（primer 加 summary、opening、最近 4 条）只需要约 3 千到 6 千 token。
- **改法**：
  1. 阈值改为可配置：`rotateChars`（默认 `60_000`）、`rotateInputTokens`（默认 `24_000`）。通过 `config` 从 init payload 传入，再由 `ConversationContext` 构造参数接收。
  2. `account()` 的判断改为：`this.rotate ||= this.sessionChars > rotateChars || (usage?.inputTokens ?? 0) > rotateInputTokens`。
  3. 不新增 `plugin.json` 的 userConfig（避免把 UI 搞复杂）；需要时可通过环境变量 `CC_SD_ROTATE_TOKENS` 覆盖，在 daemon 侧读取。
- **验收**：单测中 `account('x'.repeat(61_000), '', null)` 之后 `rotate === true`；`AgyBackend.runTask` 在下一个 turn 之前调用 `closeSession()`，并且新的 prompt 以 `SESSION_PRIMER` 开头。

### T-2 Gemini API 后端重放完整译文作为 history
- **位置**：`worker/lib/gemini-api-backend.mjs:21,254-293`
- **问题**：`HISTORY_TASKS = 6`，每个任务保存 `[首条 user（含 delta + 完整原文）, 末条 model（完整译文）]`。输出块最大 12k 字符，因此每次请求最多要带约 15 万字符的重复内容。另外 ConversationContext 的 ring 已经提供了背景，这部分内容是重复的。窗口滑动还会让前缀变化，Gemini 的隐式缓存基本命中不了。
- **改法**：
  1. 把 `HISTORY_TASKS` 换成字符预算 `HISTORY_CHAR_BUDGET = 12_000`：push 之后从头部 shift，直到总字符数不超过预算。
  2. 存入 history 时截断：user 和 model 文本分别用 `excerpt()`（复用 conversation.mjs 的函数，需要先 export）压缩到 1500 字符以内。
  3. 输出类任务（translateOutput/translateBatch）**不进 history**，只用 `deliveredText` 放入 ring；只有 translateInput 和 translateQuestions 的短任务进入 history。
  4. 改成 append-only 加整体重置：history 超出预算时不再逐条 shift，而是调用 `resetHistory()` 重新 seed，保证前缀稳定，提高隐式缓存命中率。
- **验收**：单测连续 10 次 translateOutput（每次 10k 字符）后，第 10 次请求 `contents` 的 JSON 长度小于 25k。

### T-3 Gemini 2.5 Flash 默认开启 thinking，白白消耗 token 和延迟
- **位置**：`gemini-api-backend.mjs:90-99, 146-150`
- **改法**：两处 `generationConfig` 都加上 `thinkingConfig: { thinkingBudget: this.thinkingBudget }`。`this.thinkingBudget = Number.isFinite(config.geminiThinkingBudget) ? config.geminiThinkingBudget : 0`。model 名匹配 `/^gemini-2\.5-pro/` 时不允许设为 0，此时不传该字段。
- **验收**：fetch mock 断言 body 中 `generationConfig.thinkingConfig.thinkingBudget === 0`。

### T-4 自动模式下每个文本块各占一个模型 turn，改为“首块流式、后续合并”
- **位置**：`translator.ts:541-549`（`finishBlock`）、`engine.ts:232-301`（`translateOutputBlock`）
- **问题**：Claude 在工具调用之间常输出很多碎片块（例如 “Let me check the file.”），每块都是一次完整的 agy turn，带来固定开销和 session 历史增长，还要串行排队。
- **设计**（客户端 OutputCoalescer，放在 engine.ts）：
  1. ctx 新增 `outputQueue: { hash, text, isSummary }[]` 和 `outputPumpRunning: boolean`。
  2. `finishBlock` 不再直接调用 `translateOutputBlock`，改为 `enqueueOutput(ctx, text)`：先 `store.setOutput(pending)`，再 push 进队列，然后调用 `pumpOutputs()`。
  3. `pumpOutputs()` 是单协程循环：
     - 队列只有 1 块：走现有的流式 `daemonTranslateOutputStream`（保留打字机效果）。
     - 队列有 ≥2 块：一次取出全部（总长 ≤12k 字符），走 `daemonTranslateOutputBatch`，按 item 回填。
  4. 小块直接跳过、不调用模型（见 T-5）。
  5. `forceStopOutputs` 清空 `outputQueue`。
  6. 经典模式（`classicSync`）路径保持不变。
- **收益**：一个 Claude 回合中 N 个块的模型调用从 N 次降到 1 到 2 次。
- **验收**：单测在 turn.step 中连续产出 5 个 text index（期间第 1 块的 stream mock 保持挂起），最终 daemon mock 只收到 1 次 `/translate-output` 和 1 次 `/translate-output-batch`（含 4 块）。

### T-5 跳过无需翻译的输出块
- **位置**：新增 `hooks/core/cjk.ts` `export function needsOutputTranslation(text)`，在 `engine.enqueueOutput` 中调用
- **规则**：满足以下任一条件时，直接 `setOutput({ zh: text, status: 'done', backend: 'local', model: 'skip' })`，不调用模型：
  - 去掉围栏代码块和行内代码后，剩余的 `[A-Za-z]` 字符少于 3 个；
  - 文本整体就是单个 ```` ``` ```` 代码块；
  - 文本已经包含 CJK（`containsForbiddenChinese`）。
- 渲染层：`record.model === 'skip'` 时，双语模式不画 quote 块（`ui.ts:123` 增加判断）。

### T-6 纯英文输入走本地短路，不调用模型
- **位置**：`translator.ts:249-252`
- **问题**：默认 `polish` 策略下，每条英文 prompt 都要多一次 agy turn（2 到 5 秒），短指令和命令式输入基本没有改写价值。
- **改法**：`!hasForbidden` 且满足以下任一条件时直接 `next(e)`：
  - `englishPolicy === 'minimal'` 且 `rawText.trim().split(/\s+/).length <= 12`；
  - 文本中 ≥60% 的行位于代码围栏内，或以 `$ `、`> ` 开头；
  - 文本长度 < 8 个字符（例如 `continue`、`yes`、`go on`）。
- 新增 userConfig 可选项 `polishMinWords`（默认 `0` 表示关闭短路；推荐值 `6`），避免悄悄改变现有行为。

### T-7 减少 `$.session.messages` 的读取量（宿主文档注明返回越多越贵）
- **位置**：`engine.ts:144`、`:306`
- **改法**：
  1. `readPromptContext` 的冷启动读取：如果 `store.opening.length >= 2`（从磁盘恢复），用 `{ last: 32 }`；否则用 `{ last: 4096 }`（需要找到会话开头）。
  2. `translateRounds`：`count` 为数字时先读 `{ last: Math.min(4096, count * 40) }`，如果其中的 user 回合数少于 `count` 且返回条数等于上限，再回退到 4096。`'all'` 保持 4096。
- **验收**：fake `$.session.messages` 记录调用参数；已恢复 opening 的 store 首次输入翻译时，参数为 `{last:32}`。

### T-8 渲染热路径：哈希记忆化与 invalidate 节流
- **位置**：`ui.ts:29,71`（每次 render 都对全文执行 `hashText`）、`engine.ts:264`（每个流式 delta 都 `invalidate`）
- **问题**：全屏模式下，每个 delta 都会触发全部可见消息重新渲染，每条消息都要跑一次 JS 实现的 FNV 循环，长会话里能明显感到卡顿。
- **改法**：
  1. `cjk.ts` 新增 `hashTextCached(text)`：`Map<string,string>` LRU，上限 512，命中时 delete 再 set。`ui.ts`、`engine.ts` 和 `store.getInputByText` 改用它。
  2. engine 新增 `invalidateThrottled($, ctx)`：同一时刻最多保留一个 pending，用 `$.clock.sleep(80)` 合并多次请求。流式回调里改用它；完成和出错时仍然立即 `invalidate`。
- **验收**：单测中 100 次 delta 只调用 `$.ui.invalidate` 不超过 5 次（mock clock）。

### T-9 batch 翻译改为流式逐块回填
- **位置**：`agy-backend.mjs:434-441`、`gemini-api-backend.mjs:369-376`、`daemon-core.mjs:248-257`
- **问题**：batch 要等整组（最多 12k 字符）全部生成完才回填，用户可能 30 到 60 秒看不到任何内容。
- **改法**：后端 `translateBatch(req, onItem)` 接收 `onItem`。agy 端用 `runTask(..., onRawChunk)` 累积 raw，每看到一个完整的 `</b_${nonce}>` 就解析出对应块并调用 `onItem(id, zh)`；gemini 端改用 `callStreamGenerate`，做法相同。`daemon-core.translateGroup` 透传 `onItem`，只对缺失的 id 走 `translateOne` 回退。
- **验收**：fake agy 分 3 次 chunk 推送 3 个块，`onItem` 在 prompt 结束之前就被调用了 3 次。

### T-10 冷启动预热（零 token）
- **位置**：`translator.ts session.start`
- **问题**：第一条中文 prompt 要依次经历 daemon spawn、agy spawn、`session/new` 和 set_model，冷启动大约 5 到 15 秒。
- **改法**：在 `session.start` 的 `beginConversation` 之后，如果 `options.englishPolicy !== 'passthrough' || ctx.autoTranslate`，执行 `void daemonPrime(...)`。`prime` 只建立 ACP session，不发送 prompt，所以不消耗 token。新增 userConfig `prewarm`（`on|off`，默认 `on`）。
- **验收**：fake daemon 收到 `/prime`，并且没有任何 `/translate-*` 请求。

---

## P1：逻辑与资源

### P1-1 输入超时或会话变更时没有取消 daemon 侧的工作
- **位置**：`translator.ts:257-261`、`engine.ts:205-219`、`daemon-client.ts:221-252`、`translator-daemon.mjs:73-76`
- **问题**：抛出 `StaleError` 或 95 秒 race 超时后，HTTP 请求仍在继续，daemon 的优先 lane 被占用，后续输入只能排队等待。
- **改法**：
  1. `daemonRequestJson`/`daemonEvents` 的 body 中注入 `requestId: crypto.randomUUID()`，并返回给调用方，也可以通过回调暴露。
  2. daemon 维护 `Map<requestId, AbortController>`，在 `signal` 链路上合并；新增 `/cancel` 支持 `{ requestId }`。
  3. engine 在 `StaleError` 和超时分支中调用 `daemonCancelRequest($, daemon, requestId)`。
- **验收**：fake daemon 在超时后收到 `/cancel {requestId}`。

### P1-2 按 Esc 中断 Claude 时，已完成块的翻译被一并取消且不会重试
- **位置**：`translator.ts:583-588`、`engine.ts:276-280`
- **问题**：`session.stop` 会执行 `daemonCancel('output')`，引擎收到 CANCELLED 后删除记录和 `liveBlockHashes`。这样一来，中断前已经显示出来的英文块永远不会再被翻译。
- **改法**：`session.stop` 不再取消输出，只清理 status。用户确实想停止时，有 `/tr off` 可用。如果确实需要保留这种行为，改为 `daemonCancel('output-queued-older-than-current')`。不推荐这样做，直接删掉这行即可。
- **验收**：session.stop 之后，正在进行的输出翻译 job 正常完成，记录状态为 `done`。

### P1-3 AskUserQuestion 的翻译和输出排在同一个低优先级队列
- **位置**：`daemon-core.mjs:82-98,210-217`
- **问题**：问题对话框是阻塞式交互，但它要排在所有输出块后面，用户可能要等很久才能看到中文选项。
- **改法**：把 `priority` 改为三档数值：`input=0`、`question=1`、`output/prime/batch=2`。
  - `enqueue` 插入时找到第一个 `pending.priority > item.priority` 的位置。
  - parallel lane 的触发条件改为 `item.priority < 2 && lane.active?.priority === 2`。
  - `cancel('output')` 只取消 `priority === 2` 的任务。
  - `dispatch` 中的映射：`translateInput→0`、`translateQuestions→1`，其余为 `2`。
- **验收**：单测队列中已有 3 个输出任务时，`translateQuestions` 排在它们前面执行。

### P1-4 输入解析遇到无标签的纯文本时直接抛错
- **位置**：`prompts.mjs:189-195`
- **问题**：模型偶尔不带标签、直接输出英文，这时回退到 `JSON.parse` 会抛出 SyntaxError，整条 prompt 被拦截。
- **改法**：tags 和 JSON 都解析失败时，把 `stripOuterFence(rawText)` 视为 english，`action` 设为 `'translated'`（如果与原文相同则为 `unchanged`）。后续的 redline 检查照常执行，所以安全性不会降低。
- **验收**：`parseInputRefineResponse('Fix the bug in foo.ts', { originalText: '修复 foo.ts 的 bug' })` 返回 `english: 'Fix the bug in foo.ts'`。

### P1-5 故障转移到 Gemini 之后永远不会切回 agy
- **位置**：`daemon-core.mjs:141-168`
- **改法**：`activateFailover` 记录 `retryAgyAt = Date.now() + 15*60_000`。`executeWithFailover` 中，`name === 'gemini-api' && this.config.backend === 'agy' && Date.now() > retryAgyAt` 时先尝试 agy：成功则恢复 `activeBackendName = 'agy'` 并清空 `failoverInfo`（同时通过 onEvent 发出 `{type:'recovered'}`）；失败（quota）则把 `retryAgyAt` 再顺延 15 分钟。注意只能用于**还没有消耗过 agy 配额**的请求，避免同一个请求付两次费。
- **验收**：mock 时钟推进 16 分钟后，下一个请求被路由到 agy。

### P1-6 parallel lane 创建之后常驻，占用第二个 agy 进程
- **位置**：`daemon-core.mjs:87-90`
- **改法**：lane 增加 `lastUsedAt` 字段。`drain` 结束时，如果 lane 是 parallel 且队列为空，启动一个 `setTimeout(…, 5*60_000).unref()`；到期时如果仍然空闲，就 `await lane.agy.close(); lane.gemini.close(); this.parallel = null`。有新任务入队时清除这个定时器。
- **验收**：fake timers 推进 5 分钟后 `coordinator.parallel === null`，并且 fake agy 收到了 close。

### P1-7（已定稿）守卫规则重写：正文/路径只查中文与全角，代码不查，取消英文词检查
> 用户决策：**正文和路径**只检查 CJK 与全角字符；**代码**（围栏代码块、行内反引号）完全不检查；**不再检查** `chinese` / `translat*` 等英文单词。

**A. 新的统一守卫实现（`hooks/core/cjk.ts` 与 `worker/lib/cjk-guard.mjs` 逐字同步）**
1. 新增 `export function splitCodeSegments(text)`，将文本切分为 `{ isCode: boolean, text: string, start: number, end: number }[]`：
   - 第一步匹配闭合围栏代码块：`/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$/gm`（仅匹配**成对闭合**的围栏；未闭合围栏不视为代码，防止用一个 ```` ``` ```` 绕过整段检查）。
   - 第二步对非围栏片段匹配行内反引号代码：`/(`+)(?!`)([^\n]*?[^`\n])\1(?!`)/g`（反引号个数必须成对，不跨行，单字符如 `` `中` `` 也能命中）。
   - 路径不做剔除（路径仍归为非代码片段，继续检查 CJK 与全角字符）。
2. 新增 `export function maskCodeForGuard(text)`：基于 `splitCodeSegments(text)`，将 `isCode === true` 的片段中除 `\n` 外的每个字符替换为空格 `' '`。
   - **设计优势**：保留原文精确长度与所有字符偏移，因此 `findForbiddenChinese`、`analyzeForbiddenChinese`、`makeSnippet` 里的 `index` / `start` / `end` 无需做坐标换算。
3. `restrictedInput(text)` 改为：
   ```ts
   export function restrictedInput(text: string): boolean {
     return containsForbiddenChinese(maskCodeForGuard(text))
   }
   ```
   彻底删除 `/chinese|translat/i`。
4. `findForbiddenChinese(text, limit = 8, { skipCode = true } = {})` 与 `analyzeForbiddenChinese(text, { charLimit = 16, spanLimit = 8, skipCode = true } = {})`：
   - 当 `skipCode` 为 `true` 时，在 `const target = skipCode ? maskCodeForGuard(text) : text` 上运行 `FORBIDDEN_CHINESE_GLOBAL_RE`；`makeSnippet` 仍从原始 `text` 截取上下文。
5. `replaceSimpleForbiddenSymbols(text, { skipCode = true } = {})`（`worker/lib/cjk-guard.mjs:144`）：
   - `skipCode === true` 时按 `splitCodeSegments(text)` 分段，仅对 `isCode === false` 的片段做全角符号替换，`isCode === true` 的代码片段原样拼接，避免误改代码中的全角字符串/注释。

**B. 调用点逐一调整**
| 位置 | 现状 | 改为 |
|---|---|---|
| `hooks/core/engine.ts:173-183` `assertZeroChineseOrThrow` | `findForbiddenChinese(clean)` + `restrictedInput` 词检查 | 仅保留 `findForbiddenChinese(clean, 8, { skipCode: true })`，删除第 181 行的 wording 检查 |
| `hooks/core/engine.ts:60-64` `displayMessage` | 把 `chinese` / `translat*` 替换成别的词（仅 UI） | 删除这两个 `.replace(...)`，直接返回错误信息（这些英文词不再敏感，替换只会让报错难以理解） |
| `hooks/core/ui.ts:221-223` `renderPreviewPane` | `containsForbiddenChinese(preview.draft)` | 改为 `restrictedInput(preview.draft) ? formatForbiddenSummary(findForbiddenChinese(preview.draft, 8, { skipCode: true })) : ''`，避免代码内含中文时预览弹窗误报红字 |
| `hooks/core/engine.ts:405,494` | `restrictedInput(...)` | 不改，自动继承新语义 |
| `hooks/core/translator.ts` 所有 `restrictedInput(...)`（61, 142, 231, 233, 238, 242, 249, 310, 321, 351, 397, 401, 424, 483, 494, 497, 519, 522） | 继承新语义 | 无需改代码；注意 `:142` 的 `cleanCommandRow` 现在仅丢弃“代码外含 CJK/全角”的文本块 |
| `hooks/core/cjk.ts:137-141` `extractUserRejectionFeedback` | `restrictedInput(...)` | 不改，自动继承新语义 |
| `worker/lib/prompts.mjs:210,218-236` `parseInputRefineResponse` | `containsForbiddenChinese(english)`、`replaceSimpleForbiddenSymbols(english)`、`analyzeForbiddenChinese(english)`、`needsRevision: restrictedInput(english)` | 第 218 行改为 `if (restrictedInput(english))`；其余默认 `skipCode = true` 自动生效 |
| `worker/lib/prompts.mjs:20` system prompt | 禁用 `"Chinese"` / `"translat"` 并举例用 `"Mandarin"` / `"zh-CN"` | 删除整句 `Never use the word "Chinese"...` 及括号示例；将前半句细化为 `plain ASCII text with no CJK characters or fullwidth punctuation outside code blocks and inline code, and no preamble or commentary.` |
| `worker/lib/prompts.mjs:104` redline 修订 prompt | 要求改写 `"Chinese"` / `"translat"` 用词 | 删除这半句；补充 `Text inside fenced code blocks and inline code is exempt; leave it untouched.` |
| `worker/lib/cjk-guard.mjs:332` `formatForbiddenDiagnostics` | 仅做字符诊断（文案本身是给翻译模型看的指令） | 保持字符诊断即可；确保无任何英文词禁用分支 |
| `README.md:8` | 写着检查 `Chinese` / `translat` | 改为：CJK 与全角字符检查覆盖正文和路径；围栏代码块与行内代码不检查；不检查任何英文单词 |

**C. 行为变化（写入 CHANGELOG）**
- 围栏代码块与行内反引号代码里的中文（注释、字符串字面量、全角标点）原样发给 Claude，不再触发改写或报错。
- 仅代码块内含中文的 prompt 不再视为需要翻译，按 `englishPolicy` 直接处理。
- `!raw` 正文或路径含 CJK/全角时仍拦截，代码块内含 CJK 允许通过。
- `translateX`、`translations/`、`Chinese locale` 等英文词不再拦截。

**D. 验收（两端单测 + C-4 一致性校验）**
- `restrictedInput('fix src/translations/en.json') === false`；`restrictedInput('mention Chinese users') === false`。
- `restrictedInput('修复 bug') === true`；`restrictedInput('open docs/说明.md') === true`（路径仍查）；`restrictedInput('Fix login，timeout') === true`。
- ``restrictedInput('use `const s = "你好"`') === false``；``restrictedInput('check `中`') === false``；`restrictedInput('```js\n// 注释\n```\nok') === false`。
- 未闭合围栏：`restrictedInput('```\n中文') === true`。
- `replaceSimpleForbiddenSymbols('Fix，keep `a，b`')` 返回 `'Fix, keep `a，b`'`（代码内全角逗号保持原样）。
- `assertZeroChineseOrThrow('Keep `"标题"` as is')` 不抛错。
- prompts snapshot：`TRANSLATOR_SYSTEM_PROMPT` 不含 `"Chinese"` / `translat` 的禁用说明，也不含 `Mandarin` / `zh-CN`。

---

## C：对 Claude 的屏蔽性

### C-1（已批准）插件改名为中性 id `session-display`
- **背景**：P1-7 定稿后英文词本身不再被拦截，但插件名出现在 `/plugin` 列表、local-command stdout 和宿主报错里，仍会暴露“这是翻译插件”。用户已批准改名。
- **逐文件改动**：
  1. `.claude-plugin/plugin.json:2-3`：`"name": "session-display"`，`"version": "0.3.0"`。
  2. `.claude-plugin/marketplace.json:2,7`：两处 `name` 都改为 `"session-display"`。
  3. `hooks/core/translator.ts:134`（`ownCommand`）保持不变。`:138` 改为 `/^<local-command-stdout>\s*(?:cc-gemini-translator|session-display):\s*([\s\S]*)<\/local-command-stdout>$/i`；`:141` 改为 `/(?:cc-gemini-translator|session-display)/i`。保留旧名用于清理老会话 transcript 中的残留行。
  4. `worker/lib/agy-backend.mjs:136`：`clientInfo` 改为 `{ name: 'session-display', version: '0.3.0' }`（只发给 agy，不经过 Claude；改为插件自身的新真实名字符合 README 不伪装承诺）；`:123` 错误文案改为 `` `session-display does not handle ${method}` ``。
  5. `scripts/claude-translator` 重命名为 `scripts/session-display`（脚本内容不变）；同步更新 `README.md:64`。
  6. `README.md:20,34-58`：所有 `cc-gemini-translator` 插件 id 与 `cc-gemini-translator@cc-gemini-translator` 改为 `session-display` / `session-display@session-display`。GitHub 仓库路径 `AcceleratorPan/cc-claude-translator` 保持现状（是否改仓库名由用户在 GitHub 操作，加注“仓库名不影响插件 id”）。
  7. 全局复核：扫描全仓库（排除 `.claude-plugin/types`），`cc-gemini-translator` 只允许出现在 `translator.ts:138,141` 的兼容正则、迁移脚本和 README 的升级说明中。
- **数据迁移（README 新增“从 0.2.x 升级”一节）**：
  - 插件 id 变更会导致 `CLAUDE_PLUGIN_DATA` 路径变化，旧双语缓存不会自动带过来。
  - 新增脚本 `scripts/migrate-plugin-data.mjs`：定位旧插件数据目录（如 `~/.claude/plugins/data/cc-gemini-translator*`，先打印源/目标路径并支持 `--dry-run`），将 `sessions/*.json` 拷贝到 `session-display` 的数据目录，已存在文件不覆盖。
  - 升级步骤：`claude plugin uninstall cc-gemini-translator@cc-gemini-translator` → `claude plugin install session-display@session-display` → 运行迁移脚本。
- **验收**：除兼容正则、迁移脚本与 README 升级说明外，仓库不再出现 `cc-gemini-translator`；新增单测覆盖 `cleanCommandRow` 对新旧两种前缀的识别。

### C-2 提示词不主动提及语言来源
- **位置**：`worker/lib/prompts.mjs:20`（与 P1-7 B 表中的同一处合并修改）
- **改法**：删除 `"Chinese"`/`"translat"` 禁用句及 `"Mandarin"`/`"zh-CN"` 示例后，补一句：`Do not add remarks about the developer's language or about the text having been converted; when the source itself discusses languages, keep that content as is.`（只禁止翻译器自作主张加元说明，不拦截用户原文。）
- **验收**：见 P1-7 D 的 prompts snapshot。

### C-3 已知泄露边界（建议写进 README，不建议强行拦截）
以下通道里的 CJK 会**原样**到达 Claude。这是有意为之，拦截会破坏编码能力：
- 工具结果：Read 中文文件、Bash 输出、git log 中的中文提交信息（`translator.ts:92-95`）。
- `!` bash 模式的 stdout/stderr（`translator.ts:140` 明确放行）。
- 非 queued_command 的 attachment：IDE 选区、`@file`、CLAUDE.md、其他插件注入的上下文（`translator.ts:70`）。
- 通过 `#` 写入 CLAUDE.md 的记忆（如果宿主版本仍支持）。

**可选增强（P2）**：在 `session.append{door:'attachment'}` 中，如果 `origin` 是用户来源（如 IDE 选区）且含 CJK，只弹一次 toast 提示（每个会话一次），不修改内容。

### C-4 双份 CJK 守卫需要手工保持同步
- **位置**：`hooks/core/cjk.ts` 与 `worker/lib/cjk-guard.mjs`（注释写着 “must stay identical”）
- **改法**：新增测试 `test/guard-parity.test.mjs`：读取两个文件，断言 `FORBIDDEN_CHINESE_RE.source` 一致；再用 P1-7 D 的全部用例分别调用两端的 `maskCodeForGuard` 与 `restrictedInput`，断言输出逐条一致。

---

## P2：健壮性与杂项

| ID | 位置 | 问题 | 改法 |
|---|---|---|---|
| P2-1 | `daemon-client.ts:77-90`、`agy-backend.mjs:77-88` | 进程崩溃后，`~/.claude/.rt/<rand>/` 和 `CLAUDE_PLUGIN_DATA/w/<rand>/` 会残留 | daemon 启动时扫描这两个父目录，删除 mtime 超过 24 小时且不含活动 socket 的子目录（需 try/catch，失败不影响启动） |
| P2-2 | `gemini-api-backend.mjs:46` | `geminiBaseUrl` 可以是 http，API key 会明文发送 | 构造时检查：协议不是 `https:` 且 host 不是 `localhost`/`127.0.0.1` 时，`isConfigured()` 返回 false，并记录 lastError |
| P2-3 | `agy-backend.mjs:151-227` | 每次轮换都要重新走 2 到 3 个配置 RPC | 第一次成功后缓存 `{modelConfigId, effortConfigId, usedCompound}`；轮换时如果 `session/new` 返回的 currentValue 已经符合要求就跳过（已有部分判断，补上 mode 判断：在 configOptions 中找到 `mode=plan` 时跳过） |
| P2-4 | `engine.ts:206`、`translator.ts:258-261`、`daemon-client.ts:262` | 同一个 95 秒超时在三处重复实现 | 只在 `translator.ts` 保留 race；engine 的 deadline 删除，`daemonTranslateInput` 直接使用调用方传入的 `remaining` |
| P2-5 | `ui.ts:77-78` | 每次 render 遇到 error 记录都要 `await $.clock.now()` | 改为 `Date.now()`；只有在 host 沙箱不允许时才保留 clock，并把结果缓存在本帧 |
| P2-6 | `engine.ts:57` | `showLocalText` 按 1000 字符切分，可能把多字节字符或 Markdown 结构切断 | 改为按行累积到不超过 1000 字符再输出 |
| P2-7 | `store.ts:108-127` `pruneToMessages` | 用户行如果附带图片或附件，`msg.text` 与 refinedEnglish 的哈希对不上，输入记录会被误删 | 改为判断 `msg.text.includes(record.refinedEnglish)`，或者使用 `hashText(msg.text)` 与 `record.hash` 任一匹配即可 |

---

## 实施顺序建议（给 Codex）

1. **PR-1（P0）**：P0-1、P0-2、P0-3、P0-5，改动都在 hooks 和 worker 内部，互不冲突。
2. **PR-2（P0-4）**：nonce 标签。涉及 prompts 和两个后端，单独提交。
3. **PR-3（token）**：T-1、T-2、T-3、T-7。worker 侧以配置和阈值为主，风险低、收益最大。
4. **PR-4（token）**：T-4、T-5、T-8、T-9。客户端合并器和流式 batch，依赖 PR-2 的 nonce。
5. **PR-5（P1）**：P1-1 到 P1-6。
6. **PR-6（守卫重写，决策已定稿）**：P1-7、C-2、C-4 放同一个 PR（守卫语义、代码免检与提示词必须同时改，依赖 PR-2 先合并）。
7. **PR-7（插件改名，决策已批准）**：C-1 单独一个 PR，便于独立回滚与发布 `0.3.0`。
8. **PR-8（P2）**：P2-1 到 P2-7。

每个 PR 只新增或修改与本卡相关的测试。已有测试不要求跑通（按用户要求，本轮不运行当前目录下的测试）。
