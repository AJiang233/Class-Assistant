// 个人中心拆成「core + 各页模块」后，跨模块的状态同步只能靠 window 回调。
// 这里钉住邮箱相关的两处契约：少了任何一处，资料卡或邮箱弹窗就会一直显示「未绑定」。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL('../../' + p, import.meta.url), 'utf8');
const core = read('assets/js/account/core.js');
const profile = read('assets/js/account/profile.js');

test('资料渲染必须把用户状态递给资料页（否则邮箱弹窗永远以为没绑）', () => {
  const fnStart = core.indexOf('function renderProfile');
  assert.ok(fnStart >= 0, 'core.js 里找不到 renderProfile');

  const hook = core.indexOf('window.caOnProfile(u)', fnStart);
  assert.ok(hook >= 0, 'renderProfile 没有调用 window.caOnProfile：邮箱弹窗读不到最新状态');

  // 顺序也是契约：邮箱那一格由资料页的 caEmailCellHTML 渲染，它读的是同一份状态。
  // 回调排在 innerHTML 之后的话，首次渲染仍会用上一次（甚至初始空）的状态。
  const build = core.indexOf('card.innerHTML =', fnStart);
  assert.ok(build >= 0, '找不到资料卡的 innerHTML 构建语句');
  assert.ok(hook < build, 'caOnProfile 必须在构建 innerHTML 之前调用');
});

test('资料页要把回调与邮箱格渲染暴露给 core.js', () => {
  assert.match(profile, /window\.caOnProfile = function/, 'profile.js 没有挂 caOnProfile：core.js 的同步调用会落空');
  assert.match(profile, /window\.caEmailCellHTML = emailCellHTML/, 'profile.js 没有挂 caEmailCellHTML：资料卡邮箱行会是空的');
  assert.match(profile, /window\.caContactBtn = function/, 'profile.js 没有挂 caContactBtn：资料卡上的「编辑」按钮会消失');
  assert.match(profile, /window\.caEmailBtn = function/, 'profile.js 没有挂 caEmailBtn：资料卡上的「管理」按钮会消失');
});

test('邮箱格：没绑显示「未绑定」，绑了显示地址', () => {
  // emailCellHTML 直接读入参，不依赖内部状态，可以单独跑
  const body = profile.slice(profile.indexOf('function emailCellHTML'), profile.indexOf('function openEmailEdit'));
  assert.match(body, /if \(!u\.email\) return '<span>未绑定<\/span>';/);
  assert.match(body, /esc\(u\.email\)/);
});
