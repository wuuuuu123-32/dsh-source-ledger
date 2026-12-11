# CHANGELOG

## 0.1.0 — 2026-12-11

首个版本。

### 新增

- `agent/pre-step` 钩子：每轮在对话尾部注入一条「来源台账」，写明本轮用户亲口说了哪几条、
  其余 `user` 角色消息属于系统注入、注入里转述的旧消息属于历史。
- `collectTurnFacts`：从会话事件流两段式定位本轮区间（先找 `turn/start`，再找到下一个
  `turn/start` 之前），按 `source.kind` 区分真人消息与系统注入，并记录压缩工具发生在第几步。
- `findPreviousSubstantive`：短指代（「继续」「好」等 34 个）时回查上一条有实质内容的真人请求，
  在台账里给出锚点。
- `decideInjection`：轮次首步必注入；压缩后且压缩发生在上次注入之后时再注入；其余按
  `minStepGap` / `minIntervalMs` / `maxPerTurn` 节流。
- `renderLedger`：带字符预算的台账渲染，实测收口（最后一条真人消息优先给足，更早的均分，
  仍超预算则按比例缩，下限 20 字）。
- `test/replay.mjs`：多帧 zstd 会话文件解压 + 真实事件流回放验证。

### 修复（开发期间，真实回放逼出来的）

- **`collectTurnFacts` 初版会把多轮消息算作一轮**：从 head 一路收到目标轮的 `turn/start`，
  导致 turn 3 把 turn 3 到 turn 33 的 35 条真人消息全算成本轮。改为两段式定位。
- **`findPreviousSubstantive` 初版会把本轮消息当成上一轮**：倒扫时「消息配当前已见的
  `turn/start`」，而那个 `turn/start` 在消息之后、属于更新的轮次。改为消息先存候选、
  扫到它前面那个 `turn/start` 才认领。
- **预算估算不收敛**：turn 2 有 4 条长消息，公式估算后仍有 346 字符。改为渲染后实测再缩。

### 已知限制

- 只认 `agent/pre-step` 这一步能拿到的 `decision.messages`；如果宿主某天不再在该钩子里
  透出完整消息列表，台账里的「本轮真人消息」会退化为只依赖事件流。
- 会话事件流读不到本轮 `turn/start` 时不注入（宁缺毋滥，见 README「硬约束」）。
