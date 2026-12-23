import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import {
  SideChatRunner,
  buildSideChatConfig,
  parseSideCommand,
  readSessionContextSnapshot,
  runSideCommand,
} from './sidechat.js'

test('dsh-side-chat: parseSideCommand, bounded zstd context snapshot, and isolated zero-tool stream', async () => {
  assert.deepEqual(parseSideCommand('/side 这个接口支持幂等吗？'), {
    matched: true,
    question: '这个接口支持幂等吗？',
  })
  assert.deepEqual(parseSideCommand('/btw check port 3080'), {
    matched: true,
    question: 'check port 3080',
  })
  assert.equal(parseSideCommand('普通问题'), null)

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-sidechat-test-'))
  const sessionsDir = path.join(root, 'sessions')
  // 模拟 DSH 0.3 真实布局：sessions/<workspace-key>/<sessionId>/session.v4.jsonl.zstd
  const sessionDir = path.join(sessionsDir, '--root-demo--', 'sess-main-ctx')
  await fs.mkdir(sessionDir, { recursive: true })

  // 写入一条多帧 zstd（若运行时不支持则写明文）测试主线背景只读摘取
  const sid = 'sess-main-ctx'
  const headerLine = JSON.stringify({ type: 'session', version: 4, id: sid, cwd: '/root/demo' }) + '\n'
  const bodyLines = [
    JSON.stringify({ type: 'session/title', seq: 1, data: { title: '排查 Nginx 502' } }),
    JSON.stringify({
      type: 'user/message',
      seq: 2,
      data: { message: { role: 'user', content: [{ type: 'text', text: '上游端口是 3080 还是 3081？' }] } },
    }),
    JSON.stringify({
      type: 'assistant/message',
      seq: 3,
      data: { message: { role: 'assistant', content: [{ type: 'text', text: '当前配置反代到 127.0.0.1:3080。' }] } },
    }),
  ].join('\n') + '\n'

  const hasZstd = typeof zlib.zstdCompressSync === 'function' && typeof zlib.zstdDecompressSync === 'function'
  if (hasZstd) {
    await fs.writeFile(
      path.join(sessionDir, 'session.v4.jsonl.zstd'),
      Buffer.concat([
        zlib.zstdCompressSync(Buffer.from(headerLine, 'utf8')),
        zlib.zstdCompressSync(Buffer.from(bodyLines, 'utf8')),
      ]),
    )
  } else {
    await fs.writeFile(path.join(sessionDir, 'session.v4.jsonl'), headerLine + bodyLines, 'utf8')
  }

  const config = buildSideChatConfig({ dshHome: root, persistHistory: true })
  const snap = await readSessionContextSnapshot(sid, config)
  assert.match(snap, /排查 Nginx 502/)
  assert.match(snap, /127\.0\.0\.1:3080/)

  const runner = new SideChatRunner(config)
  runner.observeRoute({ provider: 'ai', model: 'deepseek-flash', reasoningEffort: 'low' })

  let capturedOptions = null
  const mockLlm = {
    stream(options) {
      capturedOptions = options
      return (async function* () {
        yield { type: 'text-delta', text: '结论：' }
        yield { type: 'text-delta', text: '是的，上游指向 3080。' }
        yield { type: 'usage', usage: { inputTokens: 120, outputTokens: 18, totalTokens: 138 } }
      })()
    },
  }

  const res = await runner.ask(mockLlm, {
    question: '/side 确认一下上游端口',
    sessionId: sid,
  })

  assert.equal(res.answer, '结论：是的，上游指向 3080。')
  assert.equal(res.provider, 'ai')
  assert.equal(res.model, 'deepseek-flash')
  assert.deepEqual(capturedOptions.tools, [])
  assert.match(capturedOptions.sessionId, /^side-/)
  assert.match(capturedOptions.messages[0].content[0].text, /127\.0\.0\.1:3080/)
  assert.equal(runner.getHistory(5).length, 1)

  const persisted = await fs.readFile(config.historyFile, 'utf8')
  assert.match(persisted, /确认一下上游端口/)

  // 原生斜杠命令处理器：自动带上当前会话只读背景，并返回 CommandResult 形状
  const cmdResult = await runSideCommand(runner, mockLlm, {
    rawInput: '再确认一次上游端口',
    agent: { id: sid },
    signal: new AbortController().signal,
  })
  assert.equal(cmdResult.kind, 'success')
  assert.match(cmdResult.text, /上游指向 3080/)
  assert.match(cmdResult.text, /旁路通道/)
  assert.match(capturedOptions.messages[0].content[0].text, /127\.0\.0\.1:3080/)
  assert.deepEqual(capturedOptions.tools, [])

  const emptyCmd = await runSideCommand(runner, mockLlm, { rawInput: '   ', agent: { id: sid } })
  assert.equal(emptyCmd.kind, 'error')
  assert.match(emptyCmd.text, /用法/)

  await fs.rm(root, { recursive: true, force: true })
})

test('dsh-side-chat: repeated /btw commands stream separate command/done updates', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-sidechat-stream-'))
  const config = buildSideChatConfig({
    dshHome: root,
    persistHistory: false,
    streamIntervalMs: 50,
  })
  const runner = new SideChatRunner(config)
  runner.observeRoute({ provider: 'ai', model: 'flash-test' })

  const appended = []
  const makeSession = () => ({
    append(type, data) {
      appended.push({ type, data })
      return { type, data }
    },
  })
  const makeLlm = (parts) => ({
    stream() {
      return (async function* () {
        for (const part of parts) {
          await new Promise((resolve) => setTimeout(resolve, 60))
          yield { type: 'text-delta', text: part }
        }
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }
      })()
    },
  })

  const first = await runSideCommand(
    runner,
    makeLlm(['甲'.repeat(120), '乙'.repeat(120), '丙'.repeat(120)]),
    {
      commandId: 'cmd-stream-1',
      rawInput: '第一问',
      agent: { session: makeSession() },
      signal: new AbortController().signal,
    },
  )
  assert.equal(first.kind, 'success')
  const firstPartials = appended.filter((item) => item.data.commandId === 'cmd-stream-1')
  assert.ok(firstPartials.length >= 2, 'one /btw should emit several live updates')
  assert.ok(firstPartials.every((item) => item.type === 'command/done' && item.data.kind === 'success'))
  for (let i = 1; i < firstPartials.length; i++) {
    assert.ok(firstPartials[i].data.text.length > firstPartials[i - 1].data.text.length)
  }
  assert.ok(!firstPartials.at(-1).data.text.includes('旁路通道'), 'live partials carry only the answer')

  const second = await runSideCommand(
    runner,
    makeLlm(['第二问', '的回答']),
    {
      commandId: 'cmd-stream-2',
      rawInput: '第二问',
      agent: { session: makeSession() },
      signal: new AbortController().signal,
    },
  )
  assert.equal(second.kind, 'success')
  const secondPartials = appended.filter((item) => item.data.commandId === 'cmd-stream-2')
  assert.ok(secondPartials.length >= 1, 'the second /btw keeps its own live updates')
  assert.ok(!firstPartials.some((item) => item.data.text.includes('第二问')))

  const noStream = await runSideCommand(
    runner,
    makeLlm(['静默']),
    {
      commandId: 'cmd-stream-off',
      rawInput: '关闭流式',
      agent: { session: makeSession() },
      signal: new AbortController().signal,
    },
    { streaming: false },
  )
  assert.equal(noStream.kind, 'success')
  assert.equal(appended.filter((item) => item.data.commandId === 'cmd-stream-off').length, 0)

  await fs.rm(root, { recursive: true, force: true })
})
