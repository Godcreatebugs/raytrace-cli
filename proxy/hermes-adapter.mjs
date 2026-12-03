/**
 * Translates OpenAI Chat Completions (/v1/chat/completions) request and
 * response payloads into OpenAI Responses API shape at write time so Hermes
 * (and other Chat Completions clients) share the evidence store, trace view,
 * search index, and attribution pipeline with Codex and Claude Code.
 */

function extractTextContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : String(content);
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return '';
      if (typeof part.text === 'string') return part.text;
      if (typeof part.content === 'string') return part.content;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function convertMessageContent(content, textType) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : content;
  return content.map((part) => {
    if (typeof part === 'string') return { type: textType, text: part };
    if (!part || typeof part !== 'object') return part;
    if (part.type === 'text' && typeof part.text === 'string') return { type: textType, text: part.text };
    if (part.type === 'image_url') {
      const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
      return { type: 'input_image', ...(url ? { image_url: url } : {}) };
    }
    return part;
  });
}

function serializeArguments(raw) {
  if (typeof raw === 'string') return raw;
  if (raw == null) return '{}';
  try { return JSON.stringify(raw); } catch { return String(raw); }
}

function toolCallsFromMessage(message) {
  if (!message || typeof message !== 'object') return [];
  if (Array.isArray(message.tool_calls)) return message.tool_calls;
  if (message.function_call && typeof message.function_call === 'object') {
    return [{ id: message.function_call.id ?? null, type: 'function', function: message.function_call }];
  }
  return [];
}

function convertToolDefinition(tool) {
  if (!tool || typeof tool !== 'object') return tool;
  if (tool.type !== 'function' || !tool.function || typeof tool.function !== 'object') return tool;
  const fn = tool.function;
  return {
    type: 'function',
    name: fn.name,
    ...(fn.description !== undefined ? { description: fn.description } : {}),
    ...(fn.parameters !== undefined ? { parameters: fn.parameters } : {}),
    ...(fn.strict !== undefined ? { strict: fn.strict } : {}),
  };
}

function convertToolOutput(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const text = extractTextContent(content);
    return text || JSON.stringify(content);
  }
  if (content == null) return '';
  try { return JSON.stringify(content); } catch { return String(content); }
}

/** True when a payload carries OpenAI Chat Completions `messages`. */
export function isChatCompletionRequest(payload) {
  return Boolean(payload && typeof payload === 'object' && !Array.isArray(payload) && Array.isArray(payload.messages));
}

/** True when a payload is a Chat Completions response object (or synthesized
 * from `chat.completion.chunk` SSE events). */
export function isChatCompletionResponse(payload) {
  return Boolean(
    payload
    && typeof payload === 'object'
    && !Array.isArray(payload)
    && (payload.object === 'chat.completion' || Array.isArray(payload.choices)),
  );
}

/** Convert a Chat Completions request payload into OpenAI Responses shape. */
export function adaptChatRequest(payload) {
  if (!isChatCompletionRequest(payload)) return payload;

  const instructions = [];
  const input = [];

  for (const msg of payload.messages) {
    if (!msg || typeof msg !== 'object') continue;
    const role = msg.role || 'user';
    if (role === 'system' || role === 'developer') {
      const text = extractTextContent(msg.content);
      if (text) instructions.push(text);
      continue;
    }
    if (role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: msg.tool_call_id ?? msg.call_id ?? null,
        output: convertToolOutput(msg.content),
      });
      continue;
    }
    if (role === 'assistant') {
      const reasoning = typeof msg.reasoning_content === 'string' ? msg.reasoning_content
        : typeof msg.reasoning === 'string' ? msg.reasoning : '';
      if (reasoning) {
        input.push({ type: 'reasoning', summary: [{ type: 'summary_text', text: reasoning }] });
      }
      const hasBody = (typeof msg.content === 'string' && msg.content.length > 0)
        || (Array.isArray(msg.content) && msg.content.length > 0);
      if (hasBody) {
        const text = extractTextContent(msg.content);
        input.push({
          type: 'message',
          role: 'assistant',
          content: typeof msg.content === 'string'
            ? [{ type: 'output_text', text }]
            : convertMessageContent(msg.content, 'output_text'),
        });
      }
      for (const tc of toolCallsFromMessage(msg)) {
        input.push({
          type: 'function_call',
          call_id: tc?.id ?? null,
          name: tc?.function?.name ?? tc?.name ?? 'tool',
          arguments: serializeArguments(tc?.function?.arguments ?? tc?.arguments),
        });
      }
      continue;
    }

    input.push({
      type: 'message',
      role,
      content: convertMessageContent(msg.content ?? '', 'input_text'),
    });
  }

  const out = {};
  for (const [key, value] of Object.entries(payload)) {
    if (key === 'messages' || key === 'tools' || key === 'max_tokens' || key === 'max_completion_tokens') continue;
    out[key] = value;
  }
  if (payload.max_output_tokens !== undefined) out.max_output_tokens = payload.max_output_tokens;
  else if (payload.max_completion_tokens !== undefined) out.max_output_tokens = payload.max_completion_tokens;
  else if (payload.max_tokens !== undefined) out.max_output_tokens = payload.max_tokens;

  if (instructions.length && out.instructions === undefined) out.instructions = instructions.join('\n\n');
  out.input = input;
  if (Array.isArray(payload.tools)) out.tools = payload.tools.map(convertToolDefinition);
  return out;
}

function adaptUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined;
  const inputTokens = usage.input_tokens ?? usage.prompt_tokens ?? 0;
  const outputTokens = usage.output_tokens ?? usage.completion_tokens ?? 0;
  const inputDetails = usage.input_tokens_details ?? usage.prompt_tokens_details;
  const outputDetails = usage.output_tokens_details ?? usage.completion_tokens_details;
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: usage.total_tokens ?? (inputTokens + outputTokens),
    ...(inputDetails ? { input_tokens_details: inputDetails } : {}),
    ...(outputDetails ? { output_tokens_details: outputDetails } : {}),
    ...(usage.cost != null ? { cost: usage.cost } : {}),
  };
}

/** Convert a Chat Completions response (or error body on a /chat/completions
 * exchange) into OpenAI Responses shape. */
export function adaptChatResponse(payload, { status } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  if (Array.isArray(payload.output)) return payload;

  if (!isChatCompletionResponse(payload)) {
    if (payload.error || Number(status) >= 400) {
      return {
        id: payload.id ?? null,
        object: 'response',
        status: 'failed',
        error: payload.error ?? payload,
        output: [],
        ...(payload.model ? { model: payload.model } : {}),
      };
    }
    return payload;
  }

  const choice = payload.choices?.[0];
  const msg = choice?.message ?? {};
  const output = [];

  const reasoning = typeof msg.reasoning_content === 'string' ? msg.reasoning_content
    : typeof msg.reasoning === 'string' ? msg.reasoning : '';
  if (reasoning) {
    output.push({ type: 'reasoning', status: 'completed', summary: [{ type: 'summary_text', text: reasoning }] });
  }

  const text = extractTextContent(msg.content);
  const refusal = typeof msg.refusal === 'string' ? msg.refusal : '';
  if (text || refusal) {
    output.push({
      type: 'message',
      role: msg.role || 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: text || refusal }],
    });
  }

  for (const tc of toolCallsFromMessage(msg)) {
    output.push({
      type: 'function_call',
      status: 'completed',
      call_id: tc?.id ?? null,
      name: tc?.function?.name ?? tc?.name ?? 'tool',
      arguments: serializeArguments(tc?.function?.arguments ?? tc?.arguments),
    });
  }

  const responseStatus = payload.error || Number(status) >= 400 ? 'failed'
    : choice?.finish_reason === 'length' ? 'incomplete' : 'completed';

  const usage = adaptUsage(payload.usage);
  return {
    id: payload.id ?? null,
    object: 'response',
    ...(payload.created != null ? { created_at: payload.created } : {}),
    ...(payload.model != null ? { model: payload.model } : {}),
    status: responseStatus,
    ...(payload.error ? { error: payload.error } : {}),
    output,
    ...(usage ? { usage } : {}),
  };
}

/** Normalize a Chat Completions request/response pair before persisting to DB. */
export function adaptHermesExchange({ route, request, response, status } = {}) {
  const isChatRoute = typeof route === 'string' && route.includes('/chat/completions');
  const chatReq = isChatRoute || isChatCompletionRequest(request);
  const chatRes = isChatRoute || isChatCompletionResponse(response);
  return {
    request: chatReq ? adaptChatRequest(request) : request,
    response: chatRes ? adaptChatResponse(response, { status }) : response,
    adapted: Boolean(chatReq || chatRes),
  };
}
