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
  await fs.mkdir(sessionsDir, { recursive: true })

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
      path.join(sessionsDir, `${sid}.jsonl.zstd`),
      Buffer.concat([
        zlib.zstdCompressSync(Buffer.from(headerLine, 'utf8')),
        zlib.zstdCompressSync(Buffer.from(bodyLines, 'utf8')),
      ]),
    )
  } else {
    await fs.writeFile(path.join(sessionsDir, `${sid}.jsonl`), headerLine + bodyLines, 'utf8')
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
