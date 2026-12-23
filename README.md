# dsh-side-chat

DeepSeek Harness headless `/side` (`/btw`) side-channel assistant plugin.

- Tools: `side_ask`, `side_history`
- Native slash commands: `/side <question>` and `/btw <question>` (registered through the DSH `commands` service; runs directly without creating a model message, automatically attaches a bounded read-only snapshot of the current session's recent turns, and renders the answer in the command result area).
- Keeps tangent questions out of main conversation history and main KV cache by invoking an isolated, zero-tool `ctx.llm.stream` call.
- Optionally reads a bounded, read-only snapshot of recent turns from a main session (`.jsonl` and multi-frame `.jsonl.zstd`) so you can ask contextual follow-ups without derailing the main task.
- Automatically infers fallback `provider` / `model` from recent `request/header` session events when not explicitly configured.
