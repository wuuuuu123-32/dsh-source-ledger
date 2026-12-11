/**
 * 事件扫描与会话边界的回放测试。
 *
 * 用一份手搓的事件数组冒充 session（只实现 eventAt / seq），
 * 复刻真实会话里的形状：turn/start 带 data.turn、user/message 带 data.source.kind、
 * tool/call 带 data.{turn,step,name}。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  apply,
  collectTurnFacts,
  findPreviousSubstantive,
  realFromDecision,
  sessionHead,
} from '../lib/index.js';
/** 用事件数组造一个假 session（seq 用 getter，数组追加后自动跟随）。 */
function fakeSession(events) {
  return {
    get seq() {
      return events.length;
    },
    eventAt(index) {
      return events[index];
    },
  };
}

const userMsg = (text, kind = 'user') => ({
  type: 'user/message',
  data: {
    role: 'user',
    id: `id-${Math.random()}`,
    content: [{ type: 'text', text }],
    source: { kind, form: 'notice', summary: text.slice(0, 40) },
  },
});

const turnStart = (turn) => ({ type: 'turn/start', data: { turn } });
const toolCall = (turn, step, name) => ({ type: 'tool/call', data: { turn, step, callId: `c${step}`, name, arguments: {} } });

/* ------------------------------------------------------------------ *
 * sessionHead
 * ------------------------------------------------------------------ */
test('sessionHead：seq 是下一个可写位置，最后一条在 seq-1', () => {
  assert.equal(sessionHead(fakeSession([1, 2, 3])), 2);
  assert.equal(sessionHead({ seq: 0, eventAt() {} }), null);
  assert.equal(sessionHead({ seq: -5, eventAt() {} }), null);
  assert.equal(sessionHead(undefined), null);
  assert.equal(sessionHead({ seq: 4.5, eventAt() {} }), null);
});

test('sessionHead：eventAt 坏掉不影响取头（取头只看 seq）', () => {
  const broken = {
    seq: 3,
    get eventAt() {
      throw new Error('boom');
    },
  };
  assert.equal(sessionHead(broken), 2);
});

/* ------------------------------------------------------------------ *
 * collectTurnFacts
 * ------------------------------------------------------------------ */
test('collectTurnFacts：只收本轮，且区分真人 / 注入', () => {
  const session = fakeSession([
    turnStart(1),
    userMsg('两天前的旧问题：海水稻为什么选 C'),
    userMsg('时间上下文', 'time-context'),
    toolCall(1, 1, 'read'),
    turnStart(2),
    userMsg('现在的任务：把第五题讲完'),
    userMsg('时间上下文', 'time-context'),
    userMsg('会审提醒', 'dsh-tandem'),
    userMsg('子代理结果', 'subagent-settled'),
    toolCall(2, 1, 'compress'),
    toolCall(2, 3, 'compress'),
    userMsg('哦对，还有第六题', 'user'),
  ]);

  const facts = collectTurnFacts(session, 2);
  assert.ok(facts);
  assert.deepEqual(
    facts.real.map((item) => item.text),
    ['现在的任务：把第五题讲完', '哦对，还有第六题'],
    '真人消息按时间顺序返回，且只含本轮',
  );
  assert.equal(facts.injected.total, 3);
  assert.deepEqual(facts.injected.byKind, {
    'time-context': 1,
    'dsh-tandem': 1,
    'subagent-settled': 1,
  });
  assert.equal(facts.lastCompressStep, 3, '压缩步取本轮最后一次');
});

test('collectTurnFacts：不把自己插的台账算成系统注入', () => {
  const session = fakeSession([
    turnStart(4),
    userMsg('解释第四题'),
    userMsg('上一轮台账', 'source-ledger'),
    userMsg('时间上下文', 'time-context'),
  ]);

  const facts = collectTurnFacts(session, 4);
  assert.equal(facts.injected.total, 1, 'source-ledger 自己的消息不计入');
  assert.deepEqual(facts.injected.byKind, { 'time-context': 1 });
});

test('collectTurnFacts：本轮还没有 turn/start 时返回 null（不许冒充）', () => {
  const session = fakeSession([
    turnStart(1),
    userMsg('上一轮的问题'),
  ]);
  assert.equal(collectTurnFacts(session, 2), null, '不能把上一轮消息当成本轮');
});

test('collectTurnFacts：读不到历史时返回 null', () => {
  assert.equal(collectTurnFacts(undefined, 1), null);
  assert.equal(collectTurnFacts({ seq: 0, eventAt() {} }, 1), null);
});

