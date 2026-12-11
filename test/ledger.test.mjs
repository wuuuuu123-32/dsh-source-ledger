/**
 * 纯函数层单测：覆盖会审点名要求的七个场景。
 *
 * 这些用例不是「跑一遍不报错」的烟雾测试，每条都对应一个会审反例（CE1–CE5）
 * 或一次真实事故（压缩后旧题抢占）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  clipMiddle,
  decideInjection,
  describeInjected,
  isCompressTool,
  isShortReference,
  messageText,
  normalizeText,
  renderLedger,
} from '../lib/ledger.js';

/* ------------------------------------------------------------------ *
 * 场景 1：单条请求 —— 台账要点名它，且只说这一条
 * ------------------------------------------------------------------ */
test('单条请求：列出该条，并声明它是当前任务依据', () => {
  const text = renderLedger({
    turn: 12,
    real: [{ text: '解释一下 D2 第四题为什么选 C' }],
    injected: { total: 9, byKind: { 'time-context': 4, 'dsh-tandem': 5 } },
  });

  assert.ok(text.includes('[来源台账 turn 12]'));
  assert.ok(text.includes('本轮用户亲口说的共 1 条'));
  assert.ok(text.includes('解释一下 D2 第四题为什么选 C'));
  assert.ok(text.includes('目标以上面的真人消息为准'));
  // 注入统计要写出来，且不能写成「一律不用管」
  assert.ok(text.includes('9 条 user 消息是系统注入'));
  assert.ok(text.includes('time-context×4'));
  assert.ok(text.includes('照常处理'), 'CE5：注入里有当前结果时必须照常处理');
});

/* ------------------------------------------------------------------ *
 * 场景 2：同轮连发 —— 题目 + 图片说明 + 纠正，三条都要在
 * ------------------------------------------------------------------ */
test('同轮连发：三条真人消息全部列出，不只看最后一条', () => {
  const text = renderLedger({
    turn: 33,
    real: [
      { text: '这道题选什么' },
      { text: '图我发你了，看选项 C' },
      { text: '哦不对，我要问的是第四题不是第三题' },
    ],
    injected: { total: 2, byKind: { 'time-context': 2 } },
  });

  assert.ok(text.includes('共 3 条'));
  assert.ok(text.includes('这道题选什么'));
  assert.ok(text.includes('图我发你了'));
  assert.ok(text.includes('我要问的是第四题不是第三题'), 'CE2：纠正条件不能被丢掉');
});

test('同轮连发超过 6 条：保留首条与最新的几条，中间明示省略', () => {
  const real = Array.from({ length: 9 }, (_, i) => ({ text: `第 ${i + 1} 条要求` }));
  const text = renderLedger({ turn: 5, real, injected: { total: 1, byKind: { skill: 1 } } });
  assert.ok(text.includes('共 9 条'));
  assert.ok(text.includes('中间省略 3 条，仍属本轮'), '不能静默丢弃');
  assert.ok(text.includes('第 1 条要求'), '首条给出原始意图');
  assert.ok(text.includes('第 9 条要求'), 'CE7：最新的纠正必须保留，不能只留前 6 条');
  // 保留首条 + 最新 5 条，被省略的是第 2~4 条
  assert.ok(!text.includes('第 3 条要求'), '中间的被省略');
});

test('CE6：纯图片消息也算一条真人消息，并标出来', () => {
  const text = renderLedger({
    turn: 6,
    real: [{ text: '', hasImage: true }],
    injected: { total: 0, byKind: {} },
  });
  assert.ok(text.includes('共 1 条'));
  assert.ok(text.includes('用户发来图片，无文字'));
});

test('CE6：文字 + 图片的消息要标「附图片」', () => {
  const text = renderLedger({
    turn: 6,
    real: [{ text: '这题选什么', hasImage: true }],
    injected: { total: 0, byKind: {} },
  });
  assert.ok(text.includes('这题选什么'));
  assert.ok(text.includes('（附图片）'));
});

/* ------------------------------------------------------------------ *
 * 场景 3：生成中追加纠正 —— 后半句才是真请求，截断不能丢
 * ------------------------------------------------------------------ */
