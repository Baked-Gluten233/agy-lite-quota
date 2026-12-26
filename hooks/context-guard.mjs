import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function envNum(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const val = Number(raw);
  return Number.isFinite(val) && val > 0 ? val : fallback;
}

function posNum(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// Model-pool-aware soft thresholds (all overridable via environment variables)
const PROFILES = {
  gemini: {
    label: 'Gemini 池',
    warnTokens: envNum('AGY_CONTEXT_WARN_TOKENS', 120_000),
    highTokens: envNum('AGY_CONTEXT_HIGH_TOKENS', 200_000),
    stepTokens: envNum('AGY_CONTEXT_STEP_TOKENS', 100_000),
    warnSteps: envNum('AGY_CONTEXT_WARN_STEPS', 80),
    highSteps: envNum('AGY_CONTEXT_HIGH_STEPS', 140),
    stepStride: envNum('AGY_CONTEXT_STEP_STRIDE', 60),
    actionHint: '建议本轮结束后执行 `/compact` 或开新会话，以保持响应速度并避免长上下文滚雪球。',
  },
  third_party: {
    label: 'Claude/GPT 第三方池',
    warnTokens: envNum('AGY_CONTEXT_3P_WARN_TOKENS', 60_000),
    highTokens: envNum('AGY_CONTEXT_3P_HIGH_TOKENS', 100_000),
    stepTokens: envNum('AGY_CONTEXT_3P_STEP_TOKENS', 50_000),
    warnSteps: envNum('AGY_CONTEXT_3P_WARN_STEPS', 30),
    highSteps: envNum('AGY_CONTEXT_3P_HIGH_STEPS', 60),
    stepStride: envNum('AGY_CONTEXT_3P_STEP_STRIDE', 30),
    actionHint: '第三方周池额度更紧，建议尽快 `/compact`、切回 `Gemini` 或新开短会话收口。',
  },
};

const FALLBACK_WARN_INVOCATIONS = envNum('AGY_CONTEXT_FALLBACK_INVOCATIONS', 18);
const THIRD_PARTY_MODEL_RE = /(?:claude|opus|sonnet|haiku|\bgpt\b|gpt-|o1-|o3-|o4-|codex|astra)/i;
const MAX_TAIL_BYTES = 256 * 1024;

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(''));
  });
}

function safeId(raw) {
  return String(raw || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
}

function stateFilePath(payload) {
  const envDir = typeof process.env.AGY_CONTEXT_GUARD_STATE_DIR === 'string'
    ? process.env.AGY_CONTEXT_GUARD_STATE_DIR.trim()
    : '';
  if (envDir) {
    return path.join(envDir, `${safeId(payload?.conversationId)}.json`);
  }
  const artifactDir = typeof payload?.artifactDirectoryPath === 'string'
    ? payload.artifactDirectoryPath.trim()
    : '';
  if (artifactDir) {
    return path.join(artifactDir, 'scratch', '.context_guard_state.json');
  }
  return path.join(os.tmpdir(), 'agy-context-guard', `${safeId(payload?.conversationId)}.json`);
}

function readState(stateFile) {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      return {
        lastTier: posNum(parsed.lastTier),
        lastTokens: posNum(parsed.lastTokens),
        lastSteps: posNum(parsed.lastSteps),
        stepBaseline: posNum(parsed.stepBaseline),
        lastPool: typeof parsed.lastPool === 'string' ? parsed.lastPool : '',
      };
    }
  } catch {
    // Missing or unreadable state starts fresh.
  }
  return { lastTier: 0, lastTokens: 0, lastSteps: 0, stepBaseline: 0, lastPool: '' };
}

function writeState(stateFile, state) {
  try {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify(state), 'utf8');
  } catch {
    // Fail open if scratch storage is unavailable.
  }
}

function extractTokenSample(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const sources = [
    obj,
    obj.usage,
    obj.tokenUsage,
    obj.metadata?.usage,
    obj.metadata?.tokenUsage,
  ].filter((x) => x && typeof x === 'object');

  for (const s of sources) {
    const uncached = posNum(
      s.input_tokens ?? s.inputTokens ?? s.prompt_tokens ?? s.promptTokenCount,
    );
    const cacheRead = posNum(
      s.cache_read_tokens ?? s.cache_read_input_tokens ?? s.cacheReadInputTokens ?? s.cachedContentTokenCount,
    );
    const cacheCreate = posNum(
      s.cache_creation_tokens ?? s.cache_creation_input_tokens ?? s.cacheCreationInputTokens ?? s.cache_write_tokens,
    );
    const explicitCtx = posNum(s.contextTokens);
    const combined = uncached + cacheRead + cacheCreate;
    const total = Math.max(explicitCtx, combined);
    if (total > 0) {
      return { total, uncached, cacheRead, cacheCreate };
    }
  }
  return null;
}

