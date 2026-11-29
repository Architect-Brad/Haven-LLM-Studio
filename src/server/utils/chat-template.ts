/**
 * Small Jinja-compatible template renderer for GGUF `tokenizer.chat_template`
 * metadata. It intentionally supports the subset used by mainstream GGUF
 * templates: text, {{ expressions }}, {% if/elif/else %}, {% for %}, {% set %},
 * loop.index/index0/first/last, filters, and whitespace control ({%- / -%}).
 *
 * Unknown constructs are ignored rather than crashing inference.
 */

type AstNode =
  | { kind: 'text'; value: string }
  | { kind: 'output'; expr: string }
  | { kind: 'set'; name: string; expr: string }
  | { kind: 'if'; branches: Array<{ expr: string; body: AstNode[] }>; elseBody: AstNode[] }
  | { kind: 'for'; variable: string; expr: string; body: AstNode[] };

type Token =
  | { kind: 'text'; value: string }
  | { kind: 'expr'; value: string }
  | { kind: 'stmt'; value: string };

function tokenize(template: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  let pendingText = '';

  const pushText = (value: string) => {
    if (value) tokens.push({ kind: 'text', value });
  };

  while (index < template.length) {
    const openExpr = template.indexOf('{{', index);
    const openStmt = template.indexOf('{%', index);
    let open = -1;
    let kind: 'expr' | 'stmt' = 'expr';

    if (openExpr !== -1 && (openStmt === -1 || openExpr < openStmt)) {
      open = openExpr;
      kind = 'expr';
    } else if (openStmt !== -1) {
      open = openStmt;
      kind = 'stmt';
    }

    if (open === -1) {
      pushText(pendingText + template.slice(index));
      break;
    }

    let text = pendingText + template.slice(index, open);
    let trimLeft = false;
    if (template[open + 2] === '-') {
      trimLeft = true;
      text = text.replace(/\s+$/, '');
    }
    pushText(text);
    pendingText = '';

    const closeToken = kind === 'expr' ? '}}' : '%}';
    const close = template.indexOf(closeToken, open + 2);
    if (close === -1) {
      pushText(template.slice(open));
      break;
    }

    let inner = template.slice(open + 2, close).trim();
    if (trimLeft) inner = inner.replace(/^-/, '').trim();

    let trimRight = false;
    if (inner.endsWith('-')) {
      trimRight = true;
      inner = inner.slice(0, -1).trim();
    }

    tokens.push({ kind, value: inner });
    index = close + closeToken.length;

    if (trimRight) {
      while (index < template.length && /\s/.test(template[index])) index++;
    }
  }

  return tokens;
}

function parse(tokens: Token[]): AstNode[] {
  let position = 0;

  const parseUntil = (stops: string[]): AstNode[] => {
    const nodes: AstNode[] = [];

    while (position < tokens.length) {
      const token = tokens[position];

      if (token.kind === 'text') {
        nodes.push({ kind: 'text', value: token.value });
        position++;
        continue;
      }
      if (token.kind === 'expr') {
        nodes.push({ kind: 'output', expr: token.value });
        position++;
        continue;
      }

      const match = token.value.match(/^(\w+)(?:\s+([\s\S]*))?$/);
      const keyword = match ? match[1] : '';
      if (stops.includes(keyword)) return nodes;

      if (keyword === 'if' && match) {
        position++;
        const branches: Array<{ expr: string; body: AstNode[] }> = [];
        branches.push({ expr: match[2] || '', body: parseUntil(['elif', 'else', 'endif']) });
        while (position < tokens.length && tokens[position].kind === 'stmt') {
          const next = tokens[position].value.trim();
          if (next.startsWith('elif ')) {
            position++;
            branches.push({
              expr: next.slice(5).trim(),
              body: parseUntil(['elif', 'else', 'endif']),
            });
          } else if (next === 'else') {
            position++;
            const elseBody = parseUntil(['endif']);
            consume('endif');
            nodes.push({ kind: 'if', branches, elseBody });
            break;
          } else {
            break;
          }
        }
        if (!nodes.length || nodes[nodes.length - 1].kind !== 'if') {
          consume('endif');
          nodes.push({ kind: 'if', branches, elseBody: [] });
        }
        continue;
      }

      if (keyword === 'for' && match) {
        const forMatch = (match[2] || '').match(/^(\w+)\s+in\s+([\s\S]+)$/);
        position++;
        if (!forMatch) continue;
        const body = parseUntil(['endfor']);
        consume('endfor');
        nodes.push({ kind: 'for', variable: forMatch[1], expr: forMatch[2], body });
        continue;
      }

      if (keyword === 'set' && match) {
        const setMatch = (match[2] || '').match(/^(\w+)\s*=\s*([\s\S]+)$/);
        position++;
        if (setMatch) nodes.push({ kind: 'set', name: setMatch[1], expr: setMatch[2] });
        continue;
      }

      // Unsupported statement (e.g. macro, raw) - skip it.
      position++;
    }

    return nodes;
  };

  const consume = (keyword: string) => {
    const token = tokens[position];
    if (token && token.kind === 'stmt' && token.value.trim() === keyword) position++;
  };

  return parseUntil([]);
}

