'use strict';
const { execFile } = require('node:child_process');
const { join } = require('node:path');

const maxFrame = 8 * 1024 * 1024;
const decode = bytes => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
function check(ok) {
  if (!ok) throw new Error('Unsupported XML tool exchange');
}

function worker(frame, signal, binary = join(__dirname, 'target/release/gateway-xml'), timeout = 3000) {
  signal.throwIfAborted();
  const input = Buffer.from(JSON.stringify(frame));
  check(input.length <= maxFrame);
  return new Promise((resolve, reject) => {
    const child = execFile(binary, [], {
      env: {}, cwd: __dirname, signal, timeout, killSignal: 'SIGKILL', maxBuffer: maxFrame,
    }, (error, output) => {
      if (error) return reject(new Error('XML conversion failed'));
      try { resolve(JSON.parse(output)); } catch { reject(new Error('Invalid worker frame')); }
    });
    // EPIPE is possible on early exit. The exit status and frame decide success.
    if (!child.stdin) return;
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function completion(bytes) {
  const frames = decode(bytes).replaceAll('\r\n', '\n').split('\n\n');
  check(frames.pop() === '' && frames.pop() === 'data: [DONE]');
  const parts = [];
  let stopped = false;
  for (const frame of frames) {
    if (frame.startsWith(':') && !frame.includes('\n')) continue;
    check(!stopped && frame.startsWith('data:') && !frame.includes('\n'));
    const chunk = JSON.parse(frame.slice(5));
    check(!chunk.error && Array.isArray(chunk.choices) && chunk.choices.length === 1);
    const { delta, finish_reason, index } = chunk.choices[0];
    check(index === 0 && delta && typeof delta === 'object' && !Array.isArray(delta));
    check(!delta.tool_calls && !delta.function_call && !delta.refusal);
    check(delta.content == null || typeof delta.content === 'string');
    parts.push(delta.content ?? '');
    check(finish_reason == null || finish_reason === 'stop');
    stopped = finish_reason === 'stop';
  }
  check(stopped);
  return parts.join('');
}

const valid = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value);
function history(messages, names) {
  const calls = new Map();
  return messages.map(message => {
    if (message.role === 'tool') {
      const id = message.tool_call_id;
      const name = calls.get(id);
      check(name && typeof message.content === 'string');
      calls.delete(id);
      return { role: 'user', content: `<tool_result> name="${name}" id="${id}">\n${message.content}\n</tool_result>` };
    }
    if (!message.tool_calls) return message;
    check(message.role === 'assistant' && message.tool_calls.length === 1 && !message.content);
    const [call] = message.tool_calls;
    const { name, arguments: args } = call.function;
    check(call.type === 'function' && names.includes(name) && valid(call.id) && !calls.has(call.id));
    check(typeof args === 'string' && !args.includes('<') && args.trim().startsWith('{'));
    JSON.parse(args);
    calls.set(call.id, name);
    return { role: 'assistant', content: `<tool_use> name="${name}" id="${call.id}">${args}</tool_use>` };
  });
}

function editorStream(model, text, call) {
  const chunk = (delta, finish_reason) => 'data: ' + JSON.stringify({
    object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, finish_reason }],
  }) + '\n\n';
  const delta = call ? { tool_calls: [call] } : { content: text };
  return Buffer.from(chunk({ role: 'assistant', ...delta }, null)
    + chunk({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
}

function xmlAdapter(run = worker) {
  return {
    async prepare(bytes) {
      const { tools, tool_choice, messages, ...rest } = JSON.parse(decode(bytes));
      check(rest.stream === true && typeof rest.model === 'string' && tools.length > 0);
      check(Array.isArray(messages) && messages.length && (rest.n ?? 1) === 1);
      check((tool_choice ?? 'auto') === 'auto' && !rest.functions && !rest.function_call);
      const names = tools.map(tool => {
        check(tool.type === 'function' && valid(tool.function.name));
        return tool.function.name;
      });
      check(new Set(names).size === names.length);
      const prompt = 'Return exactly one <tool_use> name="NAME" id="ID">{"argument":"value"}</tool_use> or plain text. Available functions: ';
      const body = Buffer.from(JSON.stringify({ ...rest, messages: [
        { role: 'system', content: prompt + JSON.stringify(tools) }, ...history(messages, names),
      ] }));
      return { body, async convert(bytes, signal) {
        const text = completion(bytes);
        const call = text.includes('<') ? await run({ text, names }, signal) : undefined;
        return editorStream(rest.model, text, call);
      } };
    },
  };
}
module.exports = { xmlAdapter, worker, maxFrame, completion, editorStream };
