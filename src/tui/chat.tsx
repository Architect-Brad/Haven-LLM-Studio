import React, { useEffect, useState } from 'react';
import { pathToFileURL } from 'url';

/**
 * Ink 5 and its companion packages are ESM-only. This project compiles to
 * CommonJS, and Node cannot require() an ESM graph with top-level await, so
 * load the UI libraries with a real (non-transpiled) dynamic import. Resolve
 * the specifier from this module first so imports work from any cwd.
 */
const nativeImport = (specifier: string): Promise<any> => {
  const resolved = pathToFileURL(require.resolve(specifier)).href;
  return new Function('specifier', 'return import(specifier)')(resolved);
};

type InkModule = typeof import('ink');
type TextInputModule = typeof import('ink-text-input');
type SpinnerModule = typeof import('ink-spinner');

interface Message {
  role: 'user' | 'assistant';
  content: string;
}

interface ChatProps {
  model?: string;
  apiUrl?: string;
}

interface ChatDeps {
  ink: InkModule;
  TextInput: TextInputModule['default'];
  Spinner: SpinnerModule['default'];
}

interface ChatInnerProps extends ChatProps, ChatDeps {}

const ChatInner: React.FC<ChatInnerProps> = ({
  ink,
  TextInput,
  Spinner,
  model = process.env.HAVEN_MODEL || 'default',
  apiUrl = (process.env.HAVEN_SERVER_URL || 'http://127.0.0.1:1234').replace(/\/+$/, ''),
}) => {
  const { Box, Text, useInput, useApp } = ink;
  const [messages, setMessages] = useState<Message[]>([]);
  const [inputValue, setInputValue] = useState('');
  const [isGenerating, setIsGenerating] = useState(false);
  const [currentResponse, setCurrentResponse] = useState('');
  const { exit } = useApp();

  useInput((input, key) => {
    if (key.ctrl && (input === 'q' || input === 'c')) {
      exit();
    }
  });

  const errorMessage = (error: any): string => {
    const message = typeof error?.message === 'string' ? error.message : String(error);
    return message.includes('fetch failed')
      ? `Cannot reach ${apiUrl}. Start the server with 'haven serve'.`
      : message;
  };

  const handleSend = async () => {
    const prompt = inputValue.trim();
    if (!prompt || isGenerating) return;

    const userMessage: Message = { role: 'user', content: prompt };
    const history = [...messages, userMessage];
    setMessages(history);
    setInputValue('');
    setIsGenerating(true);
    setCurrentResponse('');

    let fullText = '';
    try {
      const response = await fetch(`${apiUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: history,
          model,
          stream: true,
          max_tokens: 512,
        }),
      });

      if (!response.ok) {
        let detail = `HTTP ${response.status} ${response.statusText}`;
        try {
          const body: any = await response.json();
          if (typeof body?.error === 'string') detail = body.error;
          else if (typeof body?.error?.message === 'string') detail = body.error.message;
          else if (typeof body?.message === 'string') detail = body.message;
        } catch {
          // Keep the HTTP status as the error detail.
        }
        throw new Error(detail);
      }

      const reader = response.body?.getReader();
      if (!reader) throw new Error('Server returned no response stream');

      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        // SSE events can straddle network chunks, so keep a leftover buffer.
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const data = trimmed.slice(5).trim();
          if (!data || data === '[DONE]') continue;

          let parsed: any;
          try {
            parsed = JSON.parse(data);
          } catch {
            continue;
          }
          if (parsed?.error) {
            throw new Error(
              typeof parsed.error === 'string' ? parsed.error : parsed.error.message || 'stream error'
            );
          }
          const token = parsed?.choices?.[0]?.delta?.content || parsed?.choices?.[0]?.text || '';
          if (token) {
            fullText += token;
            setCurrentResponse(fullText);
          }
        }
      }

      setMessages(prev => [...prev, {
        role: 'assistant',
        content: fullText.trim() || '(empty response)',
      }]);
    } catch (error: any) {
      setMessages(prev => [...prev, {
        role: 'assistant',
        content: `❌ Error: ${errorMessage(error)}`,
      }]);
    } finally {
      setCurrentResponse('');
      setIsGenerating(false);
    }
  };

  return (
    <Box flexDirection="column" width="100%" paddingX={2}>
      <Box marginBottom={1}>
        <Text bold color="cyan">🤖 Haven Chat</Text>
        <Text color="gray"> | Model: {model} | Ctrl+Q to exit</Text>
      </Box>

      <Box flexDirection="column" marginBottom={1}>
        {messages.map((msg, i) => (
          <Box key={i} flexDirection="column" marginBottom={1}>
            {msg.role === 'user' ? (
              <Box>
                <Text bold color="green">You: </Text>
                <Text>{msg.content}</Text>
              </Box>
            ) : (
              <Box>
                <Text bold color="magenta">Haven: </Text>
                <Text wrap="wrap">{msg.content}</Text>
              </Box>
            )}
          </Box>
        ))}

        {isGenerating && (
          <Box>
            <Text bold color="magenta">Haven: </Text>
            <Text color="yellow"><Spinner type="dots" /></Text>
            <Text wrap="wrap"> {currentResponse}</Text>
          </Box>
        )}
      </Box>

      <Box>
        <Text bold color="green">{'>'} </Text>
        <TextInput
          value={inputValue}
          onChange={setInputValue}
          onSubmit={handleSend}
          placeholder="Type a message..."
        />
      </Box>
    </Box>
  );
};

const Chat: React.FC<ChatProps> = (props) => {
  const [deps, setDeps] = useState<ChatDeps | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let mounted = true;
    Promise.all([
      nativeImport('ink') as Promise<InkModule>,
      nativeImport('ink-text-input') as Promise<TextInputModule>,
      nativeImport('ink-spinner') as Promise<SpinnerModule>,
    ]).then(([ink, textInput, spinner]) => {
      if (mounted) {
        setDeps({ ink, TextInput: textInput.default, Spinner: spinner.default });
      }
    }).catch((error: any) => {
      if (mounted) setLoadError(error?.message || String(error));
    });
    return () => { mounted = false; };
  }, []);

  if (loadError) {
    console.error(`❌ Failed to load chat UI: ${loadError}`);
    return null;
  }
  if (!deps) return null;
  return <ChatInner {...deps} {...props} />;
};

export default Chat;