function extractTailMetadata(filePath, fileSize) {
  const readBytes = Math.min(fileSize, MAX_TAIL_BYTES);
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(readBytes);
    fs.readSync(fd, buf, 0, readBytes, fileSize - readBytes);
    const tail = buf.toString('utf8');
    const lines = tail.split('\n');
    if (fileSize > readBytes && lines.length > 1) {
      lines.shift();
    }

    let sample = null;
    let transcriptModel = '';
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line || line[0] !== '{') continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (!transcriptModel && typeof obj.model === 'string' && obj.model.trim()) {
        transcriptModel = obj.model.trim();
      }
      if (!sample) {
        sample = extractTokenSample(obj);
      }
      if (sample && transcriptModel) break;
    }

    return { sample, transcriptModel };
  } finally {
    fs.closeSync(fd);
  }
}

function estimateContext(payload) {
  const steps = posNum(payload?.initialNumSteps);
  const inv = posNum(payload?.invocationNum);
  const transcriptPath = payload?.transcriptPath;

  if (typeof transcriptPath === 'string' && transcriptPath.trim()) {
    try {
      const stat = fs.statSync(transcriptPath);
      if (stat.isFile() && stat.size > 0) {
        const { sample, transcriptModel } = extractTailMetadata(transcriptPath, stat.size);
        if (sample && sample.total > 0) {
          return {
            tokens: sample.total,
            uncached: sample.uncached,
            cacheRead: sample.cacheRead,
            cacheCreate: sample.cacheCreate,
            source: 'usage',
            bytes: stat.size,
            steps,
            inv,
            transcriptModel,
          };
        }
        return {
          tokens: Math.round(stat.size / 4.2),
          uncached: 0,
          cacheRead: 0,
          cacheCreate: 0,
          source: 'transcript-size',
          bytes: stat.size,
          steps,
          inv,
          transcriptModel,
        };
      }
    } catch {
      // Fall back to step/invocation checks if transcriptPath is unreadable.
    }
  }

  return {
    tokens: 0,
    uncached: 0,
    cacheRead: 0,
    cacheCreate: 0,
    source: 'fallback',
    bytes: 0,
    steps,
    inv,
    transcriptModel: '',
  };
}

function resolveModelAndPool(payload, transcriptModel) {
  const rawPayloadModel = typeof payload?.modelName === 'string' ? payload.modelName.trim() : '';
  const payloadModel = rawPayloadModel && rawPayloadModel.toLowerCase() !== 'auto' ? rawPayloadModel : '';
  const activeModel = payloadModel || transcriptModel || '';
  const pool = THIRD_PARTY_MODEL_RE.test(activeModel) ? 'third_party' : 'gemini';
  return { activeModel, pool };
}

function computeTier(est, effectiveSteps, profile) {
  let tokenTier = 0;
  if (est.tokens >= profile.highTokens) {
    tokenTier = 2 + Math.floor((est.tokens - profile.highTokens) / profile.stepTokens);
  } else if (est.tokens >= profile.warnTokens) {
    tokenTier = 1;
  }

  let stepTier = 0;
  if (effectiveSteps >= profile.highSteps) {
    stepTier = 2 + Math.floor((effectiveSteps - profile.highSteps) / profile.stepStride);
  } else if (effectiveSteps >= profile.warnSteps) {
    stepTier = 1;
  }

  let invTier = 0;
  if (est.tokens === 0 && effectiveSteps === 0) {
    if (est.inv >= FALLBACK_WARN_INVOCATIONS * 2) invTier = 2;
    else if (est.inv >= FALLBACK_WARN_INVOCATIONS) invTier = 1;
  }

  const tier = Math.max(tokenTier, stepTier, invTier);
  return { tier, tokenTier, stepTier, invTier };
}

