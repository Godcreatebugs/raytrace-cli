/**
 * What the proxy keeps of a model request and its response, shared by the
 * local proxy (raytace-proxy.mjs) and RayTrace's hosted evidence service.
 */

// A count is not a credential: usage reports token counts (input_tokens,
// output_tokens_details) under names that look like tokens.
const isCount = (value) => value === null || typeof value === 'number'
  || (typeof value === 'object' && Object.values(value).every(isCount));
const isCredential = (key, value) => /authorization|api[-_]?key|secret|password/i.test(key)
  || (/token/i.test(key) && !isCount(value));

/** The value with every credential-looking field replaced, at any depth. */
export function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) =>
    isCredential(key, item) ? [key, '[REDACTED]'] : [key, redact(item)],
  ));
}

function appendChatChunk(state, event) {
  state.hasChatChunks = true;
  if (state.id == null && event.id) state.id = event.id;
  if (state.created == null && event.created != null) state.created = event.created;
  if (state.model == null && event.model) state.model = event.model;
  if (!state.systemFingerprint && event.system_fingerprint) state.systemFingerprint = event.system_fingerprint;
  if (event.usage && typeof event.usage === 'object') state.usage = event.usage;
  if (!Array.isArray(event.choices)) return;

  for (const [offset, choice] of event.choices.entries()) {
    const idx = Number.isInteger(choice?.index) ? choice.index : offset;
    let entry = state.choices.get(idx);
    if (!entry) {
      entry = { role: 'assistant', content: '', hasContent: false, reasoning: '', refusal: '', toolCalls: new Map(), finish_reason: null };
      state.choices.set(idx, entry);
    }
    const delta = choice?.delta;
    if (delta && typeof delta === 'object') {
      if (typeof delta.role === 'string' && delta.role) entry.role = delta.role;
      if (typeof delta.content === 'string') { entry.content += delta.content; entry.hasContent = true; }
      const reasoning = typeof delta.reasoning_content === 'string' ? delta.reasoning_content
        : typeof delta.reasoning === 'string' ? delta.reasoning : '';
      if (reasoning) entry.reasoning += reasoning;
      if (typeof delta.refusal === 'string') entry.refusal += delta.refusal;
      if (Array.isArray(delta.tool_calls)) {
        for (const [tcOffset, tc] of delta.tool_calls.entries()) {
          const tcIdx = Number.isInteger(tc?.index) ? tc.index : tcOffset;
          let call = entry.toolCalls.get(tcIdx);
          if (!call) {
            call = { id: '', type: 'function', function: { name: '', arguments: '' } };
            entry.toolCalls.set(tcIdx, call);
          }
          if (typeof tc?.id === 'string' && tc.id && !call.id) call.id = tc.id;
          if (typeof tc?.type === 'string' && tc.type) call.type = tc.type;
          if (typeof tc?.function?.name === 'string' && tc.function.name && !call.function.name) {
            call.function.name = tc.function.name;
          }
          if (typeof tc?.function?.arguments === 'string') call.function.arguments += tc.function.arguments;
        }
      }
    }
    if (choice?.finish_reason != null) entry.finish_reason = choice.finish_reason;
  }
}

function finalizeChatCompletion(state) {
  return {
    id: state.id ?? null,
    object: 'chat.completion',
    ...(state.created != null ? { created: state.created } : {}),
    ...(state.model != null ? { model: state.model } : {}),
    ...(state.systemFingerprint ? { system_fingerprint: state.systemFingerprint } : {}),
    choices: [...state.choices.entries()]
      .sort(([a], [b]) => a - b)
      .map(([index, choice]) => {
        const toolCalls = [...choice.toolCalls.entries()]
          .sort(([a], [b]) => a - b)
          .map(([, tc]) => tc);
        const message = {
          role: choice.role || 'assistant',
          content: choice.hasContent ? choice.content : null,
          ...(choice.reasoning ? { reasoning_content: choice.reasoning } : {}),
          ...(choice.refusal ? { refusal: choice.refusal } : {}),
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        };
        return { index, message, finish_reason: choice.finish_reason };
      }),
    ...(state.usage ? { usage: state.usage } : {}),
  };
}

/** A streamed response as the final response object when the stream carried
 * one (Responses API or Chat Completions chunks), else its events; null when
 * nothing parsed. */
export function parseSseResponse(body) {
  const events = [];
  let terminalResponse = null;
  const chatState = {
    hasChatChunks: false, id: null, created: null, model: null,
    systemFingerprint: null, choices: new Map(), usage: null,
  };
  for (const frame of body.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n\n')) {
    const data = frame.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
    if (!data || data === '[DONE]') continue;
    try {
      const event = JSON.parse(data);
      events.push(event);
      if (['response.completed', 'response.failed', 'response.incomplete'].includes(event.type) && event.response) terminalResponse = event.response;
      else if (event.object === 'chat.completion.chunk' || (Array.isArray(event.choices) && !event.type)) {
        appendChatChunk(chatState, event);
      }
    } catch { /* retain the raw response hash when an SSE event is not JSON */ }
  }
  if (terminalResponse) return terminalResponse;
  if (chatState.hasChatChunks) return finalizeChatCompletion(chatState);
  return events.length ? { stream: true, events } : null;
}
