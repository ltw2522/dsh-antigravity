/**
 * DSH Host 插件入口：只做两件事——
 *   1. 把 bridge.js 的“新建/续聊并等待”和“继续等待”注册成模型可调用的工具；
 *   2. 把结构化结果渲染成当前对话里可读的中文卡片文本。
 * 不启动、不接管、不关闭反重力进程；它必须由用户自己启动并已登录。
 */

import { askAntigravity, BridgeError, clampInt, resolveOptions, waitForReply } from './bridge.js';

export const name = 'dsh-antigravity';
export const inject = ['tools'];

/** 两个工具共用的输出 JSON Schema，字段与 bridge.js 的返回值一一对应。 */
const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    status: { type: 'string', enum: ['done', 'running', 'error', 'cancelled'] },
    conversationId: { type: 'string' },
    model: { type: 'string' },
    reply: { type: 'string' },
    steps: { type: 'integer' },
    checkpoint: { type: 'integer' },
    timedOut: { type: 'boolean' },
    activities: { type: 'array', items: { type: 'string' } },
    mode: { type: 'string' },
    requestedModel: { type: 'string' },
  },
  required: ['status', 'conversationId', 'reply', 'steps', 'checkpoint', 'timedOut', 'activities'],
};

/** 把状态码换成中文，避免卡片只显示英文枚举。 */
function statusText(status) {
  return {
    done: '已完成',
    running: '仍在运行',
    error: '反重力报告失败',
    cancelled: '等待已被取消',
  }[status] || String(status);
}

/** 把工具结果渲染成 Markdown 文本；工具活动只列最近 8 条，防止卡片过长。 */
function renderResult(args, value) {
  const v = value || {};
  const lines = [
    `**反重力 · ${statusText(v.status)}**`,
    `- 会话：\`${v.conversationId || args?.conversationId || '未知'}\``,
  ];
  if (v.model) lines.push(`- 实际模型：\`${v.model}\``);
  if (Array.isArray(v.activities) && v.activities.length) {
    const recent = v.activities.slice(-8);
    lines.push(`- 本轮工具活动：${v.activities.length} 次${recent.length < v.activities.length ? `（列最近 ${recent.length} 条）` : ''}`);
    for (const item of recent) lines.push(`  - ${item}`);
  }
  lines.push('', v.reply || '（暂无文字输出）');
  if (v.status === 'running') {
    lines.push('', `> 任务尚未结束。之后可调用 \`antigravity_wait\`，传入 conversationId=\`${v.conversationId}\`、sinceStep=${v.checkpoint} 继续等待。`);
  }
  if (v.status === 'error') {
    lines.push('', '> 可以新建或续聊重试；若同一错误重复出现，先检查反重力桌面端登录状态与额度。');
  }
  return [{ type: 'text', text: lines.join('\n') }];
}

/** 插件主函数：每个工具注册在独立 effect 里，插件卸载时自动注销。 */
export function apply(ctx, config = {}) {
  const opts = resolveOptions(config);

  const askTool = {
    name: 'antigravity_ask',
    description: [
      '把任务交给本机已登录的反重力（Antigravity）桌面代理，并等待它的真实回复。',
      '省略 conversationId 会新建反重力会话；带上之前返回的 conversationId 会在同一会话里续聊。',
      '反重力和你是两个独立代理：它有自己的模型额度与工具权限。通过本插件新建的 CLI 会话默认运行在 scratch 沙箱中，可进行问答和在权限允许范围内使用它自己的工具。',
      '它只能看到你发给它的内容，不会自动读取当前 DSH 对话，也不默认拥有 DSH 工作区文件的读写权限；不要通过提示词尝试绕过沙箱，处理这类文件时请先在反重力桌面端正确打开工作区。',
      '返回 status=done 时 reply 是最终答复；status=running 表示等待超时但任务还在跑，可用 antigravity_wait 按返回的 conversationId 与 checkpoint 继续等。',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        prompt: { type: 'string', description: '交给反重力的完整任务或问题。续聊时是下一条消息。' },
        conversationId: { type: 'string', description: '可选。要续聊的反重力会话 ID；省略则新建会话。' },
        model: {
          type: 'string',
          enum: ['flash_lite', 'flash', 'pro'],
          description: '可选，仅新建会话时生效。flash_lite 最省额度，flash 均衡，pro 用于复杂任务。默认取插件配置。',
        },
        title: { type: 'string', description: '可选，新会话标题（≤120 字符）。' },
        waitSeconds: { type: 'integer', minimum: 1, maximum: 600, description: '单次最多等待秒数，默认 120；超时不会取消反重力任务。' },
      },
      required: ['prompt'],
    },
    output: { schema: OUTPUT_SCHEMA, render: renderResult },
    async execute(args, exec) {
      try {
        return await askAntigravity({
          prompt: args.prompt,
          conversationId: args.conversationId,
          model: args.model,
          title: args.title,
          waitSeconds: args.waitSeconds,
          signal: exec?.signal,
        }, opts);
      } catch (error) {
        if (error instanceof BridgeError) throw new Error(`${error.message}（${error.code}）`);
        throw error;
      }
    },
  };

  const waitTool = {
    name: 'antigravity_wait',
    description: [
      '继续等待一个仍在运行的反重力（Antigravity）会话，不发送新消息。',
      '从 sinceStep（通常是上一次 antigravity_ask 或 antigravity_wait 返回的 checkpoint）之后寻找新的最终回复。',
      '返回 status=done 即拿到最终答复；仍为 running 时可再次调用并传新的 checkpoint。',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        conversationId: { type: 'string', description: '要等待的反重力会话 ID。' },
        sinceStep: { type: 'integer', minimum: -1, description: '已经观察到的事件关卡；传上一次返回的 checkpoint。' },
        waitSeconds: { type: 'integer', minimum: 1, maximum: 600, description: '本次最多等待秒数，默认 120。' },
      },
      required: ['conversationId', 'sinceStep'],
    },
    output: { schema: OUTPUT_SCHEMA, render: renderResult },
    async execute(args, exec) {
      try {
        return await waitForReply(args.conversationId, {
          sinceStep: args.sinceStep,
          waitSeconds: clampInt(args.waitSeconds, 1, 600, opts.defaultWaitSeconds),
          opts,
          signal: exec?.signal,
        });
      } catch (error) {
        if (error instanceof BridgeError) throw new Error(`${error.message}（${error.code}）`);
        throw error;
      }
    },
  };

  ctx.effect(() => {
    const disposeAsk = ctx.tools.register(askTool);
    const disposeWait = ctx.tools.register(waitTool);
    return () => {
      disposeAsk();
      disposeWait();
    };
  });
}
