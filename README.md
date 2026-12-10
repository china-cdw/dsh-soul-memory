# dsh-soul-memory

给 DeepSeek Harness 装一套能跨会话记住事的长期记忆。

新开的会话不用再把规矩重讲一遍；一次长聊被压缩之后，也能回过头把当时的原话捞出来。它不联网、不要 API Key，装完就在本地跑。

简体中文 | [English](README.en.md)

---

## 先看它管不管你的事

如果你遇到过下面这些，它就是给你做的：

- 上次跟模型说"我们项目统一用 pnpm"，这次又推荐 `npm install`。
- 一个长会话聊到后面，模型忘了前面定过的约束——上下文被压缩，只剩摘要的摘要。
- 同一个坑踩了三遍，因为没人把"上次怎么修好的"记下来。
- 交付材料散在十几个文件里，参数出自哪份确认函、哪一页，说不清。
- 有个事等厂家回函，聊完就没人记得了。

它把这几样东西分开存、各管各的预算：长期规矩、经历结论、会话过程、踩过的坑、项目编码规则。写一条不会挤掉另一条的额度。

不想被记住的内容，用 `<private>…</private>` 包起来就行——落盘前整段摘掉，整条都是私密段就直接拒写。

> 先看成品长什么样、它到底解决什么，可以看这个介绍页（不装也能读）：[ambervouch.com/soul-memory](https://ambervouch.com/soul-memory)

---

## 装上，两分钟验证

```bash
git clone https://github.com/china-cdw/dsh-soul-memory
dsh plugin --profile desktop add "$PWD"
```

然后**把 DSH 完全退出再打开**。只刷新页面不算——装在宿主进程里的那部分只在启动时加载。

回来在会话里调一下 `memory_brief`。能看到记忆索引（核心大小、最近几条笔记标题、图谱规模、快照份数）就是装好了。想马上写第一条，用 `memory_core` 的 `append`。

要求：Node.js ≥ 24，DSH ≥ 0.2.1-rc.2。没有数据库要装，不联网。

只改了源码不想重启整个 App：把 bundle 关掉再打开就会热重载——

```
plugin_manager set_bundle enabled=false
plugin_manager set_bundle enabled=true
```

---

## 日常怎么用

### 想让它记住一条规矩

```text
memory_core(action="append", section="环境", text="这个项目统一用 pnpm，不用 npm")
```

核心记忆每轮都进系统提示，3000 字封顶。写满了会直接拒收并告诉你超了多少，不会悄悄截断。手工改文件改超了，注入时会说明尾部多少字没带上。

### 想把一件事的结论和出处存下来

```text
memory_write(
  title="监护仪功率参数",
  content="额定功率 3.5 kW",
  evidence=[{source:"厂家确认函.pdf", location:"第 3 页 2.1 条", quote:"额定功率 3.5 kW", priority:"厂家确认函"}]
)
```

`evidence` 最多 8 条，每条记材料名、页码章节条款、不超过 200 字的摘录和优先级。读取、检索、导出都会把位置带出来。绝对路径只留文件名，`<private>` 段和凭据写盘前先摘掉。

同一件事后来改了口径，用 `supersedes` 指旧笔记的 id：旧的不删，标成"已被取代"。

### 想找当时说过的话

三个工具，按需要选：

- `soul_recall`：给个关键词，先把图谱里的约束、决策、产物捞出来；命中不够再翻会话原文。每条结果都标明是原文副本、图谱摘要还是关联推断——**只有标原文的能当原话引用**。问句里带路径、错误码、版本号或大写标识符时，它会先查原文。
- `soul_grep`：精确找路径、命令、错误码、行号。按字面量或正则搜，只回 seq 和命中行的短片段，不把整段正文塞进上下文。可以先 `countOnly` 数一下，再用 `cursor` 翻页。
- `soul_expand`：按 seq 区间展开逐字原文。要读别的会话，传 `session`。被预算截断时按返回的 `next` 续读。

检索每轮默认最多 3 次、约 12KB（`memory.retrievalCalls` / `memory.retrievalBytes`），连续两次零命中会让你换词，别一直搜下去。原文索引只是派生数据——账本才是原文，删了索引用 `memory_reindex` 重灌就行。

### 想接手一个项目

调 `memory_handoff`。它一次给你：最近几条结论的标题、核心记忆的分节名、还没闭合的问题数、待复核约束数、交付规格完成度。只给标题和计数，不返回正文，也不占每轮系统提示。

### 交付前怕漏硬性规格

`memory_checklist` 按项目维护一张核对清单：

```text
memory_checklist(action="init")     # 从模板建
memory_checklist(action="list")     # 只看没核的
memory_checklist(action="check", id="xxx")
```

模板在 `$DSH_HOME/memory/CHECKLISTS.template.json`，可以自己改。`memory_brief` 里会多一行"交付规格 3/7 已核"。

### 有件事还没想完

`memory_question` 单独记这类事：等回函、待定结论、悬着的决定。它不进系统提示，只在 `memory_brief` 里报个条数和"最久多少天没动"。闭合时默认把结论写成归档笔记，放弃时只留原因。

### 在别的 AI 工具里也想读这份记忆

仓库带了一个只读的 MCP 服务，给 Claude Code、Cursor 这类别的工具用：

```json
{
  "mcpServers": {
    "dsh-soul-memory": {
      "command": "node",
      "args": [
        "<插件目录>/bin/mcp.js",
        "--db", "<DSH_HOME>/dsh-soul/desktop/evolve.sqlite"
      ]
    }
  }
}
```

它只有 `soul_recall`、`soul_grep`、`memory_brief` 三个工具，没有写接口，不会跟 DSH 抢写。建议显式传 `--db`；别的工具工作目录通常不是你的项目，调用时传 `cwd` 才查得到对应记忆。库不存在时先去 DSH 里打开一次让它建库。

### 在设置页里也能做这些

设置页的"灵魂记忆"有八个页签：待批区、记忆内容、记忆流、规则、称呼与风格、记忆分级、复核、别名。

"复核"页把敏感待复核和冲突候选放一起——确认只表示"保留这个标记"，不会把内容洗白、也不会让它重新进入注入。"别名"页维护领域术语表（比如 `ePM10M` → 监护仪），检索时做一层扩展并标"别名命中"，别名命中不算原文证据。

这些页面只显示标题、原因、id 和规则名，不显示正文。

---

## 隐私这块怎么处理的

分三种情况，处理方式不一样：

**私钥和常见 token**（`sk-`、`ghp_`、`AKIA`、`glpat-` 这类）：直接拒收，不落盘。核心记忆对凭据赋值也一律拒写。

**疑似密码、凭据赋值**：可以存，但标成敏感，不进系统提示，检索时正文显示"已隐藏"，要用 `memory_read` 显式读。

**个人信息**（身份证号、手机号、带标签的病历号/患者姓名）：只标记、不删正文——医疗材料删了正文就废了。注入和检索只露标题，图谱节点同样过滤，span 索引入库即标记、查询时整段遮蔽。误标了用 `memory_sensitive` 按条撤销。

敏感状态在索引和笔记文件里都算数：手工在文件 front-matter 上写 `sensitive: true`，读取、搜索、导出、设置页立刻都按敏感处理，不用等索引对账。

想看被标了哪些，用 `memory_sensitive list`。带"请复核"原因的历史标记用 `memory_sensitive pending` 看队列，`confirm` 确认保留（只写审计账，不改标记）。

> 一个坑要记牢：孤立的 `</private>`（没有对应的开标签）会被当成"上一个分片开了口"，从那里一直摘到本条消息末尾——后面的公开内容也一起丢。成对写，别漏。

---

## 配置

仓库里的 `cordis.patch.yml` 是示例，只写了常用键，没写的走代码默认值：

```yaml
config:
  enabled: false            # 上游的"演化"功能，默认关，不建议开
  memory:
    enabled: true           # 核心记忆 + 归档 + 图谱的总开关
    projectionBytes: 600    # 每轮图谱摘要的字节数
    staleConstraintDays: 90 # 约束超过多少天提示"可能过期"，0 关闭
    questions: true
    checklists: true
    handoff: true
    conflicts: true
    aliases: true
    maintenance: true
  coding:
    enabled: true
    mode: ondemand          # ondemand 只注主行 / always 每轮全文 / off 不注入
    budget: 3500
  lessons:
    enabled: true
    budget: 600
  codegraph:
    enabled: true           # 没装 CodeGraph 时这两个工具只回复怎么装
    maxChars: 8000
  bridge:
    enabled: true
    sessionsDir: ''         # 留空自动找 billion-context 默认目录
    maxSessions: 4
    maxChars: 1200
```

`questions` / `checklists` / `handoff` / `conflicts` / `aliases` 这几项设 `false` 时，对应工具直接不注册、不建账本文件，检索和注入逐字不变。

其余常用的：`memory.dynamics: true`（旧节点按 ACT-R 激活值自然沉底，不删除）、`memory.retrievalCalls: 3`、`memory.retrievalBytes: 12000`、`memory.maxSpans: 60000`、`memory.grep: true`、`memory.spanRetentionDays: 90`、`memory.externalRetentionDays: 7`、`memory.turnLog: true`。

闲时整理（`dreaming`）默认关，要开用 `memory_dreaming action=on`；开了也不会自己改库，得手动 `run`，`apply=true` 才写盘。设 `dreaming.autoApply: true` 才会空闲时自动跑。

想改 CodeGraph 或预算类的值，直接写进自己的 `cordis.patch.yml`——示例里没写不代表不能配。具体范围见代码里的 `settings()`。

---

## 数据都存在哪

```
$DSH_HOME/memory/
├── MEMORY.md         核心记忆，每轮注入，3000 字内
├── PERSONA.md        回复风格
├── CODING.md         全局编码规范
├── LESSONS.jsonl     踩坑记录
├── GUARD.json        可选，自定义写入守卫
├── index.json        归档目录缓存；坏了会从 notes/ 重建
├── notes/            归档笔记，一条一个 .md
├── ALIASES.json      别名表
├── SENSITIVE_REVIEWS.jsonl   复核账本
├── QUESTIONS.jsonl / CHECKLISTS.jsonl   未闭合问题 / 交付清单
└── .snapshots/       每日快照，留最近 7 份
```

图谱库在 `$DSH_HOME/dsh-soul/<profile>/evolve.sqlite`，跟 dsh-soul 共用一个位置。

**谁说了算**：文件是权威，`index.json` 只是目录缓存；图谱节点是摘要不是原话，要逐字用 `soul_expand`；备份只是历史存档，不参与读取。完整的对照表在 [AUTHORITY.md](./AUTHORITY.md)。

---

## 备份、搬家、体检

- `memory_backup action=export` 导出 JSON；`import` 默认只预演，写之前自动快照。
- 每天第一次加载会自动给记忆库做一份快照，留最近 7 份。改坏了整份拷回去就行。
- `memory_doctor` 出一份体检：预算、索引对账、日志能不能解析、备份能不能打开、图谱规模、桥接状态，还会列出"这台机器测不到什么"。
- 想直接在终端看报告，不进系统提示：

```bash
node scripts/memory-report.mjs --db <evolve.sqlite> --scope <scope> --out <文件>
```

统计节点/边、分级、孤儿、重复候选、冷记忆、过期约束、待复核敏感、未闭合问题。只列 id、标题和计数，不含正文。

- 导出 Markdown 给人看或提交 git：

```bash
node scripts/export-memory-md.mjs --db <evolve.sqlite> --scope <scope> --out <文件>
```

按 kind/id 稳定排序，不含 span 原文和笔记正文，敏感内容只露遮蔽。没有项目归属的历史笔记会标成"未归属项目（历史笔记）"一起带出，不会静默丢掉。

- 升级前跑发布闸门，先备份再同步安装副本，校验不过不同步：

```bash
npm run gate -- --home <DSH_HOME> --source <源码目录> --installed <安装副本>
# 确认没问题再加 --deploy
```

回滚说明写在备份目录的 `manifest.json` 里。

升级步骤：更新源码 → 关掉 bundle → 跑 `node <workspace>/sync-install.mjs` → 重新打开 bundle。`$DSH_HOME/memory` 和图谱库不会被动。

---

## 它跟 billion-context 是什么关系

不是一个东西，也不抢活。billion-context 管"一次会话装不下"——把消耗掉的对话压缩；这个插件管"跨会话记不住"——把该长期留的东西放进系统提示和本地库。

桥接只做一件事：把 billion-context 写好的会话压缩摘要**只读**并入 `memory_search`。不改它、不压缩它、不复制它（复制一份就成了两个真相）。格式不认识就跳过。两者同时开着前缀缓存不受影响。

---

## 刻意不做的事

不是没做完，是决定不做：

- 不写任何会话事件——宿主格式一变会让会话打不开，风险远大于收益。
- 不注册能改变 agent 行为的钩子。记忆只提供事实和指针，采不采用由当前会话判断。
- 不自动安装、不自动改宿主配置。
- 不在写入时"顺手提炼"——`memory_write` 存明确给出的原文；提炼是 dreaming 的事，而且默认只预演。
- 不做语义向量检索。现在是关键词 + 中文二元组 + 图谱扩散，够用、可解释、可查。

已知限制：检索不是语义匹配；桥接只覆盖被压缩过的会话块；编码规范按当前目录找项目规则文件，子目录里的 `AGENTS.md` 不会逐层向上合并。

---

## 开发自检

```bash
npm test                                   # 全部自检脚本，任一项失败就非零退出
npm run preflight                          # 私钥、凭据、绝对家目录、高熵块扫描
node --check index.js
node scripts/sync-upstream.mjs --check     # 检查上游镜像文件有没有被本地改过
```

自检脚本随包发布在 `scripts/`，28 组、四百多项断言，覆盖写入/检索/取代/守卫/快照/索引锁/并发/账本重建这些边界。单跑一个：`node scripts/dsh-memory-audit.mjs`。

preflight 误报时，在仓库根目录建 `.preflight-ignore.json`，写相对路径、或"相对路径:行号"、或"相对路径:行号 类别"。

---

## 上游和许可

底座是 [icyaaaww/dsh-soul](https://github.com/icyaaaww/dsh-soul) 2.0.1，核心记忆层移植自 dsh-core-memory 1.0.1，上游都是 MIT，声明保留在 [NOTICE](NOTICE)。设计上还借鉴了 [dsh-plugin-memory](https://github.com/NattoCB/dsh-plugin-memory) 和 [dsh-living-memory](https://github.com/dearbld/dsh-living-memory)，没复制代码。哪些文件是逐字节镜像、怎么同步，见 [UPSTREAM.md](./UPSTREAM.md)。

许可走双轨：

- **免费用**：遵守 [AGPL-3.0-or-later](LICENSE)。改过的版本要按同样许可开源；只把服务放网上给别人用也算——对外提供了服务就得按 AGPL 给源码。0.3.51 之前以 MIT 发布的版本不可撤回，仍按 MIT。
- **闭源商用**：闭源集成、闭源分发、闭源 SaaS 要先拿商业授权。在 [Issues](https://github.com/china-cdw/dsh-soul-memory/issues) 开一条，写明公司、产品、使用方式。授权只改许可条款，代码跟开源版完全一样。
