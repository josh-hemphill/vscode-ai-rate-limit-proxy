export interface RetryPolicy {
  readonly transientCodes: readonly string[];
  readonly terminalCodes: readonly string[];
  readonly jsonSecondsPath: readonly string[];
  readonly trustHeaderOnly429: boolean;
  readonly trustJsonSeconds429: boolean;
}

const terminalCodes = new Set([
  'insufficient_quota', 'quota_exceeded', 'billing_hard_limit_reached',
  'credit_balance_exhausted', 'spend_limit_exceeded', 'context_length_exceeded',
  'request_too_large', 'rate_limit_quota_exceeded',
]);
const months = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
const weekdays = 'Sun Mon Tue Wed Thu Fri Sat'.split(' ');
const longWeekdays = 'Sunday Monday Tuesday Wednesday Thursday Friday Saturday'.split(' ');
const safeTime = Number.MAX_SAFE_INTEGER;

function getProperty(object: unknown, key: string): unknown {
  return object !== null && typeof object === 'object' && !Array.isArray(object) && Object.hasOwn(object, key)
    ? (object as Record<string, unknown>)[key] : undefined;
}

function hasDuplicateKeys(text: string): boolean {
  // JSON.parse has already validated the grammar. Look at structural tokens and
  // string literals to track the decoded keys within each individual object.
  const containers: (Set<string> | undefined)[] = [];
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\]]/gs)) {
    const value = token[0];
    if (value === '{') containers.push(new Set());
    else if (value === '[') containers.push(undefined);
    else if (value === '}' || value === ']') containers.pop();
    else {
      const offset = token.index + value.length;
      if (!/^\s*:/.test(text.slice(offset))) continue;
      const keys = containers.at(-1)!;
      const key: string = JSON.parse(value);
      if (keys.has(key)) return true;
      keys.add(key);
    }
  }
  return false;
}

function inspectBody(body: Buffer, declaredJson: boolean): { value?: unknown; ambiguous: boolean } {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    return { ambiguous: true };
  }
  try {
    const value: unknown = JSON.parse(text);
    return { value, ambiguous: hasDuplicateKeys(text) };
  } catch {
    // An empty or genuinely non-JSON body can still use an explicitly
    // trusted header. A broken JSON envelope can hide terminal evidence.
    return { ambiguous: /^[\s]*[\[{]/.test(text) || (declaredJson && text.trim() !== '') };
  }
}

function utcDate(year: number, month: number, day: number, hour: number, minute: number, second: number): Date {
  const date = new Date(0);
  date.setUTCFullYear(year, month, day);
  date.setUTCHours(hour, minute, second, 0);
  return date;
}

export function httpDate(value: string, now: number): number | undefined {
  const imf = /^(\w{3}), (\d{2}) (\w{3}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(value);
  const obsolete = /^(\w+), (\d{2})-(\w{3})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(value);
  const asctime = /^(\w{3}) (\w{3}) ( \d|\d{2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/.exec(value);
  if (!imf && !obsolete && !asctime) return undefined;

  const [, weekday, dayText, monthText, yearText, hourText, minuteText, secondText] = imf ?? obsolete
    ?? ['', asctime![1], asctime![3], asctime![2], asctime![7], asctime![4], asctime![5], asctime![6]];
  const month = months.indexOf(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  let year = Number(yearText);
  if (month < 0 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 60) return undefined;
  if (obsolete) {
    const future = new Date(now);
    future.setUTCFullYear(future.getUTCFullYear() + 50);
    year += Math.floor(future.getUTCFullYear() / 100) * 100;
    if (utcDate(year, month, day, hour, minute, second) > future) year -= 100;
  }
  const date = utcDate(year, month, day, hour, minute, Math.min(second, 59));
  const dayNames = obsolete ? longWeekdays : weekdays;
  if (date.getUTCMonth() !== month || date.getUTCDate() !== day || dayNames[date.getUTCDay()] !== weekday) return undefined;
  return date.getTime() + (second === 60 ? 1000 : 0);
}

function toMilliseconds(seconds: number): number {
  const milliseconds = Math.ceil(seconds * 1000);
  return Number.isSafeInteger(milliseconds) ? milliseconds : Infinity;
}

function headerDelay(rawHeaders: readonly string[], now: number): number | undefined {
  let entry: string | undefined;
  for (let index = 0; index < rawHeaders.length; index += 2) {
    if (rawHeaders[index].toLowerCase() !== 'retry-after') continue;
    if (entry !== undefined) return undefined;
    entry = rawHeaders[index + 1].trim();
  }
  if (entry === undefined) return undefined;
  if (/^\d+$/.test(entry)) return toMilliseconds(Number(entry));
  const date = httpDate(entry, now);
  return date === undefined ? undefined : Math.max(0, date - now);
}

export function retryDelay(
  rawHeaders: readonly string[], body: Buffer, policy: RetryPolicy, now = Date.now(),
): number | undefined {
  const declaredJson = rawHeaders.some((field, index) => index % 2 === 0 && field.toLowerCase() === 'content-type'
    && /(?:^|[+/])json(?:[;\s]|$)/i.test(rawHeaders[index + 1]));
  const { value: json, ambiguous } = inspectBody(body, declaredJson);
  if (ambiguous) return undefined;
  const error = getProperty(json, 'error');
  const codes = [getProperty(error, 'code'), getProperty(error, 'type')]
    .filter((code): code is string => typeof code === 'string');

  if (codes.some((code) => terminalCodes.has(code) || policy.terminalCodes.includes(code))) return undefined;
  const header = headerDelay(rawHeaders, now);
  const seconds = policy.jsonSecondsPath.length ? policy.jsonSecondsPath.reduce(getProperty, json) : undefined;
  const jsonDelay = typeof seconds === 'number' && seconds >= 0 ? toMilliseconds(seconds) : undefined;
  const eligible = codes.some((code) => policy.transientCodes.includes(code))
    || (policy.trustHeaderOnly429 && header !== undefined)
    || (policy.trustJsonSeconds429 && jsonDelay !== undefined);
  const delay = header ?? jsonDelay;
  return eligible && delay !== undefined ? Math.max(250, delay) : undefined;
}

export function cooldownDeadline(now: number, delay: number): number {
  return now + delay < safeTime ? now + delay : Infinity;
}
