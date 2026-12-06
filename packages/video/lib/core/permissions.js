/** Explicit-permission detection for render/media. Fails closed. */

const ALLOW = [
  /разрешаю\s+(?:рендер|рендерить|отрендерить|публикац\w*|отправ\w*)/iu,
  /(?:рендер|публикац\w*)\s+(?:разреш\w*|одобр\w*)/iu,
  /явно\s+разрешаю/iu,
  /подтверждаю\s+(?:рендер|публикац\w*)/iu,
  /render\s+(?:is\s+)?allowed/iu,
];

function textOf(message) {
  if (typeof message === 'string') return message;
  if (Array.isArray(message)) return message.map(textOf).join(' ');
  if (message && typeof message === 'object') {
    if (typeof message.text === 'string') return message.text;
    if (message.content !== undefined) return textOf(message.content);
  }
  return '';
}

/** Extract the text of the most recent user message, defensively across session formats. */
export function lastUserText(agent) {
  const events = agent?.session?.events;
  if (!Array.isArray(events)) return '';
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (!event || typeof event !== 'object') continue;
    const type = String(event.type ?? '');
    if (!type.includes('user')) continue;
    const text = textOf(event.data?.message ?? event.data?.content ?? event.data ?? event);
    if (text.trim()) return text;
  }
  return '';
}

/** Report whether the last user message explicitly allowed render/publication. */
export function hasExplicitPermission(agent) {
  const text = lastUserText(agent);
  if (!text) return { allowed: false, reason: 'в ходе нет сообщения пользователя с явным разрешением' };
  for (const pattern of ALLOW) {
    if (pattern.test(text)) return { allowed: true, reason: 'явное разрешение найдено в последнем сообщении пользователя', pattern: String(pattern) };
  }
  return { allowed: false, reason: 'в последнем сообщении пользователя нет явного разрешения на рендер/публикацию' };
}

/** Render/media refusal, checked before any work. */
export function denyWithoutPermission(agent, action) {
  const permission = hasExplicitPermission(agent);
  if (!permission.allowed) {
    return {
      ok: false,
      action,
      allowed: false,
      reason: `${action}: нужен раннер; ${permission.reason}`,
      required: 'явное разрешение пользователя в текущем ходе',
    };
  }
  return {
    ok: false,
    action,
    allowed: true,
    reason: `${action}: раннер не реализован в этом бандле; ничего не запущено`,
  };
}

/** Render permission: test flag wins over the production explicit-permission gate. */
export function renderAllowed(agent, env = process.env) {
  if (env.DSH_VIDEO_ALLOW_RENDER === '1') {
    return { allowed: true, reason: 'тестовый флаг DSH_VIDEO_ALLOW_RENDER=1', testFlag: true };
  }
  return { ...hasExplicitPermission(agent), testFlag: false };
}
