import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GUARD_PATH = process.env.AGY_GUARD_UNDER_TEST || path.join(ROOT, 'hooks', 'context-guard.mjs');

function runGuard(payload, envOverrides = {}) {
  const t0 = performance.now();
  const res = spawnSync(process.execPath, [GUARD_PATH], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, ...envOverrides },
    timeout: 5000,
  });
  const elapsedMs = performance.now() - t0;
  assert.equal(res.status, 0, `expected exit 0, got ${res.status}, stderr=${res.stderr}`);
  const out = JSON.parse(res.stdout.trim());
  return { out, elapsedMs };
}

function makeTmpEnv(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const stateDir = path.join(dir, 'state');
  const transcriptPath = path.join(dir, 'transcript.jsonl');
  return { dir, stateDir, transcriptPath };
}

function writeTranscript(filePath, lines) {
  fs.writeFileSync(filePath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
}

function userMarkdown(out) {
  return out?.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown || '';
}

test('1. 缓存累加回归：input_tokens + cache_read_tokens 不再被误判为小上下文', () => {
  const { dir, stateDir, transcriptPath } = makeTmpEnv('cg-cache-');
  try {
    writeTranscript(transcriptPath, [
      { type: 'assistant', model: 'gemini-4-neon-high', input_tokens: 2419, cache_read_tokens: 130000, output_tokens: 500 },
    ]);
    const { out, elapsedMs } = runGuard(
      { conversationId: 'conv-cache-1', transcriptPath, modelName: 'auto', initialNumSteps: 20, invocationNum: 1 },
      { AGY_CONTEXT_GUARD_STATE_DIR: stateDir },
    );
    const md = userMarkdown(out);
    assert.match(md, /🟡/);
    assert.match(md, /132k/);
    assert.match(md, /缓存 130k/);
    assert.equal(out.injectSteps[0].systemMessage.systemMessage, '');
    assert.ok(elapsedMs < 500, `too slow: ${elapsedMs}ms`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('2. Claude/GPT 第三方池在 60k 预警、100k 收口，且提示切回 Gemini', () => {
  const { dir, stateDir, transcriptPath } = makeTmpEnv('cg-3p-');
  try {
    writeTranscript(transcriptPath, [
      { type: 'assistant', model: 'claude-opus-5-5-medium', input_tokens: 2000, cache_read_tokens: 62000, output_tokens: 400 },
    ]);
    const r1 = runGuard(
      { conversationId: 'conv-3p-1', transcriptPath, modelName: 'auto', initialNumSteps: 10, invocationNum: 0 },
      { AGY_CONTEXT_GUARD_STATE_DIR: stateDir },
    );
    assert.match(userMarkdown(r1.out), /🟡/);
    assert.match(userMarkdown(r1.out), /Claude\/GPT 第三方池/);
    assert.match(userMarkdown(r1.out), /Gemini/);

    writeTranscript(transcriptPath, [
      { type: 'assistant', model: 'claude-opus-5-5-medium', input_tokens: 3000, cache_read_tokens: 102000, output_tokens: 400 },
    ]);
    const r2 = runGuard(
      { conversationId: 'conv-3p-1', transcriptPath, modelName: 'auto', initialNumSteps: 15, invocationNum: 1 },
      { AGY_CONTEXT_GUARD_STATE_DIR: stateDir },
    );
    assert.match(userMarkdown(r2.out), /🟠/);
    assert.match(userMarkdown(r2.out), /105k/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('3. 轨迹可读但 token 偏低时，实步数门禁（Gemini 80步 / Claude 30步）仍正常触发', () => {
  const { dir, stateDir, transcriptPath } = makeTmpEnv('cg-steps-');
  try {
    writeTranscript(transcriptPath, [
      { type: 'assistant', model: 'gemini-4-neon-medium', input_tokens: 1000, cache_read_tokens: 19000 },
    ]);
    const rg = runGuard(
      { conversationId: 'conv-steps-g', transcriptPath, initialNumSteps: 82, invocationNum: 0 },
      { AGY_CONTEXT_GUARD_STATE_DIR: stateDir },
    );
    assert.match(userMarkdown(rg.out), /🟡/);
    assert.match(userMarkdown(rg.out), /82 steps/);

    writeTranscript(transcriptPath, [
      { type: 'assistant', model: 'claude-sonnet-5-5', input_tokens: 1000, cache_read_tokens: 19000 },
    ]);
    const rc = runGuard(
      { conversationId: 'conv-steps-c', transcriptPath, initialNumSteps: 32, invocationNum: 0 },
      { AGY_CONTEXT_GUARD_STATE_DIR: stateDir },
    );
    assert.match(userMarkdown(rc.out), /🟡/);
    assert.match(userMarkdown(rc.out), /32 steps/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4. /compact 体积回落后自动重置步数基线，不误报，+80步后再次正常提醒', () => {
  const { dir, stateDir, transcriptPath } = makeTmpEnv('cg-compact-');
  try {
    writeTranscript(transcriptPath, [
      { type: 'assistant', model: 'gemini-4-neon-high', input_tokens: 2000, cache_read_tokens: 138000 },
    ]);
    const r1 = runGuard(
      { conversationId: 'conv-compact', transcriptPath, initialNumSteps: 90, invocationNum: 0 },
      { AGY_CONTEXT_GUARD_STATE_DIR: stateDir },
    );
    assert.match(userMarkdown(r1.out), /🟡/);

    writeTranscript(transcriptPath, [
      { type: 'assistant', model: 'gemini-4-neon-high', input_tokens: 1000, cache_read_tokens: 29000 },
    ]);
    const r2 = runGuard(
      { conversationId: 'conv-compact', transcriptPath, initialNumSteps: 92, invocationNum: 0 },
      { AGY_CONTEXT_GUARD_STATE_DIR: stateDir },
    );
    assert.deepEqual(r2.out, {});

    const r3 = runGuard(
      { conversationId: 'conv-compact', transcriptPath, initialNumSteps: 167, invocationNum: 0 },
      { AGY_CONTEXT_GUARD_STATE_DIR: stateDir },
    );
    assert.deepEqual(r3.out, {});

    const r4 = runGuard(
      { conversationId: 'conv-compact', transcriptPath, initialNumSteps: 173, invocationNum: 0 },
      { AGY_CONTEXT_GUARD_STATE_DIR: stateDir },
    );
    assert.match(userMarkdown(r4.out), /🟡/);
    assert.match(userMarkdown(r4.out), /81 steps/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('5. 中途从 Gemini 切入 Claude 时立即按更严格阈值重新评估', () => {
  const { dir, stateDir, transcriptPath } = makeTmpEnv('cg-switch-');
  try {
    writeTranscript(transcriptPath, [
      { type: 'assistant', model: 'gemini-4-neon-high', input_tokens: 2000, cache_read_tokens: 48000 },
    ]);
    const r1 = runGuard(
      { conversationId: 'conv-switch', transcriptPath, modelName: 'gemini-4-neon-high', initialNumSteps: 40 },
      { AGY_CONTEXT_GUARD_STATE_DIR: stateDir },
    );
    assert.deepEqual(r1.out, {});

    const r2 = runGuard(
      { conversationId: 'conv-switch', transcriptPath, modelName: 'claude-opus-5-5-high', initialNumSteps: 41 },
      { AGY_CONTEXT_GUARD_STATE_DIR: stateDir },
    );
    assert.match(userMarkdown(r2.out), /🟡/);
    assert.match(userMarkdown(r2.out), /Claude\/GPT 第三方池/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('6. 同档位去重防刷屏 + 异常输入安全放行', () => {
  const { dir, stateDir, transcriptPath } = makeTmpEnv('cg-dedup-');
  try {
    writeTranscript(transcriptPath, [
      { type: 'assistant', model: 'gemini-4-neon-high', input_tokens: 2000, cache_read_tokens: 130000 },
    ]);
    const r1 = runGuard(
      { conversationId: 'conv-dedup', transcriptPath, initialNumSteps: 20 },
      { AGY_CONTEXT_GUARD_STATE_DIR: stateDir },
    );
    assert.match(userMarkdown(r1.out), /🟡/);

    const r2 = runGuard(
      { conversationId: 'conv-dedup', transcriptPath, initialNumSteps: 25 },
      { AGY_CONTEXT_GUARD_STATE_DIR: stateDir },
    );
    assert.deepEqual(r2.out, {});

    assert.deepEqual(runGuard('', { AGY_CONTEXT_GUARD_STATE_DIR: stateDir }).out, {});
    assert.deepEqual(runGuard('{bad json', { AGY_CONTEXT_GUARD_STATE_DIR: stateDir }).out, {});
    assert.deepEqual(
      runGuard(
        { conversationId: 'missing', transcriptPath: path.join(dir, 'no-such.jsonl'), initialNumSteps: 5 },
        { AGY_CONTEXT_GUARD_STATE_DIR: stateDir },
      ).out,
      {},
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