test('CE1：关键请求位于第 60 字之后时不能被截断丢掉', () => {
  const long =
    '前面先说一堆背景，海水稻那道题我昨天问过你但是你说的我没看懂，那个材料的表述我反复读了好几遍还是不明白它凭什么能证明选项 C，'
    + '所以别急着讲海水稻了，现在先解释 D2 第五题。';
  const clipped = clipMiddle(long, 120);
  assert.ok(clipped.includes('D2 第五题'), '尾部请求必须保留');
  assert.ok(clipped.includes('海水稻'), '开头也要保留，才看得出前后关系');
  assert.ok(clipped.length <= 121);
});

test('CE1：否定词在开头、新请求在结尾，两者都在台账里', () => {
  const text = renderLedger({
    turn: 7,
    real: [{ text: '别回答海水稻了，现在解释 D2 第五题，要讲清楚唯物史观那部分' }],
    injected: { total: 0, byKind: {} },
  });
  assert.ok(text.includes('别回答海水稻了'));
  assert.ok(text.includes('唯物史观'));
});

test('短文本不做截断，保持原样', () => {
  assert.equal(clipMiddle('解释一下这题', 120), '解释一下这题');
  assert.equal(clipMiddle('  多  空白  ', 120), '多 空白');
});

/* ------------------------------------------------------------------ *
 * 场景 4：明确重问旧题 —— 这是当前指令，不能当成回避
 * ------------------------------------------------------------------ */
test('CE3：用户明确要求重讲旧题时，文案给出「照做」这条路', () => {
  const text = renderLedger({
    turn: 40,
    real: [{ text: '重新解释上次那道海水稻为什么选 C' }],
    injected: { total: 3, byKind: { 'subagent-settled': 3 } },
  });
  assert.ok(text.includes('重新解释上次那道海水稻为什么选 C'));
  assert.ok(
    text.includes('要求重讲或重答某个旧问题，那就是当前指令，照做'),
    'CE3：必须有这条明确许可',
  );
  // 反向断言：不能出现「历史一律忽略」这种一刀切说法
  assert.ok(!/引用.{0,6}一律.{0,4}忽略/.test(text));
});

/* ------------------------------------------------------------------ *
 * 场景 5：读取延迟 / 缺失 —— 不许冒充本轮
 * ------------------------------------------------------------------ */
test('CE4：读不到本轮真人消息时，只说「没读到」，不断言「用户没说话」', () => {
  const text = renderLedger({
    turn: 41,
    real: [],
    injected: { total: 2, byKind: { 'time-context': 1, 'runtime-context': 1 } },
  });
  assert.ok(text.includes('没读到用户的新发言'));
  assert.ok(text.includes('尚未写入') || text.includes('自动继续'));
  assert.ok(!text.includes('用户本轮没有发言'), '不能把「读不到」写成事实断言');
  assert.ok(!text.includes('本轮用户亲口说的共 0 条'));
});

test('CE4：既无真人消息也无注入记录时返回 null（静默跳过，不注入噪音）', () => {
  assert.equal(renderLedger({ turn: 1, real: [], injected: { total: 0, byKind: {} } }), null);
  assert.equal(renderLedger({ turn: 1, real: [{ text: '   ' }], injected: { total: 0 } }), null);
  assert.equal(renderLedger(undefined), null);
});

/* ------------------------------------------------------------------ *
 * 场景 6：压缩恢复 —— 压缩之后必须再注入一次
 * ------------------------------------------------------------------ */
test('注入决策：每轮第 1 步注入', () => {
  assert.deepEqual(decideInjection({ turn: 3, step: 1 }).inject, true);
  assert.equal(decideInjection({ turn: 3, step: 1 }).reason, 'turn-start');
});

test('注入决策：压缩之后的那一步必须补注入（事故就发生在这一步）', () => {
  const verdict = decideInjection({
    turn: 32,
    step: 4,
    lastInjectedTurn: 32,
    lastInjectedStep: 1,
    lastInjectedCompressStep: null,
    lastCompressStep: 3,
  });
  assert.equal(verdict.inject, true);
  assert.equal(verdict.reason, 'after-compress');
});

test('注入决策：同一个压缩点不会重复触发', () => {
  const verdict = decideInjection({
    turn: 32,
    step: 5,
    lastInjectedTurn: 32,
    lastInjectedStep: 4,
    lastInjectedCompressStep: 3,
    lastCompressStep: 3,
  });
  assert.equal(verdict.inject, false);
  assert.equal(verdict.reason, 'throttled');
});

