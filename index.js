import { defineTool } from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'
import { SideChatRunner, buildSideChatConfig, runSideCommand } from './sidechat.js'

export const name = 'dsh-side-chat'
export const inject = ['tools', 'llm']

export const Config = Schema.object({
  dshHome: Schema.string().description('可选，显式指定 DSH_HOME 目录（留空自动读取 DSH_HOME 或 ~/.dsh）'),
  sessionsDir: Schema.string().description('可选，显式指定会话目录（默认 $DSH_HOME/sessions）'),
  historyFile: Schema.string().description('可选，旁路问答记录落盘 JSONL 路径'),
  provider: Schema.string().description('可选，默认旁路 Provider ID（留空则自动继承最近主线会话）'),
  model: Schema.string().description('可选，默认旁路 Model ID（建议填轻量快模型；留空自动继承主线）'),
  reasoningEffort: Schema.string().description('可选，旁路推理强度（如 low）'),
  systemPrompt: Schema.string().description('可选，自定义旁路助手的系统提示词'),
  maxContextChars: Schema.number().default(12000).description('带入主线会话背景时的最大字符预算'),
  contextRecentTurns: Schema.number().default(6).description('带入主线会话背景时最多摘取最近几轮对话'),
  maxHistoryItems: Schema.number().default(50).description('内存中保留的最近旁路问答条数'),
  persistHistory: Schema.boolean().default(true).description('是否将旁路问答追加记录到本地 JSONL 文件'),
  streaming: Schema.boolean().default(true).description('是否把 /btw /side 的生成过程流式写入会话（逐段刷新到聊天里的旁路结果卡片）'),
  streamIntervalMs: Schema.number().default(120).description('流式刷新最小间隔（毫秒），越小越实时但会话事件越多'),
})

export function apply(ctx, rawConfig = {}) {
  const config = buildSideChatConfig(rawConfig)
  const log = ctx.logger?.(name) ?? console
  const runner = new SideChatRunner(config)

  // 自动监听主线 request/header，零配置时也能继承当前本机正在使用的 provider/model
  if (typeof ctx.on === 'function') {
    const dispose = ctx.on('session/event', (_session, event) => {
      try {
        if (event?.type === 'request/header') {
          const cfg = event?.data?.header?.config
          if (cfg?.provider && cfg?.model) {
            runner.observeRoute({
              provider: cfg.provider,
              model: cfg.model,
              reasoningEffort: cfg.reasoningEffort,
            })
          }
        } else if (event?.type === 'model/selection') {
          const cfg = event?.data
          if (cfg?.provider && cfg?.model) {
            runner.observeRoute({
              provider: cfg.provider,
              model: cfg.model,
              reasoningEffort: cfg.reasoningEffort,
            })
          }
        } else if (event?.type === 'assistant/message') {
          const source = event?.data?.message?.source
          if (source?.provider && source?.model) {
            runner.observeRoute({
              provider: source.provider,
              model: source.model,
              reasoningEffort: source.reasoningEffort,
            })
          }
        }
      } catch {
        // ignore host event parsing errors
      }
    })
    if (typeof dispose === 'function') {
      ctx.effect?.(() => dispose)
    }
  }

  // 1. 发起独立旁路快问（不污染主线历史与 KV Cache）
  ctx.tools.register(
    defineTool({
      name: 'side_ask',
      description:
        '类似 Codex /side (/btw)：在独立、零工具的旁路通道中快速回答顺带问题，不污染主线对话历史和主线 KV Cache。可选传入 sessionId 只读附带主线近期精简背景，或指定更快的 provider/model。',
      parameters: {
        question: {
          type: 'string',
          description: '必填，旁路要问的具体问题（可直接写问题或带 "/side " 前缀）。',
        },
        sessionId: {
          type: 'string',
          description: '可选，传入主线会话 ID 以只读附带最近几轮精简背景。',
        },
        context: {
          type: 'string',
          description: '可选，额外补充的只读背景片段（代码片段、报错信息等）。',
        },
        provider: {
          type: 'string',
          description: '可选，临时覆盖本次旁路请求的 Provider ID。',
        },
        model: {
          type: 'string',
          description: '可选，临时覆盖本次旁路请求的 Model ID。',
        },
        reasoningEffort: {
          type: 'string',
          description: '可选，临时覆盖推理强度（如 low / medium）。',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args) {
        const res = await runner.ask(ctx.llm, {
          question: args?.question,
          sessionId: args?.sessionId,
          context: args?.context,
          provider: args?.provider,
          model: args?.model,
          reasoningEffort: args?.reasoningEffort,
        })
        const tokenHint = res.usage
          ? ` | tokens: in=${res.usage.inputTokens ?? 0}, out=${res.usage.outputTokens ?? 0}`
          : ''
        return [
          res.answer || '（模型未返回文本内容）',
          '',
          `---`,
          `*旁路通道 \`${res.provider}/${res.model}\` · ${(res.durationMs / 1000).toFixed(2)}s${tokenHint}*`,
        ].join('\n')
      },
    }),
  )

  // 2. 查看或清空旁路问答历史
  ctx.tools.register(
    defineTool({
      name: 'side_history',
      description: '查看或清空 dsh-side-chat 最近的旁路快问记录。',
      parameters: {
        action: {
          type: 'string',
          description: '"list"（默认）或 "clear"（清空内存记录）。',
        },
        limit: {
          type: 'integer',
          description: '列出最近 N 条，默认 10。',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args) {
        if (args?.action === 'clear') {
          const n = runner.clearHistory()
          return `已清空内存中的 ${n} 条旁路问答记录。`
        }
        const items = runner.getHistory(args?.limit || 10)
        if (items.length === 0) {
          return '当前暂无旁路快问记录。'
        }
        const lines = [`### 最近旁路快问记录（${items.length} 条）`, '']
        for (const item of items) {
          const dt = item.timestamp.replace('T', ' ').slice(0, 19)
          lines.push(
            `- **${dt}** · \`${item.provider}/${item.model}\` (${(item.durationMs / 1000).toFixed(2)}s)`,
            `  - **问**：${item.question.slice(0, 120)}`,
            `  - **答**：${item.answer.replace(/\r?\n/g, ' ').slice(0, 180)}`,
          )
        }
        return lines.join('\n')
      },
    }),
  )

  // 3. 注册 DSH 原生斜杠命令：/side 与 /btw
  if (typeof ctx.inject === 'function') {
    ctx.inject(['commands'], (cmdCtx) => {
      const registerCommand = (commandName, description) =>
        cmdCtx.commands.register({
          name: commandName,
          description,
          input: { hint: '<问题>' },
          handler: (invocation) => runSideCommand(runner, ctx.llm, invocation),
        })

      const disposers = [
        registerCommand('side', '旁路快问：独立零工具问答，不进入主线历史与 KV Cache'),
        registerCommand('btw', '旁路快问（/side 的别名）'),
      ]
      cmdCtx.effect?.(() => () => {
        for (const dispose of disposers) {
          try {
            if (typeof dispose === 'function') dispose()
          } catch {
            // ignore dispose errors
          }
        }
      })
    })
  }

  log.info(`[${name}] loaded (defaultRoute=${config.provider && config.model ? `${config.provider}/${config.model}` : 'auto-inherit'})`)
}
