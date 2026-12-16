// assets/nav.js —— 全站左侧导航栏（无框架）。
//
// 用法：页面只放
//   <link rel="stylesheet" href="/assets/nav.css" />
//   <script src="/assets/nav.js" defer></script>   ← 必须排在 notify.js 之前
// 导航 DOM、当前页高亮、登录态、退出、私信未读角标都由本文件负责；
// 页面不再需要自己的 .nav / .top 顶栏，也不用再管 #who / #auth-* / #nav-logout。
//
// 设计要点：
//   1. 全站一份菜单，功能入口只有一处，页面不再各自维护链接；
//   2. 桌面是固定侧栏（可折叠成图标条），≤900px 变成抽屉 + 顶栏；
//   3. 登录态只在这里请求一次 /api/auth/me，页面脚本可继续各自取业务数据。

(function () {
  "use strict";

  if (document.querySelector(".appnav")) return;

  var ICONS = {
    store:
      '<path d="M4 10v9.5h16V10"/><path d="M3 10 5.6 4h12.8L21 10"/><path d="M9.5 19.5V14h5v5.5"/>',
    plus: '<rect x="3.5" y="3.5" width="17" height="17" rx="4.5"/><path d="M12 8.4v7.2M8.4 12h7.2"/>',
    clipboard:
      '<rect x="5" y="4.5" width="14" height="16" rx="3"/><path d="M9 4.5V3.4h6v1.1"/><path d="M9 10h6M9 13.5h4"/>',
    chat: '<path d="M20.5 11.8a7.7 7.7 0 0 1-11.2 6.9L4.5 20l1.4-4.4a7.7 7.7 0 1 1 14.6-3.8Z"/>',
    pen: '<path d="M4 20l1-4.3L16.6 4a2.3 2.3 0 0 1 3.3 3.3L8.3 19 4 20Z"/><path d="M14.8 5.8 18.2 9.2"/>',
    spark: '<path d="M13 2.5 4.5 13.5H10l-1 8 8.5-11H12l1-8Z"/>',
    mail: '<rect x="3" y="5" width="18" height="14" rx="3.2"/><path d="m3.8 7.4 8.2 6 8.2-6"/>',
    user: '<circle cx="12" cy="8" r="3.6"/><path d="M4.8 20a7.2 7.2 0 0 1 14.4 0"/>',
    shield:
      '<path d="M12 3.2 19 6v5.8c0 3.9-2.8 6.6-7 8.9-4.2-2.3-7-5-7-8.9V6l7-2.8Z"/><path d="m9.2 12 2 2 3.6-3.6"/>',
    bookmark: '<path d="M6.4 4h11.2a.9.9 0 0 1 .9.9V21L12 17l-6.5 4V4.9a.9.9 0 0 1 .9-.9Z"/>',
    chevron: '<path d="m14.5 6-6 6 6 6"/>',
    menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  };

  var GROUPS = [
    {
      label: "广场",
      items: [
        { key: "hall", label: "发单广场", href: "/hall", icon: "store" },
        { key: "new", label: "发布订单", href: "/orders/new", icon: "plus" },
        { key: "mine", label: "我的发单", href: "/my-orders", icon: "clipboard" },
      ],
    },
    {
      label: "社区",
      items: [
        { key: "forum", label: "论坛", href: "/forum", icon: "chat" },
        { key: "post", label: "发帖", href: "/forum/new", icon: "pen", id: "nav-new" },
        { key: "feed", label: "动态", href: "/feed", icon: "spark" },
        { key: "messages", label: "私信", href: "/messages", icon: "mail", badge: true },
      ],
    },
    {
      label: "我的",
      items: [
        { key: "profile", label: "我的主页", href: "/profile", icon: "user" },
        { key: "favorites", label: "我的收藏", href: "/favorites", icon: "bookmark" },
        { key: "admin", label: "管理台", href: "/admin.html", icon: "shield", adminOnly: true },
      ],
    },
  ];

  var COLLAPSE_KEY = "appnav.collapsed";
  var pathname = location.pathname;
  var me = null;
  var unreadTimer = null;

  function icon(name) {
    return (
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      ICONS[name] +
      "</svg>"
    );
  }

  // 当前页 → 菜单 key。订单详情、他人主页等「不属于任何入口」的页面不高亮，避免误导。
  // 注意：站点根路径 "/" 服务的是论坛首页（T-005 起），发单广场在 /hall。
  function activeKey(user) {
    if (pathname === "/" || pathname === "/forum.html") return "forum";
    if (pathname === "/index.html" || pathname === "/hall" || pathname === "/hall.html") return "hall";
    if (pathname === "/orders/new" || pathname === "/orders/new.html") return "new";
    if (pathname === "/my-orders" || pathname === "/my-orders.html") return "mine";
    if (pathname.indexOf("/forum/new") === 0) return "post";
    if (pathname.indexOf("/forum") === 0) return "forum";
    if (pathname.indexOf("/feed") === 0) return "feed";
    if (pathname.indexOf("/messages") === 0) return "messages";
    if (pathname.indexOf("/favorites") === 0) return "favorites";
    if (pathname.indexOf("/admin") === 0) return "admin";
    if (pathname.indexOf("/u/") === 0) {
      var id = "";
      try {
        id = decodeURIComponent(pathname.slice(3));
      } catch (error) {
        id = "";
      }
      return user && user.id === id ? "profile" : "";
    }
    if (pathname === "/profile" || pathname === "/profile.html") return "profile";
    return "";
  }

  function menuHtml() {
    return GROUPS.map(function (group) {
      var links = group.items
        .map(function (item) {
          var attrs =
            ' class="appnav-link" href="' +
            item.href +
            '" data-key="' +
            item.key +
            '" data-label="' +
            item.label +
            '"';
          if (item.id) attrs += ' id="' + item.id + '"';
          if (item.adminOnly) attrs += " hidden";
          var badge = item.badge
            ? '<span class="appnav-count is-hidden" id="appnav-unread"></span>'
            : "";
          return '<a' + attrs + ">" + icon(item.icon) + '<span class="appnav-label">' + item.label + "</span>" + badge + "</a>";
        })
        .join("");
      return '<p class="appnav-cap">' + group.label + "</p>" + links;
    }).join("");
  }

  // ---------- 骨架 ----------

  var backdrop = document.createElement("div");
  backdrop.className = "appnav-backdrop";

  var aside = document.createElement("aside");
  aside.className = "appnav";
  aside.setAttribute("aria-label", "主导航");
  aside.innerHTML =
    '<div class="appnav-brand">' +
    '<a class="appnav-logo" href="/hall" aria-label="发单平台首页">发</a>' +
    '<span class="appnav-brandtext">' +
    '<a class="appnav-brandname" href="/hall">发单平台</a>' +
    '<span class="appnav-brandsub">发单 · 接单 · 就近</span>' +
    "</span>" +
    '<button class="appnav-toggle" type="button" aria-label="收起导航" aria-expanded="true">' +
    icon("chevron") +
    "</button>" +
    '<button class="appnav-close" type="button" aria-label="关闭导航">×</button>' +
    "</div>" +
    '<div class="appnav-scroll">' +
    menuHtml() +
    "</div>" +
    '<div class="appnav-foot">' +
    '<div class="appnav-notify" id="appnav-notify"><span data-notify-bell></span></div>' +
    '<a class="appnav-user" id="appnav-user" hidden>' +
    '<span class="appnav-avatar" id="appnav-avatar">·</span>' +
    '<span class="appnav-usertext">' +
    '<strong id="appnav-name">未登录</strong>' +
    '<small id="appnav-role">登录后可发单接单</small>' +
    "</span>" +
    "</a>" +
    '<div class="appnav-authrow" id="appnav-authrow"></div>' +
    '<div class="appnav-legal">' +
    '<a href="/terms">用户协议</a>' +
    '<span aria-hidden="true">·</span>' +
    '<a href="/privacy">隐私政策</a>' +
    "</div>" +
    "</div>";

  var bar = document.createElement("div");
  bar.className = "appnav-bar";
  bar.innerHTML =
    '<button class="appnav-burger" type="button" aria-label="打开导航" aria-expanded="false">' +
    icon("menu") +
    "</button>" +
    '<span class="appnav-bartitle">发单平台</span>' +
    '<span class="appnav-barright" id="appnav-barright"></span>';

  var fragment = document.createDocumentFragment();
  fragment.appendChild(bar);
  fragment.appendChild(backdrop);
  fragment.appendChild(aside);
  document.body.insertBefore(fragment, document.body.firstChild);
  document.body.classList.add("appnav-on");

  var toggleBtn = aside.querySelector(".appnav-toggle");
  var closeBtn = aside.querySelector(".appnav-close");
  var burger = bar.querySelector(".appnav-burger");
  var authRow = aside.querySelector("#appnav-authrow");
  var userEl = aside.querySelector("#appnav-user");
  var avatarEl = aside.querySelector("#appnav-avatar");
  var nameEl = aside.querySelector("#appnav-name");
  var roleEl = aside.querySelector("#appnav-role");
  var notifyEl = aside.querySelector("#appnav-notify");
  var barRight = bar.querySelector("#appnav-barright");

  // ---------- 折叠 ----------

  function setCollapsed(collapsed) {
    document.documentElement.classList.toggle("appnav-collapsed", collapsed);
    toggleBtn.setAttribute("aria-expanded", collapsed ? "false" : "true");
    toggleBtn.setAttribute("aria-label", collapsed ? "展开导航" : "收起导航");
    // 折叠后只剩图标，用原生 tooltip 补上名称；展开时去掉，免得挡视线。
    var links = aside.querySelectorAll(".appnav-link");
    for (var i = 0; i < links.length; i += 1) {
      if (collapsed) links[i].setAttribute("title", links[i].dataset.label || "");
      else links[i].removeAttribute("title");
    }
    try {
      localStorage.setItem(COLLAPSE_KEY, collapsed ? "1" : "0");
    } catch (error) {
      /* 隐私模式禁用 localStorage 时忽略即可 */
    }
  }

  try {
    if (localStorage.getItem(COLLAPSE_KEY) === "1") setCollapsed(true);
  } catch (error) {
    /* 忽略 */
  }

  toggleBtn.addEventListener("click", function () {
    setCollapsed(!document.documentElement.classList.contains("appnav-collapsed"));
  });

  // ---------- 移动端抽屉 ----------

  function drawerOpen() {
    return document.body.classList.contains("appnav-open");
  }

  function setDrawer(open) {
    document.body.classList.toggle("appnav-open", open);
    burger.setAttribute("aria-expanded", open ? "true" : "false");
    document.body.style.overflow = open ? "hidden" : "";
  }

  burger.addEventListener("click", function () {
    setDrawer(!drawerOpen());
  });

  closeBtn.addEventListener("click", function () {
    setDrawer(false);
  });

  backdrop.addEventListener("click", function () {
    setDrawer(false);
  });

  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape" && drawerOpen()) setDrawer(false);
  });

  aside.addEventListener("click", function (event) {
    var link = event.target.closest ? event.target.closest("a") : null;
    if (link && drawerOpen()) setDrawer(false);
  });

  window.addEventListener("resize", function () {
    if (window.innerWidth > 900 && drawerOpen()) setDrawer(false);
  });

  // ---------- 登录态 ----------

  function logout() {
    var button = authRow.querySelector(".appnav-logout");
    if (button) button.disabled = true;
    fetch("/api/auth/logout", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
      .catch(function () {
        /* 网络失败也按登出处理，刷新后由服务端重新判定 */
      })
      .then(function () {
        window.location.href = "/";
      });
  }

  function paintActive(user) {
    var key = activeKey(user);
    var links = aside.querySelectorAll(".appnav-link");
    for (var i = 0; i < links.length; i += 1) {
      var isActive = key && links[i].dataset.key === key;
      links[i].classList.toggle("is-active", Boolean(isActive));
      if (isActive) links[i].setAttribute("aria-current", "page");
      else links[i].removeAttribute("aria-current");
    }
  }

  function renderBar(user) {
    barRight.textContent = "";
    if (!user) {
      var login = document.createElement("a");
      login.className = "appnav-barlogin";
      login.href = "/login";
      login.textContent = "登录";
      barRight.appendChild(login);
      return;
    }
    var avatar = document.createElement("a");
    avatar.className = "appnav-baravatar";
    avatar.href = "/u/" + encodeURIComponent(user.id);
    avatar.textContent = (user.name || "?").trim().charAt(0).toUpperCase();
    avatar.setAttribute("aria-label", user.name || "我的主页");
    barRight.appendChild(avatar);
  }

  function roleText(user) {
    var role = user.role === "ADMIN" ? "管理员" : "用户";
    if (user.realnameStatus === "APPROVED") return "已实名 · " + role;
    if (user.realnameStatus === "PENDING") return "实名审核中 · " + role;
    return "未实名 · " + role;
  }

  function applyAuth(user) {
    me = user;
    // 登录态切换时先清掉旧轮询，避免退出登录后定时器还在跑、或重复挂多个定时器。
    if (unreadTimer) {
      window.clearInterval(unreadTimer);
      unreadTimer = null;
    }
    var adminLink = aside.querySelector('.appnav-link[data-key="admin"]');
    if (adminLink) adminLink.hidden = !(user && user.role === "ADMIN");

    authRow.textContent = "";
    notifyEl.classList.toggle("is-on", Boolean(user));

    if (user) {
      userEl.hidden = false;
      userEl.setAttribute("href", "/u/" + encodeURIComponent(user.id));
      avatarEl.textContent = (user.name || "?").trim().charAt(0).toUpperCase();
      nameEl.textContent = user.name || "未命名";
      roleEl.textContent = roleText(user);

      var out = document.createElement("button");
      out.type = "button";
      out.className = "appnav-logout";
      out.textContent = "退出登录";
      out.addEventListener("click", logout);
      authRow.appendChild(out);
      // 未验证邮箱的轻提醒：只放一个入口，不打断操作；点击跳到个人中心的「邮箱验证」面板。
      if (user.emailVerified !== true) {
        var verify = document.createElement("a");
        verify.className = "appnav-verify";
        verify.href = "/profile#verify";
        verify.textContent = "邮箱未验证 · 去验证 →";
        verify.setAttribute("aria-label", "邮箱尚未验证，前往个人中心验证");
        authRow.insertBefore(verify, out);
      }
      refreshUnread();
      if (!/^\/messages/.test(pathname)) unreadTimer = window.setInterval(refreshUnread, 60000);
    } else {
      userEl.hidden = true;
      userEl.removeAttribute("href");
      var login = document.createElement("a");
      login.className = "appnav-login";
      login.href = "/login";
      login.textContent = "登录";
      var register = document.createElement("a");
      register.className = "appnav-register";
      register.href = "/register";
      register.textContent = "注册";
      authRow.appendChild(login);
      authRow.appendChild(register);
    }

    paintActive(user);
    renderBar(user);
  }

  // 私信未读：已登录才请求；失败就安静隐藏，不打扰页面。
  function refreshUnread() {
    if (!me) return;
    var badge = aside.querySelector("#appnav-unread");
    if (!badge) return;
    fetch("/api/messages/unread", { headers: { accept: "application/json" }, cache: "no-store" })
      .then(function (response) {
        if (!response.ok) throw new Error("unread failed");
        return response.json();
      })
      .then(function (payload) {
        var count = Number(payload.unread || 0);
        if (!count) {
          badge.classList.add("is-hidden");
          badge.textContent = "";
          return;
        }
        badge.textContent = count > 99 ? "99+" : String(count);
        badge.classList.remove("is-hidden");
      })
      .catch(function () {
        badge.classList.add("is-hidden");
      });
  }

  paintActive(null);

  // 从别的标签页回来时顺手刷一次未读，避免角标停在旧数字。
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden && me) refreshUnread();
  });

  // 登录态只问一次：结果同时喂给导航、notify.js 和页面脚本（window.AppNav.ready）。
  var authReady = fetch("/api/auth/me", { headers: { accept: "application/json" }, cache: "no-store" })
    .then(function (response) {
      // 401 表示「带着 Cookie 但会话已失效」（过期/被吊销/被封禁），按未登录处理。
      return response.ok ? response.json() : null;
    })
    .catch(function () {
      return null;
    })
    .then(function (payload) {
      var user = payload && payload.user ? payload.user : null;
      applyAuth(user);
      document.documentElement.dataset.auth = user ? "1" : "0";
      return user;
    });

  // 页面脚本想主动刷新角标时可用（换页后未读变化）。
  window.AppNav = {
    ready: authReady,
    refreshUnread: refreshUnread,
    currentUser: function () {
      return me;
    },
  };
})();