test('注入决策：步数间隔与每轮上限都生效', () => {
  // 步距够、时间也够才注入（CE10：两个条件都要满足）
  const now = 2_000_000_000;
  assert.equal(
    decideInjection({
      turn: 9, step: 13, lastInjectedTurn: 9, lastInjectedStep: 5, injectedThisTurn: 2,
      lastInjectedAt: now - 700_000, now, minStepGap: 8, minIntervalMs: 600000,
    }).inject,
    true,
  );
  assert.equal(
    decideInjection({
      turn: 9, step: 12, lastInjectedTurn: 9, lastInjectedStep: 5, injectedThisTurn: 2,
      lastInjectedAt: now - 700_000, now, minStepGap: 8, minIntervalMs: 600000,
    }).inject,
    false,
  );
  assert.equal(
    decideInjection({
      turn: 9, step: 30, lastInjectedTurn: 9, lastInjectedStep: 1, injectedThisTurn: 6,
      lastInjectedAt: now - 700_000, now,
    }).reason,
    'turn-cap',
  );
});

test('CE10：步距够但时间不够时不注入（10 分钟不能被步距绕过）', () => {
  const now = 1_000_000_000;
  // 真实日志复现：12:34:39 注入后，12:35:21（41 秒后）因 step-gap 又注了一次
  const verdict = decideInjection({
    turn: 2, step: 243, lastInjectedTurn: 2, lastInjectedStep: 235,
    injectedThisTurn: 3,
    lastInjectedAt: now - 41_000, now, minStepGap: 8, minIntervalMs: 600000,
  });
  assert.equal(verdict.inject, false);
  assert.equal(verdict.reason, 'throttled');
});

test('CE10：压缩补注不被 10 分钟节流挡住（否则压缩后整段没有台账）', () => {
  const now = 1_000_000_000;
  const verdict = decideInjection({
    turn: 20, step: 6,
    lastInjectedTurn: 20, lastInjectedStep: 5,
    injectedThisTurn: 2,
    lastInjectedAt: now - 5_000,
    now, minStepGap: 8, minIntervalMs: 600000,
    lastCompressStep: 6, lastInjectedCompressStep: 5,
  });
  assert.equal(verdict.inject, true);
  assert.equal(verdict.reason, 'after-compress');
});

test('CE8：额度用尽后压缩仍必须补注（压缩补注优先于每轮上限）', () => {
  const verdict = decideInjection({
    turn: 7, step: 42,
    lastInjectedTurn: 7, lastInjectedStep: 41,
    injectedThisTurn: 6,
    lastCompressStep: 42, lastInjectedCompressStep: 41,
  });
  assert.equal(verdict.inject, true);
  assert.equal(verdict.reason, 'after-compress');
});

test('压缩补注总额度封顶：连续压缩不会无限注入（2026-12-11 实测 30 步 → 30 次）', () => {
  // 病态场景：每步都压缩、每步都想补注。额度封顶在 maxPerTurn × compressQuotaFactor = 12。
  let injected = 0;
  let lastInjectedStep = null;
  let lastInjectedCompressStep = null;
  for (let step = 1; step <= 30; step += 1) {
    const verdict = decideInjection({
      turn: 1, step,
      lastInjectedTurn: 1, lastInjectedStep, injectedThisTurn: injected,
      lastCompressStep: step, lastInjectedCompressStep,
      now: 1_000_000_000 + step * 60_000,
      maxPerTurn: 6, minStepGap: 8, minIntervalMs: 600000, compressQuotaFactor: 2,
    });
    if (verdict.inject) {
      injected += 1;
      lastInjectedStep = step;
      lastInjectedCompressStep = step;
    }
  }
  assert.equal(injected, 12, '连续压缩时注入次数应封顶在 12 次');
});

test('CE9：本轮还没注入过时，非第 1 步也要补上（首步读不到不能拖垮整轮）', () => {
  const verdict = decideInjection({
    turn: 5, step: 3, lastInjectedTurn: 4, lastInjectedStep: 9, injectedThisTurn: 0,
  });
  assert.equal(verdict.inject, true);
  assert.equal(verdict.reason, 'first-of-turn');
});

