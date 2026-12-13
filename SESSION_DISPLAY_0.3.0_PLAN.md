# Session Display 0.3.0 架构审查与 Codex 实施方案

基线为 `main@51d0968`。按当前 Hooks、worker、清单、脚本、测试源码和本机生成的 Claude Code 类型声明做静态审查并完成二次复核，剔除了过度设计和宿主契约误判项。没有运行项目测试、启动 Claude 或 agy，也没有发送翻译请求。下文的调用数来自控制流推演，验收场景供实施时使用。没有实测的计费、时延和宿主行为均单独标出。

**建议先修三件事。** 确保用户确认的内容与实际发送的内容一致，阻止残缺协议文本、错配选项和错误的 `deny` 进入 Claude。让预热、配额冷却、批量补缺和关闭操作真正减少无效请求。把翻译上下文和缓存建立在已确认的会话状态上，修掉 `rewind`、退出预算、经典终端迟到打印和加载竞态等真 Bug。

本方案沿用 `hooks/core` → 私有 Unix socket → `TranslatorCoordinator` → agy ACP 或 Gemini REST。沿用当前插件 ID、`/tr` 命令、默认关闭自动展示、英文处理策略、代码豁免、每次最多两次修订以及无提示词预热。旧计划里的改名、增量读取、首块流式与积压合批、并行通道空闲回收、按请求取消输入、原子写缓存均已有实现。

**刻意不做的范围（避免引入高复杂度或负收益）**：
- 不把行内代码和流式输出抽成占位符再还原（破坏标识符语法上下文且易触发小模型占位符抄错），改用轻量原稿代码白名单校验 + 纯代码短路（见 A2）。
- 不为 `AskUserQuestion` 的多条自由文本新建独立批量输入协议（见 A3）。
- 不为偶发的子代理反馈或预览取消引入跨进程 ack / 关闭重建热 agy ACP session 的状态机（见 A4、B5）。
- 不对 `AcpClient` 环境变量做严格白名单（极易误杀企业代理、证书或登录环境变量），改用扩展黑名单（见 A6）。
- 不对超长单块做 Markdown 切分再分片归并（见 B3）；不把 `conversation.mjs` 的 `fed` 拆成两套状态（见 B6）。
- 不做 `prompt.submit` → `session.append` → `RenderInput.requestId` 跨事件 UUID 绑定（宿主未承诺 `requestId === uuid`，改用 `UserMessage` 的 `origin/task/from` 过滤误套用，见 C2）。
- 不把 `rewind` 裁剪改成直接读 `session.load` 的 `e.messages`（宿主类型明确注明保留行只含 `role` 和 `handle`，不含文本，见 C3）。
- 不改动一次性迁移脚本 `migrate-plugin-data.mjs` 和 `socket-server.mjs` 对私有沙箱 `w/` 的非空目录清理（仅收窄 `.rt/` 目录，见 C4）。

