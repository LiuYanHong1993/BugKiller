# BugKiller —— 本地优先的 AI 智能体平台

一个自研的本地优先 AI 智能体（Agent）平台。

## 架构总览

```
apps/
  desktop/        Electron 壳（npm i electron 后启用；缺包时自动 Node 壳模式）
  web/            会话 Web UI（业界主流的插件槽 UI 布局）
client/           Windows 原生客户端（C# WinForms + WebView2，系统 csc 编译为 agent-platform.exe）
kernel/           智能体内核
  src/agent/      agent loop：消息循环、上下文管理、compaction、计划模式
  src/tools/      工具注册与执行：fs / bash / pwsh / web / subagent / todo / ask-user
  src/llm/        模型接入：providers、重试、失败自动换模型（auto-model）
  src/sessions/   会话持久化（JSONL 追加 + SQLite 投影查询）
  src/sandbox/    沙箱与权限：workspace-write / read-only / 审批门
  src/mcp/        MCP 客户端（stdio / http），外部能力接入
plugins/          插件（cordis 风格：manifest + patch 装配，参考 example-echo）
workflow/         工作流运行时：DAG 引擎 + （可选）Docker 隔离执行器
policy/           策略与安全：凭据零落盘、审批回执、审计日志、镜像/资产哈希锁
data/             本地数据落盘（会话库、记忆、凭据引用）
docs/             架构文档与路线图
scripts/          启动 / 打包 / 校验脚本
```

## 设计原则

1. **内核与壳分离**：内核是纯 Node 进程，壳（Electron/Web）只做展示与桥接，IPC 对称 request/response。
2. **插件树装配**：一切能力都是插件，由一份 overlay.patch.yml 式清单装配，可关遥测、换品牌、裁剪工具。
3. **凭据零落盘**：凭据由壳层保管，内核每次经 IPC 现取；日志统一脱敏。
4. **一切哈希锁**：资产、运行时、镜像逐文件 sha256，更新走摘要+签名双校验。
5. **fail-closed**：守卫名单未到先拒绝；离线无模型则拒绝对话。

## 快速开始

```bash
# CLI 交互（M1）
npm run dev                # 交互式；npm run dev "一句话任务" 单发
npm run sessions           # 列出历史会话；npm run dev -- --open <id> 续聊

# Web UI（M2）：内核起本地服务，浏览器打开打印的带令牌地址
npm run serve              # 默认 MYAGENT_BASE_URL 指向本地 llama.cpp

# 工作流（M3）：stdin JSON → stdout 事件 NDJSON（stdin JSON → NDJSON 事件契约）
echo {"name":"demo","steps":[{"id":"a","prompt":"..."}]} | npm run flow

# 桌面壳（M4）：侧车 + 凭据库 + 更新校验（Electron 缺包时自动 Node 壳模式）
npm run desktop             # --open 参数自动打开浏览器

# 打包 Windows 安装程序（Ed25519 签名 + 全量 sha256，安装前自动验签）
npm run package             # 产物：dist/agent-platform-<version>.zip
#   原生客户端：双击包内 agent-platform.exe —— 未安装先出安装向导（写注册表卸载项），
#               已安装则托盘常驻 + WebView2 内嵌界面（client/，系统 csc 编译，零下载）
#   卸载：Windows「设置 › 应用」或 agent-platform.exe --uninstall
#   脚本安装（可选）：install.ps1 [-AddToPath]；签名私钥在 keys/（不进包）

# 环境变量
#   MYAGENT_BASE_URL / MYAGENT_MODEL   覆盖模型端点
#   MYAGENT_AUTO_APPROVE=1             无人值守（写操作自动放行）
#   MYAGENT_PRESET                     选 policy/model-provider-catalog.json 里的预设
```

- 路线图：[docs/roadmap.md](docs/roadmap.md)，M1（CLI 内核）与 M2（Web UI + MCP + 审批卡）已完成。
- 测试：`npm test`（node:test，零依赖）。



## Roadmap / TODO

下一版本计划中的功能细节（按优先级排序）：

- [x] **斜杠命令系统**：输入 / 弹出命令面板（/clear、/export、/new、/model 等 11 个命令），↑↓ 选择、Enter 执行
- [x] **会话导出**：导出 Markdown（回合 + 工具结果）与 JSONL 原始档（命令 /export、/export-json）
- [x] **审计视图**：审批决策时间线（工具 / 参数 / 结果），可按工具筛选，/audit 命令 + 设置页入口
- [x] **全局热键唤起**：Ctrl+Alt+B 显示/隐藏主窗口（Alt+Space 被 Windows 系统菜单保留，改用 Ctrl+Alt+B）
- [x] **输入历史召回**：空输入按 ↑ 回退最近 20 条发送记录，↓ 前进
- [x] **模型参数调节**：⚙ 面板（temperature 滑杆 0–1 / max tokens），保存即生效并持久化，注入每次对话请求
- [x] **组内会话拖拽排序**：拖会话到另一会话上（上/下半插入指示线），顺序持久化；跨组拖拽自动归组
- [x] **自定义专家编辑**：专家卡 ⋯ 菜单（编辑回填表单 / 删除），保存即生效
- [x] **写操作一键回滚**：轨迹页 write_file 行 ↩ 按钮 / POST /api/rollback，按会话账本恢复写入前状态（新建文件自动删除）
- [x] **后台任务完成通知**：窗口隐藏/最小化时回合完成弹托盘气泡（前台不打扰）
- [x] **自动更新检查**：启动后静默对比 GitHub Releases（走系统代理），发现新版弹右下角提示，点击打开下载页
- [x] **@ 提及**：输入 @ 弹出面板（工作区文件 + 专家），选中插入 @路径 或专家开场指令