test('collectTurnFacts：空文本的 user/message 不算真人请求', () => {
  const session = fakeSession([turnStart(3), userMsg('   ')]);
  const facts = collectTurnFacts(session, 3);
  assert.equal(facts.real.length, 0);
});

test('CE6：纯图片的 user/message 要算一条真人消息', () => {
  const session = fakeSession([
    turnStart(3),
    {
      type: 'user/message',
      data: {
        role: 'user',
        content: [{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'xx' } }],
        source: { kind: 'user', form: 'prompt' },
      },
    },
  ]);
  const facts = collectTurnFacts(session, 3);
  assert.equal(facts.real.length, 1);
  assert.equal(facts.real[0].hasImage, true);
});

test('CE11：区间里有一条读不到时整体返回 null，不生成残缺台账', () => {
  const events = [turnStart(5), userMsg('解释第五题'), userMsg('时间上下文', 'time-context')];
  const session = {
    get seq() {
      return events.length;
    },
    eventAt(index) {
      // 模拟中间某条事件读失败
      if (index === 2) return undefined;
      return events[index];
    },
  };
  assert.equal(collectTurnFacts(session, 5), null, '宁可这一步不注入，也不能断言错误事实');
});

/* ------------------------------------------------------------------ *
 * findPreviousSubstantive
 * ------------------------------------------------------------------ */
test('findPreviousSubstantive：跳过空指代与注入，找到上一条实质请求', () => {
  const session = fakeSession([
    turnStart(30),
    userMsg('把马原 D2 第五题的解析补完整'),
    turnStart(31),
    userMsg('继续'),
    userMsg('时间上下文', 'time-context'),
    turnStart(32),
    userMsg('好的'),
  ]);

  const prev = findPreviousSubstantive(session, 32);
  assert.ok(prev);
  assert.equal(prev.turn, 30);
  assert.equal(prev.text, '把马原 D2 第五题的解析补完整');
});

test('findPreviousSubstantive：没有更早的实质请求时返回 null', () => {
  const session = fakeSession([turnStart(1), userMsg('继续')]);
  assert.equal(findPreviousSubstantive(session, 2), null);
});

test('CE12：上一轮是「解这题」+ 图片时，锚点要指向它而不是更早的长请求', () => {
  const session = fakeSession([
    turnStart(20),
    userMsg('把整章复习计划从头到尾重新安排一遍，每天都要有练习和答案'),
    turnStart(21),
    {
      type: 'user/message',
      data: {
        role: 'user',
        content: [{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'xx' } }],
        source: { kind: 'user', form: 'prompt' },
      },
    },
    turnStart(22),
    userMsg('继续'),
  ]);
  const prev = findPreviousSubstantive(session, 22);
  assert.ok(prev);
  assert.equal(prev.turn, 21, '图片本身就是实质内容');
});

test('CE12：一串「继续」不算实质请求', () => {
  const session = fakeSession([
    turnStart(1),
    userMsg('继续继续继续继续继续继续'),
    turnStart(2),
    userMsg('继续'),
  ]);
  assert.equal(findPreviousSubstantive(session, 2), null);
});

/* ------------------------------------------------------------------ *
 * realFromDecision
 * ------------------------------------------------------------------ */
test('realFromDecision：只认 source.kind === "user"', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: '真人的话' }], source: { kind: 'user' } },
    { role: 'user', content: [{ type: 'text', text: '注入的话' }], source: { kind: 'time-context' } },
    { role: 'assistant', content: [{ type: 'text', text: '模型的' }] },
  ];
  assert.deepEqual(realFromDecision(messages).map((item) => item.text), ['真人的话']);
  assert.deepEqual(realFromDecision(undefined), []);
});

test('realFromDecision：纯图片的真人消息也要带出来', () => {
  const messages = [
    {
      role: 'user',
      content: [{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'xx' } }],
      source: { kind: 'user' },
    },
  ];
  const out = realFromDecision(messages);
  assert.equal(out.length, 1);
  assert.equal(out[0].hasImage, true);
});

/* ------------------------------------------------------------------ *
 * apply：端到端（假 ctx）
 * ------------------------------------------------------------------ */
function fakeCtx() {
  const handlers = [];
  return {
    handlers,
    on(name, handler, opts) {
      handlers.push({ name, handler, opts });
    },
  };
}

test('apply：注册 agent/pre-step 且 prepend', () => {
  const ctx = fakeCtx();
  apply(ctx, { log: false });
  assert.equal(ctx.handlers.length, 1);
  assert.equal(ctx.handlers[0].name, 'agent/pre-step');
  assert.equal(ctx.handlers[0].opts.prepend, true);
});

