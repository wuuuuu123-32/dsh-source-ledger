/**
 * 真实事件回放：拿**事故会话自己**的事件流验证台账行为。
 *
 * 会审明确要求「用相同事件回放比较」，不接受手搓事件当作验收。所以这里直接读
 * `~/.dsh/sessions/**\/session.v4.jsonl.zstd`（多帧 zstd，逐帧解压后拼接），
 * 还原成 { type, data } 数组冒充 session，再跑 collectTurnFacts / renderLedger。
 *
 * 用法：
 *   node test/replay.mjs                 # 自动找最新会话
 *   node test/replay.mjs <会话目录>       # 指定会话
 *   node test/replay.mjs --turn 32        # 只看某一轮
 *
 * 找不到会话文件时**直接跳过并打印说明**，不假装通过。
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { collectTurnFacts, findPreviousSubstantive } from '../lib/index.js';
import { decideInjection, renderLedger } from '../lib/ledger.js';

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const SESSIONS_ROOT = 'C:/Users/123/.dsh/sessions';

/** 把多帧 zstd 文件解成 JSONL 行数组。 */
function readSessionFile(file) {
  const buf = fs.readFileSync(file);
  const starts = [];
  let cursor = 0;
  while (true) {
    const at = buf.indexOf(MAGIC, cursor);
    if (at < 0) break;
    starts.push(at);
    cursor = at + 4;
  }
  if (starts.length === 0) return [];
  const parts = [];
  for (let i = 0; i < starts.length; i += 1) {
    const from = starts[i];
    const to = i + 1 < starts.length ? starts[i + 1] : buf.length;
    try {
      parts.push(zlib.zstdDecompressSync(buf.subarray(from, to)));
    } catch {
      // 单帧坏了就跳过，不因一帧放弃整场
    }
  }
  return Buffer.concat(parts)
    .toString('utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

/** 找出最新的会话文件（可被参数覆盖）。 */
function locateSession(argv) {
  const explicit = argv.find((arg) => !arg.startsWith('--') && !/^\d+$/.test(arg));
  if (explicit && fs.existsSync(explicit)) {
    const stat = fs.statSync(explicit);
    if (stat.isFile()) return explicit;
    const inner = fs.readdirSync(explicit).find((name) => name.startsWith('session.'));
    return inner ? path.join(explicit, inner) : null;
  }
  let best = null;
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.startsWith('session.v4.jsonl')) {
        const { mtimeMs, size } = fs.statSync(full);
        if (size > 200_000 && (!best || mtimeMs > best.mtimeMs)) best = { file: full, mtimeMs, size };
      }
    }
  };
  walk(SESSIONS_ROOT);
  return best?.file ?? null;
}

/** 把 JSONL 行转成 session 形状（只实现 eventAt / seq）。 */
function toSession(rows) {
  // 第一行是 session 头，不是事件
  const events = rows.filter((row) => row && row.type && row.type !== 'session');
  return {
    seq: events.length,
    eventAt(index) {
      return events[index];
    },
    events,
  };
}

