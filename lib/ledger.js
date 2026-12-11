/**
 * 来源台账（source ledger）的纯函数层：把「本轮用户到底说了什么」渲染成一段极短文本，
 * 并给出「这一步该不该注入」的节流决策。
 *
 * 这里刻意不碰任何宿主对象（agent / session / ctx），全部是纯函数，方便单测与回放。
 *
 * 为什么需要它（2026-12-11 实测，不是猜的）：
 *   会话 session-deea9eec 的 259 条 user 角色消息里，真人只占 41 条，其余 218 条是系统注入
 *   （time-context 76 / dsh-tandem 63 / subagent-settled 29 / dsh-mnemon 27 / runtime-context 9 …）。
 *   事故发生在 turn 32：用户只说了「继续」，模型在第 3 步调 compress，第 4 步起思考里写
 *   「用户当前问题是关于 D2 第四题：袁隆平海水稻那道题」，转而去回答两天前的旧问题。
 *   ⇒ 压缩摘要把「引用的旧消息」变成了「当前输入」，而模型没有可靠信号区分二者。
 *
 * ⚠️ 这份实现是 GPT 会审 verdict=fail 之后按五条反例改的，改动点都标了【会审 CE*】。
 *    别再改回去，尤其是「截断只取首句」和「注入一律不用管」这两条。
 */

/** 用户只发这些词时，本轮自身没有可执行内容，需要靠上一轮实质请求补齐。 */
export const SHORT_REFERENCES = new Set([
  '继续',
  '继续吧',
  '接着',
  '接着来',
  '往下',
  '下一步',
  '好',
  '好的',
  '好滴',
  '行',
  '行吧',
  '可以',
  '可以了',
  '对',
  '是',
  '嗯',
  '嗯嗯',
  '收到',
  '明白',
  '懂了',
  '开始',
  '做吧',
  '干吧',
  '弄吧',
  '来吧',
  '上吧',
  '走起',
  'ok',
  'okay',
  'go',
]);