// ── Expression evaluation ──────────────────────────────────────────

type Scope = Record<string, unknown>;

class ExpressionParser {
  private index = 0;

  constructor(private readonly source: string, private readonly scope: Scope) {}

  private peek(): string {
    return this.source.slice(this.index).trimStart();
  }

  private consume(value: string): boolean {
    const rest = this.peek();
    if (rest.startsWith(value)) {
      this.index = this.source.length - rest.length + value.length;
      return true;
    }
    return false;
  }

  private readIdentifier(): string {
    const rest = this.peek();
    const match = rest.match(/^[A-Za-z_]\w*/);
    if (!match) throw new Error(`Expected identifier in: ${rest}`);
    this.index = this.source.length - rest.length + match[0].length;
    return match[0];
  }

  parse(): unknown {
    const value = this.parseOr();
    return value;
  }

  private parseOr(): unknown {
    let left = this.parseAnd();
    while (this.consume('or')) left = Boolean(left) || Boolean(this.parseAnd());
    return left;
  }

  private parseAnd(): unknown {
    let left = this.parseNot();
    while (this.consume('and')) left = Boolean(left) && Boolean(this.parseNot());
    return left;
  }

  private parseNot(): unknown {
    if (this.consume('not ')) return !this.parseNot();
    return this.parseComparison();
  }

  private parseComparison(): unknown {
    let left = this.parseAdditive();
    for (;;) {
      if (this.consume('==')) { left = left === this.parseAdditive(); continue; }
      if (this.consume('!=')) { left = left !== this.parseAdditive(); continue; }
      if (this.consume('<=')) { left = Number(left) <= Number(this.parseAdditive()); continue; }
      if (this.consume('>=')) { left = Number(left) >= Number(this.parseAdditive()); continue; }
      if (this.consume('<')) { left = Number(left) < Number(this.parseAdditive()); continue; }
      if (this.consume('>')) { left = Number(left) > Number(this.parseAdditive()); continue; }
      if (this.consume('not in')) {
        const right = this.parseAdditive();
        left = !Array.isArray(right) || !right.includes(left);
        continue;
      }
      if (this.consume('in')) {
        const right = this.parseAdditive();
        left = Array.isArray(right) && right.includes(left);
        continue;
      }
      return left;
    }
  }

  private parseAdditive(): unknown {
    let left = this.parseMultiplicative();
    for (;;) {
      if (this.consume('+')) { left = (left as any) + this.parseMultiplicative(); continue; }
      if (this.consume('-')) { left = Number(left) - Number(this.parseMultiplicative()); continue; }
      return left;
    }
  }

  private parseMultiplicative(): unknown {
    let left = this.parseUnary();
    for (;;) {
      if (this.consume('*')) { left = Number(left) * Number(this.parseUnary()); continue; }
      if (this.consume('/')) { left = Number(left) / Number(this.parseUnary()); continue; }
      return left;
    }
  }

  private parseUnary(): unknown {
    if (this.consume('-')) return -Number(this.parseUnary());
    return this.parsePostfix();
  }

  private parsePostfix(): unknown {
    let value = this.parsePrimary();

    for (;;) {
      const rest = this.peek();
      if (rest.startsWith('.')) {
        this.index = this.source.length - rest.length + 1;
        const key = this.readIdentifier();
        value = value == null ? undefined : (value as Record<string, unknown>)[key];
        continue;
      }
      if (rest.startsWith('[')) {
        this.index = this.source.length - rest.length + 1;
        // Support both indexing (messages[0]) and slicing (messages[1:]).
        const leadingColon = this.peek().startsWith(':');
        const start = leadingColon ? undefined : this.parse();
        const isSlice = leadingColon || this.peek().startsWith(':');
        let end: unknown = undefined;
        if (this.consume(':')) {
          end = this.peek().startsWith(']') ? undefined : this.parse();
        }
        if (!this.consume(']')) throw new Error(`Expected ] in: ${this.source}`);

        if (value == null) {
          value = undefined;
        } else if (isSlice) {
          const from = start === undefined ? 0 : Number(start);
          const to = end === undefined ? undefined : Number(end);
          value = (value as unknown[]).slice(from, to);
        } else {
          value = (value as Record<string, unknown>)[String(start)];
        }
        continue;
      }
      if (rest.startsWith('(')) {
        this.index = this.source.length - rest.length + 1;
        const args: unknown[] = [];
        if (!this.consume(')')) {
          do {
            args.push(this.parse());
          } while (this.consume(','));
          if (!this.consume(')')) throw new Error(`Expected ) in: ${this.source}`);
        }
        if (typeof value === 'function') value = (value as (...a: unknown[]) => unknown)(...args);
        else value = undefined;
        continue;
      }
      if (rest.startsWith('|')) {
        this.index = this.source.length - rest.length + 1;
        const filter = this.readIdentifier();
        let args: unknown[] = [];
        if (this.consume('(')) {
          if (!this.consume(')')) {
            do { args.push(this.parse()); } while (this.consume(','));
            this.consume(')');
          }
        }
        value = applyFilter(filter, value, args);
        continue;
      }
      return value;
    }
  }

