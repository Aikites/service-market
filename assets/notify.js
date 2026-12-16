// assets/notify.js —— 全站通知铃铛（无框架，约 150 行）。
//
// 用法：页面放一个空容器 <span data-notify-bell></span>，再引入本文件（defer）。
//   1. 拉取最近 10 条通知，未读时在铃铛上打红点；
//   2. 点击展开列表，点条目跳转并标记已读，或一键「全部已读」；
//   3. 60 秒轮询 + 回到标签页立即刷新；未登录（401）时静默停掉，不再发请求。
//
// 不含私信：私信自己有未读数与轮询，再来一份会出现两份未读互相打架。

(function () {
  "use strict";

  var host = document.querySelector("[data-notify-bell]");
  if (!host) return;

  var POLL_MS = 60000;
  var timer = null;
  var stopped = false;
  var items = [];
  var unread = 0;
  var opened = false;
  var loading = false;

  var style = document.createElement("style");
  style.textContent = [
    ".notify-host{position:relative;display:inline-flex;align-items:center}",
    ".notify-bell{position:relative;display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;padding:0;border:1px solid var(--line,#22304d);border-radius:999px;background:var(--soft,#111a2e);color:var(--text,#e6edf7);font-size:15px;cursor:pointer}",
    ".notify-bell:hover{opacity:.85}",
    ".notify-dot{position:absolute;top:-2px;right:-2px;min-width:15px;height:15px;padding:0 4px;border-radius:999px;background:#f43f5e;color:#fff;font-size:10px;font-weight:800;line-height:15px;text-align:center}",
    ".notify-hidden{display:none!important}",
    ".notify-panel{position:absolute;top:40px;right:0;z-index:60;width:min(320px,86vw);max-height:min(420px,70vh);overflow:auto;border:1px solid var(--line,#22304d);border-radius:12px;background:var(--panel,#0b1221);box-shadow:0 18px 40px rgba(2,6,20,.55)}",
    ".notify-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 12px;border-bottom:1px solid var(--line,#22304d);font-size:13px}",
    ".notify-head button{border:0;background:none;color:var(--muted,#93a4c3);font:inherit;font-size:12px;cursor:pointer}",
    ".notify-head button:hover{color:var(--text,#e6edf7)}",
    ".notify-item{display:block;width:100%;text-align:left;padding:10px 12px;border:0;border-bottom:1px solid rgba(34,48,77,.55);background:transparent;color:var(--text,#e6edf7);font:inherit;cursor:pointer}",
    ".notify-item:hover{background:rgba(96,165,250,.08)}",
    ".notify-item.is-read{opacity:.62}",
    ".notify-item strong{display:block;font-size:12.5px;font-weight:600}",
    ".notify-item span{display:block;margin-top:2px;color:var(--muted,#93a4c3);font-size:11.5px;line-height:1.5;word-break:break-word}",
    ".notify-count{display:inline-block;margin-left:6px;padding:0 5px;border-radius:999px;background:rgba(96,165,250,.18);color:#93c5fd;font-size:10px;font-weight:700}",
    ".notify-empty{padding:16px 12px;color:var(--muted,#93a4c3);font-size:12.5px;text-align:center}",
  ].join("");
  document.head.appendChild(style);

  host.classList.add("notify-host");
  host.innerHTML =
    '<button type="button" class="notify-bell" id="notify-bell" aria-label="通知" aria-expanded="false">' +
    "&#128276;" +
    '<span class="notify-dot notify-hidden" id="notify-dot">0</span>' +
    "</button>" +
    '<div class="notify-panel notify-hidden" id="notify-panel" role="dialog" aria-label="通知列表">' +
    '<div class="notify-head"><strong>通知</strong>' +
    '<button type="button" id="notify-read-all">全部已读</button></div>' +
    '<div id="notify-list"><div class="notify-empty">读取中…</div></div>' +
    "</div>";

  var bell = host.querySelector("#notify-bell");
  var dot = host.querySelector("#notify-dot");
  var panel = host.querySelector("#notify-panel");
  var list = host.querySelector("#notify-list");
  var readAll = host.querySelector("#notify-read-all");

  function escapeHtml(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function timeText(iso) {
    var then = Date.parse(iso);
    if (!Number.isFinite(then)) return "";
    var diff = Date.now() - then;
    if (diff < 60000) return "刚刚";
    if (diff < 3600000) return Math.floor(diff / 60000) + " 分钟前";
    if (diff < 86400000) return Math.floor(diff / 3600000) + " 小时前";
    var date = new Date(then);
    var pad = function (n) {
      return String(n).padStart(2, "0");
    };
    return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate());
  }

  // link 只接受站内相对路径，避免以后服务端存进外链被当成跳板。
  function safeLink(link) {
    var value = typeof link === "string" ? link : "";
    return value.charAt(0) === "/" && value.charAt(1) !== "/" ? value : null;
  }

  function render() {
    if (unread > 0) {
      dot.textContent = unread > 99 ? "99+" : String(unread);
      dot.classList.remove("notify-hidden");
    } else {
      dot.classList.add("notify-hidden");
    }

    if (!items.length) {
      list.innerHTML = '<div class="notify-empty">暂时没有通知</div>';
      return;
    }

    list.innerHTML = items
      .map(function (item) {
        return (
          '<button type="button" class="notify-item' +
          (item.readAt ? " is-read" : "") +
          '" data-notify-id="' +
          escapeHtml(item.id) +
          '" data-notify-link="' +
          escapeHtml(safeLink(item.link) || "") +
          '">' +
          "<strong>" +
          escapeHtml(item.title) +
          (item.count > 1 ? '<span class="notify-count">×' + item.count + "</span>" : "") +
          "</strong><span>" +
          escapeHtml(item.body || "") +
          "</span><span>" +
          escapeHtml(timeText(item.createdAt)) +
          "</span></button>"
        );
      })
      .join("");

    for (var index = 0; index < list.querySelectorAll("[data-notify-id]").length; index += 1) {
      var button = list.querySelectorAll("[data-notify-id]")[index];
      button.addEventListener("click", onItemClick);
    }
  }

  function request(path, options) {
    return fetch(path, Object.assign({ headers: { accept: "application/json" }, cache: "no-store" }, options || {}))
      .then(function (response) {
        return response
          .json()
          .catch(function () {
            return {};
          })
          .then(function (payload) {
            return { response: response, payload: payload || {} };
          });
      });
  }

  function stop() {
    stopped = true;
    if (timer) clearInterval(timer);
    timer = null;
    host.classList.add("notify-hidden");
  }

  function load() {
    if (stopped || loading) return Promise.resolve();
    loading = true;
    return request("/api/notifications?limit=10")
      .then(function (result) {
        if (result.response.status === 401) {
          // 未登录：铃铛没有意义，停掉轮询，避免每页每 60 秒一次 401。
          stop();
          return;
        }
        if (!result.response.ok || !result.payload.ok) return;
        items = Array.isArray(result.payload.items) ? result.payload.items : [];
        unread = Number(result.payload.unread) || 0;
        render();
      })
      .catch(function () {
        /* 网络抖动不影响页面，下一轮再试 */
      })
      .then(function () {
        loading = false;
      });
  }

  function markRead(body) {
    return request("/api/notifications/read", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
    });
  }

  function onItemClick(event) {
    var button = event.currentTarget;
    var id = button.getAttribute("data-notify-id");
    var link = button.getAttribute("data-notify-link") || "";
    var done = function () {
      if (link) window.location.href = link;
      else load();
    };
    markRead({ ids: [id] })
      .then(done)
      .catch(done);
  }

  function toggle(force) {
    opened = typeof force === "boolean" ? force : !opened;
    panel.classList.toggle("notify-hidden", !opened);
    bell.setAttribute("aria-expanded", opened ? "true" : "false");
    if (opened) load();
  }

  bell.addEventListener("click", function (event) {
    event.stopPropagation();
    toggle();
  });

  readAll.addEventListener("click", function (event) {
    event.stopPropagation();
    markRead({ all: true })
      .then(function () {
        return load();
      })
      .catch(function () {
        /* 忽略：下一轮轮询会纠正 */
      });
  });

  panel.addEventListener("click", function (event) {
    event.stopPropagation();
  });

  document.addEventListener("click", function () {
    if (opened) toggle(false);
  });

  // 回到标签页立即刷新一次；60 秒轮询在后台标签页没有意义。
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") load();
  });

  // 只在确认已登录后才启动：匿名页面拉 /api/notifications 必然 401，
  // 控制台会多一条红色错误，也会白花一次请求（旧逻辑是拿到 401 才停）。
  function boot() {
    load();
    timer = setInterval(function () {
      if (document.visibilityState === "visible") load();
    }, POLL_MS);
  }

  var nav = window.AppNav;
  if (nav && nav.ready && typeof nav.ready.then === "function") {
    nav.ready.then(function (user) {
      if (user) boot();
      else stop();
    });
  } else {
    // 没有导航脚本的页面（理论上不会有铃铛）按原逻辑试一次。
    boot();
  }
})();