function textOf(message) {
  const content = Array.isArray(message?.content) ? message.content : [];
  return content
    .filter((block) => block?.type === 'text')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

function main() {
  const argv = process.argv.slice(2);
  const turnArgIndex = argv.indexOf('--turn');
  const onlyTurn = turnArgIndex >= 0 ? Number(argv[turnArgIndex + 1]) : null;

  const file = locateSession(argv);
  if (!file) {
    console.log('[skip] 没找到可用的会话文件，回放未执行。');
    process.exit(0);
  }
  console.log(`会话文件: ${file}`);
  const session = toSession(readSessionFile(file));
  console.log(`事件总数: ${session.events.length}`);

  // 列出所有轮次，以及每轮真人消息条数
  const turns = new Map();
  let current = null;
  for (const event of session.events) {
    if (event.type === 'turn/start') {
      current = event.data?.turn;
      if (typeof current === 'number' && !turns.has(current)) {
        turns.set(current, { real: 0, injected: 0, own: 0, compressSteps: [], realTexts: [] });
      }
      continue;
    }
    if (current === null) continue;
    const bucket = turns.get(current);
    if (!bucket) continue;
    if (event.type === 'user/message') {
      const kind = event.data?.source?.kind ?? '(none)';
      if (kind === 'user') {
        bucket.real += 1;
        const text = textOf(event.data);
        if (text) bucket.realTexts.push(text);
      } else if (kind === 'source-ledger') {
        // 插件自己上一次的注入：插件侧刻意不计入注入统计（否则台账会自己把自己越数越多），
        // 回放也必须同样排除，否则两边永远差「本轮已注入次数」那么多条。
        bucket.own += 1;
      } else {
        bucket.injected += 1;
      }
    }
    if (event.type === 'tool/call' && /compress/i.test(String(event.data?.name ?? ''))) {
      bucket.compressSteps.push(event.data?.step);
    }
  }

  const turnList = [...turns.keys()].sort((a, b) => a - b);
  console.log(`轮次数: ${turnList.length}`);

  const targets = onlyTurn !== null ? [onlyTurn] : turnList.filter((t) => turns.get(t).compressSteps.length > 0);
  console.log(`回放轮次: ${targets.join(', ') || '(无含压缩的轮次)'}\n`);

  let failures = 0;
  for (const turn of targets) {
    const facts = collectTurnFacts(session, turn);
    const bucket = turns.get(turn);

    console.log(`──────── turn ${turn} ────────`);
    console.log(`事件流统计: 真人 ${bucket.real} 条 / 注入 ${bucket.injected} 条 / 自己注入 ${bucket.own} 条 / 压缩步 ${bucket.compressSteps.join(',') || '无'}`);

    if (!facts) {
      console.log('collectTurnFacts 返回 null（读不到本轮边界，按设计应静默跳过）');
      if (bucket.real > 0) {
        console.log('  ⚠️ 但本轮确实有真人消息 —— 边界识别失败');
        failures += 1;
      }
      console.log('');
      continue;
    }

    console.log(`插件看到: 真人 ${facts.real.length} 条 / 注入 ${facts.injected.total} 条 / lastCompressStep=${facts.lastCompressStep}`);

    // 断言 1：插件统计的真人条数与事件流一致
    if (facts.real.length !== bucket.real) {
      console.log(`  ❌ 真人条数不符：插件 ${facts.real.length} vs 事件流 ${bucket.real}`);
      failures += 1;
    }
    // 断言 2：注入条数一致
    if (facts.injected.total !== bucket.injected) {
      console.log(`  ❌ 注入条数不符：插件 ${facts.injected.total} vs 事件流 ${bucket.injected}`);
      failures += 1;
    }
    // 断言 3：最后一条真人消息必须与事件流里本轮最后一条相同
    const lastReal = bucket.realTexts[bucket.realTexts.length - 1] ?? '';
    const pluginLast = facts.real[facts.real.length - 1]?.text ?? '';
    if (lastReal && pluginLast !== lastReal) {
      console.log(`  ❌ 最后一条真人消息不符:\n     事件流: ${lastReal.slice(0, 80)}\n     插件:   ${pluginLast.slice(0, 80)}`);
      failures += 1;
    }

    const prev = facts.real.length === 1 ? findPreviousSubstantive(session, turn) : null;
    const text = renderLedger({
      turn,
      real: facts.real,
      injected: facts.injected,
      prevSubstantive: prev,
    });
    console.log('--- 台账正文 ---');
    console.log(text ?? '(null，不注入)');
    console.log('--- 长度 ---');
    console.log(`${text?.length ?? 0} 字符`);

    // 注入决策：模拟第 1 步与「压缩后那一步」
    const step1 = decideInjection({ turn, step: 1 });
    const afterCompress = decideInjection({
      turn,
      step: (facts.lastCompressStep ?? 0) + 1,
      lastInjectedTurn: turn,
      lastInjectedStep: 1,
      lastInjectedCompressStep: null,
      lastCompressStep: facts.lastCompressStep,
    });
    console.log(`决策: 第1步=${step1.inject}(${step1.reason}) 压缩后=${afterCompress.inject}(${afterCompress.reason})`);
    console.log('');
  }

  console.log(failures === 0 ? '✅ 回放全部一致' : `❌ ${failures} 处不一致`);
  process.exit(failures === 0 ? 0 : 1);
}

main();
