// assets/dialog.js —— 页内输入框与确认框，用来替代 window.prompt / window.confirm。
//
// 为什么不用原生弹窗：
//   1. 移动端是系统弹窗，样式完全不可控，深色站点突然弹出白色键盘框；
//   2. 不能显示字数/最小长度提示，用户被拒了才知道规则；
//   3. 部分浏览器（尤其内嵌 WebView）会静默拦截，点了「取消订单」没有任何反应。
//
// 用法（输入框）：
//   const reason = await window.askText({
//     title: "取消订单",
//     description: "订单已开始服务，取消必须填写原因（至少 2 个字）。",
//     placeholder: "例如：需求临时取消，已在私信里沟通过",
//     value: "发单方取消",
//     minLength: 2,
//     maxLength: 200,
//     confirmText: "确认取消",
//     danger: true,          // 确认按钮用警示色
//   });
//   返回 trim 后的字符串；点「返回/取消」或按 Esc 返回 null。
//
// 用法（确认框）：
//   const ok = await window.askConfirm({
//     title: "删除订单",
//     description: "删除后订单不再显示，确认删除？",
//     confirmText: "确认删除",
//     cancelText: "取消",
//     danger: true,
//   });
//   返回 true / false；点「取消」、点遮罩或按 Esc 都返回 false。
//
// 约定：不传 minLength 时允许留空；传了 minLength 就必须够长，否则就地提示、不关闭。

