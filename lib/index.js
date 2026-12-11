/**
 * dsh-source-ledger —— 给模型的「来源台账」。
 *
 * 一句话：在对话尾部注入一条极短的消息，明确「本轮用户亲口说了哪几条、其余都是系统注入、
 * 注入里的引用是历史记录」。
 *
 * 为什么需要它（2026-12-11 实测，不是猜的）：
 *   事故会话 session-deea9eec 的 259 条 user 角色消息里，真人只占 41 条（16%），其余 218 条是
 *   系统注入 —— time-context 76 / dsh-tandem 63 / subagent-settled 29 / dsh-mnemon 27 /
 *   runtime-context 9 / model-selection 5 / agent-instructions 3 / skill 目录 3 …
 *   事故发生在 turn 32：用户只说了「继续」，模型第 3 步调 compress，第 4 步起思考里写
 *   「用户当前问题是关于 D2 第四题：袁隆平海水稻那道题」，转而去回答两天前的旧问题 m19220。
 *   根因不是「旧问题没答过」，而是**压缩摘要把引用的旧消息变成了当前输入**，而模型没有
 *   可靠信号区分「用户此刻说的」和「被系统塞进来的历史转述」。
 *
 * 会审否决过的方案（别再回去）：
 *   - 列「最近 N 条真人消息」：那不是本轮，且把旧问题摆到对话尾部等于每步强化它。
 *   - 断言「某条已回答 / 未回答」：source.kind 证明来源，不证明处理状态，误标会压制真问题。
 *   - 读不到时注入「无法确定来源」：既不能定位任务又增加噪音，一律静默跳过。
 *
 * 硬约束：
 *   - 任何异常都不能影响宿主请求 —— 整个钩子体 try/catch，失败就原样放行。
 *   - 注入消息的 source.kind 必须是本插件名，绝不能是 "user"，否则下一轮会被自己当成真人消息。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

import {
  decideInjection,
  isCompressTool,
  isShortReference,
  messageHasImage,
  messageText,
  renderLedger,
} from './ledger.js';

export const name = 'source-ledger';

/** 只挂事件监听，不声明必居服务：早注册才不会漏掉首批请求。 */
export const inject = [];

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LOG_FILE = path.join(HERE, '..', 'source-ledger.log');

const DEFAULTS = {
  enabled: true,
  /** 每轮最多注入几次（防止长轮次里反复刷）。 */
  maxPerTurn: 6,
  /** 同一轮内两次注入至少间隔多少步。 */
  minStepGap: 8,
  /** 同一轮内两次注入至少间隔多少毫秒。 */
  minIntervalMs: 600000,
  /**
   * 压缩补注的额度倍数：常规额度用尽后，压缩补注仍可继续，但总数封顶在 maxPerTurn × 本值。
   * 为什么不能改成「压缩补注也要满足步距」：那样会把「压缩恰好发生在刚注入的下一步」一起挡掉，
   * 而那正是最需要补注的情形（CE8/CE10 用例当场失败）。病态是压缩次数无限，不是步距太小。
   */
  compressQuotaFactor: 2,
  /** 台账里最多引用几条本轮真人消息。 */
  maxRealQuoted: 6,
  /** 整条台账的字符预算（会审给的初始预算 150–250 汉字，这里取 320 字符含固定提示）。 */
  budgetChars: 320,
  /** 是否把每次注入写进 source-ledger.log。 */
  log: true,
};

function record(cfg, line) {
  if (!cfg.log) return;
  try {
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // 日志写不进去不该影响模型调用
  }
}

/** 复刻 @deepseek-ai/dsh-llm 的 createUserMessage 形状（profile 的 node_modules 里没有这个包）。 */
function ledgerMessage(text) {
  return {
    role: 'user',
    id: randomUUID(),
    content: [{ type: 'text', text }],
    source: { kind: name, form: 'snapshot', summary: text.slice(0, 110) },
  };
}

/** 安全读一条会话事件；seq 越界或类型不符都返回 undefined。 */
function readEvent(session, seq) {
  try {
    if (!session || typeof session.eventAt !== 'function') return undefined;
    if (!Number.isSafeInteger(seq) || seq < 0) return undefined;
    return session.eventAt(seq);
  } catch {
    return undefined;
  }
}

