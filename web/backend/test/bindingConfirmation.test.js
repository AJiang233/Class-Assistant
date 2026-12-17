import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../../assets/js/bindingConfirmation.js', import.meta.url), 'utf8');

function dialog(provider, data) {
  const requests = [];
  function element() {
    return {
      focus() {}, setAttribute() {}, remove() {}, classList: { add() {} },
      addEventListener(type, fn) { this[type] = fn; }
    };
  }
  const confirm = element(), cancel = element(), overlay = element(), ack = element();
  overlay.querySelector = key => ({
    '.btn-primary': confirm, '.btn-outline': cancel, input: data.needsAcknowledgement ? ack : null
  })[key];
  const document = {
    ...element(), body: { appendChild() {}, style: {} }, removeEventListener() {},
    createElement: () => overlay, getElementById: () => null
  };
  const show = runInNewContext(source + '\nconfirmBindingIdentity', {
    document, esc: String, api: async (path, opts) => {
      requests.push({ path, body: JSON.parse(opts.body) });
      return { data: { bound: true } };
    }
  });
  const result = show(provider, { previewToken: 'sample', realName: '张三', ...data });
  return { result, requests, confirm, cancel, overlay, ack };
}

for (const provider of ['chaoxing', 'academic', 'mooc']) {
  test(provider + '：显示身份，取消不提交，双击只提交一次', async () => {
    const profile = { studentNo: '001', studentNumber: '001', courseCount: 8 };
    const a = dialog(provider, profile);
    assert.match(a.overlay.innerHTML, /张三/);
    assert.match(a.overlay.innerHTML, provider === 'academic' ? /学号 001/ : /8 门课程/);
    assert.ok(!a.overlay.innerHTML.includes('sample'));
    a.cancel.click();
    assert.equal(await a.result, null);
    assert.deepEqual(a.requests, []);
    const b = dialog(provider, profile);
    assert.deepEqual(b.requests, []);
    await Promise.all([b.confirm.click(), b.confirm.click()]);
    assert.equal((await b.result).bound, true);
    assert.deepEqual(b.requests, [{ path: '/api/' + provider + '/bind',
      body: { previewToken: 'sample', confirmed: true, acknowledged: false } }]);
  });
}

test('姓名不一致禁止确认，缺姓名必须额外勾选', async () => {
  const mismatch = dialog('chaoxing', { matched: false });
  assert.equal(mismatch.confirm.disabled, true);
  await mismatch.confirm.click();
  assert.deepEqual(mismatch.requests, []);
  mismatch.cancel.click();
  for (const provider of ['chaoxing', 'mooc']) {
    const d = dialog(provider, { needsAcknowledgement: true, realName: '' });
    assert.equal(d.confirm.disabled, true);
    await d.confirm.click();
    assert.deepEqual(d.requests, []);
    d.ack.checked = true;
    d.ack.change();
    assert.equal(d.confirm.disabled, false);
    await d.confirm.click();
    assert.equal(d.requests[0].body.acknowledged, true);
  }
});
