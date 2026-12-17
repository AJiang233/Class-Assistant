// 学业页和个人中心共用。票据只保存在当前弹窗的闭包里，取消不发请求。
function confirmBindingIdentity(provider, data) {
    var labels = { academic: '教务系统', chaoxing: '学习通', mooc: '中国大学MOOC' };
    if (!data || !data.previewToken || !labels[provider]) throw new Error('未取得身份预览，请刷新后重试');
    if (document.getElementById('bindingConfirmation')) return Promise.resolve(null);

    var academic = provider === 'academic';
    var mooc = provider === 'mooc';
    var mismatch = data.matched === false;
    var details = [];
    if (academic) details.push('学号 ' + data.studentNo);
    else {
        if (mooc && data.studentNumber) details.push('学号 ' + data.studentNumber);
        else if (data.account && data.account !== data.realName) details.push('账号 ' + data.account);
        if (mooc && data.memberId && data.needsAcknowledgement) details.push('用户 ID ' + data.memberId);
        details.push('已读取 ' + (Number(data.courseCount) || 0) + ' 门课程');
    }
    var hint = academic ? '已核对教务学号与班级账号学号。'
        : mooc ? '请核对 MOOC 账号资料，昵称可能与真实姓名不同。'
        : '学习通仅比对姓名，无法通过学号核实身份。';
    var name = data.realName || '未读取到姓名';
    if (mooc && /^yd\.[^@]+@163\.com$/i.test(name)) name = '未读取到真实姓名';
    var overlay = document.createElement('div');
    overlay.id = 'bindingConfirmation';
    overlay.className = 'modal-overlay show';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'bindingConfirmationTitle');
    overlay.innerHTML = '<div class="modal"><div class="modal-head">'
        + '<span class="modal-title" id="bindingConfirmationTitle">确认' + labels[provider] + '身份</span></div>'
        + '<div class="modal-body"><p class="bind-text">请确认这是你的账号。取消不会改变已有绑定。</p>'
        + '<div class="bind-identity bind-identity-preview"><div class="bind-identity-main">'
        + '<p class="bind-name">' + esc(name) + '</p><p class="bind-id">' + esc(details.join(' · ')) + '</p></div></div>'
        + '<p class="bind-hint">' + hint + '</p>'
        + (mismatch ? '<p class="bind-warn">姓名与班级账号不一致，无法绑定。请使用本人账号重新登录。</p>' : '')
        + (data.needsAcknowledgement ? '<label class="consent-check bind-risk"><input type="checkbox">'
            + '<span>未能核实姓名，我确认这是本人的账号。</span></label>' : '')
        + '<div class="form-error"></div></div><div class="modal-foot">'
        + '<button type="button" class="btn btn-outline">取消</button>'
        + '<button type="button" class="btn btn-primary">确认绑定</button></div></div>';
    var cancel = overlay.querySelector('.btn-outline');
    var confirm = overlay.querySelector('.btn-primary');
    var ack = overlay.querySelector('input');
    var previous = document.activeElement;
    var overflow = document.body.style.overflow;
    document.body.appendChild(overlay);
    document.body.style.overflow = 'hidden';
    cancel.focus();

    return new Promise(function (resolve) {
        var busy = false;
        var failed = false;
        function finish(result) {
            document.removeEventListener('keydown', onKey);
            overlay.remove();
            document.body.style.overflow = overflow;
            if (previous && previous.isConnected) previous.focus();
            resolve(result);
        }
        function onKey(event) {
            if (event.key === 'Escape' && !busy) finish(null);
        }
        function update() {
            confirm.disabled = busy || failed || mismatch || !!(ack && !ack.checked);
        }
        update();
        if (ack) ack.addEventListener('change', update);
        document.addEventListener('keydown', onKey);
        cancel.addEventListener('click', function () { if (!busy) finish(null); });
        overlay.addEventListener('click', function (e) { if (e.target === overlay && !busy) finish(null); });
        confirm.addEventListener('click', async function () {
            if (busy || failed || mismatch || (ack && !ack.checked)) return;
            busy = true;
            confirm.disabled = cancel.disabled = true;
            confirm.textContent = '正在绑定…';
            try {
                var result = await api('/api/' + provider + '/bind', {
                    method: 'POST',
                    body: JSON.stringify({ previewToken: data.previewToken, confirmed: true, acknowledged: !!(ack && ack.checked) })
                });
                if (!result.data || !result.data.bound) throw new Error('未能完成绑定，请重新登录');
                finish(result.data);
            } catch (err) {
                var error = overlay.querySelector('.form-error');
                error.textContent = err.message || '绑定失败，请重新登录';
                error.classList.add('show');
                busy = false;
                cancel.disabled = false;
                cancel.textContent = '关闭';
                confirm.textContent = '确认绑定';
                failed = !!err.code && err.httpStatus < 500;
                update();
            }
        });
    });
}