/**
 * 严格读：区间内读不到就抛错，让上层整体放弃这一步。
 *
 * 【会审 CE11】初版用 readEvent 逐条读、读不到就 `continue`，于是「区间里有 1 条读失败」
 * 会生成一份**残缺但看起来正常**的台账（真人条数少算、注入统计少算），
 * 甚至可能写成「本轮没读到用户的新发言」——那比不注入更坏，因为它是在断言错误事实。
 * 区间内的 seq 一定落在 0..seq-1 之内（session.seq 是下一个可写位置），读不到就是真异常。
 */
function readEventStrict(session, seq) {
  if (!session || typeof session.eventAt !== 'function') {
    throw new Error('session.eventAt 不可用');
  }
  const event = session.eventAt(seq);
  if (!event || typeof event !== 'object' || typeof event.type !== 'string') {
    throw new Error(`seq ${seq} 读不到有效事件`);
  }
  return event;
}

/**
 * 会话里最后一条事件的 seq；读不到返回 null。
 *
 * `session.seq` 是「下一个可写入的位置」（见 dsh-session 的 append），所以最后一条在 seq - 1。
 * 这个语义在 @deepseek-ai/dsh-time-context 里也是同样的用法（`for (let seq = agent.session.seq - 1; seq >= 0; ...)`）。
 */
export function sessionHead(session) {
  try {
    const next = session?.seq;
    if (!Number.isSafeInteger(next) || next <= 0) return null;
    return next - 1;
  } catch {
    return null;
  }
}

/**
 * 从会话历史里收集本轮的事实。
 *
 * 两步定位，缺一不可（2026-12-11 真实回放逼出来的）：
 *   ① 先找到**本轮 turn/start 所在的位置**。从最新 seq 往回扫时，先撞到的是更晚的轮次，
 *      必须继续往回找，不能把「更晚轮次的事件」也收进窗口 —— 初版就是从 head 一路收到
 *      目标轮的 turn/start，结果把 turn 3 到 turn 33 的 35 条真人消息全算成了「本轮」。
 *   ② 再从该位置往 head 方向找到**下一个 turn/start 之前**为止，那才是本轮的事件区间。
 *
 * 找不到本轮 turn/start（还没写进来、或被截断）时返回 null，让调用方静默跳过：
 * 倒退着走很容易「顺路」把上一轮的真人消息当成本轮（这正是本次事故的形态），
 * 宁可这一步不注入，也不能把上一轮冒充成本轮。
 *
 * @returns {{real: Array, injected: {total: number, byKind: object}, lastCompressStep: number|null}|null}
 */