(function () {
  "use strict";
  if (typeof window.askText === "function" && typeof window.askConfirm === "function") return;

  var MASK_ID = "asktext-mask";
  var CONFIRM_ID = "askconfirm-mask";

  function ensureStyle() {
    if (document.getElementById(MASK_ID + "-style")) return;
    var style = document.createElement("style");
    style.id = MASK_ID + "-style";
    style.textContent = [
      ".ask-mask{position:fixed;inset:0;z-index:80;display:grid;place-items:center;padding:18px;background:rgba(3,7,15,.66);backdrop-filter:blur(2px)}",
      ".ask-mask.is-hidden{display:none}",
      ".ask-card{width:min(440px,100%);border:1px solid var(--line,#22304d);border-radius:16px;background:var(--panel,#111a2e);box-shadow:0 24px 70px rgba(2,6,20,.6);padding:20px 20px 16px;color:var(--text,#e8eefb);font:15px/1.6 inherit}",
      ".ask-card h2{margin:0 0 6px;font-size:17px}",
      ".ask-card .ask-desc{margin:0 0 12px;color:var(--muted,#93a4c3);font-size:13px;white-space:pre-wrap}",
      ".ask-card textarea{width:100%;min-height:96px;max-height:40vh;padding:10px 12px;border:1px solid var(--line,#22304d);border-radius:10px;background:var(--soft,#0b1324);color:var(--text,#e8eefb);font:inherit;font-size:14px;resize:vertical;box-sizing:border-box}",
      ".ask-card textarea:focus{outline:none;border-color:var(--accent,#38bdf8)}",
      ".ask-card .ask-foot{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:10px;flex-wrap:wrap}",
      ".ask-card .ask-count{color:var(--muted,#93a4c3);font-size:12px;font-variant-numeric:tabular-nums}",
      ".ask-card .ask-btns{display:flex;gap:8px;margin-left:auto}",
      ".ask-card button{padding:8px 14px;border-radius:10px;border:1px solid var(--line,#22304d);background:var(--soft,#0b1324);color:var(--text,#e8eefb);font:inherit;font-size:13px;cursor:pointer}",
      ".ask-card button.primary{border:0;background:linear-gradient(135deg,#67e8f9,#38bdf8);color:#04121d;font-weight:700}",
      ".ask-card button.danger{border-color:rgba(251,113,133,.5);color:#fb7185;font-weight:700}",
      ".ask-card button:disabled{opacity:.5;cursor:not-allowed}",
      ".ask-card .ask-err{margin:8px 0 0;color:#fb7185;font-size:12.5px;min-height:16px}",
    ].join("");
    document.head.appendChild(style);
  }

  function build() {
    var mask = document.createElement("div");
    mask.id = MASK_ID;
    mask.className = "ask-mask is-hidden";
    mask.innerHTML =
      '<div class="ask-card" role="dialog" aria-modal="true">' +
      "<h2></h2>" +
      '<p class="ask-desc"></p>' +
      '<textarea maxlength="500"></textarea>' +
      '<p class="ask-err" role="alert"></p>' +
      '<div class="ask-foot"><span class="ask-count"></span>' +
      '<span class="ask-btns"><button type="button" data-ask="cancel">返回</button>' +
      '<button type="button" class="primary" data-ask="ok">确定</button></span></div>' +
      "</div>";
    document.body.appendChild(mask);
    return mask;
  }

  function buildConfirm() {
    var mask = document.createElement("div");
    mask.id = CONFIRM_ID;
    mask.className = "ask-mask is-hidden";
    mask.innerHTML =
      '<div class="ask-card" role="dialog" aria-modal="true">' +
      "<h2></h2>" +
      '<p class="ask-desc"></p>' +
      '<div class="ask-foot"><span class="ask-btns">' +
      '<button type="button" data-ask="cancel">取消</button>' +
      '<button type="button" class="primary" data-ask="ok">确定</button></span></div>' +
      "</div>";
    document.body.appendChild(mask);
    return mask;
  }

  window.askText = function (options) {
    var opts = options || {};
    ensureStyle();
    var mask = document.getElementById(MASK_ID) || build();

    var titleEl = mask.querySelector("h2");
    var descEl = mask.querySelector(".ask-desc");
    var field = mask.querySelector("textarea");
    var errEl = mask.querySelector(".ask-err");
    var countEl = mask.querySelector(".ask-count");
    var okBtn = mask.querySelector('[data-ask="ok"]');
    var cancelBtn = mask.querySelector('[data-ask="cancel"]');

    var minLength = Math.max(0, Number(opts.minLength) || 0);
    var maxLength = Math.max(1, Number(opts.maxLength) || 200);

    titleEl.textContent = opts.title || "填写内容";
    descEl.textContent = opts.description || "";
    descEl.hidden = !opts.description;
    field.value = opts.value || "";
    field.maxLength = maxLength;
    field.placeholder = opts.placeholder || "";
    field.rows = 4;
    errEl.textContent = "";
    okBtn.textContent = opts.confirmText || "确定";
    okBtn.className = opts.danger ? "danger" : "primary";
    cancelBtn.textContent = opts.cancelText || "返回";

    function updateCount() {
      countEl.textContent = field.value.length + " / " + maxLength + (minLength ? "（至少 " + minLength + " 字）" : "");
    }
    updateCount();

    return new Promise(function (resolve) {
      var done = false;

      function close(value) {
        if (done) return;
        done = true;
        mask.classList.add("is-hidden");
        document.removeEventListener("keydown", onKey, true);
        field.removeEventListener("input", updateCount);
        okBtn.removeEventListener("click", submit);
        cancelBtn.removeEventListener("click", cancel);
        mask.removeEventListener("mousedown", onMaskDown);
        resolve(value);
      }

      function submit() {
        var value = field.value.trim();
        if (minLength && value.length < minLength) {
          errEl.textContent = "至少需要 " + minLength + " 个字，现在 " + value.length + " 个。";
          field.focus();
          return;
        }
        close(value);
      }

      function cancel() {
        close(null);
      }

      function onKey(event) {
        if (event.key === "Escape") {
          event.preventDefault();
          cancel();
        } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
          event.preventDefault();
          submit();
        }
      }

      function onMaskDown(event) {
        if (event.target === mask) cancel();
      }

      field.addEventListener("input", updateCount);
      okBtn.addEventListener("click", submit);
      cancelBtn.addEventListener("click", cancel);
      mask.addEventListener("mousedown", onMaskDown);
      document.addEventListener("keydown", onKey, true);

      mask.classList.remove("is-hidden");
      // 光标落在末尾，改已有文案时不用先全选。
      field.focus();
      try {
        field.setSelectionRange(field.value.length, field.value.length);
      } catch (error) {
        /* 某些浏览器在隐藏状态下不允许设选区，忽略 */
      }
    });
  };

  window.askConfirm = function (options) {
    var opts = options || {};
    ensureStyle();
    var mask = document.getElementById(CONFIRM_ID) || buildConfirm();

    var titleEl = mask.querySelector("h2");
    var descEl = mask.querySelector(".ask-desc");
    var okBtn = mask.querySelector('[data-ask="ok"]');
    var cancelBtn = mask.querySelector('[data-ask="cancel"]');

    titleEl.textContent = opts.title || "请确认";
    descEl.textContent = opts.description || "";
    descEl.hidden = !opts.description;
    okBtn.textContent = opts.confirmText || "确定";
    okBtn.className = opts.danger ? "danger" : "primary";
    cancelBtn.textContent = opts.cancelText || "取消";

    return new Promise(function (resolve) {
      var done = false;

      function close(value) {
        if (done) return;
        done = true;
        mask.classList.add("is-hidden");
        document.removeEventListener("keydown", onKey, true);
        okBtn.removeEventListener("click", ok);
        cancelBtn.removeEventListener("click", cancel);
        mask.removeEventListener("mousedown", onMaskDown);
        resolve(value);
      }

      function ok() {
        close(true);
      }

      function cancel() {
        close(false);
      }

      function onKey(event) {
        if (event.key === "Escape") {
          event.preventDefault();
          cancel();
        }
      }

      function onMaskDown(event) {
        if (event.target === mask) cancel();
      }

      okBtn.addEventListener("click", ok);
      cancelBtn.addEventListener("click", cancel);
      mask.addEventListener("mousedown", onMaskDown);
      document.addEventListener("keydown", onKey, true);

      mask.classList.remove("is-hidden");
      // 危险操作默认把焦点放在「取消」上，避免顺手回车误触。
      (opts.danger ? cancelBtn : okBtn).focus();
    });
  };
})();