test('apply：enabled=false 时不注册任何钩子', () => {
  const ctx = fakeCtx();
  apply(ctx, { enabled: false, log: false });
  assert.equal(ctx.handlers.length, 0);
});

async function runHook(ctx, payload, decision) {
  const { handler } = ctx.handlers[0];
  return handler(payload, async () => decision);
}

test('apply：第 1 步把台账追加到 decision.messages 末尾', async () => {
  const ctx = fakeCtx();
  apply(ctx, { log: false });
  const session = fakeSession([
    turnStart(8),
    userMsg('解释 D2 第五题'),
    userMsg('时间上下文', 'time-context'),
  ]);
  const decision = { kind: 'run', messages: [{ role: 'assistant', content: [] }] };
  const out = await runHook(ctx, { agent: { session }, turn: 8, step: 1 }, decision);

  assert.equal(out.messages.length, 2);
  const injected = out.messages[1];
  assert.equal(injected.role, 'user');
  assert.equal(injected.source.kind, 'source-ledger', '绝不能是 "user"');
  assert.equal(injected.source.form, 'snapshot');
  assert.ok(injected.content[0].text.includes('解释 D2 第五题'));
  assert.ok(typeof injected.id === 'string' && injected.id.length > 10);
});

test('apply：同一轮第 2 步不重复注入', async () => {
  const ctx = fakeCtx();
  apply(ctx, { log: false });
  const session = fakeSession([turnStart(9), userMsg('解释第五题')]);
  const decision = { kind: 'run', messages: [] };

  const first = await runHook(ctx, { agent: { session }, turn: 9, step: 1 }, decision);
  const second = await runHook(ctx, { agent: { session }, turn: 9, step: 2 }, decision);

  assert.equal(first.messages.length, 1);
  assert.equal(second.messages.length, 0);
});

test('apply：decision.kind === "reject" 时原样放行', async () => {
  const ctx = fakeCtx();
  apply(ctx, { log: false });
  const session = fakeSession([turnStart(2), userMsg('做点什么')]);
  const out = await runHook(ctx, { agent: { session }, turn: 2, step: 1 }, { kind: 'reject', reason: 'x' });
  assert.equal(out.kind, 'reject');
  assert.equal(out.messages, undefined);
});

test('apply：钩子内部抛错也不能影响宿主（原样放行）', async () => {
  const ctx = fakeCtx();
  apply(ctx, { log: false });
  const broken = {
    seq: 5,
    eventAt() {
      throw new Error('磁盘坏了');
    },
  };
  const decision = { kind: 'run', messages: [] };
  const out = await runHook(ctx, { agent: { session: broken }, turn: 5, step: 1 }, decision);
  assert.equal(out, decision);
});

test('apply：压缩之后的下一步会补一次台账', async () => {
  const ctx = fakeCtx();
  apply(ctx, { log: false });
  const events = [turnStart(12), userMsg('把第五题讲完'), toolCall(12, 1, 'read')];
  const session = fakeSession(events);
  const decision = { kind: 'run', messages: [] };

  const step1 = await runHook(ctx, { agent: { session }, turn: 12, step: 1 }, decision);
  assert.equal(step1.messages.length, 1);

  // 第 2 步压缩，压缩把第 1 步插的台账一起吃掉了
  events.push(toolCall(12, 2, 'compress'));
  const step3 = await runHook(ctx, { agent: { session }, turn: 12, step: 3 }, decision);
  assert.equal(step3.messages.length, 1, '压缩后必须补一次');
  assert.ok(step3.messages[0].content[0].text.includes('把第五题讲完'));

  // 第 4 步不再重复
  const step4 = await runHook(ctx, { agent: { session }, turn: 12, step: 4 }, decision);
  assert.equal(step4.messages.length, 0);
});

test('apply：不同会话各自记账，互不干扰', async () => {
  const ctx = fakeCtx();
  apply(ctx, { log: false });
  const a = fakeSession([turnStart(1), userMsg('会话 A 的请求')]);
  const b = fakeSession([turnStart(1), userMsg('会话 B 的请求')]);
  const decision = { kind: 'run', messages: [] };

  const outA = await runHook(ctx, { agent: { session: { ...a, id: 'A' } }, turn: 1, step: 1 }, decision);
  const outB = await runHook(ctx, { agent: { session: { ...b, id: 'B' } }, turn: 1, step: 1 }, decision);

  assert.ok(outA.messages[0].content[0].text.includes('会话 A 的请求'));
  assert.ok(outB.messages[0].content[0].text.includes('会话 B 的请求'));
});