function formatK(n) {
  if (n < 1000) return `${n}`;
  const k = n / 1000;
  return k >= 100 ? `${Math.round(k)}k` : `${Number(k.toFixed(1))}k`;
}

async function main() {
  const raw = await readStdin();
  if (!raw.trim()) {
    process.stdout.write('{}');
    return;
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stdout.write('{}');
    return;
  }

  const stateFile = stateFilePath(payload);
  const prev = readState(stateFile);
  const est = estimateContext(payload);
  const { activeModel, pool } = resolveModelAndPool(payload, est.transcriptModel);
  const profile = PROFILES[pool];

  let effectivePrevTier = prev.lastTier || 0;
  let stepBaseline = prev.stepBaseline || 0;

  if (est.steps < stepBaseline) {
    stepBaseline = 0;
  }

  // Detect /compact drop and reset both tier and step baseline
  if (est.tokens > 0 && prev.lastTokens > 0 && est.tokens < prev.lastTokens * 0.7) {
    effectivePrevTier = 0;
    stepBaseline = est.steps;
  }

  // Re-evaluate immediately when switching from Gemini into stricter 3P pool
  if (prev.lastPool === 'gemini' && pool === 'third_party') {
    effectivePrevTier = 0;
  }

  const effectiveSteps = Math.max(0, est.steps - stepBaseline);
  const { tier, tokenTier, stepTier } = computeTier(est, effectiveSteps, profile);

  if (tier <= 0 || tier <= effectivePrevTier) {
    writeState(stateFile, {
      lastTier: tier > 0 ? Math.min(effectivePrevTier, tier) : 0,
      lastTokens: est.tokens || prev.lastTokens || 0,
      lastSteps: est.steps || prev.lastSteps || 0,
      stepBaseline,
      lastPool: pool,
      updatedAt: Date.now(),
    });
    process.stdout.write('{}');
    return;
  }

  writeState(stateFile, {
    lastTier: tier,
    lastTokens: est.tokens || prev.lastTokens || 0,
    lastSteps: est.steps,
    stepBaseline,
    lastPool: pool,
    updatedAt: Date.now(),
  });

  const parts = [];
  if (est.source === 'usage' && est.tokens > 0) {
    const breakdown = est.cacheRead > 0
      ? `（新输入 ${formatK(est.uncached)} + 缓存 ${formatK(est.cacheRead)}${est.cacheCreate > 0 ? ` + 写缓存 ${formatK(est.cacheCreate)}` : ''}）`
      : '';
    parts.push(`真实上下文约 **${formatK(est.tokens)} tokens**${breakdown}`);
  } else if (est.source === 'transcript-size' && est.tokens > 0) {
    parts.push(`上下文估算约 **${formatK(est.tokens)} tokens**（轨迹 ${(est.bytes / (1024 * 1024)).toFixed(2)} MB）`);
  }

  if (effectiveSteps > 0) {
    const stepNote = stepBaseline > 0 ? `（累计 ${est.steps} 步，上次收口后 +${effectiveSteps} 步）` : '';
    parts.push(`有效步数 **${effectiveSteps} steps**${stepNote}`);
  } else if (est.inv > 0 && est.tokens === 0) {
    parts.push(`本轮累计 **${est.inv} invocations**`);
  }

  const triggerLabel =
    tokenTier >= tier && stepTier >= tier
      ? `${formatK(profile.warnTokens)}/${profile.warnSteps}步双触发`
      : tokenTier >= tier
        ? `上下文超 ${formatK(tier >= 2 ? profile.highTokens : profile.warnTokens)}`
        : `步数超 ${tier >= 2 ? profile.highSteps : profile.warnSteps} 步`;

  const modelTag = activeModel ? `${profile.label} · \`${activeModel}\`` : profile.label;
  const badge = tier >= 2
    ? `🟠 **上下文已达建议收口线（${modelTag}，${triggerLabel}）**`
    : `🟡 **上下文进入预警区（${modelTag}，${triggerLabel}）**`;

  const markdown = `${badge}：${parts.join('，')}。${profile.actionHint}（纯软提醒，未注入模型上下文，不影响缓存）`;

  const response = {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: '',
          metadata: {
            user_markdown: markdown,
          },
        },
      },
    ],
    terminationBehavior: '',
  };

  process.stdout.write(JSON.stringify(response));
}

main().catch(() => {
  process.stdout.write('{}');
});
