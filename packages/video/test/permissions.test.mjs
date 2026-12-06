import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lastUserText, hasExplicitPermission, denyWithoutPermission, renderAllowed } from '../lib/core/permissions.js';

function agentWith(text) {
  return { session: { events: [{ type: 'message/user', data: { message: { text } } }] } };
}

test('находит явное разрешение в последнем сообщении', () => {
  assert.equal(hasExplicitPermission(agentWith('Разрешаю рендер тестового кадра')).allowed, true);
  assert.equal(hasExplicitPermission(agentWith('render allowed for this turn')).allowed, true);
});

test('без разрешения отказ', () => {
  assert.equal(hasExplicitPermission(agentWith('Просто посмотри кадры')).allowed, false);
  const denied = denyWithoutPermission(agentWith('Просто посмотри кадры'), 'render.video');
  assert.equal(denied.ok, false);
  assert.match(denied.reason, /нужен раннер/);
  assert.match(denied.reason, /нет явного разрешения/);
});

test('без сессии — отказ, не падение', () => {
  assert.equal(lastUserText(undefined), '');
  const denied = denyWithoutPermission(undefined, 'media.probe');
  assert.equal(denied.allowed, false);
  assert.match(denied.reason, /нет сообщения пользователя/);
});

test('разрешение не запускает рендер само по себе', () => {
  const denied = denyWithoutPermission(agentWith('Разрешаю рендер'), 'render.stills');
  assert.equal(denied.ok, false);
  assert.equal(denied.allowed, true);
  assert.match(denied.reason, /раннер не реализован/);
});

test('DSH_VIDEO_ALLOW_RENDER=1 — временный тестовый флаг', () => {
  assert.equal(renderAllowed(undefined, { DSH_VIDEO_ALLOW_RENDER: '1' }).allowed, true);
  assert.equal(renderAllowed(agentWith('просто посмотри'), {}).allowed, false);
  assert.equal(renderAllowed(agentWith('Разрешаю рендер'), {}).allowed, true);
});
