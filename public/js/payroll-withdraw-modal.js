/**
 * Shared MariBank payroll withdraw modal (Teaching Fee + Admin Fee).
 * Body-level overlay; does not use Bootstrap/jQuery.
 */
(function (global) {
  'use strict';

  var MARIBANK_OPEN_URL = 'https://maribank.ph/c/earnfreemoney?referralCode=KB740303';
  var MIN_WITHDRAW_PHP = 100;
  var MAX_DAILY_WITHDRAW_PHP = 50000;
  var STYLE_ID = 'remoed-payroll-withdraw-css';
  var ROOT_ID = 'remoed-payroll-withdraw-root';

  function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return;
    var s = document.createElement('style');
    s.id = STYLE_ID;
    s.textContent =
      '#' + ROOT_ID + '{display:none;position:fixed;inset:0;background:rgba(15,23,42,0.45);z-index:var(--z-modal,9000);align-items:center;justify-content:center;padding:16px;}' +
      '#' + ROOT_ID + '.open{display:flex;}' +
      '#' + ROOT_ID + ' .pw-panel{background:#fff;border-radius:12px;max-width:440px;width:100%;padding:22px 22px 18px;box-shadow:0 20px 40px rgba(0,0,0,0.2);}' +
      '#' + ROOT_ID + ' .pw-title{margin:0 0 6px;font-size:1.15rem;color:#0f172a;font-weight:700;}' +
      '#' + ROOT_ID + ' .pw-note{font-size:0.82rem;color:#64748b;margin:0 0 14px;line-height:1.4;}' +
      '#' + ROOT_ID + ' label{display:block;font-size:0.85rem;font-weight:600;color:#334155;margin:0 0 4px;}' +
      '#' + ROOT_ID + ' .pw-field{margin-bottom:12px;}' +
      '#' + ROOT_ID + ' input,#' + ROOT_ID + ' select{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #cbd5e1;border-radius:8px;font-size:0.9rem;}' +
      '#' + ROOT_ID + ' .pw-hint{font-size:0.78rem;color:#64748b;margin-top:4px;}' +
      '#' + ROOT_ID + ' .pw-amount{display:flex;justify-content:space-between;align-items:center;padding:10px 12px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;margin-bottom:14px;}' +
      '#' + ROOT_ID + ' .pw-amount strong{color:#15803d;font-size:1.1rem;}' +
      '#' + ROOT_ID + ' .pw-actions{display:flex;gap:8px;justify-content:flex-end;margin-top:8px;}' +
      '#' + ROOT_ID + ' .pw-btn{padding:10px 16px;border:none;border-radius:8px;font-weight:600;cursor:pointer;font-size:0.9rem;}' +
      '#' + ROOT_ID + ' .pw-btn-cancel{background:#e2e8f0;color:#334155;}' +
      '#' + ROOT_ID + ' .pw-btn-go{background:#16a34a;color:#fff;}' +
      '#' + ROOT_ID + ' .pw-btn-go:disabled{opacity:0.65;cursor:not-allowed;}' +
      '#' + ROOT_ID + ' a.pw-link{color:#1ca7e7;font-weight:600;}';
    document.head.appendChild(s);
  }

  function ensureRoot() {
    ensureStyles();
    var root = document.getElementById(ROOT_ID);
    if (root) return root;
    root = document.createElement('div');
    root.id = ROOT_ID;
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.innerHTML =
      '<div class="pw-panel" id="pw-panel">' +
      '<h3 class="pw-title">Withdraw earnings</h3>' +
      '<p class="pw-note">Upload the MariBank or Wise QR for this payout. It is emailed to support@remoedph.com and is not saved. Minimum withdraw is ₱100.</p>' +
      '<form id="pw-form">' +
      '<input type="hidden" id="pw-record-id" value="">' +
      '<div class="pw-field"><label for="pw-bank">Receiving option</label>' +
      '<select id="pw-bank" required><option value="MARIBANK" selected>MariBank</option><option value="WISE">Wise</option></select></div>' +
      '<div class="pw-field"><label for="pw-account-name">Account holder name</label>' +
      '<input type="text" id="pw-account-name" required autocomplete="name"></div>' +
      '<div class="pw-field"><label for="pw-qr">QR code</label>' +
      '<input type="file" id="pw-qr" accept="image/png,image/jpeg,image/webp" required>' +
      '<img id="pw-qr-preview" alt="QR preview" style="display:none;width:140px;height:auto;margin-top:8px;border:1px solid #e2e8f0;border-radius:8px;"></div>' +
      '<div class="pw-amount"><span>Total payout</span><strong id="pw-amount">₱0.00</strong></div>' +
      '<p class="pw-limit-note" id="pw-limit-note" hidden style="display:none;margin:0 0 12px;padding:8px 10px;background:#fff7ed;border:1px solid #fdba74;border-radius:8px;color:#9a3412;font-size:0.8rem;line-height:1.4;">' +
      'Note: MariBank maximum daily withdrawal limit is up to ₱50,000. Your payout exceeds this limit, so you may need more than one day (or split transfers) to complete withdrawal.' +
      '</p>' +
      '<p class="pw-min-note" id="pw-min-note" hidden style="display:none;margin:0 0 12px;padding:8px 10px;background:#eff6ff;border:1px solid #93c5fd;border-radius:8px;color:#1e3a8a;font-size:0.8rem;line-height:1.4;">' +
      'Minimum withdrawable amount is ₱100. Amounts below ₱100 are added to the next cut-off.' +
      '</p>' +
      '<div class="pw-actions">' +
      '<button type="button" class="pw-btn pw-btn-cancel" id="pw-cancel">Cancel</button>' +
      '<button type="submit" class="pw-btn pw-btn-go" id="pw-submit">Confirm &amp; Withdraw</button>' +
      '</div></form></div>';
    document.body.appendChild(root);

    root.addEventListener('click', function (e) {
      if (e.target === root) close();
    });
    document.getElementById('pw-cancel').addEventListener('click', close);
    document.getElementById('pw-form').addEventListener('submit', onSubmit);
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && root.classList.contains('open')) close();
    });
    return root;
  }

  var state = {
    recordId: '',
    amount: 0,
    submitUrl: '',
    idField: 'paymentId',
    getToken: null,
    onSuccess: null,
  };

  function peso(n) {
    return '₱' + (Number(n) || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function open(opts) {
    opts = opts || {};
    ensureRoot();
    state.recordId = String(opts.recordId || '');
    state.amount = Number(opts.amount) || 0;
    state.submitUrl = String(opts.submitUrl || '');
    state.idField = opts.idField || 'paymentId';
    state.getToken = typeof opts.getToken === 'function' ? opts.getToken : null;
    state.onSuccess = typeof opts.onSuccess === 'function' ? opts.onSuccess : null;

    document.getElementById('pw-record-id').value = state.recordId;
    document.getElementById('pw-amount').textContent = peso(state.amount);
    var limitNote = document.getElementById('pw-limit-note');
    var minNote = document.getElementById('pw-min-note');
    var submitBtn = document.getElementById('pw-submit');
    var belowMin = Number(state.amount) > 0 && Number(state.amount) < MIN_WITHDRAW_PHP;
    var overLimit = Number(state.amount) > MAX_DAILY_WITHDRAW_PHP;
    if (limitNote) {
      limitNote.hidden = !overLimit;
      limitNote.style.display = overLimit ? 'block' : 'none';
    }
    if (minNote) {
      minNote.hidden = !belowMin;
      minNote.style.display = belowMin ? 'block' : 'none';
    }
    if (submitBtn) {
      submitBtn.disabled = belowMin;
      submitBtn.textContent = belowMin ? 'Below ₱100 minimum' : 'Confirm & Withdraw';
    }
    document.getElementById('pw-account-name').value = '';
    document.getElementById('pw-bank').value = 'MARIBANK';
    var qrInput = document.getElementById('pw-qr');
    var qrPreview = document.getElementById('pw-qr-preview');
    if (qrInput) qrInput.value = '';
    if (qrPreview) qrPreview.style.display = 'none';
    if (qrInput && !qrInput.dataset.bound) {
      qrInput.dataset.bound = '1';
      qrInput.addEventListener('change', function () {
        var file = qrInput.files && qrInput.files[0];
        if (!file) { qrPreview.style.display = 'none'; return; }
        qrPreview.src = URL.createObjectURL(file);
        qrPreview.style.display = 'block';
      });
    }
    document.getElementById(ROOT_ID).classList.add('open');
  }

  function close() {
    var root = document.getElementById(ROOT_ID);
    if (root) root.classList.remove('open');
    var name = document.getElementById('pw-account-name');
    var qrInput = document.getElementById('pw-qr');
    var qrPreview = document.getElementById('pw-qr-preview');
    if (name) name.value = '';
    if (qrInput) qrInput.value = '';
    if (qrPreview) qrPreview.style.display = 'none';
  }

  function fileToQrDataUrl(file) {
    return new Promise(function (resolve, reject) {
      if (!file) return reject(new Error('Upload your QR code.'));
      if (['image/png', 'image/jpeg', 'image/webp'].indexOf(file.type) === -1) {
        return reject(new Error('Upload a PNG, JPG, or WEBP QR code.'));
      }
      if (file.size > 5 * 1024 * 1024) return reject(new Error('QR image is too large (max 5MB).'));
      var reader = new FileReader();
      reader.onerror = function () { reject(new Error('Could not read the image.')); };
      reader.onload = function () {
        var img = new Image();
        img.onerror = function () { reject(new Error('That file is not a valid image.')); };
        img.onload = function () {
          var scale = Math.min(1, 800 / Math.max(img.width, img.height));
          var canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(img.width * scale));
          canvas.height = Math.max(1, Math.round(img.height * scale));
          var ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          resolve(canvas.toDataURL('image/jpeg', 0.85));
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  async function onSubmit(e) {
    e.preventDefault();
    var btn = document.getElementById('pw-submit');
    var accountName = (document.getElementById('pw-account-name').value || '').trim();
    var methodType = document.getElementById('pw-bank').value || 'MARIBANK';
    var qrFile = document.getElementById('pw-qr').files && document.getElementById('pw-qr').files[0];
    if (!state.submitUrl || !state.recordId) {
      alert('Missing payout record.');
      return;
    }
    if (Number(state.amount) < MIN_WITHDRAW_PHP) {
      alert(
        'Minimum withdrawable amount is ₱' +
          MIN_WITHDRAW_PHP +
          '. Amounts below ₱' +
          MIN_WITHDRAW_PHP +
          ' are added to the next cut-off.'
      );
      return;
    }
    if (accountName.length < 2) {
      alert('Enter the account holder name.');
      return;
    }
    if (!qrFile) {
      alert('Upload your QR code.');
      return;
    }
    var token = state.getToken ? state.getToken() : '';
    if (!token) {
      alert('Please sign in again.');
      return;
    }
    btn.disabled = true;
    btn.textContent = 'Processing…';
    var qrCode;
    try {
      qrCode = await fileToQrDataUrl(qrFile);
    } catch (qrErr) {
      alert(qrErr.message || 'Upload your QR code.');
      btn.disabled = false;
      btn.textContent = 'Confirm & Withdraw';
      return;
    }
    var body = {
      bankName: methodType === 'WISE' ? 'Wise' : 'MariBank',
      methodType: methodType,
      accountName: accountName,
      qrCode: qrCode,
    };
    body[state.idField] = state.recordId;

    try {
      var res = await fetch(state.submitUrl, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
        },
        credentials: 'include',
        body: JSON.stringify(body),
      });
      var data = await res.json().catch(function () { return {}; });
      if (!res.ok || !data.success) {
        throw new Error(data.message || data.error || 'Withdrawal failed');
      }
      alert(data.message || 'Withdrawal submitted.');
      close();
      if (state.onSuccess) state.onSuccess(data);
    } catch (err) {
      alert(err.message || 'An unexpected error occurred.');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Confirm & Withdraw';
    }
  }

  global.RemoedPayrollWithdraw = {
    open: open,
    close: close,
    MARIBANK_OPEN_URL: MARIBANK_OPEN_URL,
    MIN_WITHDRAW_PHP: MIN_WITHDRAW_PHP,
    MAX_DAILY_WITHDRAW_PHP: MAX_DAILY_WITHDRAW_PHP,
  };
})(typeof window !== 'undefined' ? window : this);
