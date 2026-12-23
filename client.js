window.__ModuleLoader__.load({
  id: 'dsh-side-chat',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports
    var React = require('react')
    var h = React.createElement

    var NS = 'dsh-side-chat'
    var STYLE_ID = 'dsh-side-chat-row-styles'

    var zh = {
      title: '旁路快问',
      running: '旁路思考中…',
      streaming: '正在输出…',
      failed: '旁路请求失败',
    }
    var en = {
      title: 'Side chat',
      running: 'Side chat thinking…',
      streaming: 'Streaming…',
      failed: 'Side chat failed',
    }

    var CSS = [
      '.dsh-sc-row {',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 6px;',
      '  box-sizing: border-box;',
      '  width: 100%;',
      '  padding: 10px 12px;',
      '  border: 1px solid var(--dsw-alias-border-subtle, rgba(127, 127, 127, 0.18));',
      '  border-radius: 10px;',
      '  background: var(--dsw-alias-bg-subtle, rgba(127, 127, 127, 0.05));',
      '  color: var(--dsw-alias-text-primary, inherit);',
      '}',
      '.dsh-sc-row[data-state="error"] {',
      '  border-color: var(--dsw-alias-border-danger, rgba(220, 80, 80, 0.45));',
      '}',
      '.dsh-sc-head {',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 8px;',
      '  min-width: 0;',
      '  font-size: 12px;',
      '  color: var(--dsw-alias-text-secondary, rgba(127, 127, 127, 0.85));',
      '}',
      '.dsh-sc-badge {',
      '  flex: none;',
      '  font-weight: 600;',
      '  color: var(--dsw-alias-text-primary, inherit);',
      '}',
      '.dsh-sc-question {',
      '  flex: 1;',
      '  min-width: 0;',
      '  overflow: hidden;',
      '  text-overflow: ellipsis;',
      '  white-space: nowrap;',
      '}',
      '.dsh-sc-status {',
      '  flex: none;',
      '  font-size: 11px;',
      '  opacity: 0.75;',
      '}',
      '.dsh-sc-body {',
      '  white-space: pre-wrap;',
      '  word-break: break-word;',
      '  font-size: 13px;',
      '  line-height: 1.65;',
      '  color: var(--dsw-alias-text-primary, inherit);',
      '}',
      '.dsh-sc-body[data-error="true"] {',
      '  color: var(--dsw-alias-text-danger, #d05050);',
      '}',
      '.dsh-sc-caret {',
      '  display: inline-block;',
      '  margin-left: 2px;',
      '  animation: dsh-sc-blink 1s steps(2, start) infinite;',
      '}',
      '@keyframes dsh-sc-blink { to { visibility: hidden; } }',
      '.dsh-sc-meta {',
      '  font-size: 11px;',
      '  color: var(--dsw-alias-text-tertiary, rgba(127, 127, 127, 0.65));',
      '}',
    ].join('\n')

    /** Split the final answer from the plugin's trailing route/duration footer. */
    function splitOutcomeText(text) {
      if (!text) return { answer: '', meta: '' }
      var marker = '\n\n---\n'
      var at = text.lastIndexOf(marker)
      if (at === -1) return { answer: text, meta: '' }
      var tail = text.slice(at + marker.length)
      if (tail.indexOf('旁路通道') === -1) return { answer: text, meta: '' }
      return {
        answer: text.slice(0, at),
        meta: tail.replace(/^\*+|\*+$/g, '').trim(),
      }
    }

    function SideChatRow(props) {
      var node = props.node || {}
      var outcome = node.outcome
      var text = outcome && typeof outcome.text === 'string' ? outcome.text : ''
      var running = outcome === null || outcome === undefined
      var failed = !!(outcome && outcome.kind === 'error')
      var parts = splitOutcomeText(text)
      var streaming = !running && !failed && !parts.meta
      var question = typeof node.args === 'string' ? node.args.trim() : ''
      var t = typeof props.t === 'function' ? props.t : function (key) { return zh[key] || key }
      var status = running
        ? t('running')
        : streaming
          ? t('streaming')
          : failed
            ? t('failed')
            : ''

      return h(
        'div',
        {
          className: 'dsh-sc-row',
          'data-command': node.name || '',
          'data-state': running || streaming ? 'running' : failed ? 'error' : 'ok',
        },
        h(
          'div',
          { className: 'dsh-sc-head' },
          h('span', { className: 'dsh-sc-badge' }, '/' + (node.name || 'btw')),
          question ? h('span', { className: 'dsh-sc-question', title: question }, question) : null,
          status ? h('span', { className: 'dsh-sc-status' }, status) : null,
        ),
        h(
          'div',
          { className: 'dsh-sc-body', 'data-error': failed ? 'true' : undefined },
          parts.answer || (running ? '' : ''),
          streaming ? h('span', { className: 'dsh-sc-caret' }, '▍') : null,
        ),
        parts.meta ? h('div', { className: 'dsh-sc-meta' }, parts.meta) : null,
      )
    }

    exports.name = 'dsh-side-chat'
    exports.inject = ['slots', 'locale']
    exports.apply = function apply(ctx) {
      ctx.effect(function () {
        if (typeof document === 'undefined') return function () {}
        var style = document.getElementById(STYLE_ID)
        var created = !style
        if (!style) {
          style = document.createElement('style')
          style.id = STYLE_ID
          document.head.appendChild(style)
        }
        style.textContent = CSS
        return function () {
          if (created && style.parentNode) style.parentNode.removeChild(style)
        }
      })
      ctx.effect(function () {
        return ctx.locale.register(NS, { zh: zh, en: en })
      })
      var register = function (key) {
        ctx.slots.inject('conversation.chat.commandview', function () {
          return ctx.slots.register(
            { name: 'conversation.chat.commandview', key: key, locale: NS },
            SideChatRow,
          )
        })
      }
      register('btw')
      register('side')
    }

    return module.exports
  },
})
