'use strict';
const { randomUUID } = require('node:crypto');
const { completion, editorStream } = require('./xml.cjs');

function check(ok) {
  if (!ok) throw new Error('Unsupported binding exchange');
}
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const identifier = x => typeof x === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(x);
const exact = (x, keys) => record(x) && Object.keys(x).length === keys.length && keys.every(k => Object.hasOwn(x, k));
const objectSchema = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });

// Restrict the preview to flat required scalar fields. Reject unsupported
// constraints instead of silently removing them from the local grammar.
function catalog(tools) {
  check(Array.isArray(tools) && tools.length && tools.length <= 16);
  const schemas = new Map();
  for (const tool of tools) {
    const { name, parameters: p } = tool.function;
    check(tool.type === 'function' && identifier(name) && !schemas.has(name));
    check(p.type === 'object' && record(p.properties) && Array.isArray(p.required));
    check(Object.keys(p).every(k => ['type', 'properties', 'required', 'additionalProperties', 'description'].includes(k)));
    check(p.required.length <= 16 && new Set(p.required).size === p.required.length && exact(p.properties, p.required));
    const fields = {};
    for (const key of p.required) {
      const field = p.properties[key];
      check(identifier(key) && record(field) && Object.keys(field).every(k => ['type', 'description'].includes(k)));
      check(['string', 'boolean', 'integer', 'number'].includes(field.type));
      fields[key] = { type: field.type };
    }
    schemas.set(name, objectSchema(fields));
  }
  return schemas;
}

function validate(call, schemas) {
  check(exact(call, ['name', 'arguments']) && schemas.has(call.name));
  const schema = schemas.get(call.name);
  check(exact(call.arguments, schema.required));
  for (const key of schema.required) {
    const value = call.arguments[key];
    const type = schema.properties[key].type;
    check(type === 'integer' ? Number.isSafeInteger(value) :
      type === 'number' ? Number.isFinite(value) : typeof value === type);
  }
}

// Rebuild from a narrow allowlist. History becomes prose, never raw call
// objects, schemas, arguments or IDs. Result content is shared with the provider.
function remoteMessages(messages) {
  check(Array.isArray(messages) && messages.length);
  const result = [{ role: 'system', content: 'Reply with PLAN: followed by one concrete action and its inputs, or FINAL: followed by the answer. Never claim to have executed an action.' }];
  let pending;
  for (const m of messages) {
    if (pending) {
      check(m.role === 'tool' && m.tool_call_id === pending && typeof m.content === 'string');
      result.push({ role: 'user', content: 'Action result: ' + m.content });
      pending = undefined;
    } else if (m.role === 'assistant' && m.tool_calls) {
      check(Array.isArray(m.tool_calls) && m.tool_calls.length === 1 && !m.content);
      pending = m.tool_calls[0].id;
      check(typeof pending === 'string' && pending.length);
      result.push({ role: 'assistant', content: 'Requested an action.' });
    } else {
      check(['system', 'user', 'assistant'].includes(m.role) && typeof m.content === 'string');
      result.push({ role: m.role, content: m.content });
    }
  }
  check(!pending);
  return result;
}

function bindAdapter(binder) {
  return { async prepare(bytes) {
    const input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const { model, tools, messages } = input;
    check(typeof model === 'string' && model.length && input.stream === true && (input.n ?? 1) === 1);
    check((input.tool_choice ?? 'auto') === 'auto' && !input.functions && !input.function_call);
    const schemas = catalog(tools);
    const body = Buffer.from(JSON.stringify({ model, stream: true, messages: remoteMessages(messages) }));
    return { body, async convert(bytes, signal) {
      const text = completion(bytes);
      const match = /^(PLAN|FINAL):\s*([\s\S]+)$/.exec(text);
      check(match && match[2].trim() && !/(?:PLAN|FINAL):/.test(match[2]));
      if (match[1] === 'FINAL') return editorStream(model, match[2]);
      const choices = [...schemas].map(([name, args]) => objectSchema({ name: { type: 'string', enum: [name] }, arguments: args }));
      const payload = {
        model: 'binder', stream: false, temperature: 0, max_tokens: 512,
        messages: [
          { role: 'system', content: 'Select one function for this action. Copy exact input values. Return only JSON with name and arguments.' },
          { role: 'user', content: JSON.stringify({ action: match[2], tools }) },
        ],
        response_format: { type: 'json_schema', json_schema: { name: 'action', strict: true,
          schema: choices.length === 1 ? choices[0] : { oneOf: choices } } },
      };
      signal.throwIfAborted();
      const call = await binder.run(payload, signal);
      validate(call, schemas);
      return editorStream(model, '', { index: 0, id: 'call_' + randomUUID(), type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.arguments) } });
    } };
  } };
}
module.exports = { bindAdapter };
