(function () {
  var CURRENCIES = ['PHP', 'USD', 'EUR', 'GBP', 'ZAR', 'TRY', 'XAF', 'NGN', 'KES', 'GHS', 'CAD', 'AUD', 'SGD', 'JPY', 'KRW', 'TWD'];
  var LABELS = {
    PENDING_ADMIN_APPROVAL: 'Pending Admin Approval',
    APPROVED_READY_FOR_RELEASE: 'Approved - Awaiting Release',
    PROCESSING: 'Processing',
    PAID: 'Paid',
    REJECTED: 'Rejected'
  };

  function token() {
    try {
      if (window.RemoedTeacherSession && RemoedTeacherSession.getToken) return RemoedTeacherSession.getToken() || '';
    } catch (e) {}
    return localStorage.getItem('remoed_teacher_token') || '';
  }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"]/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch];
    });
  }

  function peso(n) {
    return '₱' + Number(n || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  async function api(path, options) {
    var res = await fetch(path, Object.assign({
      headers: { Authorization: 'Bearer ' + token(), 'Content-Type': 'application/json' }
    }, options || {}));
    var body = await res.json().catch(function () { return {}; });
    if (!res.ok || body.success === false) throw new Error(body.message || 'Request failed');
    return body;
  }

  function ensureDialog() {
    var root = document.getElementById('teacher-payout-dialog');
    if (root) return root;
    root = document.createElement('div');
    root.id = 'teacher-payout-dialog';
    root.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,.45);z-index:80;align-items:center;justify-content:center;padding:16px;';
    root.style.display = 'none';
    root.innerHTML = '<div style="background:#fff;border-radius:14px;max-width:520px;width:100%;padding:18px;max-height:90vh;overflow:auto;">' +
      '<h2 style="margin:0 0 8px;font-size:1.15rem;">Withdraw</h2>' +
      '<p id="tp-balance" style="margin:0 0 8px;font-weight:700;color:#166534;"></p>' +
      '<p id="tp-policy" style="margin:0 0 12px;font-size:.85rem;color:#334155;line-height:1.4;"></p>' +
      '<label>Receiving option</label><select id="tp-method" style="width:100%;margin:4px 0 10px;padding:8px;"></select>' +
      '<div id="tp-mari"></div><div id="tp-wise" hidden></div>' +
      '<p id="tp-quote" style="font-size:.9rem;color:#0f172a;"></p>' +
      '<p id="tp-msg" style="min-height:1.2em;font-weight:700;"></p>' +
      '<div style="display:flex;gap:8px;justify-content:flex-end;">' +
      '<button type="button" id="tp-cancel">Cancel</button>' +
      '<button type="button" id="tp-submit" style="background:#16a34a;color:#fff;border:0;border-radius:8px;padding:8px 12px;font-weight:700;">Submit request</button></div></div>';
    document.body.appendChild(root);
    return root;
  }

  var current = null;

  function paintMethod() {
    var method = document.getElementById('tp-method').value;
    document.getElementById('tp-mari').hidden = method !== 'MARIBANK';
    document.getElementById('tp-wise').hidden = method !== 'WISE';
    document.getElementById('tp-quote').textContent = method === 'MARIBANK'
      ? 'MariBank pays in PHP. Local transfer fee shown here: ₱0.00. You still wait for admin approval.'
      : '';
  }

  async function loadQuote() {
    var box = document.getElementById('tp-quote');
    if (document.getElementById('tp-method').value !== 'WISE') return;
    box.textContent = 'Checking the live Wise quote…';
    try {
      var data = await api('/api/payouts/wise-quote', {
        method: 'POST',
        body: JSON.stringify({
          targetCurrency: document.getElementById('tp-currency').value,
          grossPhpAmount: current.amount
        })
      });
      current.quote = data;
      box.textContent = 'Wise rate ' + (data.rate || '—') + '. Fee deducted from your gross: ' + peso(data.feePhp) +
        '. Estimated net: ' + Number(data.netTargetAmount || 0).toLocaleString() + ' ' + data.targetCurrency +
        (data.estimatedDelivery ? '. Estimated delivery ' + data.estimatedDelivery : '') + '.';
    } catch (err) {
      current.quote = null;
      box.textContent = err.message;
    }
  }

  async function open(opts) {
    current = { amount: Number(opts.amount) || 0, paymentId: opts.paymentId, quote: null, onSuccess: opts.onSuccess };
    var root = ensureDialog();
    root.style.display = 'flex';
    var cfg = await api('/api/payouts/config');
    document.getElementById('tp-balance').textContent = 'Available balance: ' + peso(current.amount);
    document.getElementById('tp-policy').textContent = cfg.releasePolicy;
    var saved = (cfg.profile && cfg.profile.methodType) || 'MARIBANK';
    document.getElementById('tp-method').innerHTML = '<option value="MARIBANK">MariBank (PHP)</option><option value="WISE">Wise</option>';
    document.getElementById('tp-method').value = saved;
    document.getElementById('tp-mari').innerHTML = '<label>Account holder name</label><input id="tp-name" style="width:100%;margin:4px 0 8px;padding:8px;" value="' + esc(cfg.profile && cfg.profile.accountHolderName || '') + '">' +
      '<label>MariBank account or mobile</label><input id="tp-account" style="width:100%;margin:4px 0 8px;padding:8px;" placeholder="' + esc(cfg.profile && cfg.profile.maskedAccountNumber ? 'Saved ' + cfg.profile.maskedAccountNumber : 'Account number') + '">';
    document.getElementById('tp-wise').innerHTML = '<label>Currency you receive</label><select id="tp-currency" style="width:100%;margin:4px 0 8px;padding:8px;">' +
      CURRENCIES.map(function (code) {
        var on = cfg.profile && cfg.profile.targetCurrency === code ? ' selected' : '';
        return '<option value="' + code + '"' + on + '>' + code + '</option>';
      }).join('') + '</select>';
    document.getElementById('tp-msg').textContent = '';
    paintMethod();
    if (saved === 'WISE') loadQuote();
    document.getElementById('tp-method').onchange = function () { paintMethod(); loadQuote(); };
    var currency = document.getElementById('tp-currency');
    if (currency) currency.onchange = loadQuote;
    document.getElementById('tp-cancel').onclick = function () { root.style.display = 'none'; };
    document.getElementById('tp-submit').onclick = submit;
  }

  async function submit() {
    var msg = document.getElementById('tp-msg');
    msg.textContent = 'Sending…';
    var method = document.getElementById('tp-method').value;
    var body = {
      grossPhpAmount: current.amount,
      paymentId: current.paymentId,
      methodType: method
    };
    if (method === 'MARIBANK') {
      body.accountHolderName = document.getElementById('tp-name').value;
      body.accountNumber = document.getElementById('tp-account').value;
    } else {
      body.targetCurrency = document.getElementById('tp-currency').value;
      if (!current.quote) {
        msg.textContent = 'Wait for the Wise quote before submitting.';
        return;
      }
    }
    try {
      await api('/api/payouts/withdraw', { method: 'POST', body: JSON.stringify(body) });
      msg.style.color = '#166534';
      msg.textContent = 'This request is now Pending Admin Approval.';
      document.getElementById('tp-submit').disabled = true;
      if (current.onSuccess) current.onSuccess();
      loadBoard();
    } catch (err) {
      msg.style.color = '#b91c1c';
      msg.textContent = err.message;
    }
  }

  function renderBoard(data) {
    var host = document.getElementById('teacher-payout-root');
    if (!host) return;
    var profile = data.profile;
    var method = profile && profile.methodType === 'WISE' ? 'Wise' : 'MariBank';
    host.innerHTML = '<section style="background:#fff;border:1px solid #e0e6ed;border-radius:8px;padding:12px;margin-bottom:12px;">' +
      '<h3 style="margin:0 0 8px;">Payout settings</h3>' +
      '<p style="margin:0 0 8px;color:#475569;font-size:.85rem;">Choose where released pay should go. Fees are deducted from your amount. Every withdrawal stays pending until an admin approves it.</p>' +
      '<label>Channel</label><select id="tps-method" style="width:100%;margin:4px 0 8px;padding:8px;"><option value="MARIBANK">MariBank</option><option value="WISE">Wise</option></select>' +
      '<div id="tps-fields"></div><button type="button" id="tps-save" style="background:#1e3a5f;color:#fff;border:0;border-radius:8px;padding:8px 12px;font-weight:700;">Save payout method</button>' +
      '<p id="tps-msg" style="min-height:1.2em;font-weight:700;"></p></section>' +
      '<section style="background:#fff;border:1px solid #e0e6ed;border-radius:8px;padding:12px;margin-bottom:12px;">' +
      '<h3 style="margin:0 0 8px;">Withdrawal history</h3><div id="tps-history"></div></section>';
    document.getElementById('tps-method').value = profile && profile.methodType === 'WISE' ? 'WISE' : 'MARIBANK';
    function fields() {
      var wise = document.getElementById('tps-method').value === 'WISE';
      document.getElementById('tps-fields').innerHTML = wise
        ? '<label>Currency</label><select id="tps-currency" style="width:100%;margin:4px 0 8px;padding:8px;">' + CURRENCIES.map(function (code) {
          return '<option value="' + code + '">' + code + '</option>';
        }).join('') + '</select><label>Wise recipient id</label><input id="tps-recipient" style="width:100%;margin:4px 0 8px;padding:8px;" value="' + esc(profile && profile.recipientId || '') + '">' +
          '<label>Account summary (masked)</label><input id="tps-summary" style="width:100%;margin:4px 0 8px;padding:8px;" value="' + esc(profile && profile.recipientSummary || '') + '">'
        : '<label>Account holder name</label><input id="tps-name" style="width:100%;margin:4px 0 8px;padding:8px;" value="' + esc(profile && profile.accountHolderName || '') + '">' +
          '<label>MariBank account or mobile</label><input id="tps-account" style="width:100%;margin:4px 0 8px;padding:8px;" placeholder="' + esc(profile && profile.maskedAccountNumber ? 'Saved ' + profile.maskedAccountNumber : '') + '">';
      if (wise && profile && profile.targetCurrency) document.getElementById('tps-currency').value = profile.targetCurrency;
    }
    fields();
    document.getElementById('tps-method').onchange = fields;
    document.getElementById('tps-save').onclick = async function () {
      var msg = document.getElementById('tps-msg');
      var body = { methodType: document.getElementById('tps-method').value };
      if (body.methodType === 'WISE') {
        body.targetCurrency = document.getElementById('tps-currency').value;
        body.recipientId = document.getElementById('tps-recipient').value;
        body.recipientSummary = document.getElementById('tps-summary').value;
      } else {
        body.accountHolderName = document.getElementById('tps-name').value;
        body.accountNumber = document.getElementById('tps-account').value;
      }
      try {
        await api('/api/payouts/method', { method: 'POST', body: JSON.stringify(body) });
        msg.style.color = '#166534';
        msg.textContent = method + ' details saved.';
        loadBoard();
      } catch (err) {
        msg.style.color = '#b91c1c';
        msg.textContent = err.message;
      }
    };
    var rows = data.requests || [];
    document.getElementById('tps-history').innerHTML = rows.length ? '<table style="width:100%;border-collapse:collapse;font-size:.85rem;"><tr><th align="left">Date</th><th align="left">Amount</th><th align="left">Channel</th><th align="left">Status</th><th align="left">Note</th></tr>' +
      rows.map(function (row) {
        return '<tr><td>' + esc(row.createdAt ? new Date(row.createdAt).toLocaleDateString() : '') + '</td><td>' + peso(row.grossPhpAmount) + '</td><td>' +
          esc(row.methodType) + '</td><td>' + esc(LABELS[row.status] || row.status) + '</td><td>' + esc(row.adminRemarks || '') + '</td></tr>';
      }).join('') + '</table>' : '<p style="color:#64748b;">No withdrawal requests yet.</p>';
  }

  async function loadBoard() {
    if (!document.getElementById('teacher-payout-root') || !token()) return;
    try {
      renderBoard(await api('/api/payouts/my-requests'));
    } catch (err) {
      var host = document.getElementById('teacher-payout-root');
      if (host) host.innerHTML = '<p style="color:#b91c1c;">' + esc(err.message) + '</p>';
    }
  }

  window.RemoedTeacherPayout = { open: open, reload: loadBoard };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', loadBoard);
  else loadBoard();
})();
