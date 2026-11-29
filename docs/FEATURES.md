# Model Management, Tool Calling & Chat Templates

## Model management

Models live in `HAVEN_MODELS_DIR` (default `~/.haven/models`). The server scans
that directory on every `GET /api/models` and reads metadata directly from the
GGUF header — architecture, quantization, context length, block count,
embedding length, BOS/EOS tokens, and the embedded chat template. Metadata is
cached by file path + modification time, so repeated listings are cheap.

Endpoints:

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/models` | List models with real GGUF metadata |
| `POST` | `/api/models/load` | Load a model by path |
| `POST` | `/api/models/unload` | Unload the current model |
| `DELETE` | `/api/models/:name` | Delete a model (filename only, no traversal) |
| `POST` | `/api/models/download` | Download from HuggingFace |
| `GET` | `/api/models/downloads` | List download tasks |
| `GET` | `/api/models/downloads/:id` | Inspect one download |
| `DELETE` | `/api/models/downloads/:id` | Cancel an active download |

`POST /api/models/download` accepts `{ "repo_id": "owner/model", "filename": "model.gguf" }`.
By default it waits for completion and returns JSON. Clients that send
`Accept: text/event-stream` receive SSE events (`started`, progress with
`percent`/`message`, then `completed` or `failed`). Downloads are atomic:
bytes go to a `.part` file and are renamed only on success. They can be
cancelled, honour `HF_TOKEN`, follow redirects safely (max 5), and throttle
progress events to ~4 Hz.

## Function calling and MCP

The server supports OpenAI-style `tools` on `POST /v1/chat/completions`.
When tools are supplied, Haven:

1. Injects tool definitions and a JSON response format into the system prompt.
2. Parses `{"tool_calls":[{"name":...,"arguments":{...}}]}` from the model's
   output (fenced or bare JSON).
3. Executes each call against the local tool registry / MCP servers.
4. Feeds results back to the model for a final answer (up to 3 rounds).

Responses include `message.tool_calls` and `finish_reason: "tool_calls"` when
tools were used. Streaming requests with tools return the final answer as SSE.

MCP servers are configured in `~/.haven/mcp.json` (or `HAVEN_MCP_CONFIG`):

```json
{
  "mcpServers": {
    "files": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/home/me/docs"],
      "env": {}
    }
  }
}
```

Each server is spawned over stdio, initialized with the `2024-11-05` protocol,
and its tools are exposed as `<server>_<tool>`. Connections are established at
startup; a failed server is logged and skipped without blocking the API.

Additional endpoints:

- `GET /api/tools` — list available tools
- `POST /api/tools/:name/call` — call one directly with `{ "arguments": {} }`

## Chat templates from model metadata

Prompt formatting now prefers the `tokenizer.chat_template` string embedded
in the loaded model's GGUF metadata over the old filename heuristics. The
built-in renderer supports the Jinja subset mainstream GGUF templates use:
`{{ ... }}`, `{% if/elif/else %}`, `{% for %}`, `{% set %}`, `loop.index0`,
`loop.last`, filters, slicing (`messages[1:]`), and whitespace control.

If a template is missing or fails to render, Haven falls back to the
name-based Llama-3 / ChatML / Mistral / Gemma / Llama-2 heuristics.

Note: this renders templates in TypeScript. It does not require the native
addon, so chat formatting works in mock mode too. Native llama.cpp template
rendering with tool schemas is a future upgrade.
