import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXPORTER = path.join(ROOT, 'skills', 'quota-report', 'scripts', 'export-usage.mjs');

test('export-usage.mjs aggregates synthetic transcripts and writes Markdown + UTF-8 BOM CSV', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-export-test-'));
  const geminiHome = path.join(tmpRoot, '.gemini');
  const outDir = path.join(tmpRoot, 'out');
  const nowIso = new Date().toISOString();

  try {
    const deskLog = path.join(geminiHome, 'antigravity', 'brain', 'sess-demo-1', '.system_generated', 'logs', 'transcript.jsonl');
    const cliLog = path.join(geminiHome, 'antigravity-cli', 'brain', 'sess-cli-1', '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(deskLog), { recursive: true });
    fs.mkdirSync(path.dirname(cliLog), { recursive: true });

    fs.writeFileSync(
      deskLog,
      [
        JSON.stringify({ created_at: nowIso, model: 'claude-opus-5-5-medium', input_tokens: 2000, cache_read_tokens: 60000, output_tokens: 500 }),
        JSON.stringify({ created_at: nowIso, model: 'gemini-4-neon-high', input_tokens: 3000, cache_read_tokens: 90000, output_tokens: 800 }),
      ].join('\n') + '\n',
      'utf8',
    );
    fs.writeFileSync(
      cliLog,
      JSON.stringify({ created_at: nowIso, model: 'gemini-4-neon-medium', input_tokens: 1000, cache_read_tokens: 20000, output_tokens: 200 }) + '\n',
      'utf8',
    );

    const res = spawnSync(
      process.execPath,
      [EXPORTER, '--local-only', '--no-quota', '--days', '7', '--out', outDir],
      {
        encoding: 'utf8',
        env: { ...process.env, AGY_GEMINI_HOME: geminiHome },
        timeout: 10000,
      },
    );
    assert.equal(res.status, 0, `stderr=${res.stderr}`);
    assert.match(res.stdout, /claude-opus-5-5-medium/);
    assert.match(res.stdout, /gemini-4-neon-high/);
    assert.match(res.stdout, /sess-dem/);

    const files = fs.readdirSync(outDir);
    const mdFile = files.find((f) => f.endsWith('.md'));
    const csvFile = files.find((f) => f.endsWith('.csv'));
    assert.ok(mdFile, 'expected markdown report');
    assert.ok(csvFile, 'expected csv report');

    const csvBuf = fs.readFileSync(path.join(outDir, csvFile));
    // Verify UTF-8 BOM (EF BB BF) for Excel compatibility
    assert.equal(csvBuf[0], 0xef);
    assert.equal(csvBuf[1], 0xbb);
    assert.equal(csvBuf[2], 0xbf);
    const csvText = csvBuf.toString('utf8');
    assert.match(csvText, /Claude\/GPT,"claude-opus-5-5-medium",1,1,62000,2000,60000,0,500/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
