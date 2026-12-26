#!/usr/bin/env node
/**
 * agy-lite-quota — On-demand Antigravity historical usage & live quota exporter.
 * Zero daemon, zero cache DB, zero Electron injection. Exports Markdown + UTF-8 BOM CSV.
 *
 * Usage:
 *   node export-usage.mjs [--days 7] [--no-quota] [--local-only] [--json] [--out <dir>]
 *
 * Environment variables:
 *   AGY_QUOTA_REPORT_DIR  Override default output directory (defaults to <tmpdir>/agy-quota-reports)
 *   AGY_WSL_DISTRO        Optional WSL distro name when merging WSL2 from Windows (default: default distro)
 *   AGY_WIN_HOME          Optional Windows user profile path when merging Windows from WSL2
 *   AGY_GEMINI_HOME       Override ~/.gemini root (useful for custom setups or tests)
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ARGS = process.argv.slice(2);
const NO_QUOTA = ARGS.includes('--no-quota');
const LOCAL_ONLY = ARGS.includes('--local-only');
const JSON_OUT = ARGS.includes('--json');

function argVal(flag, fallback) {
  const idx = ARGS.indexOf(flag);
  return idx !== -1 && idx + 1 < ARGS.length ? ARGS[idx + 1] : fallback;
}

function posNum(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function isWsl() {
  if (process.platform !== 'linux') return false;
  if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) return true;
  try {
    return /microsoft/i.test(fs.readFileSync('/proc/version', 'utf8'));
  } catch {
    return false;
  }
}

const DAYS = Math.max(0, Number(argVal('--days', '7')) || 0);
const CUTOFF_MS = DAYS > 0 ? Date.now() - DAYS * 24 * 60 * 60 * 1000 : 0;
const THIRD_PARTY_RE = /(?:claude|opus|sonnet|haiku|\bgpt\b|gpt-|o1-|o3-|o4-|codex|astra)/i;
const IS_WIN = process.platform === 'win32';
const IS_WSL = isWsl();
const WSL_DISTRO = (process.env.AGY_WSL_DISTRO || '').trim();

function toLocalDateStr(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function formatNum(n) {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '即将重置';
  const totalMin = Math.floor(ms / 60_000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h > 0 ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
}

function emptyAgg() {
  return {
    sessions: 0,
    turns: 0,
    uncachedInput: 0,
    cacheRead: 0,
    cacheCreate: 0,
    output: 0,
    totalInput: 0,
  };
}

function addAgg(target, delta) {
  target.sessions += delta.sessions || 0;
  target.turns += delta.turns || 0;
  target.uncachedInput += delta.uncachedInput || 0;
  target.cacheRead += delta.cacheRead || 0;
  target.cacheCreate += delta.cacheCreate || 0;
  target.output += delta.output || 0;
  target.totalInput += delta.totalInput || 0;
}

function scanBrainDir(brainDir, bucketName, cutoffMs) {
  const byDayBucketModel = new Map();
  const topSessions = [];
  let scannedFiles = 0;
  let skippedOldFiles = 0;

  let entries;
  try {
    entries = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return { rows: [], topSessions: [], scannedFiles: 0, skippedOldFiles: 0 };
  }

  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const tPath = path.join(brainDir, e.name, '.system_generated', 'logs', 'transcript.jsonl');
    let st;
    try {
      st = fs.statSync(tPath);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size <= 0) continue;
    if (cutoffMs > 0 && st.mtimeMs < cutoffMs) {
      skippedOldFiles += 1;
      continue;
    }

    scannedFiles += 1;
    let raw;
    try {
      raw = fs.readFileSync(tPath, 'utf8');
    } catch {
      continue;
    }

    const lines = raw.split('\n');
    const sessionSeenKeys = new Set();
    let sessTurns = 0;
    let sessTotalInput = 0;
    let sessOutput = 0;
    let sessMaxCtx = 0;
    let sessLastModel = '';
    let sessLastDate = toLocalDateStr(st.mtimeMs);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (
        !line ||
        (!line.includes('"input_tokens"') &&
          !line.includes('"cache_read_tokens"') &&
          !line.includes('"promptTokenCount"') &&
          !line.includes('"inputTokens"'))
      ) {
        continue;
      }
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      const s = obj.usage && typeof obj.usage === 'object' ? obj.usage : obj;
      const uncached = posNum(s.input_tokens ?? s.inputTokens ?? s.prompt_tokens ?? s.promptTokenCount);
      const cacheRead = posNum(s.cache_read_tokens ?? s.cache_read_input_tokens ?? s.cacheReadInputTokens);
      const cacheCreate = posNum(s.cache_creation_tokens ?? s.cache_creation_input_tokens ?? s.cache_write_tokens);
      const output = posNum(s.output_tokens ?? s.outputTokens);
      const totalInput = Math.max(posNum(s.contextTokens), uncached + cacheRead + cacheCreate);
      if (totalInput === 0 && output === 0) continue;

      let tsMs = st.mtimeMs;
      if (typeof obj.created_at === 'string') {
        const parsedTs = Date.parse(obj.created_at);
        if (Number.isFinite(parsedTs)) tsMs = parsedTs;
      } else if (typeof obj.created_at === 'number' && obj.created_at > 1e9) {
        tsMs = obj.created_at > 1e12 ? obj.created_at : obj.created_at * 1000;
      }
      if (cutoffMs > 0 && tsMs < cutoffMs) continue;

      const date = toLocalDateStr(tsMs);
      const model = (typeof obj.model === 'string' && obj.model.trim()) ? obj.model.trim() : 'unknown';
      const pool = THIRD_PARTY_RE.test(model) ? 'Claude/GPT' : 'Gemini';
      const key = `${date}|${bucketName}|${pool}|${model}`;

      let rec = byDayBucketModel.get(key);
      if (!rec) {
        rec = { date, bucket: bucketName, pool, model, ...emptyAgg() };
        byDayBucketModel.set(key, rec);
      }
      if (!sessionSeenKeys.has(key)) {
        sessionSeenKeys.add(key);
        rec.sessions += 1;
      }
      rec.turns += 1;
      rec.uncachedInput += uncached;
      rec.cacheRead += cacheRead;
      rec.cacheCreate += cacheCreate;
      rec.output += output;
      rec.totalInput += totalInput;

      sessTurns += 1;
      sessTotalInput += totalInput;
      sessOutput += output;
      if (totalInput > sessMaxCtx) sessMaxCtx = totalInput;
      sessLastModel = model;
      sessLastDate = date;
    }

    if (sessTurns > 0) {
      topSessions.push({
        id: e.name,
        bucket: bucketName,
        date: sessLastDate,
        model: sessLastModel,
        pool: THIRD_PARTY_RE.test(sessLastModel) ? 'Claude/GPT' : 'Gemini',
        turns: sessTurns,
        maxCtx: sessMaxCtx,
        totalInput: sessTotalInput,
        output: sessOutput,
      });
    }
  }

  topSessions.sort((a, b) => b.totalInput - a.totalInput);
  return {
    rows: [...byDayBucketModel.values()],
    topSessions: topSessions.slice(0, 12),
    scannedFiles,
    skippedOldFiles,
  };
}

function localPrefix() {
  if (IS_WIN) return 'win';
  if (IS_WSL) return 'wsl';
  if (process.platform === 'darwin') return 'mac';
  return 'linux';
}

function localScopeLabel() {
  if (IS_WIN) return 'Windows';
  if (IS_WSL) return 'WSL2';
  if (process.platform === 'darwin') return 'macOS';
  return 'Linux';
}

function scanLocalEnv(cutoffMs) {
  const geminiHome = process.env.AGY_GEMINI_HOME
    ? path.resolve(process.env.AGY_GEMINI_HOME)
    : path.join(os.homedir(), '.gemini');
  const prefix = localPrefix();
  const desktop = scanBrainDir(path.join(geminiHome, 'antigravity', 'brain'), `${prefix}-desktop`, cutoffMs);
  const cli = scanBrainDir(path.join(geminiHome, 'antigravity-cli', 'brain'), `${prefix}-cli`, cutoffMs);
  return {
    rows: [...desktop.rows, ...cli.rows],
    topSessions: [...desktop.topSessions, ...cli.topSessions]
      .sort((a, b) => b.totalInput - a.totalInput)
      .slice(0, 12),
    scannedFiles: desktop.scannedFiles + cli.scannedFiles,
    skippedOldFiles: desktop.skippedOldFiles + cli.skippedOldFiles,
  };
}

function resolveWinHomeFromWsl() {
  if (process.env.AGY_WIN_HOME && process.env.AGY_WIN_HOME.trim()) {
    return process.env.AGY_WIN_HOME.trim();
  }
  try {
    const out = execFileSync('cmd.exe', ['/c', 'echo', '%USERPROFILE%'], {
      encoding: 'utf8',
      timeout: 5_000,
    }).trim();
    if (out && !out.includes('%USERPROFILE%')) return out;
  } catch {
    // cmd.exe interop unavailable
  }
  return '';
}

function scanPeerEnv() {
  if (!IS_WIN && !IS_WSL) {
    return { skipped: true };
  }
  try {
    if (IS_WIN) {
      const wslArgs = [];
      if (WSL_DISTRO) wslArgs.push('-d', WSL_DISTRO);
      wslArgs.push(
        '--',
        'bash',
        '-lc',
        `node ~/.gemini/config/skills/quota-report/scripts/export-usage.mjs --local-only --json --no-quota --days ${DAYS}`,
      );
      const stdout = execFileSync('wsl.exe', wslArgs, {
        encoding: 'utf8',
        timeout: 30_000,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
      });
      return { ok: true, env: 'wsl', data: JSON.parse(stdout.trim()) };
    }

    const winHome = resolveWinHomeFromWsl();
    const winNode = '/mnt/c/Program Files/nodejs/node.exe';
    if (!winHome || !fs.existsSync(winNode)) {
      return { ok: false, env: 'win', error: 'Windows Node.js or %USERPROFILE% not detected' };
    }
    const winScript = `${winHome}\\.gemini\\config\\skills\\quota-report\\scripts\\export-usage.mjs`;
    const stdout = execFileSync(
      winNode,
      [winScript, '--local-only', '--json', '--no-quota', '--days', String(DAYS)],
      { encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024 },
    );
    return { ok: true, env: 'win', data: JSON.parse(stdout.trim()) };
  } catch (err) {
    return { ok: false, env: IS_WIN ? 'wsl' : 'win', error: err?.message || String(err) };
  }
}

function fetchLiveQuota() {
  if (NO_QUOTA) return null;
  try {
    const bin = IS_WIN ? 'agy.exe' : 'agy';
    const stdout = execFileSync(bin, ['usage', '--json'], {
      encoding: 'utf8',
      timeout: 25_000,
      windowsHide: true,
    });
    const parsed = JSON.parse(stdout.trim());
    return { ok: true, groups: parsed?.command?.data?.groups || [] };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

function groupBy(rows, keyFn) {
  const m = new Map();
  for (const r of rows) {
    const k = keyFn(r);
    let agg = m.get(k);
    if (!agg) {
      agg = emptyAgg();
      m.set(k, agg);
    }
    addAgg(agg, r);
  }
  return [...m.entries()];
}

function buildMarkdown(meta, rows, topSessions, quota) {
  const lines = [];
  const rangeLabel = DAYS > 0 ? `近 ${DAYS} 天` : '全部历史';
  lines.push(`# Antigravity 用量与额度报告（${rangeLabel}）`);
  lines.push('');
  lines.push(
    `- 生成时间：\`${meta.generatedAt}\` | 扫描范围：\`${meta.scope}\` | 读取活跃轨迹：\`${meta.scannedFiles}\` 份（跳过过期 \`${meta.skippedOldFiles}\` 份）| 耗时：\`${meta.elapsedMs}ms\``,
  );
  if (meta.peerWarning) {
    lines.push(`- 跨端提示：${meta.peerWarning}`);
  }
  lines.push('');

  lines.push('## 1. 当前官方双池实时余额（`agy usage`）');
  if (!quota) {
    lines.push('- 本次已跳过在线余额拉取（`--no-quota`）。');
  } else if (!quota.ok) {
    lines.push(`- 拉取失败：\`${quota.error}\``);
  } else {
    for (const g of quota.groups) {
      const desc = (g.buckets || []).map((b) => {
        const win = b.window === 'weekly' ? '周池' : b.window === '5h' ? '5h池' : b.name;
        if (b.disabled) return `${win}：已停用`;
        const pct = (Number(b.remaining_fraction || 0) * 100).toFixed(1);
        const left = b.reset_time ? formatDuration(Date.parse(b.reset_time) - Date.now()) : '';
        return `${win} **${pct}%**${left ? `（${left}后重置）` : ''}`;
      });
      lines.push(`- **${g.name}**：${desc.join(' | ')}`);
    }
  }
  lines.push('');

  const grandTotal = emptyAgg();
  for (const r of rows) addAgg(grandTotal, r);

  lines.push('## 2. 按来源分桶汇总');
  lines.push('| 来源 | 模型调用轮数 | 总上下文输入（新输入 + 缓存） | 新输入 | 缓存读取 | 输出 | 输入占比 |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|');
  const byBucket = groupBy(rows, (r) => r.bucket).sort((a, b) => b[1].totalInput - a[1].totalInput);
  for (const [bucket, a] of byBucket) {
    const share = grandTotal.totalInput > 0 ? `${((a.totalInput / grandTotal.totalInput) * 100).toFixed(1)}%` : '0%';
    lines.push(
      `| \`${bucket}\` | ${a.turns} | ${formatNum(a.totalInput)} | ${formatNum(a.uncachedInput)} | ${formatNum(a.cacheRead)} | ${formatNum(a.output)} | ${share} |`,
    );
  }
  lines.push(
    `| **合计** | **${grandTotal.turns}** | **${formatNum(grandTotal.totalInput)}** | **${formatNum(grandTotal.uncachedInput)}** | **${formatNum(grandTotal.cacheRead)}** | **${formatNum(grandTotal.output)}** | **100%** |`,
  );
  lines.push('');

  lines.push('## 3. 按模型池与模型拆解');
  lines.push('| 模型池 | 模型 | 轮数 | 总上下文输入 | 缓存占比 | 输出 |');
  lines.push('|---|---|---:|---:|---:|---:|');
  const byModel = groupBy(rows, (r) => `${r.pool}|${r.model}`).sort((a, b) => b[1].totalInput - a[1].totalInput);
  for (const [k, a] of byModel) {
    const [pool, model] = k.split('|');
    const cachePct = a.totalInput > 0 ? `${((a.cacheRead / a.totalInput) * 100).toFixed(1)}%` : '0%';
    lines.push(
      `| ${pool} | \`${model}\` | ${a.turns} | ${formatNum(a.totalInput)} | ${cachePct} | ${formatNum(a.output)} |`,
    );
  }
  lines.push('');

  lines.push('## 4. 每日消耗趋势');
  lines.push('| 日期 | 轮数 | Gemini 总输入 | Claude/GPT 总输入 | 合计输出 |');
  lines.push('|---|---:|---:|---:|---:|');
  const dayMap = new Map();
  for (const r of rows) {
    let d = dayMap.get(r.date);
    if (!d) {
      d = { turns: 0, geminiIn: 0, tpIn: 0, out: 0 };
      dayMap.set(r.date, d);
    }
    d.turns += r.turns;
    if (r.pool === 'Claude/GPT') d.tpIn += r.totalInput;
    else d.geminiIn += r.totalInput;
    d.out += r.output;
  }
  const sortedDays = [...dayMap.entries()].sort((a, b) => b[0].localeCompare(a[0]));
  for (const [date, d] of sortedDays) {
    lines.push(`| ${date} | ${d.turns} | ${formatNum(d.geminiIn)} | ${formatNum(d.tpIn)} | ${formatNum(d.out)} |`);
  }
  lines.push('');

  lines.push('## 5. 消耗最高 Top 8 会话（定位滚雪球大户）');
  lines.push('| 会话 ID | 来源 | 日期 | 模型 | 轮数 | 单轮峰值上下文 | 累计输入 |');
  lines.push('|---|---|---|---|---:|---:|---:|');
  for (const s of topSessions.slice(0, 8)) {
    lines.push(
      `| \`${s.id.slice(0, 8)}\` | \`${s.bucket}\` | ${s.date} | \`${s.model}\` | ${s.turns} | ${formatNum(s.maxCtx)} | ${formatNum(s.totalInput)} |`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

function buildCsv(rows) {
  const header = '日期,来源,模型池,模型,会话数,轮数,总上下文输入,新输入,缓存读取,缓存写入,输出';
  const sorted = [...rows].sort(
    (a, b) => b.date.localeCompare(a.date) || b.totalInput - a.totalInput,
  );
  const body = sorted.map((r) =>
    [
      r.date,
      r.bucket,
      r.pool,
      `"${String(r.model).replace(/"/g, '""')}"`,
      r.sessions,
      r.turns,
      r.totalInput,
      r.uncachedInput,
      r.cacheRead,
      r.cacheCreate,
      r.output,
    ].join(','),
  );
  // UTF-8 BOM ensures Excel on Windows opens Chinese headers cleanly
  return '\uFEFF' + [header, ...body].join('\r\n') + '\r\n';
}

function defaultOutDir() {
  const custom = argVal('--out', '');
  if (custom) return path.resolve(custom);
  if (process.env.AGY_QUOTA_REPORT_DIR && process.env.AGY_QUOTA_REPORT_DIR.trim()) {
    return path.resolve(process.env.AGY_QUOTA_REPORT_DIR.trim());
  }
  return path.join(os.tmpdir(), 'agy-quota-reports');
}

function main() {
  const t0 = performance.now();
  const local = scanLocalEnv(CUTOFF_MS);

  if (LOCAL_ONLY && JSON_OUT) {
    process.stdout.write(JSON.stringify(local));
    return;
  }

  let rows = [...local.rows];
  let topSessions = [...local.topSessions];
  let scannedFiles = local.scannedFiles;
  let skippedOldFiles = local.skippedOldFiles;
  let scope = localScopeLabel();
  let peerWarning = '';

  if (!LOCAL_ONLY) {
    const peer = scanPeerEnv();
    if (!peer.skipped) {
      if (peer.ok && peer.data) {
        rows = [...rows, ...(peer.data.rows || [])];
        topSessions = [...topSessions, ...(peer.data.topSessions || [])]
          .sort((a, b) => b.totalInput - a.totalInput)
          .slice(0, 12);
        scannedFiles += peer.data.scannedFiles || 0;
        skippedOldFiles += peer.data.skippedOldFiles || 0;
        scope = 'Windows + WSL2';
      } else {
        peerWarning = `仅扫描了本端（${scope}），未合并对端（${peer.env}）：${peer.error}`;
      }
    }
  }

  const quota = fetchLiveQuota();
  const elapsedMs = Math.round(performance.now() - t0);
  const today = toLocalDateStr(Date.now());
  const rangeTag = DAYS > 0 ? `last${DAYS}d` : 'all';
  const meta = {
    generatedAt: new Date().toLocaleString('zh-CN', { hour12: false }),
    scope,
    scannedFiles,
    skippedOldFiles,
    elapsedMs,
    peerWarning,
  };

  if (JSON_OUT) {
    process.stdout.write(JSON.stringify({ meta, quota, rows, topSessions }, null, 2));
    return;
  }

  const outDir = defaultOutDir();
  fs.mkdirSync(outDir, { recursive: true });
  const mdPath = path.join(outDir, `usage-report-${today}-${rangeTag}.md`);
  const csvPath = path.join(outDir, `usage-report-${today}-${rangeTag}.csv`);

  const md = buildMarkdown(meta, rows, topSessions, quota);
  const csv = buildCsv(rows);
  fs.writeFileSync(mdPath, md, 'utf8');
  fs.writeFileSync(csvPath, csv, 'utf8');

  process.stdout.write(md);
  process.stdout.write(`\n---\n已导出文件：\n- Markdown: ${mdPath}\n- CSV:      ${csvPath}\n`);
}

main();
