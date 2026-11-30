/**
 * verify.mjs — 重启持久化验证：不启动 DSH，只核对「下次启动时 DSH 会怎么找到这个插件」。
 *
 * 检查链：
 *   1. profile package.json 的 dependencies 里有 link: 指向本目录
 *   2. profile package.json 的 dsh.profile.bundles 里列了 dsh-hakimi-bridge
 *   3. profile/node_modules/dsh-hakimi-bridge 真的指回本目录（link: 装出来的形态）
 *   4. 用 profile 的 require 解析 'dsh-hakimi-bridge'，能拿到 lib/index.mjs
 *   5. 新进程 import 该入口 → 导出 name / inject / apply
 *   6. 拿 mock ctx 调 apply → 真注册出 ask_hakimi 工具 + /hakimi 命令
 *   7. bundle 的 cordis.patch.yml 里有 insert 条目
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { PLUGIN_DIR } from './config.mjs';

export const DEFAULT_PROFILE_DIR = path.join(process.env.USERPROFILE || '', '.dsh', 'profiles', 'desktop');

async function findAppBoot() {
  const candidates = [
    process.env.DSH_APP_BOOT,
    path.join(process.env.USERPROFILE || '', '.dsh', 'profiles', 'node_modules', '@deepseek-ai', 'dsh-app-boot', 'lib', 'index.js'),
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {
      /* ignore */
    }
  }
  return '';
}

export async function verifyPersistence(opts = {}) {
  const profileDir = opts.profileDir || process.env.HAKIMI_PROFILE || DEFAULT_PROFILE_DIR;
  const checks = [];
  const add = (name, ok, detail = '') => checks.push({ name, ok: Boolean(ok), detail: String(detail || '') });

  const pkgPath = path.join(profileDir, 'package.json');
  let pkg = null;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch (err) {
    add('读取 profile package.json', false, err?.message || err);
  }

  if (pkg) {
    add('读取 profile package.json', true, pkgPath);
    const dep = pkg.dependencies?.['dsh-hakimi-bridge'];
    add('dependencies 里有 link: 依赖', Boolean(dep) && String(dep).toLowerCase().includes('link:'), dep || '(missing)');
    const bundles = pkg.dsh?.profile?.bundles || [];
    add('dsh.profile.bundles 里已登记', bundles.includes('dsh-hakimi-bridge'), `bundles=${bundles.length} 项`);
  }

  const linkPath = path.join(profileDir, 'node_modules', 'dsh-hakimi-bridge');
  let linkTarget = '';
  try {
    linkTarget = fs.realpathSync(linkPath);
  } catch {
    linkTarget = '';
  }
  add('node_modules 链接存在', Boolean(linkTarget), linkTarget || '(missing)');
  add(
    '链接指回插件源目录',
    linkTarget && path.resolve(linkTarget).toLowerCase() === path.resolve(PLUGIN_DIR).toLowerCase(),
    `期望 ${PLUGIN_DIR}`,
  );

  let entryFile = '';
  try {
    const requireFromProfile = createRequire(path.join(profileDir, 'package.json'));
    entryFile = requireFromProfile.resolve('dsh-hakimi-bridge');
    add('profile 能解析包入口', fs.existsSync(entryFile), entryFile);
  } catch (err) {
    add('profile 能解析包入口', false, err?.message || err);
  }

  if (entryFile) {
    try {
      const mod = await import(pathToFileURL(entryFile).href);
      add('入口导出 name/inject/apply', mod.name === 'dsh-hakimi-bridge' && Array.isArray(mod.inject) && typeof mod.apply === 'function', `inject=${JSON.stringify(mod.inject)}`);

      const tools = [];
      const commands = [];
      const ctx = {
        tools: { register: (d) => (tools.push(d), () => {}) },
        commands: { register: (d) => (commands.push(d), () => {}) },
      };
      mod.apply(ctx, { state_dir: path.join(PLUGIN_DIR, 'state') });
      add('注册 ask_hakimi 工具', tools.some((t) => t.name === 'ask_hakimi'), tools.map((t) => t.name).join(',') || '(none)');
      add('注册 /hakimi 命令', commands.some((c) => c.name === 'hakimi'), commands.map((c) => c.name).join(',') || '(none)');
    } catch (err) {
      add('入口可被新进程加载', false, err?.stack || err?.message || String(err));
    }
  }

  const patchPath = path.join(PLUGIN_DIR, 'cordis.patch.yml');
  let patchText = '';
  try {
    patchText = fs.readFileSync(patchPath, 'utf8');
  } catch {
    patchText = '';
  }
  add('bundle 补丁声明 insert 条目', /insert:/u.test(patchText) && /name:\s*dsh-hakimi-bridge/u.test(patchText), patchPath);
  add('config.json 可解析', (() => {
    try {
      const c = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'config.json'), 'utf8'));
      return typeof c.timeout_sec === 'number' && c.poll_interval_ms > 0;
    } catch {
      return false;
    }
  })(), path.join(PLUGIN_DIR, 'config.json'));

  /* 深检：用 DSH 自己的 app-boot 把 profile 真合成一遍，确认重启后条目确实出现在装载树里 */
  const appBoot = await findAppBoot();
  if (appBoot) {
    try {
      const boot = await import(pathToFileURL(appBoot).href);
      const appPkg = opts.appPackage || process.env.DSH_APP_PACKAGE
        || path.join(process.env.USERPROFILE || '', '.dsh', 'profiles', 'desktop', 'package.json');
      const profile = boot.loadProfileDirectory('dsh', profileDir, appPkg);
      const flat = profile.layers.flatMap((l) => (Array.isArray(l) ? l : l.patches || []));
      const entries = boot.composeEntries([flat]);
      const hit = entries.find((e) => e.id === 'dsh-hakimi-bridge' || e.name === 'dsh-hakimi-bridge');
      add('app-boot 合成结果含本插件条目', Boolean(hit), hit ? JSON.stringify(hit) : `entries=${entries.length}`);
    } catch (err) {
      add('app-boot 合成结果含本插件条目', false, err?.message || err);
    }
  } else {
    add('app-boot 合成结果含本插件条目', false, '未找到 @deepseek-ai/dsh-app-boot（跳过深检）');
  }

  const failed = checks.filter((c) => !c.ok);
  return { ok: failed.length === 0, total: checks.length, passed: checks.length - failed.length, checks };
}