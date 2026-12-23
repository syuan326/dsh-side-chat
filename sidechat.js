import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

const ZSTD_MAGIC = 0xfd2fb528

export const DEFAULT_SIDE_SYSTEM = [
  'You are a concise, accurate side-channel assistant (/side /btw) inside DeepSeek Harness.',
  'Answer the user tangent question directly without altering files or calling tools.',
  'If bounded main-session context is provided, use it only as read-only background.',
].join(' ')

export function resolveDshHome(config = {}) {
  return path.resolve(config?.dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh'))
}

export function buildSideChatConfig(raw = {}) {
  const dshHome = resolveDshHome(raw)
  return {
    dshHome,
    sessionsDir: raw.sessionsDir ? path.resolve(raw.sessionsDir) : path.join(dshHome, 'sessions'),
    historyFile: raw.historyFile
      ? path.resolve(raw.historyFile)
      : path.join(dshHome, 'storages', 'dsh-side-chat-history.jsonl'),
    provider: typeof raw.provider === 'string' && raw.provider.trim() ? raw.provider.trim() : '',
    model: typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : '',
    reasoningEffort:
      typeof raw.reasoningEffort === 'string' && raw.reasoningEffort.trim() ? raw.reasoningEffort.trim() : '',
    systemPrompt:
      typeof raw.systemPrompt === 'string' && raw.systemPrompt.trim() ? raw.systemPrompt.trim() : DEFAULT_SIDE_SYSTEM,
    maxContextChars: Math.max(1000, Math.min(60000, Number(raw.maxContextChars) || 12000)),
    contextRecentTurns: Math.max(1, Math.min(30, Number(raw.contextRecentTurns) || 6)),
    maxHistoryItems: Math.max(10, Math.min(200, Number(raw.maxHistoryItems) || 50)),
    persistHistory: raw.persistHistory !== false,
    streaming: raw.streaming !== false,
    streamIntervalMs: Math.max(50, Math.min(2000, Number(raw.streamIntervalMs) || 120)),
  }
}

export function parseSideCommand(input) {
  const text = String(input || '').trim()
  const match = text.match(/^\/(?:side|btw)(?:\s+([\s\S]+))?$/i)
  if (!match) return null
  const question = (match[1] || '').trim()
  return { matched: true, question }
}

function scanZstdFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`corrupt zstd session at byte ${offset}`)
    }
    offset += 4
    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 0x18) !== 0) throw new Error('reserved zstd header bit')
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) throw new Error('reserved zstd block type')
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return { frames }
}

async function readSessionText(filePath) {
  if (!/\.zstd$/i.test(filePath)) {
    return await fs.readFile(filePath, 'utf8')
  }
  if (typeof zlib.zstdDecompressSync !== 'function') return null
  const buf = await fs.readFile(filePath)
  const { frames } = scanZstdFrames(buf)
  if (frames.length === 0) return null
  return Buffer.concat(frames.map((f) => zlib.zstdDecompressSync(buf.subarray(f.start, f.end)))).toString('utf8')
}

async function locateSessionFile(sessionsDir, sessionId) {
  const safeId = String(sessionId || '').trim()
  if (!safeId || safeId.includes('/') || safeId.includes('\\') || safeId.includes('..')) return null

  const flatNames = new Set([`${safeId}.jsonl.zstd`, `${safeId}.jsonl`])
  const SESSION_LOG_RE = /^session(?:\.v(\d+))?\.jsonl(?:\.zstd)?$/i

  // 会话目录内形如 session.v4.jsonl.zstd（DSH 0.3 真实布局）
  async function pickInSessionDir(dir) {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    let best = null
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const m = entry.name.match(SESSION_LOG_RE)
      if (!m) continue
      const score = Number(m[1] || 0) * 2 + (/\.zstd$/i.test(entry.name) ? 1 : 0)
      if (!best || score > best.score) {
        best = { file: path.join(dir, entry.name), score }
      }
    }
    return best?.file || null
  }

  // 兼容旧布局（扁平 <sessionId>.jsonl(.zstd)）与 DSH 0.3 布局
  // （sessions/<workspace-key>/<sessionId>/session.v4.jsonl.zstd）
  async function walk(dir, depth) {
    if (depth > 3) return null
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isFile() && flatNames.has(entry.name)) return full
      if (entry.isDirectory()) {
        if (entry.name === safeId) {
          const picked = await pickInSessionDir(full)
          if (picked) return picked
        }
        const nested = await walk(full, depth + 1)
        if (nested) return nested
      }
    }
    return null
  }
  return walk(sessionsDir, 0)
}

