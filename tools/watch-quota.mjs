#!/usr/bin/env node
/**
 * agy-lite-quota — Standalone lightweight terminal quota & context watcher.
 * Zero Electron injection, zero daemon, zero persistent DB; close terminal to free 100% memory.
 *
 * Usage:
 *   node watch-quota.mjs                     # Live watcher (5s active file stat, 300s agy usage)
 *   node watch-quota.mjs --once              # Single snapshot and exit
 *   node watch-quota.mjs --no-quota          # Watch active session context/steps only
 *   node watch-quota.mjs --interval 3 --quota-interval 600
 *
 * Hotkeys: [r] manual refresh, [q] / Ctrl+C quit
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const ARGS = process.argv.slice(2);
const ONCE = ARGS.includes('--once');
const NO_QUOTA = ARGS.includes('--no-quota');

function argNum(flag, fallback, minVal) {
  const idx = ARGS.indexOf(flag);
  if (idx === -1 || idx + 1 >= ARGS.length) return fallback;
  const n = Number(ARGS[idx + 1]);
  return Number.isFinite(n) && n >= minVal ? n : fallback;
}

function posNum(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

const POLL_MS = argNum('--interval', 5, 1) * 1000;
const QUOTA_MS = argNum('--quota-interval', 300, 60) * 1000;
const DISCOVER_MS = 30_000;
const TAIL_BYTES = 128 * 1024;
const THIRD_PARTY_RE = /(?:claude|opus|sonnet|haiku|\bgpt\b|gpt-|o1-|o3-|o4-|codex|astra)/i;

const THRESHOLDS = {
  gemini: { label: 'Gemini 池', warnTokens: 120_000, highTokens: 200_000, warnSteps: 80, highSteps: 140 },
  third_party: { label: 'Claude/GPT 第三方池', warnTokens: 60_000, highTokens: 100_000, warnSteps: 30, highSteps: 60 },
};

const BRAIN_DIR = process.env.AGY_BRAIN_DIR
  ? path.resolve(process.env.AGY_BRAIN_DIR)
  : path.join(os.homedir(), '.gemini', 'antigravity', 'brain');

function formatK(n) {
  if (n < 1000) return `${n}`;
  const k = n / 1000;
  return k >= 100 ? `${Math.round(k)}k` : `${Number(k.toFixed(1))}k`;
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '即将重置';
  const totalMin = Math.floor(ms / 60_000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h > 0 ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
}

function makeBar(ratio, width = 20) {
  const clamped = Math.max(0, Math.min(1, ratio));
  const filled = Math.round(clamped * width);
  return `[${'#'.repeat(filled)}${'-'.repeat(width - filled)}]`;
}

function findLatestTranscript(brainDir) {
  let entries;
  try {
    entries = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return null;
  }
  let best = null;
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const p = path.join(brainDir, e.name, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      const st = fs.statSync(p);
      if (!st.isFile() || st.size <= 0) continue;
      if (!best || st.mtimeMs > best.mtimeMs) {
        best = { id: e.name, path: p, mtimeMs: st.mtimeMs, size: st.size };
      }
    } catch {
      // Skip directories without transcript.jsonl
    }
  }
  return best;
}

function parseTranscriptTail(filePath, fileSize) {
  const t0 = performance.now();
  const readBytes = Math.min(fileSize, TAIL_BYTES);
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(readBytes);
    fs.readSync(fd, buf, 0, readBytes, fileSize - readBytes);
    const lines = buf.toString('utf8').split('\n');
    if (fileSize > readBytes && lines.length > 1) lines.shift();

    let model = '';
    let uncached = 0;
    let cacheRead = 0;
    let cacheCreate = 0;
    let totalTokens = 0;
    let outputTokens = 0;
    let stepIndex = 0;

    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line || line[0] !== '{') continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (!stepIndex && posNum(obj.step_index) > 0) {
        stepIndex = posNum(obj.step_index);
      }
      if (!model && typeof obj.model === 'string' && obj.model.trim()) {
        model = obj.model.trim();
      }
      if (totalTokens === 0) {
        const s = obj.usage && typeof obj.usage === 'object' ? obj.usage : obj;
        const u = posNum(s.input_tokens ?? s.inputTokens ?? s.prompt_tokens ?? s.promptTokenCount);
        const cr = posNum(s.cache_read_tokens ?? s.cache_read_input_tokens ?? s.cacheReadInputTokens);
        const cc = posNum(s.cache_creation_tokens ?? s.cache_creation_input_tokens ?? s.cache_write_tokens);
        const exp = posNum(s.contextTokens);
        const combined = u + cr + cc;
        const total = Math.max(exp, combined);
        if (total > 0) {
          uncached = u;
          cacheRead = cr;
          cacheCreate = cc;
          totalTokens = total;
          outputTokens = posNum(s.output_tokens ?? s.outputTokens);
        }
      }
      if (totalTokens > 0 && model && stepIndex > 0) break;
    }

    const elapsedMs = performance.now() - t0;
    return { model, uncached, cacheRead, cacheCreate, totalTokens, outputTokens, stepIndex, elapsedMs };
  } finally {
    fs.closeSync(fd);
  }
}

function fetchQuotaAsync() {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const bin = process.platform === 'win32' ? 'agy.exe' : 'agy';
    execFile(bin, ['usage', '--json'], { timeout: 25_000, windowsHide: true }, (err, stdout) => {
      const elapsedMs = performance.now() - t0;
      if (err || !stdout) {
        resolve({ ok: false, error: err ? err.message : 'empty output', elapsedMs });
        return;
      }
      try {
        const parsed = JSON.parse(stdout.trim());
        const groups = parsed?.command?.data?.groups || [];
        resolve({ ok: true, groups, fetchedAt: Date.now(), elapsedMs });
      } catch (parseErr) {
        resolve({ ok: false, error: parseErr.message, elapsedMs });
      }
    });
  });
}

function render(state) {
  const lines = [];
  const nowStr = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  const rssMb = (process.memoryUsage().rss / (1024 * 1024)).toFixed(1);

  lines.push(`=== Antigravity 极轻监控 [${nowStr}] ===`);

  if (!state.session) {
    lines.push('活跃会话: 未检测到正在写入的 transcript.jsonl');
  } else {
    const s = state.session;
    const pool = THIRD_PARTY_RE.test(s.model) ? 'third_party' : 'gemini';
    const th = THRESHOLDS[pool];
    const ratio = s.totalTokens / th.highTokens;
    let status = '🟢 正常';
    if (s.totalTokens >= th.highTokens || s.stepIndex >= th.highSteps) {
      status = '🟠 建议立刻 /compact 或开新会话';
    } else if (s.totalTokens >= th.warnTokens || s.stepIndex >= th.warnSteps) {
      status = '🟡 进入预警区（准备收口）';
    }

    const ageSec = Math.max(0, Math.round((Date.now() - s.mtimeMs) / 1000));
    lines.push(`活跃会话: ${s.id.slice(0, 8)}... (${ageSec}s 前活跃) | 模型: ${s.model || '未知'} [${th.label}]`);
    lines.push(
      `真实上下文: ${makeBar(ratio)} ${formatK(s.totalTokens)} / ${formatK(th.highTokens)} (预警 ${formatK(th.warnTokens)})` +
        (s.cacheRead > 0 ? `  [新 ${formatK(s.uncached)} + 缓存 ${formatK(s.cacheRead)}]` : ''),
    );
    lines.push(
      `当前步数:   ${s.stepIndex} steps (预警 ${th.warnSteps} / 收口 ${th.highSteps}) | 状态: ${status}`,
    );
  }

  lines.push('');

  if (NO_QUOTA) {
    lines.push('账户额度: 已禁用 (--no-quota)');
  } else if (!state.quota) {
    lines.push(`账户额度: ${state.quotaLoading ? '正在通过官方 agy usage 拉取...' : '等待首次拉取'}`);
  } else if (!state.quota.ok) {
    lines.push(`账户额度: 拉取失败 (${state.quota.error})`);
  } else {
    const qAge = Math.round((Date.now() - state.quota.fetchedAt) / 1000);
    lines.push(`账户额度 (官方 agy usage，${qAge}s 前刷新，每 ${Math.round(QUOTA_MS / 1000)}s 自动查一次):`);
    for (const g of state.quota.groups) {
      const summary = (g.buckets || []).map((b) => {
        const win = b.window === 'weekly' ? '周池' : b.window === '5h' ? '5h池' : b.name;
        if (b.disabled) return `${win}: 已停用`;
        const pct = (Number(b.remaining_fraction || 0) * 100).toFixed(1);
        const left = b.reset_time ? formatDuration(Date.parse(b.reset_time) - Date.now()) : '';
        return `${win} ${pct}%${left ? ` (${left}重置)` : ''}`;
      });
      lines.push(`  - ${g.name}: ${summary.join(' | ')}`);
    }
  }

  lines.push('');
  const readMs = state.session ? `${state.session.elapsedMs.toFixed(1)}ms` : '0ms';
  const keysHint = ONCE ? '' : ' | 快捷键: [r] 手动刷新  [q] 退出';
  lines.push(`资源自检: 本脚本内存 ${rssMb} MB | 轨迹读取 ${readMs} | 0 后台注入${keysHint}`);

  if (!ONCE && process.stdout.isTTY) {
    process.stdout.write('\x1b[2J\x1b[H' + lines.join('\n') + '\n');
  } else {
    process.stdout.write(lines.join('\n') + '\n');
  }
}

async function main() {
  const state = {
    activeFile: null,
    lastDiscoverAt: 0,
    lastMtimeMs: 0,
    lastSize: 0,
    session: null,
    quota: null,
    quotaLoading: false,
  };

  function refreshSession(forceDiscover = false) {
    const now = Date.now();
    if (forceDiscover || !state.activeFile || now - state.lastDiscoverAt >= DISCOVER_MS) {
      state.activeFile = findLatestTranscript(BRAIN_DIR);
      state.lastDiscoverAt = now;
    }
    if (!state.activeFile) {
      state.session = null;
      return true;
    }
    try {
      const st = fs.statSync(state.activeFile.path);
      if (!forceDiscover && st.mtimeMs === state.lastMtimeMs && st.size === state.lastSize && state.session) {
        return false;
      }
      state.lastMtimeMs = st.mtimeMs;
      state.lastSize = st.size;
      const parsed = parseTranscriptTail(state.activeFile.path, st.size);
      state.session = { id: state.activeFile.id, mtimeMs: st.mtimeMs, ...parsed };
      return true;
    } catch {
      state.activeFile = null;
      return false;
    }
  }

  async function refreshQuota() {
    if (NO_QUOTA || state.quotaLoading) return;
    state.quotaLoading = true;
    if (!ONCE) render(state);
    state.quota = await fetchQuotaAsync();
    state.quotaLoading = false;
    if (!ONCE) render(state);
  }

  refreshSession(true);
  if (ONCE) {
    if (!NO_QUOTA) {
      state.quota = await fetchQuotaAsync();
    }
    render(state);
    return;
  }

  render(state);
  void refreshQuota();

  const pollTimer = setInterval(() => {
    const changed = refreshSession(false);
    if (changed) render(state);
  }, POLL_MS);

  const quotaTimer = NO_QUOTA ? null : setInterval(() => {
    void refreshQuota();
  }, QUOTA_MS);

  function shutdown() {
    clearInterval(pollTimer);
    if (quotaTimer) clearInterval(quotaTimer);
    if (process.stdin.isTTY && process.stdin.setRawMode) {
      process.stdin.setRawMode(false);
    }
    process.exit(0);
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  if (process.stdin.isTTY) {
    readline.emitKeypressEvents(process.stdin);
    if (process.stdin.setRawMode) process.stdin.setRawMode(true);
    process.stdin.on('keypress', (_str, key) => {
      if (!key) return;
      if (key.name === 'q' || (key.ctrl && key.name === 'c')) {
        shutdown();
      } else if (key.name === 'r') {
        refreshSession(true);
        render(state);
        void refreshQuota();
      }
    });
  }
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