## Roadmap v0.3（✅ 已完成并发布 v0.3.0）

- [x] **提示词模板库**：输入 # 弹出模板面板（内置代码审查/总结/翻译），/tpl 命令 + 设置页增删改
- [x] **消息重新生成与引用回复**：回复悬停 ↻ 重新生成（回退后重发）、❝ 引用（自动加 > 前缀）
- [x] **会话内搜索**：Ctrl+F 打开查找条，高亮全部命中，Enter/Shift+Enter 上下跳转，Esc 关闭
- [x] **工作区文件浏览器**：侧栏「工作区文件」— 树形目录 + 内置编辑器查看/保存/新建（守卫名单 + 256KB 上限 + 二进制检测）
- [x] **会话级工作区**：每个会话可指定独立工作区（相对路径或绝对路径），支持本地文件夹选择器；agent 读写 / @ 提及 / 文件浏览器 / 回滚全部跟随；守卫禁指 data/keys 等敏感目录
- [x] **权限三级切换**：仅可查看（agent 写文件与命令全禁）/ 工作区权限（审批确认）/ 完全权限（自动放行），输入框徽章点击即切，运行时生效
- [x] **MCP 连接器管理 UI**：设置页增删连接器（stdio/HTTP）、启用/停用开关、保存写回 policy/mcp-servers.json（enabled 字段内核支持，重启生效）
- [x] **记忆管理界面**：查看 / 编辑 / 删除 MCP memory 条目
- [x] **内核日志查看器**：设置页实时查看内核日志（过滤/清空）
- [x] **数据备份与恢复**：一键导出会话/记忆/任务/附件/笔记为单文件 JSON，导入还原（路径白名单 + 覆盖确认）
- [x] **计划模式**：composer「计划」开关——agent 只输出执行计划不调用工具，确认后一键执行
- [x] **子代理委派**：delegate 工具——独立上下文子代理（只读白名单：读文件/检索网页，最多 5 轮），中间过程不进主对话，仅回传结论
- [x] **工作流运行器**：办公套件「工作流」Tab——JSON 编辑/运行、DAG 依赖与失败级联、实时事件流、运行历史（data/workflows/）
- [x] **Token 用量仪表**：每日/每会话用量统计 + 上限提醒

## Roadmap v0.4（✅ 已完成，待发布 v0.4.0）

下一阶段候选功能（按价值/成本排序）：

- [x] **自动更新器落地**：从 GitHub Releases 下载新包 → 验签 → 替换 exe → 自动重启（现在只有检查 + 跳转下载页）；含升级失败回滚
- [x] **打包跨版本数据迁移**：package.mjs 从最近旧版本 stage 迁移 data/（会话/设置/记忆），版本号变更不再丢用户数据
- [x] **多模型 / 多端点管理**：多个 provider 配置（本地 llama-server / 云端 API），会话级模型下拉切换，端点失败自动 fallback
- [x] **模型健康监控**：后台心跳探测本地端点，崩溃自动标记 + 状态栏提示 + 一键重启引导（解决 llama-server 静默崩溃）
- [x] **定时任务**：cron / 一次性定时触发会话回合（后台静默执行，完成后 NotifyToast 通知），data/jobs/ 持久化
- [x] **知识库（RAG）**：本地文档索引（TXT/MD/PDF 分块）+ 检索工具 kb_search，会话可挂载知识库
- [x] **技能包市场**：技能 = system prompt + 工具白名单 + 内置模板的单文件包，导入/启用/管理，专家卡升级为技能
- [x] **命令面板 Ctrl+K**：全局快捷操作（新建会话/切换权限/跳转页面/会话跳转），模糊搜索
- [x] **会话分叉与对比**：任意消息点分叉出新会话（继承上下文），分支树视图 + 并排对比
- [x] **局域网远程访问**：内核可绑定 0.0.0.0 + 设备配对码，手机浏览器访问同一内核（只读优先）

## Roadmap v0.5（计划中）

下一阶段候选功能（按价值/成本排序）：

