/**
 * 离线单测：不启动反重力、不消耗额度，只验证纯函数与伪造 transcript 的状态机。
 * 加 --live 时额外跑真实反重力调用（需要桌面端已启动并登录）。
 */

import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { askAntigravity, clampInt, extractReply, resolveOptions, waitForReply } from './bridge.js';

clampInt(999, 1, 600, 120) === 600 || (() => { throw new Error('clamp upper bound failed'); })();
clampInt('abc', 1, 600, 120) === 120 || (() => { throw new Error('clamp fallback failed'); })();

const call = { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { toolSummary: 'Get current directory' } }], content: '' };
const toolResult = { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'C:\\temp' };
const final = { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-test', content: '最终答案' };
let r = extractReply([call, toolResult], -1);
assert.equal(r.status, 'running');
assert.equal(r.checkpoint, 2);
assert.equal(r.activities.length, 1);
r = extractReply([call, toolResult, final], 2);
assert.equal(r.status, 'done');
assert.equal(r.reply, '最终答案');
assert.equal(r.checkpoint, 3);
r = extractReply([final], 3);
assert.equal(r.status, 'running');
r = extractReply([{ ...final, status: 'ERROR', content: '额度不足' }], -1);
assert.equal(r.status, 'error');
assert.equal(r.reply, '额度不足');

const homeRoot = await mkdtemp(join(tmpdir(), 'dsh-agy-test-'));
const opts = { ...resolveOptions(), homeRoot };
const id = '11111111-2222-3333-4444-555555555555';
const transcript = join(homeRoot, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
await mkdir(join(homeRoot, 'brain', id, '.system_generated', 'logs'), { recursive: true });
await writeFile(transcript, `${JSON.stringify(call)}\n${JSON.stringify(toolResult)}\n`, 'utf8');
const timeoutResult = await waitForReply(id, { sinceStep: -1, waitSeconds: 1, opts, pollIntervalMs: 30 });
assert.equal(timeoutResult.status, 'running');
assert.equal(timeoutResult.timedOut, true);
assert.equal(timeoutResult.checkpoint, 2);
await writeFile(transcript, `${JSON.stringify(call)}\n${JSON.stringify(toolResult)}\n${JSON.stringify(final)}\n`, 'utf8');
const doneResult = await waitForReply(id, { sinceStep: timeoutResult.checkpoint, waitSeconds: 2, opts, pollIntervalMs: 30 });
assert.equal(doneResult.status, 'done');
assert.equal(doneResult.reply, '最终答案');
const controller = new AbortController();
controller.abort();
const cancelled = await waitForReply(id, { sinceStep: 0, waitSeconds: 2, opts, signal: controller.signal });
assert.equal(cancelled.status, 'cancelled');
await rm(homeRoot, { recursive: true, force: true });
console.log('offline tests: OK');

if (process.argv.includes('--live')) {
  const live = await askAntigravity({
    prompt: '这是 DSH 反重力桥接的路径测试。请只用终端工具 run_command 执行 Get-Content -Raw -Encoding UTF8 -LiteralPath "D:\\dsh_workspace\\dsh-antigravity\\package.json"，从输出读出 name 字段并只回复该字段值。不要用 read_file，不要修改任何文件。',
    model: 'flash_lite',
    title: 'DSH绝对路径终端测试',
    waitSeconds: 40,
  }, resolveOptions());
  console.log(JSON.stringify(live, null, 2));
  if (live.status !== 'done') process.exitCode = 2;
}