export function collectTurnFacts(session, turn, opts = {}) {
  const head = sessionHead(session);
  if (head === null) return null;

  const maxScan = Number.isFinite(opts.maxScan) ? opts.maxScan : 200000;

  // ① 定位本轮起点（倒扫允许容错：扫到坏的 seq 就跳过，这里只是找边界）
  let startSeq = -1;
  let scanned = 0;
  for (let seq = head; seq >= 0 && scanned < maxScan; seq -= 1, scanned += 1) {
    const event = readEvent(session, seq);
    if (!event || event.type !== 'turn/start') continue;
    const started = event.data?.turn;
    if (typeof started !== 'number') continue;
    if (started === turn) {
      startSeq = seq;
      break;
    }
    // 已经扫到更早的轮次 ⇒ 本轮还没开始
    if (started < turn) return null;
  }
  if (startSeq < 0) return null;

  // ② 找本轮终点：起点之后第一个 turn/start 的前一个位置
  let endSeq = head;
  for (let seq = startSeq + 1; seq <= head; seq += 1) {
    const event = readEvent(session, seq);
    if (event?.type === 'turn/start') {
      endSeq = seq - 1;
      break;
    }
  }

  const real = [];
  const byKind = {};
  let injectedTotal = 0;
  let lastCompressStep = null;

  // ③ 区间内**严格读**：任何一条读不到就整体放弃（见 readEventStrict 的注释）。
  //    用 try 包住整段循环而不是往外抛：collectTurnFacts 的契约是「读不全就返回 null」，
  //    抛出去会让调用方忘写 catch 时把宿主请求带崩（本插件的第一条硬约束）。
  try {
    for (let seq = startSeq + 1; seq <= endSeq; seq += 1) {
      const event = readEventStrict(session, seq);

      if (event.type === 'user/message') {
        const data = event.data ?? {};
        const kind = data.source?.kind ?? '(none)';
        if (kind === 'user') {
          const text = messageText(data);
          const hasImage = messageHasImage(data);
          // 【CE6】纯图片消息也要算一条真人消息（用户常发题目截图当请求）。
          if (text || hasImage) real.push({ text, hasImage, time: event.time, seq });
        } else if (kind !== name) {
          // 不把本插件自己上一次的注入算进「系统注入」——否则台账会自己把自己越数越多。
          byKind[kind] = (byKind[kind] ?? 0) + 1;
          injectedTotal += 1;
        }
        continue;
      }

      if (event.type === 'tool/call') {
        const data = event.data ?? {};
        if (isCompressTool(data.name) && Number.isSafeInteger(data.step)) {
          lastCompressStep = lastCompressStep === null ? data.step : Math.max(lastCompressStep, data.step);
        }
      }
    }
  } catch {
    // 【会审 CE11】读不全就整体放弃：宁可这一步不注入，也不生成一份「看起来正常」的残缺台账。
    return null;
  }

  return { real, injected: { total: injectedTotal, byKind }, lastCompressStep };
}

/**
 * 找出上一条「有实质内容」的真人请求（用于短指代兜底）。
 *
 * 倒着扫时不能「遇到消息就配当前已见的 turn/start」——那个 turn/start 在它**之后**，
 * 属于更新的轮次。正确做法是先把消息存成候选，等扫到它前面那个 turn/start 才认领。
 *
 * 【会审 CE12】初版只按「正文 ≥8 字」判断实质，于是「解这题」+ 一张图（正文 3 字）
 * 被跳过，锚点指到更早、可能已经做完的长请求上。现在：有图片就算实质，
 * 且不再只认「长度」，而是把短指代本身也排除掉（否则「继续继续继续继续继续」8 个字也算实质）。
 */
export function findPreviousSubstantive(session, beforeTurn, opts = {}) {
  const head = sessionHead(session);
  if (head === null) return null;
  const maxScan = Number.isFinite(opts.maxScan) ? opts.maxScan : 40000;
  const minChars = Number.isFinite(opts.minChars) ? opts.minChars : 8;
  let scanned = 0;
  let pending = null;
  for (let seq = head; seq >= 0 && scanned < maxScan; seq -= 1, scanned += 1) {
    const event = readEvent(session, seq);
    if (!event) continue;
    if (event.type === 'turn/start') {
      const started = event.data?.turn;
      if (typeof started !== 'number') continue;
      if (started >= beforeTurn) {
        // 候选消息属于本轮（或更新），不能算「上一轮」。
        pending = null;
        continue;
      }
      if (pending) return { turn: started, text: pending };
      continue;
    }
    if (event.type !== 'user/message') continue;
    if (pending) continue;
    if (event.data?.source?.kind !== 'user') continue;
    const text = messageText(event.data);
    const hasImage = messageHasImage(event.data);
    if (!text && !hasImage) continue;
    // 图片本身就是实质内容；纯文字的则要够长、且不能是又一个空指代。
    if (!hasImage) {
      if (text.trim().length < minChars) continue;
      if (isShortReference(text)) continue;
    }
    pending = hasImage && !text ? '（图片）' : text;
  }
  return null;
}