  private parsePrimary(): unknown {
    const rest = this.peek();

    if (rest.length === 0) return undefined;

    if (rest[0] === '"' || rest[0] === "'") {
      const quote = rest[0];
      let value = '';
      let i = 1;
      while (i < rest.length && rest[i] !== quote) {
        if (rest[i] === '\\' && i + 1 < rest.length) {
          const escaped = rest[i + 1];
          value += escaped === 'n' ? '\n' : escaped === 't' ? '\t' : escaped;
          i += 2;
        } else {
          value += rest[i++];
        }
      }
      this.index = this.source.length - rest.length + Math.min(i + 1, rest.length);
      return value;
    }

    if (/^\d/.test(rest)) {
      const match = rest.match(/^\d+(\.\d+)?/)!;
      this.index = this.source.length - rest.length + match[0].length;
      return Number(match[0]);
    }

    if (rest.startsWith('(')) {
      this.index = this.source.length - rest.length + 1;
      const value = this.parse();
      this.consume(')');
      return value;
    }

    if (rest.startsWith('[')) {
      this.index = this.source.length - rest.length + 1;
      const values: unknown[] = [];
      if (!this.consume(']')) {
        do { values.push(this.parse()); } while (this.consume(','));
        this.consume(']');
      }
      return values;
    }

    const identifier = this.readIdentifier();
    if (identifier === 'true') return true;
    if (identifier === 'false') return false;
    if (identifier === 'none' || identifier === 'None' || identifier === 'null') return null;

    const value = this.scope[identifier];
    if (typeof value === 'function') return value;
    return value;
  }
}

function applyFilter(name: string, value: unknown, args: unknown[]): unknown {
  switch (name) {
    case 'tojson': return JSON.stringify(value);
    case 'e':
    case 'escape': return String(value ?? '');
    case 'length': return (value as string | unknown[])?.length ?? 0;
    case 'join': return Array.isArray(value) ? value.join(String(args[0] ?? '')) : String(value ?? '');
    case 'default': return value === undefined || value === null || value === '' ? args[0] : value;
    case 'string': return String(value ?? '');
    default: return value;
  }
}

function stringify(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function renderNodes(nodes: AstNode[], scope: Scope): string {
  let output = '';

  for (const node of nodes) {
    switch (node.kind) {
      case 'text':
        output += node.value;
        break;
      case 'output':
        try {
          output += stringify(new ExpressionParser(node.expr, scope).parse());
        } catch {
          // A malformed expression should not break inference.
        }
        break;
      case 'set':
        try {
          scope[node.name] = new ExpressionParser(node.expr, scope).parse();
        } catch {
          // ignore
        }
        break;
      case 'if': {
        let rendered = false;
        for (const branch of node.branches) {
          let truthy = false;
          try {
            truthy = Boolean(new ExpressionParser(branch.expr, scope).parse());
          } catch {
            truthy = false;
          }
          if (truthy) {
            output += renderNodes(branch.body, scope);
            rendered = true;
            break;
          }
        }
        if (!rendered) output += renderNodes(node.elseBody, scope);
        break;
      }
      case 'for': {
        let items: unknown = undefined;
        try {
          items = new ExpressionParser(node.expr, scope).parse();
        } catch {
          items = [];
        }
        if (!Array.isArray(items)) break;
        const parentLoop = scope.loop;
        items.forEach((item, index) => {
          const childScope: Scope = {
            ...scope,
            [node.variable]: item,
            loop: {
              index: index + 1,
              index0: index,
              first: index === 0,
              last: index === items.length - 1,
              length: items.length,
            },
          };
          output += renderNodes(node.body, childScope);
        });
        scope.loop = parentLoop;
        break;
      }
    }
  }

  return output;
}

export interface RenderChatTemplateOptions {
  messages: Array<{ role: string; content: string }>;
  bosToken?: string;
  eosToken?: string;
  addGenerationPrompt?: boolean;
  tools?: unknown[];
}

/** Render a GGUF chat template into a prompt string. */
export function renderChatTemplate(template: string, options: RenderChatTemplateOptions): string {
  const scope: Scope = {
    messages: options.messages,
    bos_token: options.bosToken ?? '',
    eos_token: options.eosToken ?? '',
    add_generation_prompt: options.addGenerationPrompt ?? false,
    tools: options.tools ?? [],
    raise_exception: (message: string) => {
      throw new Error(`Chat template: ${message}`);
    },
  };

  return renderNodes(parse(tokenize(template)), scope);
}
