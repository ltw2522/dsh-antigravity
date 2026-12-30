/**
 * 反重力桥接核心（与 DSH 解耦，方便单独测试）。
 *
 * 通道分两段：
 *   1. 发指令：language_server.exe agentapi new-conversation / send-message
 *      该命令只负责“递交”，通常几百毫秒就返回 conversationId，不等于任务完成。
 *   2. 收结果：轮询该会话的 transcript.jsonl，直到出现“没有 tool_calls 的 DONE
 *      PLANNER_RESPONSE”，那才是反重力的最终回复。
 *
 * 所有外部命令都通过 execFile 的 argv 数组传递，不经过 shell，因此提示词里的
 * 引号、分号、$ 等字符不会被当成命令执行。
 */

import { execFile } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/** 反重力的三个档位；也允许直接传具体模型 ID，由 CLI 自己决定是否回落到 flash。 */
export const MODEL_TIERS = ['flash_lite', 'flash', 'pro'];

/** 结构化的桥接错误：code 给程序判断，message 给用户看。 */
export class BridgeError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
  }
}

/** 把对象或字符串截断，避免把整个 stdout / transcript 灌进上下文。 */
export function clip(value, max = 1200) {
  const text = String(value ?? '').replace(/\r\n/g, '\n').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…（已截断，共 ${text.length} 字符）`;
}

/** 解析插件配置：显式配置 > 环境变量 > 本机默认值。 */
export function resolveOptions(config = {}) {
  const homeRoot = config.home || process.env.ANTIGRAVITY_HOME || join(homedir(), '.gemini', 'antigravity');
  const exe = config.executable
    || process.env.ANTIGRAVITY_LS_EXE
    || join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Programs', 'antigravity', 'resources', 'bin', 'language_server.exe');
  const defaultModel = config.defaultModel || 'flash';
  const defaultWaitSeconds = clampInt(config.defaultWaitSeconds, 1, 600, 120);
  const cliTimeoutMs = clampInt(config.cliTimeoutMs, 1000, 120000, 30000);
  return { homeRoot, exe, defaultModel, defaultWaitSeconds, cliTimeoutMs };
}

/** 把数字夹在上下限之间；非数字用默认值。 */
export function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

/** 判断本机 PID 是否仍存活；EPERM 说明进程存在但无权探测，也视为存活。 */
export function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/**
 * 从 daemon/hub_*.json 中找出当前真正存活的桌面端入口。
 * 文件名是历史端口，不能按端口号猜；以 pid 存活 + mtime 最新为准。
 */
export async function discoverHub(opts) {
  const daemonDir = join(opts.homeRoot, 'daemon');
  let names = [];
  try {
    names = (await fs.readdir(daemonDir)).filter((name) => /^hub_\d+\.json$/.test(name));
  } catch {
    throw new BridgeError('ANTIGRAVITY_NOT_RUNNING', '未找到反重力的 daemon 目录。请先启动并登录 Antigravity 桌面端，再重试。');
  }
  const live = [];
  for (const name of names) {
    const file = join(daemonDir, name);
    try {
      const hub = JSON.parse(await fs.readFile(file, 'utf8'));
      const stat = await fs.stat(file);
      if (Number.isInteger(hub.pid) && Number.isInteger(hub.httpPort) && hub.csrfToken && isPidAlive(hub.pid)) {
        live.push({ ...hub, file, mtimeMs: stat.mtimeMs });
      }
    } catch {
      // 单个 hub 文件可能正被更新或已损坏，跳过即可；全部失败时下面统一报错。
    }
  }
  live.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (!live.length) {
    throw new BridgeError('ANTIGRAVITY_NOT_RUNNING', '没有检测到正在运行的反重力桌面端。请启动并登录 Antigravity，保持桌面端运行后重试。');
  }
  return live[0];
}

/** 找到可执行文件并确认存在。 */
export function resolveExecutable(opts) {
  if (!existsSync(opts.exe)) {
    throw new BridgeError('ANTIGRAVITY_NOT_INSTALLED', `找不到反重力的语言服务器：${opts.exe}。请确认 Antigravity 安装位置，或在插件配置里设置 executable。`);
  }
  return opts.exe;
}

/** 读取并校验会话 ID，防止路径穿越到 brain 目录之外。 */
export function validateConversationId(id) {
  const value = String(id ?? '').trim();
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(value)) {
    throw new BridgeError('INVALID_CONVERSATION_ID', 'conversationId 格式不正确。请传入 antigravity_ask 返回的会话 ID。');
  }
  return value;
}

/** 会话 transcript.jsonl 的绝对路径。 */
export function transcriptPath(conversationId, opts) {
  const id = validateConversationId(conversationId);
  return join(opts.homeRoot, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
}

/**
 * 调用一次 agentapi。每次调用都重新读取当前 hub，所以用户重启 Antigravity
 * 后无需重载插件；令牌只存在于子进程环境，不写日志、不写入任何文件。
 */
export async function runAgentApi(args, opts, { projectId } = {}) {
  const exe = resolveExecutable(opts);
  const hub = await discoverHub(opts);
  const env = {
    ...process.env,
    ANTIGRAVITY_LS_ADDRESS: `http://127.0.0.1:${hub.httpPort}`,
    ANTIGRAVITY_CSRF_TOKEN: hub.csrfToken,
  };
  if (projectId) env.ANTIGRAVITY_PROJECT_ID = projectId;
  const stdout = await new Promise((resolve, reject) => {
    execFile(exe, ['agentapi', ...args], {
      env,
      encoding: 'utf8',
      timeout: opts.cliTimeoutMs,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    }, (error, out, err) => {
      if (error) {
        const detail = clip(err || out || error.message, 1000);
        const code = error.killed ? 'ANTIGRAVITY_CLI_TIMEOUT' : 'ANTIGRAVITY_CLI_FAILED';
        reject(new BridgeError(code, `反重力控制命令执行失败：${detail || '无错误输出'}`));
        return;
      }
      resolve(out);
    });
  });
  const text = stdout.trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new BridgeError('ANTIGRAVITY_BAD_RESPONSE', `反重力控制命令返回了无法解析的内容：${clip(text, 600)}`);
  }
}