**阅读索引**　[可见性](#visibility) · [调用成本](#cost) · [输入与隐私](#input) · [调度和上下文](#performance) · [展示与生命周期](#display) · [实施顺序](#order)。下文的 `.ts` 文件默认位于 `hooks/core/`，库文件 `.mjs` 默认位于 `worker/lib/`。

<a id="visibility"></a>

## 1. Claude 能看到什么

这里把“屏蔽”定义为插件自己的原稿、双语展示、控制命令和诊断信息不额外进入 Claude 的模型消息。它与翻译服务能收到什么、同机工具能读到什么是三件事。

| 通道 | 当前行为与边界 | 关联任务 |
| --- | --- | --- |
| 普通输入、排队输入 | `prompt.submit` 改写后交给 `next`。命令行和空闲 meta 的文本由宿主固定，前者应在 `command.run` 改参数。队列记录本身不等于模型消息，`queued_command` 附件另有入口 | A1、A2、A5 |
| `/tr` 与展示 | 命令只接受 `composer`，返回 `isTextDisplayOnly`，译文走 `ui.render` 或 `ui.log`。未注册模型工具、技能或子代理。隐藏补全只影响终端菜单。宿主仍可在日志、其他已连接界面展示文本 | A5、C1 |
| 对话框和拒绝理由 | 返还宿主 `ref` 会恢复原始模型块。工具执行成功后再返回 `deny`，宿主会明确告诉 Claude `<tool> ran, and a plugin withheld its result`。这里是实际的身份提示通道 | A3、A4 |
| 代码与语言话题 | 闭合围栏和行内代码允许 CJK，包括放在反引号里的路径。英文单词、用户主动讨论翻译或语言的请求不应被清洗 | A2 |
| 其他来源 | 文件、普通工具结果、Shell 输出、IDE 选区、系统提示、记忆、其他插件上下文、已有历史均可能含中文。保留原语义，不对整个请求进行替换 | A4、A5 |
| 翻译服务和磁盘 | 提供方可收到原稿、开场、摘要和近期片段。`::raw`/`!raw`、英文直通只跳过当次润色，后续可能作为历史发给提供方。缓存保存明文原稿和译文。可访问安装文件、数据目录或进程信息的工具仍可能识别插件 | A6、B4、C2 |

本机契约位于 `.claude-plugin/types/claude-code/index.d.ts`，下称“宿主类型”。该目录由宿主生成，未纳入 Git。参见 `CommandRunResult` 2540–2581、`ui.log` 3293–3308、`PromptSubmitInput` 14232–14303、`SessionAppendMessage` 16802–16847、`ToolCallResult` 20835–20947。按该契约，失败处理里的 `next.called ? next(e) : …` 会回放已完成结果，不会再次执行下游，不应据此认定重复调用。

判断屏蔽效果时，分别看提交给 `next` 的文本、`session.append` 最终存下的块、宿主 `session.messages({ as: "api" })` 的消息视图。最后一项含宿主归一化后的消息，不含系统提示和工具清单，不能据此断言插件完全不可发现。实施时用合成内容区分原稿、英文、译文和错误文本，不记录真实会话或完整请求。

<a id="cost"></a>

## 2. 重复读取和 Token 开销

| 层级 | 当前实现 | 结论 |
| --- | --- | --- |
| 宿主读取 | `engine.ts:167–197` 首次最多 4096 行，已知两条开场时取 32 行，有游标后读 `after`。手动翻译另读最近轮次 | 已经增量读取。并发请求仍能共用同一个旧游标各读一次，且 `rewind` 后过期读取可能晚到写回 |
| Hook 到 daemon | 每次通常传最多 2 × 1200 开场、2000 摘要、8 × 1500 近期文本，合计 16400 个 UTF-16 码元，另有任务和 JSON 开销 | 这是本机传输量。不能直接算成模型输入 Token |
| daemon 到 agy | `conversation.mjs:40–99` 和 `agy-backend.mjs:283–301` 在新会话发 primer、seed、任务。摘要再截到 1500，初始正文最多 9900。后续最多发 6 条新片段，跳过已投递项和当前任务 | 正常同一会话没有每轮显式重放全文。第二通道、轮换、后端切回、重建会重新发 seed。服务端保留历史的成本不能由本次字符串长度推断 |
| daemon 到 Gemini | `gemini-api-backend.mjs:270–309` 每次拼 system、固定 seed、至多 12000 字符截断后的旧任务历史及新任务，修订还会携带本轮前文 | 12000 只限制 history，且重放了旧 `<task>` 模板和原中文；输出译文未入 history，但其源文可在连续输出中反复作为 delta 发送 |
| 项目文件 | `agy-backend.mjs:80–135,249–260` 使用独立工作目录，发送文本，无 MCP 服务，拒绝收到的权限请求 | 未发现插件主动让 agy 遍历项目或反复读文件的代码。也没有真实 agy 工具活动记录可证明其内部从不读取 |

### 可由代码推算的额外工作

| 场景 | 当前代价 | 目标 |
| --- | --- | --- |
| 主通道还在预热，首个输入已经到达 | 启动两个 agy 进程和两个 ACP 会话，其中一个只预热 | 同一通道预热一次，首条输入复用该通道只发一次 prompt |
| 一组 N 块全部未能解析 | 一次批量后再串行调用 N 次。20 个短块发出 21 次请求 | 缺一块只补一块，缺多项至多再发一次小批次。整组格式错误不自动逐块重放 |
| 未配置 API key 且连续触发配额错误 | 新请求继续进入 agy，界面重绘 30 秒后还可触发重试 | 冷却期内新增 agy 请求为零 |
| 英文输出含中文代码注释，或经典/手动遇到无需翻译的块 | 含中文代码注释整段不译；经典/手动未调用跳过判断导致白付费；跳过项还触发写盘 | 三条路径统一跳过判断，先屏蔽代码再判 CJK，跳过项不写盘 |
| 对话框结构字段含中文或未编辑计划 | `translateStringsDeep` 递归翻译 `filePath`、未编辑 `plan` 和整套 `questions` | 结构字段零次，已选原标签零次，仅对去重后的自由文本调用 |
| 纯代码输入与普通英文短句 | 纯代码在默认 `polishMinWords=0` 下仍调用一次润色 | 纯代码本地直通；普通英文保留现有默认语义和 `polishMinWords` 开关 |

<a id="input"></a>

## 3. P0　用户意图、消息完整性与隐私

### A1　防止协议残片、截断内容和思考文本被当成可提交结果

**定位**　`worker/lib/prompts.mjs:94–99,211–247`，`gemini-api-backend.mjs:35–41,129–143,190–257`，`hooks/core/engine.ts:345–359`，`hooks/core/daemon-client.ts:245–258,299–325,347–359`。

**触发**　裸露在开头的截断标签已有保护，但 `Draft follows: <en_abc123>Fix it` 这样的引言加残缺/错配标签会绕过 `^<` 行首检查并降级为纯文本；`format === 'json'`（Gemini schema 模式）解析失败时若不以 `{"action":` 等开头，同样会降级成 `{ english: cleaned }`。Gemini 把所有 `parts` 的 `text` 相连，未过滤 `part.thought === true`（`gemini-2.5-pro` 未关闭 thinking 时会把思考过程直接拼进 prompt），也未检查 `finishReason`（`MAX_TOKENS`/`SAFETY`）和 `promptFeedback.blockReason`；SSE 的 `try/catch` 会吞掉坏 JSON 和 `onText` 回调异常。`daemon-client.ts` 在 `res.ok` 但坏 JSON 时返回空对象 `{}`，非法 NDJSON 行被静默跳过。

**改法**

1. **输入解析严格区分结构与纯文本**：在 `parseInputRefineResponse` 中，`format === 'json'` 强制按 JSON 解码（允许剥外层代码块围栏），解析失败或缺少合法 `english` 字符串直接抛协议错误，不再降级为 `{ english: cleaned }`。`format === 'tags'` 保留 agy 无任何协议标签时的纯英文草稿兼容，但只要文本中任意位置出现本协议形式的外层包装标签（如 `<en_...>`、`<translated_prompt>`、`<meta...>`），必须匹配完整的当前 nonce 或无歧义完整旧版包装，残缺或 nonce 错配直接抛错，不走纯文本降级。元数据只取正文之后的同一组标签。
2. **Gemini 候选与 SSE 处理**：`extractGeminiText` 共享给 JSON 与 SSE，只拼接非 thought（`p?.thought !== true`）的文本 part；识别 `payload.error`、`promptFeedback?.blockReason` 和非正常终止 `finishReason`（中间帧可省略，最终帧非 `STOP` 如 `MAX_TOKENS`/`SAFETY`/`RECITATION` 时抛错）。更新现有缺少 `finishReason` 的模拟响应。SSE 只跳过空行和 `:` 注释行，将 `JSON.parse` 与 `onText` 分离，解析失败、回调异常或流未正常结束均向上抛出。
3. **输出翻译保持合理容错**：agy 侧 `stopReason !== 'end_turn'` 已在 `agy-backend.mjs:342` 拦截截断；对正常 `end_turn` 仅偶发漏写闭标签的中文展示译文仍允许返回正文，避免影响可读性。流式单块仅当收到 `done` 且 `res.zh.trim()` 非空时写入完成缓存，不再用 `res.zh || streamed` 将空最终结果升级为完成。协议解析错误不因文案触发 quota 换后端。
4. **修复 `daemon-client.ts` 帧校验**：`daemonRequestJson` 在 `res.ok` 但 `JSON.parse` 失败时抛出协议错误，不再返回 `{}`。`daemonEvents` 只跳过纯空白行，非空坏 NDJSON 行向上抛 `STREAM_INCOMPLETE`。批次收到 `done` 时若仍有未交付 ID，保留已完成项，缺项按 B3 处理而不静默删掉状态。

**验收**　错误 nonce、前言加未闭合标签、半段 JSON、`MAX_TOKENS`、含 `thought: true` 的正常结果、坏 NDJSON 帧各有确定去向。保留现有完整旧标签、分片闭合和正文中字面标签兼容。对应 `test/review-prompts.test.mjs`、`worker/lib/gemini-api-backend.test.mjs`、`test/fixtures/fake-agy.mjs`。

### A2　限制代码豁免来源，纯代码输入本地直通

**定位**　`hooks/core/cjk.ts:18–59,84–93`，`worker/lib/cjk-guard.mjs:144–159,211–258`，`prompts.mjs:249–281`，`translator.ts:268–278`。

**触发**　当前检查依据是提供方生成后的反引号。原文中的普通中文或裸中文路径（如 `docs/说明.md`）如果被模型擅自包成行内代码，就会通过 `skipCode: true` 检查。`cjk-guard.mjs:107` 把全角 `｀` (`U+FF40`) 转成 ASCII `` ` `` 也会凭空造出新的行内代码边界。纯代码输入在默认 `polishMinWords=0` 时仍会发给模型。`makeSnippet` 未限制连续违规片段长度，长段中文违规时会在修订诊断中把整段中文再发一遍。

**改法**（采用轻量校验方案，不将行内代码替换为占位符，避免破坏英文语法和诱发模型抄错占位符）

1. **校验侧限定代码豁免必须来自原稿**：在 `parseInputRefineResponse` 检查译文前，从 `originalText` 通过 `splitCodeSegments` 提取所有原始 `isCode` 片段集合。检查译文中的每个 `isCode` 片段：若该片段包含受限字符（`containsForbiddenChinese`），则该片段（或其代码内容）必须来自原稿已有的代码片段集合；否则视同正文违规，不予豁免，进入现有修订/拦截流程。
2. **修复全角反引号制造新代码边界**：`replaceSimpleForbiddenSymbols` 后同样受上述原稿代码集合约束（或在跳过代码归一化时排除把全角 `｀` 变成新行内代码豁免的情况）。
3. **纯代码输入本地直通**：在 `prompt.submit` 中，若 `splitCodeSegments(rawText)` 去掉 `isCode` 段后只剩空白，直接 `next(e)`，不发起润色请求。保留原有 `!raw`/`::raw`、预览编辑和英文直通的既有规则。
4. **限制修订诊断摘录长度**：在 `cjk-guard.mjs` 的 `makeSnippet` 中，对超过 80 字符的连续违规 `mid` 做首尾截断（保留长度和首尾各一段），避免长段中文在修订提示词中整段重复发送。修订上限保持两次。

**验收**　原文中已有的含中文注释围栏代码和行内代码仍可通过；裸路径 `docs/说明.md` 或普通中文不能靠模型新增反引号或全角 `｀` 绕过检查；纯代码输入零模型调用；超长中文违规片段的诊断摘录有界。对应 `test/guard-parity.test.mjs`、`test/review-prompts.test.mjs`。

### A3　按问题还原用户选择，停止递归改写整份工具结果

**定位**　`translator.ts:65–69,483–538`，`engine.ts:485–509,599–638`，`ui.ts:159–210`，`prompts.mjs:338–349`。字段定义见本机 `.claude-plugin/types/claude-code-tools/index.d.ts:4650–4695,4967–4981`。

**触发**　所有问题共用一个 `Map<译文,原文>`，两道题不同选项译成同一中文时后者覆盖前者，用户备注里恰好同名也被错换成选项。`translateStringsDeep` 递归遍历所有键值，会改坏含中文的 `ExitPlanMode.filePath`、重译未编辑的 `plan` 和 `AskUserQuestion.questions`。若 `res.isError === true` 且可见 `res.text` 为英文而 `res.result` 含中文，当前会掉入成功结果分支把错误改写成成功。问题翻译失败写入 `status: 'error'` 后，`store.questions.has(key)` 永久阻止同键重试。

**改法**

1. **先分流 `deny`、`isError`、成功结果**：错误分支保持错误语义，绝不落入成功改写分支。真正的用户拒绝只翻译反馈文本，不改变拒绝决定；无须改写时原样返回宿主对象。
2. **按 `AskUserQuestion` 真实结构逐题还原**：题目从本次 `e.questions` 恢复，匹配终端和普通两种本地化题面。选项映射限定在所属题内，优先保留原始 `label`；多选按该题已知选项拆分匹配（兼容含逗号的标签），无法唯一匹配时保留为自由回答，不猜选项。
3. **只处理自由文本字段，不动结构字段**：`answers`、`annotations` 只还原题目键；`annotations` 的值和 `response` 里的自由文本不查选项表；`questions`、`afkTimeoutMs`、`followUp` 等结构字段原样保留。对 `ExitPlanMode` 只在 `planWasEdited === true` 时处理含受限字符的 `plan` 及拒绝反馈，永久保留 `filePath`、`requestId`、`isAgent`、`hasTaskTool`、`awaitingLeaderApproval` 原值。
4. **去重后复用现有输入翻译**：在单次对话框内对需要翻译的自由文本去重，直接复用 `translateToStrictEnglish`（共享同一次上下文快照），不新增独立的批量输入协议。无须翻译的已选原标签零模型调用。
5. **校验题数与选项数，解除失败永久锁死**：`localizeQuestions` / `parseQuestionsTranslateResponse` 校验题数与每题选项数；题数不匹配则整份显示原文，单题选项数不匹配则该题显示原文，且不写入完成缓存。`startQuestionTranslation` 仅在 `status === 'pending' || status === 'done'` 或当前同一对话框实例（按 `tool_use_id` 或渲染实例区分）已失败时跳过，新的对话框实例允许重试。

**验收**　`isError` 不会变成成功结果；两题同译名各自正确还原；注释同名按备注处理；含中文的 `filePath` 和未编辑的 `plan` 不变且不发起翻译；纯选项零次调用；失败后新对话框可重试。对应 `hooks/core/translator.test.ts`、`test/review-hooks.test.mjs`、`test/review-prompts.test.mjs`（更新原测试中鼓励改写任意对象键的断言为真实工具结构）。

### A4　对话框失败不冒充拒绝，子代理反馈不污染主会话上下文

**定位**　`translator.ts:73–135,348–366,483–545`，`engine.ts:167–197,218–267`。宿主类型 `16875–16912,20835–20947`。

**触发**　对话框工具执行成功后，若翻译异常或代际变更，当前直接返回 `{ deny: ... }`。按宿主契约 `ToolCallResult` 20840–20842，这会让模型读到 `<tool> ran, and a plugin withheld its result: ...`（直接暴露插件存在），且让已发生的操作看起来被扣留或拒绝。另外，带 `e.agentId` 的子代理压缩指令和工具反馈目前直接复用主会话的 `$.session.messages()` 并写回主会话上下文。

**改法**

1. **成功结果翻译失败不再返回 `deny`**：对 `AskUserQuestion` 和 `ExitPlanMode` 的成功结果，改写成功时继续返回 `{ result, context }`（不带回旧 `ref/text`）；若部分自由文本翻译失败或超时，保留已知结构、已选英文选项和操作事实，仅在失败的自由文本位置写入简明英文占位提示（说明用户备注未能处理，请让用户重述），绝不透传受限原文，也不返回 `deny` 冒充拒绝。仅在无法构造合法结构或代际已失效且无法安全返还时保留明确失败。
2. **协调 `prepareUserRow` 与 `tool.call`**：`prepareUserRow` 对 `AskUserQuestion`/`ExitPlanMode` 已安全处理的回显或包含受限 `filePath` 的宿主格式化文本不再无脑整段送译；对普通工具 `is_error` 行只处理符合拒绝前缀的反馈部分，保留前缀、媒体块和其他工具字节。缺乏可靠来源区分时按普通工具输出处理，并在 README 说明边界。
3. **子代理反馈轻量隔离（不销毁主 ACP session）**：在 `session.compact`、`tool.call` 和 `session.append` 中检测到 `e.agentId` 时，以无主历史模式调用翻译（跳过读取主会话 `$.session.messages()`，传 `context: []` 和 `ephemeral: true` 标记，不写入主会话 `ring`、`opening` 和 Gemini history），避免为了偶发子代理反馈关闭重建主通道已预热的 agy session。
4. **多块复用快照与代际核对**：处理多文本块时复用同一上下文快照，每次异步返回后核对 `generation`，过期任务不再发起后续请求或写回新会话状态。

**验收**　对话框回答成功后翻译服务不可用，既不透传中文也不返回 `deny`；子代理拒绝理由或 compact 指令不读取主会话开场、不污染主 `ring`；普通工具含中文的成功、失败及媒体块保持原值。对应 `hooks/core/translator.test.ts`、`test/review-coordinator.test.mjs`。

### A5　缩小命令清理范围，处理终端原始输入前缀冲突

**定位**　`translator.ts:56–63,138–152,222–265,387–459,544–551`，`cjk.ts:95–99,129–181`，`scripts/mark-legacy-commands-local.mjs:14–26`，`README.md:94–114`。

**触发**　只要一块带有本插件命令名，`ownCommand` 就会删除整行的其他文本；其他命令仅提到 `session-display` 或输出含中文也会被 `cleanCommandRow` 删除。当前未注册 `/translator` 却仍按在线命令拦截。`!raw ` 在交互终端会被 Claude Code 的行首 `!` Shell 模式劫持（宿主类型 15739–15742）。`command.register` 失败静默吞错后 `command.run` 仍接管 `/tr`。旧脚本在 `parentUuid` 和 `uuid` 均缺失时会误匹配 `undefined`。

**改法**

1. **按块精准清理 `cleanCommandRow`**：仅删除确切的 `<command-name>/tr</command-name>` 回显块和带本插件已知前缀的 `<local-command-stdout>` 块。其他命令的正文、诊断、提到插件名的普通输出和 Bash 输出保持原样。命令参数的受限字符拦截保留在 `command.run` 与 `blockedCommand`。
2. **收窄旧 `/translator` 处理与修复旧脚本**：在线路径不再将 `/translator` 视为已注册命令。在 `scripts/mark-legacy-commands-local.mjs` 中只收集非空 `parentUuid` 并要求 `row.uuid` 存在才匹配，避免 `undefined === undefined`。
3. **新增 `::raw ` 前缀并保留 `!raw ` 兼容**：在 `parseRawPrefix` 中同时支持 `::raw `（交互终端推荐入口）和 `!raw `（非交互/既有入口兼容），只在原来允许直通的输入路径剥一次前缀，继续执行正文与路径的受限字符检查。同步更新 README。
4. **绑定命令注册归属**：仅当 `commandRegistered === true` 时，`command.run`、`blockedCommand` 和回显过滤才将 `/tr` 视为本插件命令；注册冲突时给出本地提示，不劫持已有同名命令。

**验收**　混合行只移除本插件块；另一命令输出中文日志和 `session-display` 文件名不被吞掉；`::raw ` 与 `!raw ` 均跳过润色且仍拦截受限正文；`/tr` 注册失败时不被本插件接管；旧脚本不误标缺失 UUID 的行。对应 `hooks/core/cjk.test.ts`、`hooks/core/translator.test.ts`、`test/review-hooks.test.mjs`。

### A6　收窄错误透出与 agy 工具止损，明确真实权限边界

**定位**　`worker/lib/acp-client.mjs:76–85`，`agy-backend.mjs:111–148`，`errors.mjs:5–58`，`gemini-api-backend.mjs:129–137,180–188`，`daemon-client.ts:190–196`，`.claude-plugin/plugin.json:82–87`，`README.md:25–32`。

**触发**　错误消息直接拼接长达 400–500 字符的原始 stderr 尾部或 HTTP 错误体，随后进入 toast、UI 错误态和 failover 事件。`agy` 若在用户全局配置下自动放行某些工具，可能不触发 `session/request_permission` 而只发 `tool_call` 通知，当前代码未监听。`AcpClient` 复制全量 `process.env` 后仅删 4 项。README 中对“零工具执行”“所有计划可用”等表述过于绝对。

**改法**

1. **精简跨进程错误内容**：内部保留结构化错误分类（`kind`、`errorCode`、`httpStatus`），对外错误消息只返回简短可读原因（例如提取 API `error.message` 短句或标准分类提示），不再把原始 stderr 尾部、大段 HTTP 响应体或路径/草稿拼进 `lastError`、`failover.reason` 和 toast。
2. **监听 `tool_call` 通知及时止损**：保留独立工作目录、关闭客户端 fs/terminal 能力和拒绝所有 `session/request_permission` / `elicitation/create`。在 `agy-backend.mjs` 的 `onNotification` 中额外监听 `update?.sessionUpdate === 'tool_call'`（及 `tool_call_update`），翻译进行中一旦出现工具调用通知，立即取消当前 turn、丢弃结果、抛错并重置该 ACP session（止损，不承诺撤销已发生操作）。
3. **环境变量采用扩展黑名单而非严格白名单**：保留 `agy` 登录、企业代理、证书和系统目录所需环境，不强行改为易误杀用户环境的严格白名单；在 `AcpClient` 现有 4 项黑名单基础上，补充剔除常见无关第三方凭据（如 `OPENAI_API_KEY`、`AWS_SECRET_ACCESS_KEY`、`AWS_SESSION_TOKEN`、`GITHUB_TOKEN`、`GH_TOKEN` 等）。
4. **实事求是更新配置与文档**：把 `plugin.json` 中 `geminiBaseUrl` 的描述补充为明确提示该地址接收翻译请求与 API key（包括自动故障转移）；将 README 中过于绝对的“禁止工具执行”“所有账户可用”等措辞改为陈述实际实现的限制，并引导敏感项通过 `/plugin configure` 或环境变量配置。

**验收**　含占位密钥的原始 stderr/HTTP body 不出现在 UI、socket 响应或状态中；模拟 agy 发出 `tool_call` 通知时任务中止、不产出译文且重置 session；常见第三方凭据变量不传入 agy 子进程。对应 `worker/lib/agy-backend.test.mjs`、`test/fixtures/fake-agy.mjs`、`test/daemon.test.mjs`。

<a id="performance"></a>

## 4. P1　减少模型调用、重复读取和等待

### B1　把优先级、并行条件和取消范围分开

**定位**　`translator.ts:235–240,285–291,392–414`，`engine.ts:98–110,391–401,485–509`，`daemon-client.ts:287–299,361–404`，`translator-daemon.mjs:75–78,113–145`，`daemon-core.mjs:97–169,261–291,341–351`。

**触发**　`prime` 和输出同为优先级 2，启动预热尚未完成时，首条输入会触发 `lane.active.priority === 2` 分流，直接拉起第二个 agy 进程和第二个 ACP session，把预热完全废掉。问题翻译优先级 1，被 `cancel('output')` 放过，`/tr off` 后仍在跑。手动翻译读历史期间尚未写入 `inFlightOutputs`，此时 `/tr off` 误报“已经关闭”。异步全局取消可能误杀重开后的新输出。输入端未合入宿主 `next.signal`。第二通道空闲回收未清 `conversation.parallel`。

**目标调度**

| 操作 | 队列顺序 | 何时并行 | 关闭自动展示时 |
| --- | --- | --- | --- |
| 输入、用户回答、拒绝理由 | 0 | 主通道活动项为 `translateOutput`/`translateBatch` 时用第二通道 | 保留 |
| 问题展示 | 1 | 主通道活动项为 `translateOutput`/`translateBatch` 时用第二通道 | 取消 |
| 单块、批量、补缺 | 2 | 仅主通道 | 取消 |
| 预热 | 复用同一会话建连 | 不触发第二通道 | 移除尚未开始且仅为展示排队的预热，保留输入正在复用的建连 |

**改法**

1. **队列项与 `lane.active` 记录 `method`**：保持优先级排序，但仅当主通道活动项为 `translateOutput` 或 `translateBatch` 时才创建/分流到 `parallel`；主通道正在 `prime` 时让输入排队复用该通道，已有输入排队时跳过多余 `prime`。第二通道空闲回收时同步清空 `conversation.parallel`。
2. **补全 `/tr off` 取消范围与早期状态登记**：`cancel('output')` 同时取消 `translateQuestions` 和仅展示用途的排队 `prime`。手动 `translateRounds` 在读历史前即登记活动状态/检查 `outputEpoch`，关闭时立即失效。
3. **利用 `$.http.stream` 的 `signal` 精准断流**：按宿主类型 5084 给单块和批量展示流传入与当前 `outputEpoch` 绑定的 `AbortController.signal`（断开连接会自动触发 daemon `socket-server.mjs:93` 中止对应请求），非流式问题和经典输出按 `requestId` 精确取消；如仍使用范围取消，仅作用于同 `conversationId`/`generation`/旧 `outputEpoch`。
4. **输入端合入 `next.signal`**：在 `prompt.submit` 中将宿主 `next.signal` 合入 `inputAbort` 和 95 秒超时信号；在 `submitChain` 排队等待期间若 `next.signal` 已中止，出队时直接退出不再发请求。

**验收**　暂停预热后到达首条输入，只产生一个 `session/new` 和一次 `session/prompt`。长输出与输入重叠仍有独立第二通道且输出不重放。`/tr off` 立刻停掉在途问题翻译和读取中的手动翻译；快速关闭再重开不误杀新输出；宿主中止输入请求时及时取消。对应 `test/review-coordinator.test.mjs`、`worker/lib/daemon-core.test.mjs`、`test/review-hooks.test.mjs`、`test/daemon.test.mjs`。

### B2　无备用密钥也执行冷却，恢复只由真实请求触发

**定位**　`daemon-core.mjs:174–259,293–339`，`errors.mjs:1–35`，`agy-backend.mjs:227–240`，`ui.ts:75–84`。

**触发**　`retryAgyAt` 仅在 Gemini 已配置时写入，无 API key 时遇到配额耗尽后每次新请求和界面 30 秒重绘都继续打 agy。冷却期满后 `prime`（不消耗模型配额）就能触发 `recovered` 误切回 agy。`applySessionConfig` 设 `plan` mode 时无条件吞掉 429/auth 异常并多发一次 RPC。批量补缺遇全局配额或认证错误不中止循环。

**改法**

1. **将 agy 冷却截止时间与是否配置备选分离**：首次明确的 429 / `RESOURCE_EXHAUSTED` 即在协调器写入 `retryAgyAt = now + 15min`（主、并行通道共享）。只有确实切到 Gemini 才将 `activeBackendName` 设为 `'gemini-api'` 并发送 failover 事件。
2. **冷却期内短路与展示端禁盲目重试**：冷却期间，有备选直接走 Gemini；无备选直接本地返回 `QUOTA_EXHAUSTED_NO_FALLBACK`（带剩余冷却时间），零新增 agy 请求。展示端（`ui.ts`）不对配额、认证或配置错误做 30 秒自动重试。
3. **只允许真实翻译请求探测恢复**：冷却期满后，仅首个新的真实翻译请求（不含 `prime` 和修订）占用探测机会；成功才恢复并清除冷却，再遇配额则延长冷却，遇取消或普通错误释放探测占用且不误报恢复。
4. **结构化错误码优先 & 停止吞错**：`errors.mjs` 优先依据 HTTP/RPC 状态码分类，不对普通/协议错误文本做宽泛正则匹配。`applySessionConfig` 设置 `plan` mode 时遇到 `classified.halt` 或取消立即上抛，仅在不支持配置项时回退 `session/set_mode`。保留初次 turn 已成功后修订遇配额不整单换后端重跑的保护。

**验收**　无密钥时冷却期内连续请求只触发第一次 agy 调用；有密钥时 `prime` 不宣告恢复，双通道同时到期只探测一次；mode 设置报 429 时不发第二次 mode RPC。对应 `test/review-coordinator.test.mjs`、`test/daemon.test.mjs`、`test/review-agy.test.mjs`。

### B3　控制批量失败放大，将分组前移到 Hook 侧

**定位**　`engine.ts:289–311,391–483`，`daemon-client.ts:287–359`，`daemon-core.mjs:293–338`，`prompts.mjs:171–203`，`store.ts:61–89`。

**触发**　手动 `/tr all` 把所有块一次性序列化进同一个请求，受宿主 4 MiB 请求体限制（宿主类型 5060–5066、8016–8022）且所有分组共用 180 秒超时；同时将全部 pending 写入上限 400 条的 `store.outputs` 驱逐已完成缓存。worker 侧一旦某组格式全错（0 合法结果），会串行补发 N 次单块请求（20 块 → 21 次请求）。

**改法**

1. **Hook 侧统一分组，每组独立请求与超时**：在 Hook 发起批量请求前，复用同一分组函数处理自动积压和手动 `/tr`，按 12,000 字符预算（计入标签/ID 开销）且每组设置块数上限（如 15–20 块）切分；超过 12,000 字符的单个大块直接单独走一次单块请求（不做复杂 Markdown 分片归并）。顺序发送各组，组间天然允许输入和问题插队。
2. **分离 pending 与已完成缓存**：配合 C2 将 pending/streaming 态移出 400 条上限的完成缓存，`inFlightOutputs` 跟踪整个请求在途 ID，不让大批量待译挤掉已完成译文。分组后从上下文排除当前组及后续组的源块。
3. **收敛缺项补缺策略，杜绝 1+N 放大**：整组返回格式明确错误、零合法结果，或遇到配额/认证/取消/过期时，立即停止该组自动补缺（全局错误时同时停止后续组，但保留已交付成果）。单组仅缺 1 项时允许单补 1 次；缺多项时仅将缺项合并为**最多一次**小批次重发（不递归），仍缺的留待手动重试。已交付项在断流、切换后端或补缺时不重发。
4. **节流刷新与顺手优化解析**：逐项交付走已有 80ms `invalidateThrottled`，组结束或出错时立即刷新并安排一次保存；不在每收到一项时全会话重绘。

**验收**　20 个短块全部格式错误只发 1 次请求；缺 3 项仅增发 1 次含 3 项的小批次；全局配额错误立即中止后续组且不丢已完成项；大量 pending 不驱逐已完成缓存。对应 `test/review-prompts.test.mjs`、`test/review-hooks.test.mjs`、`test/review-coordinator.test.mjs`。

### B4　统一历史读取竞态与上下文身份

**定位**　`engine.ts:140–197,314–320,391–427`，`translator.ts:365–375,461–478`，`store.ts:43–46`，`conversation.mjs:34–88,101–105`。

**触发**　`readPromptContext` 在 `conversationRequest` 核对 `generation` **之前**就写了 `rememberOpening`、`store.cursor` 和 `store.recent`；`rewind` 复用原 `store` 并把 `cursor` 置 `undefined`，迟到的旧读取会满足 `store.cursor === cursor`（`undefined === undefined`）把旧历史写回。并发请求在首次读取完成前各自调一次 `$.session.messages()`。`conversation.mjs` 的 `id` 不区分角色，user 和 assistant 同句会互相覆盖。`SessionMessage.text` 拼接整行文本，多块助手回复可能无法被单块 hash 排除。

**改法**

1. **先校验 `generation` 再写 `store`**：把 `generation` 传入 `readPromptContext`，任何写入 `opening`/`recent`/`cursor` 和 `scheduleSave` 前必须确认 `generation === ctx.generation`，彻底修复 `rewind` 或切会话时迟到读取写回的问题。
2. **共享同游标在途读取**：对同一个 `(store, generation, cursor)` 缓存一个在途读取 Promise，并发调用共享同一份未过滤行，完成后即释放，各任务仍独立过滤自身当前文本和在途/将来块。
3. **上下文 `id` 区分角色**：统一使用带角色前缀的指纹（`u:` / `a:` / `s:`），避免不同角色同文互相覆盖或误去重。
4. **避免截断窗口误认开场与轻量化排重**：仅在窗口未达上限（或确认从会话起点开始）时补充 `opening`，不把被截断窗口的第一条用户行误当开场。可在内存中维护有界映射（如最近 100 条），在 `session.append` 记录助手行 `uuid -> blockHashes`（用于从背景排除正在翻译的整行）及非人类用户行 `uuid`（跳过通知/插件行）。

**验收**　同游标并发请求只调用一次 `$.session.messages`；`rewind` 后迟到的旧读取不会写回 `store`；user 与 assistant 同短句不互相抹掉；被截断窗口不污染 `opening`。对应 `test/review-hooks.test.mjs`、`test/review-context.test.mjs`、`hooks/core/translator.test.ts`。

### B5　确保提交前不落盘、下游异常不误降级、草稿不污染后续记忆

**定位**　`agy-backend.mjs:402`，`gemini-api-backend.mjs:270–310`，`engine.ts:511–597`，`translator.ts:279–334`，`ui.ts:213–289`，`prompts.mjs:252–256`。

**触发**　`translator.ts:320` 把 `return next({ ...e, text: finalText })` 写在翻译降级的 `try/catch` 内，下游抛错会被误判为“英文润色失败”并重发原文，且在 `next` 确认前就写入了 `store.setInput`。提供方在预览确认前就调用 `deliveredText('user', parsed.english)` 写入 `ring` 和 Gemini `history`。预览重译会覆盖用户正在编辑的 `draft`，且存在未使用的 `resolve`/`onRetranslate` 死字段。`action === 'unchanged'` 仍会通过 `normalizeEnglishAsciiTypography` 改写原串排版符号。取消提示无条件宣称“已恢复原稿”。

**改法**（不引入跨进程草稿 ack 与销毁热 agy ACP session 的复杂状态机）

1. **分离翻译与下游提交**：将 `const res = await next({ ...e, text: finalText })` 移出翻译降级的 `try/catch` 块。仅当 `res` 非 `drop` 且 `gen === ctx.generation` 时才提交 `PromptRecord` 并 `scheduleSave`（以实际发送的 `finalText` 为准）。
2. **未确认草稿不写入持久上下文记忆**：移除 `translateInput` 结束时直接调用 `conversation.deliveredText('user', parsed.english)` 写入 `ring` 的逻辑，让已确认的用户消息由下一次宿主 `$.session.messages()` 读回；Gemini 侧结合 B6 改无状态组装，天然不再缓存取消或被改写的草稿。
3. **修复 `unchanged` 与预览判定**：`action === 'unchanged'` 且原串不含受限字符时保留用户原串（不改写引号、破折号、空白）。预览模式基于“是否含受限字符或译文与原串确实不同”决定是否弹窗；编辑确认后只检查最终稿，不再对编辑框内容做隐式改写。
4. **修复重译竞态与清理死代码**：`retranslatePreview` 复用首次上下文快照，记录发起重译时的 `draft`；若重译返回前用户已手动修改 `draft`，不覆盖用户输入。刷新后同步 `action`/`notes`/`backend`/`model`，删除无调用点的 `resolve` 和 `onRetranslate` 字段。
5. **修正取消提示文案**：将取消时的 drop 提示改为客观表述（如 `'Sending canceled.'`），或仅在本地 composer 为空时尝试 `$.prompt.fill` 并按 `isFilled` 提示，绝不覆盖用户新草稿。

**验收**　下游 `next` 抛错不会触发“润色失败”并二次调用 `next`；预览取消或下游 drop 后，本地 `store.inputs`、`ring` 与 Gemini 后续请求均不含该草稿；重译期间手改内容不被覆盖；`unchanged` 英文原串符号保持不变。对应 `test/review-hooks.test.mjs`、`test/review-context.test.mjs`、`hooks/core/translator.test.ts`。

### B6　分开设计 agy 的增量上下文和 Gemini 的单次上下文

**定位**　`conversation.mjs:14–107`，`agy-backend.mjs:32–44,283–347,475–490`，`gemini-api-backend.mjs:22–33,71–76,270–309`，`daemon-core.mjs:21–27,353–369`，`types.ts:67–99`。

**触发**　agy 是有状态长会话（需要 `fed` 增量发送），Gemini REST 是无状态请求。共用 `fed` 后，Gemini 把带指令、nonce、delta 和原始中文的整条请求截成 1500 字符塞入 `this.history`，既截断丢弃关键上下文又把被截条目记为 `fed`；而输出翻译不进 `history` 也不更新 `fed`，导致连续输出反复重发同一批 delta。多次修订后单次调用返回的 `usage` 只保留最后一次而非总和。

**改法**

1. **Gemini 改为无状态按预算直接组装确认上下文**：移除 `gemini-api-backend.mjs` 里的 `this.seed`、`this.history`、`this.historyChars` 及对 `fed` 的依赖。每次请求固定发送 `systemInstruction: SESSION_PRIMER` + 直接从已确认的 `opening`、`summary`、`recent`（排除当前任务自身）按 12,000 字符总预算拼装的单块 `<context>`（无历史时省略） + 当前任务。修订仍在同次调用的 `contents` 中携带原任务、上次草稿和诊断。不再重放旧 `<task>` 模板、旧 nonce 和旧中文。
2. **agy 独占 `fed/seeded/sessionChars` 与任务前预判轮换**：保持 agy 每个通道独立的增量去重和现有 `60,000` 字符 / `24,000` 输入 Token 轮换阈值（不拆复杂的双集合 `fed`）。若已有会话历史且本轮 `taskPrompt` 加上 `sessionChars` 确定超过 `rotateChars`，先在任务边界轮换一次（单次超长任务不反复轮换，初稿与修订间不轮换）。
3. **准确累加修订与通道用量**：输入翻译含修订时，单次返回的 `usage` 累加初次及所有修订调用。`agy` 分开保留原始 `inputTokens`、`cachedReadTokens`、`cachedWriteTokens`、`outputTokens`（不臆测重复计费口径，参见 [ACP usage 讨论](https://github.com/agentclientprotocol/agent-client-protocol/issues/1860)）；Gemini 的 `promptTokenCount` 已含缓存、`thoughtsTokenCount` 可单列（参见 [Google UsageMetadata](https://ai.google.dev/api/generate-content#v1beta.GenerateContentResponse.UsageMetadata)）。同步 `getStatus` 主/并行/已回收通道合计。

**验收**　同一 agy 会话第二次相同背景不重发 primer 或重复片段；Gemini 连续请求不再携带上一轮 `<task>` 包装和原中文，但“选第一项”仍能从确认背景看到上一轮选项；含 2 次修订的操作返回 3 次调用的总用量。更新 `worker/lib/gemini-api-backend.test.mjs` 和 `test/review-context.test.mjs` 中固定 history 条数的旧断言，保留 `test/daemon.test.mjs` 的跨后端语义。

<a id="display"></a>

## 5. 展示与生命周期

### C1　P1　统一自动、经典终端和手动翻译

**定位**　`cjk.ts:48–59`，`translator.ts:415–420,553–605`，`engine.ts:277–287,322–389,391–434`，`ui.ts:50–97`。宿主类型 2474–2482、15212–15250、17682–17725。

**触发与改法**

| 现象 | 机制 | 修改 |
| --- | --- | --- |
| 英文说明加一行中文代码注释，整段不翻译 | `needsOutputTranslation` 在原串发现任意 CJK 就退出 | 改为 `!restrictedInput(text)`（先屏蔽代码再判 CJK）。保留现有中英混合正文跳过规则，纯代码和短应答不调用模型 |
| 同一段在全屏跳过，在经典或手动模式却付费 | 只有 `enqueueOutput` 调用跳过判断，且跳过项还标 dirty 写盘 | 三条路径在创建任务前共用 `needsOutputTranslation`。跳过项不写入完成缓存、不标 `dirty`、不触发写盘 |
| 经典终端 20 秒后完成的译文永不打印 | `translateOutputBlock` 是 `async` 函数，返回包装 Promise，与 Map 中内部 `job` 用 `===` 比较永远为 `false` | 去掉 `async` 关键字直接返回内部 `job`（或从 Map 取实际 `job`）。仅启动者注册一次迟到打印，完成后核对会话和 epoch |
| 初次执行手动命令时误选全屏路径 | 当前依赖最后一次 render 写入的全局 `knownFullscreen` | 手动命令直接传 `e.presentation.isFullscreen`。其他界面的 render 不覆盖本地终端状态；经典终端复用已在途的同 hash job |
| 手动翻译按整行缓存，全屏自动展示按单块查找导致不显示 | `SessionMessage.text` 是多块拼接，`AssistantMessage` 逐块渲染 | 手动翻译优先通过 `$.session.messages({ as: 'api' })` 提取独立的 assistant 文本块（忽略 thinking/工具/媒体），逐块缓存与展示 |
| 已缓存的手动译文在经典终端不显示（交互微调） | 全部命中时提前返回，混合命中只拼新增 `translated` | 按 README“显示所选轮次”语义，经典终端按所选顺序合并已缓存、在途与新增结果，全命中时零模型调用且可重看（同步更新原测试断言） |
| `/tr all` 超过 4096 行或截断区间漏首轮 | `last: 4096` 有上限 | 普通 `N` 沿用小窗口；取满仍缺轮次或 `all` 触及 4096 时，回退 `messages({ id: 当前会话ID })` 取自上次压缩以来全量行（返回 deny 时明确提示可用范围） |
| 自动模式下失败项不重绘不重试，且批量失败 `attempts` 写死 1 | 重试仅在 render 触发；`engine.ts:461` 硬编码 `attempts: 1` | 修复 `attempts` 累加（上限 3 次）；对可重试暂时错误用单个可取消的 `$.clock.after` 在最早 `retryAt` 触发调度，配额/认证/格式异常不自动重试 |

**验收**　含中文代码注释的英文回复正常翻译；经典终端超 20s 迟到译文准确打印一次；多块回复手动 `/tr 1` 在全屏逐块命中；4096 行以外轮次可读时能选中；失败项不超过 3 次重试。对应 `hooks/core/translator.test.ts`、`test/review-hooks.test.mjs`。

### C2　P1　防止非用户消息误套原稿，分离临时态与完成缓存

**定位**　`store.ts:37–146,199–225`，`ui.ts:20–48,71–72`，`cjk.ts:105–127`。宿主类型 15160–15210。

**触发**　`renderUserMessage` 未检查 `e.props.origin`/`task`/`from`，通知行、子代理、teammate 或其他插件发出的同文消息会误套用户之前的中文原稿。`pending`/`streaming` 态直接塞入上限 400 条的 `store.outputs` 会驱逐已完成译文。跳过项设置 `dirty` 触发无效写盘。`hashTextCached` 在模块级 Map 永久缓存最多 512 个完整大字符串且不随会话清理。`scheduleSave` 每次挂起新的 800ms `sleep`。

**改法**（不做复杂的 `prompt.submit` → `session.append` → `requestId` 跨事件 UUID 绑定）

1. **用宿主 `UserMessage` 属性过滤误套用**：在 `renderUserMessage` 中先检查 `if (e.props.task || e.props.from || !userSource(e.props.origin)) return next(e)`，直接阻止通知、其他插件和子代理消息误套用原稿。
2. **分离活动态与完成缓存**：将 `pending`/`streaming`/`error` 等活动状态与上限 400 条的持久化完成缓存分离（或在 `trim()` 中仅裁剪已完成记录且不让 pending 挤掉 done）。只在可持久化记录实际变更时将 `dirty = true` 并安排保存。
3. **输出复用校验 `isSummary`**：`renderAssistantMessage` 查找缓存时确认 `!!record.isSummary === !!e.props.isSummary`，避免摘要与正文同文串用。
4. **收紧 `scheduleSave` 与 `hashTextCached`**：将 `scheduleSave` 改为单个可取消的 `$.clock.after`（或 `AbortController` 取消旧 `sleep`），保留 800ms 防抖和原子替换。`hashTextCached` 跳过超长字符串（如 `> 4096` 字符直接计算不入 Map），并在切换会话时清空缓存。

**验收**　通知行、插件行和子代理消息同文时不再显示用户原稿；大量 pending 和跳过项不驱逐已完成译文、不触发写盘；切换会话后旧大字符串从哈希缓存释放。对应 `test/review-store.test.mjs`、`test/review-hooks.test.mjs`、`hooks/core/translator.test.ts`。

### C3　P1　修正关闭预算与会话切换时的持久化竞态

**定位**　`translator.ts:222–243,461–481,620–639`，`engine.ts:112–138`，`daemon-client.ts:399–420`，`store.ts:126–146,180–225`。宿主类型 9854–9871、17310–17342、17550–17580。

**触发**　`typeof next.budget === 'number'` 与宿主声明不符，`next.budget` 实际是 `{ ms, remainingMs }` 对象，导致代码永远退回 1000ms，忽略退出链的真实剩余预算。同一 `sessionId` 快速切走又切回（A → B → A）时，旧 store 的异步写盘和新 store 的读盘没有串行化；且 `loadBilingualStore` 异步等待期间写入的新记录会被 `hydrate()` 的 `clear()` 清空。`session.load` 切到另一会话时未顺手关闭旧会话在 daemon 的资源。

**改法**

1. **正确读取 `next.budget.remainingMs` 并行收尾**：从 `next.budget?.remainingMs` 读取剩余毫秒数（仅在非有限值如未计时测试宿主时用默认 1000ms）。先停派单并中止 controller；缓存保存和 `daemonShutdown`/`daemonCloseConversation` 同时启动，在扣除给 `next(e)` 预留余量后的剩余预算内等待（剩余 `<= 0` 时不等待直接放行 `next(e)`，不把 0 当无超时）。
2. **按 `sessionId` 串行化保存与加载，`hydrate` 合并而非清空新记录**：在模块级维护按 `sessionId` 索引的 I/O 链，同一会话快速恢复时先接续未完成的写盘再读盘，防止旧快照最后覆盖新快照。`loadBilingualStore` 完成时，若 `store` 在等待期间已写入新记录，保留新记录优先，不再用 `clear()` 抹掉。
3. **补全会话切换清理，保留 `rewind` 的历史读取**：`clear/resume` 只关旧代际，退出/卸载/登出才 `shutdown`；`session.load` 切换到不同会话时同样关闭旧会话的 daemon 资源并清理定时器、队列与在途读取。**注意**：按宿主类型 17553–17554，`session.load` 的 `e.messages` 中保留行只带 `role` 和 `handle`（不含文本），因此 `rewind` 裁剪**必须继续保留** `await $.session.messages()` 读取当前文本，不可改用 `e.messages` 替代。

**验收**　模拟退出预算只剩 200ms 时保存与关闭并行发出且及时调用 `next(e)`；快速 A → B → A 且加载期间立即有新输入时，新输入不被旧快照清空或覆盖；`rewind` 后被撤销内容正确裁剪。对应 `test/review-store.test.mjs`、`test/review-hooks.test.mjs`、`test/daemon.test.mjs`。

### C4　P2　修正初始化与清理边界

| 位置 | 问题与修改 | 验收场景 |
| --- | --- | --- |
| `daemon-core.mjs:17–19,29–48`，`agy-backend.mjs:57–64` | 指定 `backend: 'gemini-api'` 时仍立即 `new AgyBackend(config)`，遗留的不合规 `agyModel` 会在启动时直接抛错。改为仅在选用 `agy` 时构造与校验 `AgyBackend`，并让 `cancel`/`close`/`getStatus` 安全处理未启用实例 | 直接 Gemini API 模式不受遗留无效 `agyModel` 影响；切回 `agy` 时合规校验仍生效 |
| `agy-backend.mjs:249–281` | `session/new` 成功后 `applySessionConfig` 遇 `halt` 时，`this.sessionId` 尚未赋值，错误分支直接抛出导致新 session 泄漏。先保存临时 `sessionId`，配置失败时按 `canCloseSession` 关闭该 session（不支持则关闭 client） | 模拟配置阶段报 429/auth，新 session 被关闭一次且无后续 prompt |
| `worker/lib/socket-server.mjs:18–44`（可选微调） | 运行目录 `.rt/<hex>` 仅存放已知 socket `s`，可改为只删 `s` 并 `rmdir`（不递归删未知普通文件）；私有沙箱 `w/<hex>` 维持现有过期+失效配对检查后递归清理，以免 `agy` 遗留临时文件导致目录永不清理 | `.rt/` 下含未知文件的过期目录不被递归误删；`w/` 与活跃窗口配对保护保持通过 |

注：`scripts/migrate-plugin-data.mjs` 为一次性手工升级脚本且自带 `--dry-run` 与 `COPYFILE_EXCL` 不覆盖保护，本轮无需改动。

对应 `test/review-agy.test.mjs`、`test/review-cleanup.test.mjs`。不修改用户全局配置，不执行历史迁移或清理命令。

<a id="order"></a>

## 6. 交给 Codex 的实施顺序

**区分修复与产品调整。** A5 的 `::raw ` 入口、A2 的纯代码直通、B6 的 Gemini 无状态上下文组装、C1 的经典终端重显缓存是少量新行为（后两项需同步调整旧测试断言），其余任务均以修复真 Bug 和保持既有语义为目标。

| 批次 | 处理任务 | 目标与收益 |
| --- | --- | --- |
| 第一批（正确性与隐蔽性） | A1、A3、A4、A5、C3、B5、C4 | 优先修掉最致命的正确性与身份泄漏问题：协议残片/thought 泄漏、对话框 `isError`/结构字段/`deny`、命令误删与 `!raw` 冲突、`next.budget` 类型错误与持久化竞态、`next` 异常误降级、Gemini 启动被旧 `agyModel` 卡死 |
| 第二批（效率、调度与展示） | B1、B2、B3、B4、B6、C1、C2、A2、A6 | 消除启动双 agy 进程、无密钥配额死循环、批量 1+N 放大、`rewind` 晚到读回、Gemini 旧模板重放；修掉经典终端迟到打印失效、中文代码注释跳过整段英文、多块手动翻译全屏 miss、原稿豁免绕过与 `tool_call` 止损 |

每批改完后运行 `tsc -p .`、`node --test worker/lib/*.test.mjs test/*.test.mjs` 及 `claude plugin test .` 验证。不要把静态推算写成实际节省的 Token 百分比。
