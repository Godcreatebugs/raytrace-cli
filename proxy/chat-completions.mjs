/** Adapt a Chat Completions response for RayTrace's Responses-shaped trace
 * reader. Preserve the original payload alongside the derived output. */
export function normalizeChatCompletion(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const choices = Array.isArray(payload.choices) ? payload.choices : [];
  let message = choices.find((choice) => choice?.index === 0)?.message ?? choices[0]?.message;
  if (!message && payload.stream && Array.isArray(payload.events)) {
    let text = '';
    const tools = new Map();
    for (const event of payload.events) {
      const choice = Array.isArray(event?.choices) ? event.choices.find((item) => item && (item.index === 0 || item.index == null)) : null;
      const delta = choice?.delta;
      if (!delta) continue;
      if (typeof delta.content === 'string') text += delta.content;
      for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
        if (!call || !Number.isInteger(call.index) || call.index < 0) continue;
        const current = tools.get(call.index) ?? { id: '', name: '', arguments: '' };
        if (typeof call.id === 'string') current.id += call.id;
        if (typeof call.function?.name === 'string') current.name += call.function.name;
        if (typeof call.function?.arguments === 'string') current.arguments += call.function.arguments;
        tools.set(call.index, current);
      }
    }
    message = { content: text, tool_calls: [...tools.entries()].sort(([a], [b]) => a - b).map(([, call]) => ({
      id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments },
    })) };
  }
  if (!message) return payload;
  const output = [];
  if (typeof message.content === 'string' && message.content) output.push({ type: 'message', role: 'assistant', content: message.content });
  for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    if (call?.type !== 'function' || !call.id || !call.function?.name) continue;
    output.push({ type: 'function_call', call_id: call.id, name: call.function.name, arguments: call.function.arguments ?? '' });
  }
  return { ...payload, output };
}
