/**
 * client.test.mjs — 不启动 DSH，也能证明：
 *   ① client.js 能解析、能注册到 conversation.session.header.actions
 *   ② host 侧的 /listen/status 与 /listen/toggle 路由真的注册出来、能返回 JSON
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

test('client.js 注册会话头部按钮', async () => {
  const code = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  const slots = [];
  const window = {
    __ModuleLoader__: {
      load({ id, factory }) {
        assert.equal(id, 'dsh-hakimi-bridge');
        const mod = factory((spec) => {
          assert.equal(spec, 'react');
          return {
            createElement: (...a) => ({ type: 'el', args: a }),
            useState: (v) => [v, () => {}],
            useEffect: () => {},
            useCallback: (f) => f,
          };
        });
        assert.equal(typeof mod.apply, 'function');
        mod.apply({
          slots: {
            inject(name, fn) {
              assert.equal(name, 'conversation.session.header.actions');
              fn();
            },
            register(def, comp) {
              slots.push({ def, comp });
              return () => {};
            },
          },
        });
      },
    },
  };
  const fn = new Function('window', code);
  fn(window);
  assert.equal(slots.length, 1);
  assert.equal(slots[0].def.id, 'hakimi-listen-toggle');
  assert.equal(typeof slots[0].comp, 'function');
});

test('host 注册 /listen/status 与 /listen/toggle 路由并能返回 JSON', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-client-'));
  const routes = [];
  const plugin = await import(pathToFileURL(fileURLToPath(new URL('../lib/index.mjs', import.meta.url))).href);
  const ctx = {
    tools: { register: () => () => {} },
    commands: { register: () => () => {} },
    inject(services, cb) {
      assert.deepEqual(services, ['webServer']);
      cb({
        effect: (fn) => fn(),
        webServer: {
          register(def) {
            routes.push(def);
            return () => {};
          },
        },
      });
    },
  };
  plugin.apply(ctx, { state_dir: tmp, media_window: 'Google Gemini' });
  assert.equal(routes.length, 2);
  const status = routes.find((r) => r.path.endsWith('/listen/status'));
  const toggle = routes.find((r) => r.path.endsWith('/listen/toggle'));
  assert.ok(status && toggle);

  const call = async (route, method) => {
    let body = '';
    const res = {
      writeHead(code, headers) {
        this.code = code;
        this.headers = headers;
      },
      end(payload) {
        body = payload;
      },
    };
    await route.handler({ method }, res);
    return { code: res.code, body: body ? JSON.parse(body) : null };
  };

  const st = await call(status, 'GET');
  assert.equal(st.code, 200);
  assert.equal(st.body.ok, true);
  assert.equal(typeof st.body.listening, 'boolean');

  const bad = await call(status, 'POST');
  assert.equal(bad.code, 405);

  fs.rmSync(tmp, { recursive: true, force: true });
});