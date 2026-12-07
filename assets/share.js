// assets/share.js —— 单子 / 帖子的转发面板（v26）。
//
// 用法：页面里放一个容器，写 data-share-type="ORDER" 或 "THREAD" 即可，
// id 从路径里取（/orders/<id>、/forum/thread/<id>），页面脚本不用管。
//
//   <div class="share-slot" data-share-type="ORDER"></div>
//
// 行为：复制链接 / 系统分享（有 navigator.share 才显示），每次成功都记一次转发，
// 计数来自服务端（同一账号或同一 IP 10 分钟内只记一次，所以连点不会涨）。

(function () {
  const TYPES = { ORDER: /\/orders\/([A-Za-z0-9_-]{1,64})/, THREAD: /\/forum\/thread\/([A-Za-z0-9_-]{1,64})/ };

  function currentId(type) {
    const match = TYPES[type] && TYPES[type].exec(window.location.pathname);
    return match ? match[1] : "";
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 非安全上下文（http + 非 localhost）没有 clipboard API，退回老办法。
      const area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      let ok = false;
      try {
        ok = document.execCommand("copy");
      } catch {
        ok = false;
      }
      area.remove();
      return ok;
    }
  }

  function draw(slot, state) {
    const wrap = document.createElement("div");
    wrap.className = "share-wrap";

    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "share-btn";
    copy.innerHTML = "转发";
    const count = document.createElement("span");
    count.className = "share-count";
    count.textContent = state.count ? String(state.count) : "";
    copy.appendChild(count);

    const native = document.createElement("button");
    native.type = "button";
    native.className = "share-btn quiet";
    native.textContent = "系统分享";
    if (!navigator.share) native.hidden = true;

    const tip = document.createElement("span");
    tip.className = "share-tip";
    tip.setAttribute("role", "status");

    wrap.append(copy, native, tip);
    slot.textContent = "";
    slot.appendChild(wrap);

    const url = window.location.origin + state.path;
    const say = (text, tone) => {
      tip.textContent = text;
      tip.dataset.tone = tone || "";
      if (text) {
        clearTimeout(say.timer);
        say.timer = setTimeout(() => {
          tip.textContent = "";
        }, 2600);
      }
    };

    async function record(channel) {
      try {
        const response = await fetch(
          `/api/${state.type === "ORDER" ? "orders" : "forum/threads"}/${encodeURIComponent(state.id)}/share`,
          {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json" },
            body: JSON.stringify({ channel }),
          }
        );
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || !payload.ok) return;
        state.count = payload.count;
        count.textContent = payload.count ? String(payload.count) : "";
      } catch {
        // 计数失败不影响用户把链接发出去，不打扰。
      }
    }

    copy.addEventListener("click", async () => {
      const ok = await copyText(url);
      if (!ok) {
        say("复制失败，请手动复制地址栏", "error");
        return;
      }
      await record("COPY");
      say("链接已复制，可以发给朋友了", "ok");
    });

    native.addEventListener("click", async () => {
      try {
        await navigator.share({ title: document.title, url });
      } catch {
        return; // 用户取消分享不算失败
      }
      await record("NATIVE");
    });
  }

  function style() {
    if (document.getElementById("share-style")) return;
    const css = document.createElement("style");
    css.id = "share-style";
    css.textContent = `
      .share-slot { display:inline-flex; align-items:center; }
      .share-wrap { display:inline-flex; align-items:center; gap:8px; flex-wrap:wrap; }
      .share-btn { display:inline-flex; align-items:center; gap:5px; padding:7px 12px; border:1px solid var(--line,#22304d); border-radius:10px; background:var(--soft,#0b1324); color:var(--text,#e8eefb); font:inherit; font-size:13px; cursor:pointer; }
      .share-btn:hover { border-color:var(--accent,#38bdf8); color:var(--accent,#38bdf8); }
      .share-btn.quiet { color:var(--muted,#93a4c3); }
      .share-count { min-width:14px; padding:0 5px; border-radius:999px; background:rgba(56,189,248,.16); color:var(--accent,#38bdf8); font-size:11px; font-weight:700; text-align:center; }
      .share-count:empty { display:none; }
      .share-tip { font-size:12px; color:var(--muted,#93a4c3); }
      .share-tip[data-tone="ok"] { color:var(--good,#34d399); }
      .share-tip[data-tone="error"] { color:var(--bad,#fb7185); }
    `;
    document.head.appendChild(css);
  }

  async function boot() {
    const slot = document.querySelector('[data-share-type]');
    if (!slot) return;
    const type = String(slot.getAttribute("data-share-type") || "").toUpperCase();
    const id = currentId(type);
    if (!id) return;
    style();

    const state = { type, id, count: 0, path: window.location.pathname };
    draw(slot, state);

    try {
      const response = await fetch(`/api/share/counts?type=${type}&ids=${encodeURIComponent(id)}`, {
        headers: { accept: "application/json" },
      });
      const payload = await response.json().catch(() => ({}));
      if (response.ok && payload.ok) {
        state.count = payload.counts[id] || 0;
        const badge = slot.querySelector(".share-count");
        if (badge) badge.textContent = state.count ? String(state.count) : "";
      }
    } catch {
      // 计数拿不到就不显示数字，按钮照常可用
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