/** 新建一个反重力会话；-- 用来终止选项解析，提示词以 - 开头也安全。 */
export async function createConversation(prompt, { model = 'flash', title, opts }) {
  const args = ['new-conversation', `--model=${model}`];
  if (title?.trim()) args.push(`--title=${String(title).trim().slice(0, 120)}`);
  args.push('--', prompt);
  const data = await runAgentApi(args, opts);
  const conversationId = data?.response?.newConversation?.conversationId;
  if (!conversationId) {
    throw new BridgeError('ANTIGRAVITY_BAD_RESPONSE', `反重力未返回 conversationId：${clip(JSON.stringify(data), 600)}`);
  }
  return { conversationId: validateConversationId(conversationId) };
}

/**
 * 向已有会话续发一条消息。注意：agentapi 的普通 send-message 不支持临时换模型，
 * 模型由该会话创建时的 --model 决定；这里也不使用 --as-user（那是侧车专用）。
 */
export async function sendMessage(conversationId, prompt, { title, opts }) {
  const id = validateConversationId(conversationId);
  const args = ['send-message'];
  if (title?.trim()) args.push(`--title=${String(title).trim().slice(0, 120)}`);
  args.push('--', id, prompt);
  const data = await runAgentApi(args, opts);
  const recipient = data?.response?.sendMessage?.recipientId;
  if (recipient && recipient !== id) {
    throw new BridgeError('ANTIGRAVITY_BAD_RESPONSE', `反重力回执的会话 ID 不一致：期望 ${id}，实际 ${recipient}`);
  }
  return data;
}

/** 读取 JSONL；写入方可能正在追加半行，解析失败的行直接跳过并在下次轮询重试。 */
export async function readTranscript(conversationId, opts) {
  const file = transcriptPath(conversationId, opts);
  let raw;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new BridgeError('ANTIGRAVITY_TRANSCRIPT_UNREADABLE', `读取反重力会话记录失败：${error.message}`);
  }
  const events = [];
  let lastStep = -1;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      if (Number.isInteger(event?.step_index)) {
        events.push(event);
        if (event.step_index > lastStep) lastStep = event.step_index;
      }
    } catch {
      // 尾部半行留待下一轮读取。
    }
  }
  return { events, lastStep };
}