test('常规节流：步距与时间都够才按 step-gap 注入', () => {
  const now = 1_000_000_000;
  assert.equal(
    decideInjection({
      turn: 20, step: 33, lastInjectedTurn: 20, lastInjectedStep: 25, injectedThisTurn: 2,
      lastInjectedAt: now - 600_001, now, minIntervalMs: 600000, minStepGap: 8,
    }).reason,
    'step-gap',
  );
});

/* ------------------------------------------------------------------ *
 * 场景 7：当前子代理结果 —— 注入不等于可以不管
 * ------------------------------------------------------------------ */
test('CE5：台账同时说明「注入里的当前结果要照常处理」与「转述属于历史」', () => {
  const text = renderLedger({
    turn: 15,
    real: [{ text: '接着弄' }],
    injected: { total: 4, byKind: { 'subagent-settled': 2, 'time-context': 2 } },
  });
  assert.ok(text.includes('subagent-settled×2'));
  assert.ok(text.includes('结果、约束、阻塞通知照常处理'));
  assert.ok(text.includes('mNNNNN'));
});

/* ------------------------------------------------------------------ *
 * 其它：短指代、工具名识别、正文抽取
 * ------------------------------------------------------------------ */
test('短指代识别：只认真正的空指代', () => {
  for (const word of ['继续', '继续吧', '好的', '嗯', 'OK', 'go']) {
    assert.equal(isShortReference(word), true, `${word} 应判为短指代`);
  }
  for (const word of ['继续解释第四题', '好，那第五题呢', '']) {
    assert.equal(isShortReference(word), false, `${word} 不应判为短指代`);
  }
});

test('短指代识别：连打多遍仍算短指代（前缀剥离要最长优先）', () => {
  // 2026-12-11 实测撞到：Set 迭代是插入顺序，`好` 排在 `好的` 前面，
  // 「好的好的好的」先剥掉单字 `好`、剩 `的好的好的` 就剥不动，被误判成「有实质」。
  for (const word of ['好的好的好的', '继续继续继续继续继续继续', '嗯嗯嗯', '行吧行吧']) {
    assert.equal(isShortReference(word), true, `${word} 应判为短指代`);
  }
  // 剥不干净就说明有实质内容，不能过度剥离
  for (const word of ['好的我知道了', '开始吧']) {
    assert.equal(isShortReference(word), false, `${word} 不应判为短指代`);
  }
});

test('短指代时补上「上一轮实质请求」的锚点', () => {
  const text = renderLedger({
    turn: 33,
    real: [{ text: '继续' }],
    injected: { total: 5, byKind: { 'time-context': 5 } },
    prevSubstantive: { turn: 31, text: '把马原 D2 第五题的解析补完整' },
  });
  assert.ok(text.includes('是短指代'));
  assert.ok(text.includes('turn 31'));
  assert.ok(text.includes('把马原 D2 第五题的解析补完整'));
});

test('非短指代不查历史（避免把旧问题摆到对话尾部）', () => {
  const text = renderLedger({
    turn: 33,
    real: [{ text: '解释第五题' }],
    injected: { total: 1, byKind: { 'time-context': 1 } },
    prevSubstantive: { turn: 2, text: '两天前的旧问题' },
  });
  assert.ok(!text.includes('两天前的旧问题'));
});

test('压缩工具识别', () => {
  assert.equal(isCompressTool('compress'), true);
  assert.equal(isCompressTool('compact'), true);
  assert.equal(isCompressTool('search_context'), false);
  assert.equal(isCompressTool(undefined), false);
});

test('注入统计按条数降序，最多列 4 种', () => {
  assert.equal(
    describeInjected({ a: 1, b: 9, c: 3, d: 7, e: 2 }),
    'b×9 d×7 c×3 e×2',
  );
  assert.equal(describeInjected({ 'time-context': 1 }), 'time-context');
  assert.equal(describeInjected({}), '');
});

test('messageText 只取 text 块', () => {
  assert.equal(
    messageText({
      content: [
        { type: 'text', text: '第一行' },
        { type: 'image', data: 'xxx' },
        { type: 'text', text: '第二行' },
      ],
    }),
    '第一行\n第二行',
  );
  assert.equal(messageText({ content: [] }), '');
  assert.equal(messageText(null), '');
});

test('normalizeText 去掉标点空白', () => {
  assert.equal(normalizeText(' 继续！ '), '继续');
});