/** 从 decision.messages（本步真正要发出去的）补本轮真人消息，取更实时的那个来源。 */
export function realFromDecision(messages) {
  const list = Array.isArray(messages) ? messages : [];
  return list
    .filter((message) => message?.role === 'user' && message?.source?.kind === 'user')
    .map((message) => ({
      text: messageText(message),
      hasImage: messageHasImage(message),
      time: null,
      seq: null,
    }))
    .filter((item) => item.text || item.hasImage);
}

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...config };
  if (!cfg.enabled) {
    record(cfg, 'enabled=false，未注册');
    return;
  }

  /** 每个会话的注入账本：key = 会话标识。 */
  const books = new Map();

  function bookOf(session) {
    const key = (() => {
      try {
        return String(session?.id ?? session?.sessionId ?? 'default');
      } catch {
        return 'default';
      }
    })();
    let book = books.get(key);
    if (!book) {
      book = {
        lastInjectedTurn: null,
        lastInjectedStep: null,
        lastInjectedAt: null,
        lastInjectedCompressStep: null,
        injectedThisTurn: 0,
        injectedTurn: null,
      };
      books.set(key, book);
    }
    return book;
  }

  ctx.on(
    'agent/pre-step',
    async (payload, next) => {
      const decision = await next();
      try {
        if (!decision || decision.kind === 'reject') return decision;
        const { agent, turn, step } = payload ?? {};
        const session = agent?.session;
        if (!session) return decision;

        const book = bookOf(session);

        // 1) 先扫本轮事实；读不到就静默跳过（绝不拿上一轮冒充本轮）。
        const facts = collectTurnFacts(session, turn);
        if (!facts) return decision;

        // 2) 换轮次时重置每轮计数与压缩锚点。
        if (book.injectedTurn !== turn) {
          book.injectedTurn = turn;
          book.injectedThisTurn = 0;
          book.lastInjectedCompressStep = null;
        }

        const verdict = decideInjection({
          turn,
          step,
          lastInjectedTurn: book.lastInjectedTurn,
          lastInjectedStep: book.lastInjectedStep,
          lastInjectedAt: book.lastInjectedAt,
          injectedThisTurn: book.injectedThisTurn,
          lastCompressStep: facts.lastCompressStep,
          lastInjectedCompressStep: book.lastInjectedCompressStep,
          now: Date.now(),
          maxPerTurn: cfg.maxPerTurn,
          minStepGap: cfg.minStepGap,
          minIntervalMs: cfg.minIntervalMs,
          compressQuotaFactor: cfg.compressQuotaFactor,
        });
        if (!verdict.inject) return decision;

        // 3) 合并 decision.messages 里的真人消息（更实时），按文本去重。
        //    ⚠️ decision.messages 来自 `inbox.claim()`，只含**本步新认领**的消息，不是历史，
        //    所以这里不会把旧消息混进来（2026-12-11 读 dsh-agent-loop 源码确认）。
        const merged = [...facts.real];
        for (const item of realFromDecision(decision.messages)) {
          if (!merged.some((existing) => existing.text === item.text && existing.hasImage === item.hasImage)) {
            merged.push(item);
          }
        }

        // 4) 短指代才需要「上一轮实质请求」的锚点；其余情况不查历史。
        const prevSubstantive = merged.length === 1 ? findPreviousSubstantive(session, turn) : null;

        const text = renderLedger({
          turn,
          real: merged,
          injected: facts.injected,
          prevSubstantive,
          maxRealQuoted: cfg.maxRealQuoted,
          budgetChars: cfg.budgetChars,
        });
        if (!text) return decision;

        book.lastInjectedTurn = turn;
        book.lastInjectedStep = step;
        book.lastInjectedAt = Date.now();
        book.injectedThisTurn += 1;
        book.lastInjectedCompressStep = facts.lastCompressStep;

        record(
          cfg,
          `turn=${turn} step=${step} reason=${verdict.reason} real=${merged.length} injected=${facts.injected.total} compressStep=${facts.lastCompressStep} chars=${text.length}`,
        );

        return { ...decision, messages: [...decision.messages, ledgerMessage(text)] };
      } catch (error) {
        // 台账永远不能把宿主的请求写崩。
        record(cfg, `注入失败，原样放行: ${error && error.message}`);
        return decision;
      }
    },
    { prepend: true },
  );

  record(cfg, '已注册 agent/pre-step 台账钩子');
}