/** 从某个基线之后的事件中提取进度或最终回复。 */
export function extractReply(events, sinceStep) {
  const fresh = events.filter((event) => Number.isInteger(event.step_index) && event.step_index > sinceStep);
  const modelEvents = fresh.filter((event) => event.source === 'MODEL' && event.type === 'PLANNER_RESPONSE');
  const lastStep = fresh.reduce((max, event) => Math.max(max, event.step_index), sinceStep);
  const activities = [];
  for (const event of modelEvents) {
    const calls = Array.isArray(event.tool_calls) ? event.tool_calls : [];
    for (const call of calls) {
      const name = call?.name || '未知工具';
      const summary = call?.args?.toolSummary || call?.args?.tool_summary || '';
      activities.push(`调用 ${name}${summary ? `：${String(summary).slice(0, 120)}` : ''}`);
    }
  }
  const lastModel = modelEvents.at(-1);
  if (!lastModel) {
    return { status: 'running', reply: '', model: '', steps: fresh.length, checkpoint: lastStep, activities };
  }
  const actualModel = lastModel.model || '';
  const status = String(lastModel.status || '').toUpperCase();
  const calls = Array.isArray(lastModel.tool_calls) ? lastModel.tool_calls : [];
  const content = typeof lastModel.content === 'string' ? lastModel.content.trim() : '';
  if (['ERROR', 'FAILED', 'CANCELLED', 'CANCELED', 'ABORTED', 'REJECTED', 'TIMEOUT'].includes(status)) {
    return {
      status: 'error',
      reply: content || `反重力在步骤 ${lastModel.step_index} 以 ${status} 结束。`,
      model: actualModel,
      steps: fresh.length,
      checkpoint: lastStep,
      activities,
    };
  }
  // 有 tool_calls 的 DONE 只表示“它还要去调用工具”，不是最终答复，必须继续等。
  if (status === 'DONE' && calls.length === 0) {
    return {
      status: 'done',
      reply: content || '（反重力已完成，但没有返回文字内容。）',
      model: actualModel,
      steps: fresh.length,
      checkpoint: lastStep,
      activities,
    };
  }
  return {
    status: 'running',
    reply: content,
    model: actualModel,
    steps: fresh.length,
    checkpoint: lastStep,
    activities,
  };
}

/**
 * 轮询直到最终回复 / 明确失败 / 等待超时。sinceStep 是发消息之前已经存在的最后一步；
 * 超时返回 status='running' 与 checkpoint，之后可交给 antigravity_wait 接着等。
 */
export async function waitForReply(conversationId, { sinceStep = -1, waitSeconds, opts, signal, pollIntervalMs = 600 }) {
  const id = validateConversationId(conversationId);
  const seconds = clampInt(waitSeconds, 1, 600, opts.defaultWaitSeconds);
  const deadline = Date.now() + seconds * 1000;
  let latest = { status: 'running', reply: '', model: '', steps: 0, checkpoint: sinceStep, activities: [] };
  while (true) {
    if (signal?.aborted) {
      return { ...latest, conversationId: id, status: 'cancelled', timedOut: false };
    }
    const transcript = await readTranscript(id, opts);
    if (transcript) {
      const parsed = extractReply(transcript.events, sinceStep);
      // checkpoint 取已落盘的最大步骤，绝不倒退；这样后续 wait 不会重看旧事件。
      parsed.checkpoint = Math.max(parsed.checkpoint, transcript.lastStep);
      latest = parsed;
      if (parsed.status === 'done' || parsed.status === 'error') {
        return { ...parsed, conversationId: id, timedOut: false };
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { ...latest, conversationId: id, status: 'running', timedOut: true };
    }
    try {
      await delay(Math.min(pollIntervalMs, remaining), undefined, { signal });
    } catch {
      return { ...latest, conversationId: id, status: 'cancelled', timedOut: false };
    }
  }
}

/**
 * 对外主入口：新建或续聊，然后等它真正干完活。
 * 续聊忽略 model/title 参数；模型在新建时固定。
 */
export async function askAntigravity({ prompt, conversationId, model, title, waitSeconds, signal }, opts) {
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw new BridgeError('EMPTY_PROMPT', 'prompt 不能为空。');
  }
  let id = conversationId?.trim();
  let baseline = -1;
  let mode = 'new';
  let requestedModel = (model || opts.defaultModel || 'flash').trim();
  if (id) {
    id = validateConversationId(id);
    const transcript = await readTranscript(id, opts);
    if (!transcript?.events.length) {
      throw new BridgeError('ANTIGRAVITY_UNKNOWN_CONVERSATION', `找不到会话 ${id} 的本地记录。请确认 ID 正确，或省略 conversationId 新建会话。`);
    }
    baseline = transcript.lastStep;
    mode = 'continue';
    await sendMessage(id, prompt, { title, opts });
  } else {
    const created = await createConversation(prompt, { model: requestedModel, title, opts });
    id = created.conversationId;
  }
  const result = await waitForReply(id, {
    sinceStep: baseline,
    waitSeconds: waitSeconds ?? opts.defaultWaitSeconds,
    opts,
    signal,
  });
  return { ...result, conversationId: id, mode, requestedModel };
}
