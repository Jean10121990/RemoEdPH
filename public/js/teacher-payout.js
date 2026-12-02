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
      box.textContent = 'No live Wise rate on this server. Submit still sends this ₱' +
        Number(current.amount || 0).toFixed(2) + ' request to support@remoedph.com.';
    }
  }

  async function open(opts) {
    current = { amount: Number(opts.amount) || 0, paymentId: opts.paymentId, quote: null, onSuccess: opts.onSuccess };
    var root = ensureDialog();
    root.style.display = 'flex';
    await api('/api/payouts/config');
    document.getElementById('tp-balance').textContent = 'Available balance: ' + peso(current.amount);
    document.getElementById('tp-policy').textContent = 'Choose MariBank or Wise for this withdrawal. Account details are sent to support@remoedph.com and are not saved.';
    document.getElementById('tp-method').innerHTML = '<option value="MARIBANK">MariBank (PHP)</option><option value="WISE">Wise</option>';
    document.getElementById('tp-method').value = 'MARIBANK';
    document.getElementById('tp-mari').innerHTML = '<label>Account holder name</label><input id="tp-name" style="width:100%;margin:4px 0 8px;padding:8px;" autocomplete="off">' +
      '<label>MariBank account or mobile</label><input id="tp-account" style="width:100%;margin:4px 0 8px;padding:8px;" autocomplete="off">';
    document.getElementById('tp-wise').innerHTML = '<label>Currency you receive</label><select id="tp-currency" style="width:100%;margin:4px 0 8px;padding:8px;">' +
      CURRENCIES.map(function (code) {
        return '<option value="' + code + '"' + (code === 'PHP' ? ' selected' : '') + '>' + code + '</option>';
      }).join('') + '</select>' +
      '<label>Wise account number</label><input id="tp-wise-account" style="width:100%;margin:4px 0 8px;padding:8px;" autocomplete="off">';
    document.getElementById('tp-msg').textContent = '';
    document.getElementById('tp-submit').disabled = false;
    paintMethod();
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
      body.wiseAccountNumber = document.getElementById('tp-wise-account').value;
    }
    try {
      await api('/api/payouts/withdraw', { method: 'POST', body: JSON.stringify(body) });
      msg.style.color = '#166534';
      msg.textContent = 'Request sent to support@remoedph.com. It stays pending until an admin marks it complete.';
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
    host.innerHTML = '<section class="tps-card"><h3>Withdrawal history</h3><div id="tps-history"></div></section>';
    var rows = data.requests || [];
    document.getElementById('tps-history').innerHTML = rows.length ? '<table><tr><th>Date</th><th>Amount</th><th>Channel</th><th>Status</th><th>Note</th></tr>' +
      rows.map(function (row) {
        return '<tr><td>' + esc(row.createdAt ? new Date(row.createdAt).toLocaleDateString() : '') + '</td><td>' + peso(row.grossPhpAmount) + '</td><td>' +
          esc(row.methodType) + '</td><td>' + esc(LABELS[row.status] || row.status) + '</td><td>' + esc(row.adminRemarks || '') + '</td></tr>';
      }).join('') + '</table>' : '<p style="margin:0;color:#111;">No withdrawal requests yet.</p>';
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

  var settingsApi = window.RemoedTeacherPayout || {};
  settingsApi.open = open;
  settingsApi.reload = loadBoard;
  window.RemoedTeacherPayout = settingsApi;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', loadBoard);
  else loadBoard();
})();