const PUNCT = /[\s，。、！？；：""''（）【】…—~!?,.;:()[\]{}"'`\-_/\\|·]+/g;

/** 去掉标点与空白，用于判断短指代。 */
export function normalizeText(text) {
  return String(text ?? '').replace(PUNCT, '');
}

/** 这条消息是不是「继续 / 好 / 嗯」这类没有自身内容的短指代。 */
export function isShortReference(text) {
  const normalized = normalizeText(text);
  if (!normalized) return false;
  return SHORT_REFERENCES.has(normalized.toLowerCase());
}

/**
 * 压缩一段用户原话，**保留头尾**。
 *
 * 【会审 CE1】不能只取首句：用户常把否定放在前面、真正的请求放在后面
 * （「别回答海水稻了，现在解释 D2 第五题」），首句截断会把请求整段丢掉，
 * 而留在台账里的反而是被否定的旧目标 —— 比不注入更糟。
 * 所以这里保留开头 60% 与结尾 40%，中间省略。
 */
export function clipMiddle(text, maxChars = 120) {
  const raw = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return '';
  if (raw.length <= maxChars) return raw;
  const headLen = Math.ceil((maxChars - 1) * 0.6);
  const tailLen = Math.max(1, maxChars - 1 - headLen);
  return `${raw.slice(0, headLen)}…${raw.slice(-tailLen)}`;
}

/** 从一批消息里抽出可读正文（只取 text 块，忽略图片等）。 */
export function messageText(message) {
  const content = Array.isArray(message?.content) ? message.content : [];
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

/** 把注入来源按条数从多到少排成一行，最多列 limit 种。 */
export function describeInjected(byKind, limit = 4) {
  const entries = Object.entries(byKind ?? {})
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit);
  return entries.map(([kind, count]) => (count > 1 ? `${kind}×${count}` : kind)).join(' ');
}

/**
 * 渲染本步的来源台账。
 *
 * 文案的四条硬约束（都是会审反例逼出来的）：
 *   1. 【CE3】不能写成「引用一律不用管」——用户此刻明确要求重讲旧问题，那是当前指令。
 *   2. 【CE5】不能写成「注入一律不用管」——注入里可能有子代理刚返回的结果、当前约束、阻塞通知。
 *   3. 【CE4】读不到本轮真人消息时，不许断言「用户没说话」（可能只是还没写入），只能说「没读到」。
 *   4. 【CE2】本轮真人消息要全列（上限 6 条），不能只列最后一条 —— 同一轮常连发题目 + 图片说明 + 纠正。
 *
 * 预算（会审给的「150–250 汉字作初始预算，但必须含整个列表和固定提示」）：
 *   固定提示行压到约 130 字符，剩下的按条数动态分给引用，总量封在 budgetChars（默认 320）。
 *   真实回放显示：不设预算时单轮可到 545 字符，那是每步都要重付的固定成本。
 *
 * @param input.turn - 当前轮次号
 * @param input.real - 本轮真人消息 [{ text, time }]
 * @param input.injected - 本轮注入统计 { total, byKind }
 * @param input.prevSubstantive - 上一条实质真人请求 { turn, text }，用于短指代兜底
 * @param input.maxRealQuoted - 最多引用几条真人消息（默认 6）
 * @param input.quoteChars - 每条引用的上限（默认 120，实际会被总预算再压）
 * @param input.budgetChars - 整条台账的字符预算（默认 320；传 0 表示不限制）
 * @returns 台账文本；返回 null 表示「什么都不该注入」
 */
export function renderLedger(input) {
  const turn = input?.turn;
  const real = Array.isArray(input?.real)
    ? input.real.filter((item) => String(item?.text ?? '').trim())
    : [];
  const injected = input?.injected ?? { total: 0, byKind: {} };
  const injectedTotal = Number(injected.total) || 0;
  const maxRealQuoted = Number.isFinite(input?.maxRealQuoted) ? input.maxRealQuoted : 6;
  const quoteChars = Number.isFinite(input?.quoteChars) ? input.quoteChars : 120;
  const budgetChars = Number.isFinite(input?.budgetChars) ? input.budgetChars : 320;

  // 既没有真人消息、也没有注入记录 ⇒ 多半是读历史失败，静默跳过，绝不冒充本轮。
  if (real.length === 0 && injectedTotal === 0) return null;

  const lines = [];
  const shown = real.slice(0, maxRealQuoted);

  if (real.length === 0) {
    // 【CE4】不断言「用户没说话」，只陈述「没读到」。
    lines.push(
      `[来源台账 turn ${turn}] 本轮没读到用户的新发言（可能自动继续，也可能尚未写入）。`,
      '若是自动继续：接着上一轮未完事项做，不要另起一个新题目。',
    );
  } else {
    lines.push(`[来源台账 turn ${turn}] 本轮用户亲口说的共 ${real.length} 条：`);
  }

  if (injectedTotal > 0) {
    const kinds = describeInjected(injected.byKind);
    lines.push(
      `另有 ${injectedTotal} 条 user 消息是系统注入（${kinds}），不是用户此刻说的话。`,
      // 【CE5】注入不等于「可以不管」。
      '注入里的当前结果、约束、阻塞通知照常处理；只有转述「用户说过的话」和 mNNNNN 引用属于历史。',
    );
  }

  if (real.length > 0) {
    // 【CE3】明确留出「用户此刻就是要重讲旧题」这条路。
    lines.push('目标以上面的真人消息为准；用户此刻若要求重讲或重答某个旧问题，那就是当前指令，照做。');
  }

  const prev = input?.prevSubstantive;
  const shortRef = real.length === 1 && isShortReference(real[0].text);
  if (shortRef && prev && String(prev.text ?? '').trim()) {
    lines.push(`「${normalizeText(real[0].text)}」是短指代 → 接续 turn ${prev.turn}：「${clipMiddle(prev.text, 70)}」`);
  }

  // 预算分配：先按「最后一条给足、更早的均分」估一版，再用实测长度收口。
  // 真实回放显示 turn 2 有 4 条长消息，只靠估算会把总量顶到 346 字符 —— 估算永远会差，
  // 所以最后一步必须**实测再缩**，不能信公式。
  const buildQuotes = (lastLimit, earlierLimit) => {
    const rows = shown.map((item, index) => {
      const limit = index === shown.length - 1 ? lastLimit : earlierLimit;
      return `  · 「${clipMiddle(item.text, limit)}」`;
    });
    if (real.length > shown.length) rows.push(`  （另有 ${real.length - shown.length} 条未列出，仍属本轮）`);
    return rows;
  };

  if (real.length > 0) {
    let lastLimit = quoteChars;
    let earlierLimit = quoteChars;
    if (budgetChars > 0) {
      const overhead = lines.join('\n').length + shown.length * 5 + 20;
      const remaining = Math.max(0, budgetChars - overhead);
      const earlierCount = shown.length - 1;
      const lastShare = earlierCount > 0 ? Math.ceil(remaining * 0.4) : remaining;
      lastLimit = Math.max(28, Math.min(quoteChars, lastShare));
      if (earlierCount > 0) {
        earlierLimit = Math.max(28, Math.min(quoteChars, Math.floor((remaining - lastLimit) / earlierCount)));
      }

      // 实测收口：仍超预算就按比例缩，下限 20 字（再短就失去辨识度，宁可超一点）。
      for (let guard = 0; guard < 12; guard += 1) {
        const candidate = [...lines.slice(0, 1), ...buildQuotes(lastLimit, earlierLimit), ...lines.slice(1)];
        const length = candidate.join('\n').length;
        if (length <= budgetChars || (lastLimit <= 20 && earlierLimit <= 20)) break;
        const ratio = Math.max(0.6, budgetChars / length);
        lastLimit = Math.max(20, Math.floor(lastLimit * ratio));
        earlierLimit = Math.max(20, Math.floor(earlierLimit * ratio));
      }
    }

    // 引用要紧跟在标题行后面
    lines.splice(1, 0, ...buildQuotes(lastLimit, earlierLimit));
  }

  return lines.join('\n');
}

/**
 * 节流决策：这一步要不要注入台账。
 *
 * 为什么不是「每轮第 1 步注入一次就够」：事故发生在 turn 32 的第 4 步，也就是压缩之后 ——
 * 第 1 步的锚点已经被压缩吃掉了。所以「压缩后必须补一次」是硬需求。
 *
 * 压缩的判据用「本轮最后一次 compress 发生在第几步」而不是累计计数：tool/call 事件自带
 * turn/step（实测 seq23023 是 turn 32 step 3 的 compress），直接比 step 就够，不必维护计数器。
 *
 * @param input.turn / input.step - 当前轮次与步号
 * @param input.lastInjectedTurn / lastInjectedStep / lastInjectedAt - 上次注入的位置与时间
 * @param input.injectedThisTurn - 本轮已注入次数
 * @param input.lastCompressStep - 本轮最后一次压缩发生在第几步（无则 null）
 * @param input.lastInjectedCompressStep - 上次注入时已知的本轮最后压缩步（无则 null）
 * @returns { inject: boolean, reason: string }
 */
export function decideInjection(input) {
  const {
    turn,
    step,
    lastInjectedTurn = null,
    lastInjectedStep = null,
    lastInjectedAt = null,
    injectedThisTurn = 0,
    lastCompressStep = null,
    lastInjectedCompressStep = null,
    now = Date.now(),
    maxPerTurn = 6,
    minStepGap = 8,
    minIntervalMs = 600000,
  } = input ?? {};

  if (injectedThisTurn >= maxPerTurn) return { inject: false, reason: 'turn-cap' };
  if (step === 1) return { inject: true, reason: 'turn-start' };
  // 压缩之后必须补：台账本身也会被折叠进摘要，不补就等于没有。
  if (lastCompressStep !== null && lastCompressStep !== lastInjectedCompressStep) {
    return { inject: true, reason: 'after-compress' };
  }
  if (lastInjectedTurn === turn && lastInjectedStep !== null && step - lastInjectedStep >= minStepGap) {
    return { inject: true, reason: 'step-gap' };
  }
  if (lastInjectedAt !== null && now - lastInjectedAt >= minIntervalMs) {
    return { inject: true, reason: 'time-gap' };
  }
  return { inject: false, reason: 'throttled' };
}

/** 工具名里带这些词的，视为「把上下文折叠掉」的操作。 */
const COMPRESS_TOOL = /compress|compact|fold|summari[sz]e/i;

/** 这个工具名是不是压缩类操作。 */
export function isCompressTool(toolName) {
  return typeof toolName === 'string' && COMPRESS_TOOL.test(toolName);
}
