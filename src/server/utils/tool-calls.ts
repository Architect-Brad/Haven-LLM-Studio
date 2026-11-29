/** Parsing and prompt helpers for OpenAI-style tool calling. */

export interface ParsedToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

interface ToolLike {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const candidates: string[] = [trimmed];

  // Strip markdown code fences if the model wrapped its JSON.
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) candidates.push(fenced[1].trim());

  // Otherwise find the outermost {...} block.
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start !== -1 && end > start) candidates.push(trimmed.slice(start, end + 1));

  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      continue;
    }
  }
  return undefined;
}

/**
 * Extract tool calls from a model response. Accepts the common shapes:
 *   {"tool_calls":[{"name":"x","arguments":{...}}]}
 *   {"tool_call":{"name":"x","arguments":{...}}}
 */
export function parseToolCalls(text: string, allowedNames?: string[]): ParsedToolCall[] {
  const parsed = extractJson(text);
  if (!parsed || typeof parsed !== 'object') return [];

  const container = parsed as Record<string, unknown>;
  let raw: unknown = container.tool_calls ?? container.tool_call ?? container.calls;

  if (!raw && typeof container.name === 'string') raw = [container];
  if (!raw) return [];

  const list = Array.isArray(raw) ? raw : [raw];
  const calls: ParsedToolCall[] = [];

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    const name = typeof entry.name === 'string'
      ? entry.name
      : typeof entry.function === 'object' && entry.function !== null
        ? (entry.function as Record<string, unknown>).name
        : undefined;
    if (typeof name !== 'string') continue;
    if (allowedNames && !allowedNames.includes(name)) continue;

    let args = entry.arguments ?? entry.args ?? (entry.function as Record<string, unknown> | undefined)?.arguments;
    if (typeof args === 'string') {
      try { args = JSON.parse(args); } catch { args = {}; }
    }
    if (!args || typeof args !== 'object') args = {};

    calls.push({
      id: typeof entry.id === 'string' ? entry.id : `call_${Date.now()}_${calls.length}`,
      name,
      arguments: args as Record<string, unknown>,
    });
  }

  return calls;
}

/** Instructions appended to the system prompt when tools are available. */
export function buildToolInstructions(tools: ToolLike[]): string {
  if (tools.length === 0) return '';

  const definitions = tools.map((tool) => ({
    name: tool.name,
    description: tool.description || '',
    parameters: tool.inputSchema || { type: 'object', properties: {} },
  }));

  return [
    'You have access to the following tools. Each tool has a name and a JSON Schema for its arguments:',
    JSON.stringify(definitions, null, 2),
    '',
    'If you need a tool, respond with ONLY a JSON object in this exact form and nothing else:',
    '{"tool_calls":[{"name":"<tool name>","arguments":{...}}]}',
    'You may request several tools at once. Wait for their results before answering.',
    'If no tool is needed, answer normally as plain text.',
  ].join('\n');
}