function extractMessageText(message) {
  if (!message) return ''
  if (typeof message.content === 'string') return message.content.trim()
  if (Array.isArray(message.content)) {
    return message.content
      .filter((p) => p?.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text.trim())
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

export async function readSessionContextSnapshot(sessionId, config, opts = {}) {
  const filePath = await locateSessionFile(config.sessionsDir, sessionId)
  if (!filePath) return null

  const text = await readSessionText(filePath).catch(() => null)
  if (!text) return null

  const lines = text.split(/\r?\n/).filter((l) => l.length > 0)
  if (lines.length === 0) return null

  let header = {}
  try {
    header = JSON.parse(lines[0])
  } catch {
    return null
  }

  let title = ''
  const exchanges = []

  for (let i = 1; i < lines.length; i++) {
    let ev
    try {
      ev = JSON.parse(lines[i])
    } catch {
      continue
    }
    if (!ev || typeof ev !== 'object') continue
    if (ev.type === 'session/title' && typeof ev.data?.title === 'string' && ev.data.title.trim()) {
      title = ev.data.title.trim()
    }
    if (ev.type === 'user/message' || ev.type === 'assistant/message') {
      const role = ev.type === 'user/message' ? 'User' : 'Assistant'
      const body = extractMessageText(ev.data?.message)
      if (body) {
        exchanges.push({ role, text: body.slice(0, 1500) })
      }
    }
  }

  const recentLimit = Math.max(2, (Number(opts.recentTurns) || config.contextRecentTurns) * 2)
  const slice = exchanges.slice(-recentLimit)
  const maxChars = Math.max(1000, Number(opts.maxContextChars) || config.maxContextChars)

  const headerLines = [
    `Session ID: ${header.id || sessionId}`,
    ...(title ? [`Title: ${title}`] : []),
    ...(header.cwd ? [`Workspace: ${header.cwd}`] : []),
    'Recent conversation excerpt:',
  ]

  let used = headerLines.join('\n').length
  const picked = []
  for (let i = slice.length - 1; i >= 0; i--) {
    const entry = `[${slice[i].role}]: ${slice[i].text}`
    if (used + entry.length + 2 > maxChars) break
    picked.unshift(entry)
    used += entry.length + 2
  }

  return [...headerLines, ...picked].join('\n\n')
}

function extractChunkText(chunk) {
  if (!chunk || typeof chunk !== 'object') return ''
  if (typeof chunk.text === 'string' && (chunk.type === 'text' || chunk.type === 'text-delta' || chunk.type === 'delta')) {
    return chunk.text
  }
  if (typeof chunk.delta === 'string' && (chunk.type === 'text' || chunk.type === 'text-delta')) {
    return chunk.delta
  }
  if (chunk.type === 'content' && typeof chunk.content === 'string') {
    return chunk.content
  }
  return ''
}

export class SideChatRunner {
  constructor(config) {
    this.config = config
    this.history = []
    this.lastObservedRoute = null // { provider, model, reasoningEffort }
  }

  observeRoute(route) {
    if (!route || typeof route !== 'object') return
    const provider = String(route.provider || '').trim()
    const model = String(route.model || '').trim()
    if (provider && model) {
      this.lastObservedRoute = {
        provider,
        model,
        reasoningEffort:
          typeof route.reasoningEffort === 'string'
            ? route.reasoningEffort.trim()
            : this.lastObservedRoute?.reasoningEffort || '',
      }
    }
  }

  resolveRoute(override = {}) {
    const provider = String(override.provider || this.config.provider || this.lastObservedRoute?.provider || '').trim()
    const model = String(override.model || this.config.model || this.lastObservedRoute?.model || '').trim()
    const reasoningEffort = String(
      override.reasoningEffort || this.config.reasoningEffort || this.lastObservedRoute?.reasoningEffort || '',
    ).trim()
    return { provider, model, reasoningEffort }
  }

  async ask(llmSvc, opts = {}) {
    if (!llmSvc || typeof llmSvc.stream !== 'function') {
      throw new Error('当前运行环境未挂载 llm.stream 服务')
    }

    const rawQuestion = String(opts.question || '').trim()
    const parsedCmd = parseSideCommand(rawQuestion)
    const question = parsedCmd ? parsedCmd.question : rawQuestion
    if (!question) {
      throw new Error('必须提供要询问的问题内容')
    }

    const route = this.resolveRoute(opts)
    if (!route.provider || !route.model) {
      throw new Error(
        '尚未确定旁路模型：请在 cordis.patch.yml 中配置 provider / model，或在调用 side_ask 时传入，或先在主线发送一轮消息自动继承当前模型。',
      )
    }

    const contextBlocks = []
    if (opts.sessionId) {
      const snap = await readSessionContextSnapshot(opts.sessionId, this.config, {
        recentTurns: opts.recentTurns,
      })
      if (snap) contextBlocks.push(snap)
    }
    if (typeof opts.context === 'string' && opts.context.trim()) {
      contextBlocks.push(`Additional context:\n${opts.context.trim().slice(0, this.config.maxContextChars)}`)
    }

    const userPrompt = contextBlocks.length > 0
      ? `<readonly_background>\n${contextBlocks.join('\n\n---\n\n')}\n</readonly_background>\n\nSide question:\n${question}`
      : question

    const sideSessionId = `side-${crypto.randomUUID().slice(0, 12)}`
    const requestOptions = {
      sessionId: sideSessionId,
      provider: route.provider,
      model: route.model,
      ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
      system: this.config.systemPrompt,
      messages: [
        {
          role: 'user',
          source: { kind: 'dsh-side-chat' },
          content: [{ type: 'text', text: userPrompt }],
        },
      ],
      tools: [],
      ...(opts.signal ? { signal: opts.signal } : {}),
    }

    const startedAt = Date.now()
    let answerText = ''
    let usage = null

    const notify = (text) => {
      if (!text || typeof opts.onText !== 'function') return
      try {
        opts.onText(text)
      } catch {
        // 进度回调失败不能影响旁路请求本身
      }
    }

    const stream = llmSvc.stream(requestOptions)
    for await (const chunk of stream) {
      const piece = extractChunkText(chunk)
      if (piece) {
        answerText += piece
        notify(answerText)
      }
      if (chunk?.type === 'usage' && chunk.usage) {
        usage = chunk.usage
      }
      if (chunk?.type === 'message' && chunk.message && answerText.length === 0) {
        const fallback = extractMessageText(chunk.message)
        if (fallback) {
          answerText = fallback
          notify(answerText)
        }
      }
    }

    const durationMs = Date.now() - startedAt
    const answer = answerText.trim()
    const record = {
      id: sideSessionId,
      timestamp: new Date().toISOString(),
      sourceSessionId: opts.sessionId || null,
      provider: route.provider,
      model: route.model,
      durationMs,
      usage,
      question,
      answer,
    }

    this.history.unshift(record)
    if (this.history.length > this.config.maxHistoryItems) {
      this.history.pop()
    }
    if (this.config.persistHistory) {
      await this.appendHistory(record)
    }

    return record
  }

  getHistory(limit = 10) {
    return this.history.slice(0, Math.max(1, Math.min(this.config.maxHistoryItems, Number(limit) || 10)))
  }

  clearHistory() {
    const count = this.history.length
    this.history = []
    return count
  }

  async appendHistory(record) {
    try {
      await fs.mkdir(path.dirname(this.config.historyFile), { recursive: true })
      await fs.appendFile(this.config.historyFile, `${JSON.stringify(record)}\n`, 'utf8')
    } catch {
      // ignore disk failure
    }
  }
}

/**
 * 处理 DSH 原生斜杠命令（/side、/btw）的一次调用。
 * 返回 CommandResult 形状：{ kind: 'success' | 'error', text }。
 */
export async function runSideCommand(runner, llmSvc, invocation, opts = {}) {
  const rawInput = String(invocation?.rawInput || '').trim()
  if (!rawInput) {
    return { kind: 'error', text: '用法：/side <问题>（/btw 为同义命令）' }
  }
  if (invocation?.signal?.aborted) {
    return { kind: 'error', text: '已取消。' }
  }

  const agentId = String(
    invocation?.agent?.id ?? invocation?.agent?.session?.id ?? '',
  ).trim()
  const includeSession = opts.includeSessionContext !== false
  const streaming = opts.streaming !== false && runner?.config?.streaming !== false
  const streamIntervalMs = Math.max(50, Number(runner?.config?.streamIntervalMs) || 120)
  const session = invocation?.agent?.session
  const appendPartial =
    streaming && typeof session?.append === 'function' && invocation?.commandId
      ? (text) => {
          try {
            session.append('command/done', {
              commandId: invocation.commandId,
              kind: 'success',
              text,
            })
          } catch {
            // 中间进度写不进去时仍然让最终结果正常返回
          }
        }
      : null
  let lastStreamedLength = 0
  let lastStreamedAt = 0
  const onText = appendPartial
    ? (text) => {
        const now = Date.now()
        if (
          lastStreamedLength > 0 &&
          text.length - lastStreamedLength < 160 &&
          now - lastStreamedAt < streamIntervalMs
        ) {
          return
        }
        lastStreamedLength = text.length
        lastStreamedAt = now
        appendPartial(text)
      }
    : undefined

  try {
    const res = await runner.ask(llmSvc, {
      question: rawInput,
      sessionId: includeSession && agentId ? agentId : undefined,
      signal: invocation?.signal,
      onText,
    })
    const meta = `旁路通道 \`${res.provider}/${res.model}\` · ${(res.durationMs / 1000).toFixed(2)}s`
    return {
      kind: 'success',
      text: `${res.answer || '（模型未返回文本内容）'}\n\n---\n*${meta}*`,
    }
  } catch (err) {
    if (invocation?.signal?.aborted) {
      return { kind: 'error', text: '已取消。' }
    }
    return { kind: 'error', text: err instanceof Error ? err.message : String(err) }
  }
}