- [x] **会话导出**：Markdown / HTML 单文件导出（含工具调用摘要与时间线），侧栏会话菜单直达
- [x] **Token 限额进度条**：状态栏显示今日用量/上限进度，80% / 100% 两级提醒（用量仪表延伸）
- [x] **会话级模型参数**：temperature / maxTokens 按会话记忆，切换会话自动恢复
- [x] **记忆管理增强**：memory 去重检测 + 按项目归属 + 置顶常用记忆
- [x] **工作流模板库**：内置常用工作流模板（代码审查/日报生成等）+ 从会话轨迹一键生成工作流
- [x] **附件增强**：文本类附件直接入对话上下文（当前仅存工作区），支持批量拖拽
- [x] **插件进程隔离**：第三方插件跑在独立子进程，崩溃不拖垮内核
- [x] **消息级用量标注**：每条回复显示本次消耗 token 与轮数

## Roadmap v0.6（✅ 已完成并发布 v0.6.0）

下一阶段候选功能（按价值/成本排序）：

- [x] **截图粘贴**：Ctrl+V 直接把剪贴板截图贴进对话（走已有视觉链路，免存文件）
- [x] **全局审批规则**：「总是允许此工具」从会话内升级为跨会话持久规则，设置页可查看/撤销
- [x] **会话检查点**：每轮回合前自动快照（对话 + 工作区文件状态），一键回退到任意检查点
- [x] **Token 预算制上下文压缩**：compaction 从「消息条数」升级为「token 预算」触发，工具结果摘要化保留
- [x] **多会话工作台**：多会话标签页并存，各自回合并行执行互不阻塞
- [x] **全局偏好系统**：用户偏好（回复语言/风格/禁项）注入系统提示，设置页管理
- [x] **Web 只读仪表盘**：局域网设备访问时的总览页（用量/会话/定时任务/模型健康）
- [x] **大库性能**：list() mtime 缓存 + 事件轮询增量读（JSONL 只读新增字节，重写自动回退全量）

## Roadmap v0.7（✅ 已完成并发布 v0.7.0）

下一阶段候选功能（按价值/成本排序）：

- [x] **回合无输出超时提示**：回合超过 N 秒无任何 delta/工具事件时自动提示并建议中止（来源：v0.6 测试发现项 F1）
- [x] **原生弹框统一深色化**：prompt()/alert() 全部替换为主题内深色模态（KB 导入、技能创建、记忆归属、模板管理等 8 处）
- [x] **审批卡超时置灰**：审批请求超时后卡片置灰并提示重新发起（来源：v0.6 遗留观察项）
- [x] **版本发布流水线脚本**：`scripts/release.mjs` 一键完成 bump → 打包 → tag → Release 上传（当前手工多步，曾两次因细节出错）
- [x] **会话归档策略**：按时间/项目自动归档不活跃会话，侧栏默认只显示近期
- [x] **上下文压缩预演**：上下文 Tab 增加「预览压缩效果」——不实际执行，展示若现在压缩会保留/丢弃什么
- [x] **MCP 服务器扩展包**：内置 filesystem / git 常用 MCP server 一键启用（声明 isolated 复用进程隔离）
- [x] **仪表盘交互增强**：只读页增加会话跳转、定时任务启停（token 鉴权下的安全写操作白名单）

## Roadmap v0.8（✅ 已完成并发布 v0.8.0）

下一阶段候选功能（按价值/成本排序）：

- [x] **上下文窗口感知**：设置模型窗口大小，压缩预算按窗口百分比动态计算，上下文页显示真实占用率
- [x] **回合无输出超时提示**：回合超过 N 秒无任何 delta/工具事件时自动提示并建议中止（v0.7 已完成前置看门狗，本项升级为「超时自动中止」可配置）
- [x] **定时任务 cron 表达式**：在每天/一次性之外支持标准 5 段 cron（解析常用字段）
- [ ] **浅色主题**：完整浅色配色方案，跟随系统或手动切换
- [x] **托盘快捷菜单**：托盘右键加「新建会话 / 最近会话 / 打开仪表盘」
- [ ] **消息内图片预览**：agent 输出中的工作区图片路径自动缩略展示
- [x] **API 自描述**：`/api` 端点列出全部路由与参数（自文档化，方便第三方接入）
- [x] **压缩摘要质量**：摘要保留工具调用产物链接（文件路径清单），回读不丢关键上下文

## 参考与致谢

本项目的部分设计参考了以下开源项目与协议，在此致谢：

- [Model Context Protocol (MCP)](https://github.com/modelcontextprotocol) —— 工具生态协议：stdio/HTTP 双传输、tools/list、tools/call 的客户端实现，以及内置记忆服务（server-memory）的行为参考
- [Cordis / Koishi](https://github.com/koishijs/koishi) —— 插件生命周期模型（apply / ctx.on / dispose）的能力裁剪版
- [LangGraph](https://github.com/langchain-ai/langgraph) —— 工作流引擎的 DAG 节点、依赖拓扑与事件流设计思路
- [electron-updater](https://github.com/electron-userland/electron-builder) —— 「哈希清单 + 签名双校验」的更新安全模型

同时借鉴了多家业界 Agent 平台在会话、技能市场、知识库等形态上的公开交互实践。

## 目录约定

- 每个 `src/*` 子目录一个 `index.ts` 入口 + 单元测试放同目录 `*.test.ts`。
- `data/` 默认不入库（.gitignore），凭据永远不进 `data/` 明文文件。
