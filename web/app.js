(function () {
  var CFG = window.WPM_CONFIG || { feePct: 2, feeBps: 200, escrowMode: "demo", marketWindowHours: 24, demoStartBalance: 1000 };
  var $ = function (id) { return document.getElementById(id); };
  var all = function (sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); };
  var st = { view: "list", sort: "hot", q: "", m: null, detail: null, pick: null, amount: 250, range: "6H", me: null, markets: [], showAll: false, busy: false };

  /* ---------- helpers ---------- */
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function trunc(w) { return w ? w.slice(0, 4) + "\u2026" + w.slice(-4) : ""; }
  function fmt(n) { return Math.floor(n).toLocaleString("en-US"); }
  function short(n) { if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, "") + "M"; if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1).replace(/\.0$/, "") + "K"; return fmt(n); }
  function usd(n) { return n == null ? "" : "$" + short(n); }
  function pct(p) { return Math.round(p * 100); }
  function ago(t) {
    var s = Math.max(1, Math.round((Date.now() - t) / 1000));
    if (s < 60) return s + (s === 1 ? " second ago" : " seconds ago");
    var m = Math.round(s / 60); if (m < 60) return m + (m === 1 ? " minute ago" : " minutes ago");
    var h = Math.round(m / 60); if (h < 48) return h + (h === 1 ? " hour ago" : " hours ago");
    return Math.round(h / 24) + " days ago";
  }
  function agoShort(t) { var s = Math.max(1, Math.round((Date.now() - t) / 1000)); if (s < 60) return s + "s ago"; var m = Math.round(s / 60); if (m < 60) return m + "m ago"; var h = Math.round(m / 60); return h < 48 ? h + "h ago" : Math.round(h / 24) + "d ago"; }
  function left(t) { var m = Math.max(0, Math.round((t - Date.now()) / 60000)); if (m < 60) return m + " min left"; var h = Math.floor(m / 60); return h + "h " + (m % 60) + "m left"; }
  function sym(s) { return "$" + esc(s); }
  function av(k, cls) { return '<img class="av ' + (cls || "") + '" src="/' + esc(k.pfp) + '" alt="' + esc(k.name) + '" loading="lazy">'; }
  function toast(msg) {
    var t = document.createElement("div"); t.className = "toast"; t.setAttribute("role", "status"); t.textContent = msg;
    document.body.appendChild(t); setTimeout(function () { t.remove(); }, 2600);
  }
  async function api(path, opts) {
    opts = opts || {};
    var r = await fetch(path, { method: opts.method || "GET", headers: opts.body ? { "content-type": "application/json" } : {}, body: opts.body ? JSON.stringify(opts.body) : undefined, credentials: "same-origin" });
    var j = await r.json().catch(function () { return {}; });
    if (!r.ok) { var e = new Error(j.error || "Something went wrong."); e.status = r.status; throw e; }
    return j;
  }

  all("[data-fee]").forEach(function (el) { el.textContent = String(CFG.feePct); });
  all("[data-window]").forEach(function (el) { el.textContent = String(CFG.marketWindowHours); });
  all("[data-demo-start]").forEach(function (el) { el.textContent = fmt(CFG.demoStartBalance); });
  all("[data-demo]").forEach(function (el) { el.hidden = CFG.escrowMode !== "demo"; });

  /* ---------- account ---------- */
  function paintMe() {
    var on = !!(st.me && st.me.wallet);
    all("[data-bal]").forEach(function (el) { el.hidden = !on; });
    all("[data-bal-amt]").forEach(function (el) { el.textContent = on ? fmt(st.me.balance) : "0"; });
    all("[data-connect]").forEach(function (el) {
      var mob = el.hasAttribute("data-mobile-connect");
      el.hidden = mob && on;
      el.textContent = on ? trunc(st.me.wallet) : (mob ? "Connect" : "Connect wallet");
      el.classList.toggle("on", on);
    });
  }
  async function loadMe() { try { st.me = await api("/api/me"); } catch (e) { st.me = null; } paintMe(); }

  function closeSheet() { var s = document.querySelector(".sheet-bg"); if (s) s.remove(); }
  function openSheet(html) {
    closeSheet();
    var bg = document.createElement("div"); bg.className = "sheet-bg";
    bg.innerHTML = '<div class="sheet" role="dialog" aria-modal="true">' + html + '<button class="x" type="button" data-close>Close</button></div>';
    bg.addEventListener("click", function (e) { if (e.target === bg || e.target.closest("[data-close]")) closeSheet(); });
    document.body.appendChild(bg);
    return bg;
  }
  function walletSheet(after) {
    var opts = window.WPMWallet.WALLETS.map(function (w) {
      var here = !!w.get();
      var mark = '<svg width="28" height="28" viewBox="0 0 28 28" aria-hidden="true"><rect width="28" height="28" rx="8" fill="' + w.color + '"/><text x="14" y="19" text-anchor="middle" font-family="General Sans, sans-serif" font-weight="600" font-size="14" fill="#050B1F">' + w.name.charAt(0) + '</text></svg>';
      return '<button class="wopt" type="button" data-w="' + w.id + '">' + mark + w.name + '<span>' + (here ? "Detected" : "Open app") + '</span></button>';
    }).join("");
    var bg = openSheet('<h2 class="display">Connect wallet</h2><p>Sign one message to prove the wallet is yours. It is not a transaction and costs nothing.</p><div class="wopts">' + opts + '</div><p class="err" id="w-err" hidden></p>');
    bg.querySelector(".wopts").addEventListener("click", async function (e) {
      var b = e.target.closest("[data-w]"); if (!b) return;
      var w = window.WPMWallet.WALLETS.filter(function (x) { return x.id === b.getAttribute("data-w"); })[0];
      var err = $("w-err");
      if (!w.get()) {
        if (/Android|iPhone|iPad/i.test(navigator.userAgent)) { location.href = w.deeplink(location.href); return; }
        window.open(w.install, "_blank", "noopener"); return;
      }
      try {
        b.querySelector("span").textContent = "Check your wallet";
        var c = await window.WPMWallet.connect(w.id);
        var n = await api("/api/auth/nonce", { method: "POST", body: { wallet: c.address } });
        var sig = await window.WPMWallet.signText(c.provider, n.message);
        await api("/api/auth/verify", { method: "POST", body: { wallet: c.address, signature: sig } });
        closeSheet(); await loadMe(); toast("Connected " + trunc(c.address));
        if (after) after();
      } catch (ex) {
        b.querySelector("span").textContent = "Detected";
        err.hidden = false; err.textContent = ex && ex.message ? ex.message : "Could not connect.";
      }
    });
  }
  function accountSheet() {
    if (!st.me || !st.me.wallet) return walletSheet();
    var bg = openSheet('<h2 class="display">Your wallet</h2><div class="acct"><div><span>Address</span><b>' + trunc(st.me.wallet) + '</b></div><div><span>Balance</span><b>' + fmt(st.me.balance) + ' $WPM</b></div>' + (st.me.mode === "demo" ? '<div><span>Mode</span><b>Demo $WPM</b></div>' : "") + '</div><div class="wopts"><a class="wopt" href="#/bets">My bets</a><button class="wopt" type="button" data-out>Disconnect</button></div>');
    bg.querySelector("a.wopt").addEventListener("click", closeSheet);
    bg.querySelector("[data-out]").addEventListener("click", async function () { await api("/api/auth/logout", { method: "POST" }); st.me = null; paintMe(); closeSheet(); route(); });
  }
  all("[data-connect]").forEach(function (b) { b.addEventListener("click", function () { st.me && st.me.wallet ? accountSheet() : walletSheet(); }); });
  all("[data-profile]").forEach(function (b) { b.addEventListener("click", accountSheet); });

  /* ---------- home ---------- */
  function cardHtml(m) {
    var rows = m.top.map(function (o) {
      return '<div class="orow" data-pick="' + o.kol.id + '">' + av(o.kol) + '<div class="mid"><span class="nm">' + esc(o.kol.name) + '</span><span class="bar" aria-hidden="true"><i data-w="' + pct(o.pct) + '"></i></span></div><span class="pc">' + pct(o.pct) + '%</span></div>';
    }).join("");
    var foot = m.status === "settled" && m.winner
      ? '<span>' + esc(m.winner.name) + ' bought first</span><span>Settled</span>'
      : '<span>' + (m.volume > 0 ? short(m.volume) + " $WPM volume" : "No bets yet") + '</span><span>Graduated ' + ago(m.graduatedAt) + '</span>';
    return '<button class="card hl" data-m="' + m.id + '"><div class="card-head"><img class="ck" src="' + m.image + '" alt="' + sym(m.symbol) + '" loading="lazy"><div class="card-q">Which wallet buys ' + sym(m.symbol) + ' first?</div></div><div class="rows">' + rows + '</div><div class="card-foot">' + foot + '</div></button>';
  }
  async function loadList() {
    var grid = $("grid");
    if (!st.markets.length) grid.innerHTML = '<div class="card hl sk"></div><div class="card hl sk"></div><div class="card hl sk"></div>';
    try {
      st.markets = await api("/api/markets?sort=" + st.sort + "&q=" + encodeURIComponent(st.q));
      grid.innerHTML = st.markets.length ? st.markets.map(cardHtml).join("") :
        (st.q ? '<div class="empty"><b>No coin matches that.</b>Try a ticker or a KOL name.</div>' : '<div class="empty"><b>No open markets right now.</b>A market opens as soon as the next coin graduates. This page updates on its own.</div>');
      fillBars();
    } catch (e) { grid.innerHTML = '<div class="empty"><b>Markets did not load.</b>' + esc(e.message) + '</div>'; }
    loadHeroSide();
  }
  async function loadHeroSide() {
    var side = $("hero-side");
    try {
      var paid = await api("/api/paid");
      if (paid.length) {
        side.innerHTML = '<div class="paid"><h3>Just paid</h3>' + paid.map(function (p) {
          return '<a class="pr" href="#/market/' + p.marketId + '">' + av(p.kol) + '<div class="tx"><b>' + esc(p.kol.name) + '</b> bought ' + sym(p.symbol) + ' first</div><div class="got">' + (p.paid > 0 ? short(p.paid) + " paid" : "settled") + '</div></a>';
        }).join("") + '</div>';
        return;
      }
      var kols = await api("/api/kols");
      side.innerHTML = '<div class="watch"><h3>Watching ' + kols.length + ' wallets</h3><p>Every market settles on the first buy from one of these.</p><div class="faces">' + kols.slice(0, 10).map(function (k) { return av(k); }).join("") + '</div></div>';
    } catch (e) { side.innerHTML = ""; }
  }
  $("grid").addEventListener("click", function (e) {
    var c = e.target.closest(".card"); if (!c || c.classList.contains("sk")) return;
    var b = e.target.closest("[data-pick]");
    st.pick = b ? b.getAttribute("data-pick") : null;
    location.hash = "#/market/" + c.getAttribute("data-m");
  });
  $("sorts").addEventListener("click", function (e) {
    var b = e.target.closest("button"); if (!b) return;
    all("#sorts button").forEach(function (x) { x.classList.toggle("on", x === b); });
    st.sort = b.getAttribute("data-sort"); loadList();
  });
  var qt; $("q").addEventListener("input", function () {
    clearTimeout(qt); var v = this.value.trim(); qt = setTimeout(function () { st.q = v; if (st.view !== "list") location.hash = "#/"; else loadList(); }, 200);
  });

  /* ---------- chart ---------- */
  var COL = ["#4C6FFF", "#F4F6FC", "#7C8DB8"];
  var RANGE = { "1H": 3600e3, "6H": 6 * 3600e3, "1D": 24 * 3600e3, "All": Infinity };
  function drawChart() {
    var d = st.detail; if (!d) return;
    var host = $("plot"), W = Math.round(host.clientWidth || 340), H = Math.round(W * (W > 500 ? 0.32 : 0.40));
    var now = Date.now(), from = Math.max(d.openedAt, now - RANGE[st.range]);
    if (d.status !== "open" && d.proof && d.proof.time) now = Math.max(d.proof.time, from + 1);
    var tops = d.top.slice(0, 3);
    var series = tops.map(function (_, i) {
      var pts = [], before = 0;
      d.history.forEach(function (h) { if (h.t < from) before = h.pct[i]; else pts.push([h.t, h.pct[i] * 100]); });
      pts.unshift([from, before * 100]);
      var last = pts[pts.length - 1][1]; pts.push([now, last]);
      return pts;
    });
    var mx = 0; series.forEach(function (s) { s.forEach(function (p) { if (p[1] > mx) mx = p[1]; }); });
    var ymax = Math.min(100, Math.max(20, Math.ceil((mx + 4) / 20) * 20));
    var padR = 32, padT = 8, padB = 4, w = W - padR, h = H - padT - padB, out = "";
    for (var g = 0; g <= 4; g++) {
      var y = Math.round(padT + h - (h * g / 4)) + 0.5;
      out += '<line x1="0" x2="' + w + '" y1="' + y + '" y2="' + y + '" stroke="rgba(255,255,255,0.06)" stroke-width="1" shape-rendering="crispEdges"/>';
      out += '<text x="' + (W - 2) + '" y="' + (y + 3) + '" text-anchor="end">' + Math.round(ymax * g / 4) + '%</text>';
    }
    var span = Math.max(1, now - from);
    series.forEach(function (s, i) {
      var dd = "", py = null;
      s.forEach(function (p, k) {
        var x = (w * (p[0] - from) / span).toFixed(1), yy = (padT + h - h * p[1] / ymax).toFixed(1);
        if (k === 0) dd += "M" + x + " " + yy; else { dd += "L" + x + " " + py + "L" + x + " " + yy; }
        py = yy;
      });
      out += '<path d="' + dd + '" fill="none" stroke="' + COL[i] + '" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>';
      out += '<circle cx="' + w + '" cy="' + py + '" r="3" fill="' + COL[i] + '"/>';
    });
    host.innerHTML = '<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Odds over time">' + out + '</svg>';
  }
  $("range").addEventListener("click", function (e) {
    var b = e.target.closest("button"); if (!b) return;
    st.range = b.textContent; all("#range button").forEach(function (x) { x.classList.toggle("on", x === b); }); drawChart();
  });

  /* ---------- market ---------- */
  function outcome(id) { var d = st.detail; for (var i = 0; i < d.outcomes.length; i++) if (d.outcomes[i].kol.id === id) return d.outcomes[i]; return d.outcomes[0]; }
  function quoteLocal() {
    var d = st.detail, o = outcome(st.pick), stake = st.amount;
    var total = d.volume + stake, win = o.pool + stake, losing = total - win;
    var winnings = win > 0 ? stake * losing / win : 0, fee = winnings * CFG.feeBps / 10000;
    return { share: total > 0 ? win / total : 0, net: Math.floor(winnings - fee) };
  }
  function renderMarket() {
    var d = st.detail; if (!d) return;
    if (!st.pick || !d.outcomes.some(function (o) { return o.kol.id === st.pick; })) st.pick = d.outcomes[0].kol.id;
    document.title = "$" + d.symbol + " | Wallet Prediction Market";
    $("m-tkr").textContent = "$" + d.symbol;
    var ck = $("m-ck"); ck.src = d.image; ck.alt = "$" + d.symbol;
    $("m-gt").textContent = "Graduated " + ago(d.graduatedAt); $("m-gs").textContent = "";
    $("m-q2").innerHTML = $("m-q").innerHTML = "Which wallet buys " + sym(d.symbol) + " first?";
    $("m-meta").innerHTML = '<span><b>' + (d.volume > 0 ? short(d.volume) : "0") + ' $WPM</b> volume</span><span class="gr">Graduated ' + ago(d.graduatedAt) + '</span>' + (d.mcapUsd ? '<span>' + usd(d.mcapUsd) + ' mcap</span>' : "") + '<span>' + (d.status === "open" ? "Settles on the first buy" : d.status === "settled" ? "Settled" : "Refunded") + '</span>';
    var s = "";
    if (d.status === "settled" && d.winner) s = '<div class="status-line">' + av(d.winner) + '<span><b>' + esc(d.winner.name) + '</b> bought first, ' + d.proof.secondsAfterOpen + 's after open</span><a href="' + d.proof.solscan + '" target="_blank" rel="noopener">Proof</a></div>';
    else if (d.status === "void") s = '<div class="status-line"><span>' + esc(d.voidReason || "This market was refunded.") + '</span></div>';
    else s = '<div class="status-line"><span>Open, <b>' + left(d.closesAt) + '</b>. ' + d.bettors + (d.bettors === 1 ? " bettor" : " bettors") + ' so far.</span></div>';
    $("m-status").innerHTML = s;
    $("legend").innerHTML = d.top.slice(0, 3).map(function (o, i) { return '<span class="lg"><i style="background:' + COL[i] + '"></i>' + esc(o.kol.name) + ' <b>' + pct(o.pct) + '%</b></span>'; }).join("");
    var list = st.showAll ? d.outcomes : d.outcomes.slice(0, 8);
    if (!st.showAll && list.every(function (o) { return o.kol.id !== st.pick; })) list = list.concat([outcome(st.pick)]);
    $("outs").innerHTML = list.map(function (o) {
      var k = o.kol, cls = (k.id === st.pick ? " on" : "") + (d.winner && d.winner.id === k.id ? " won" : "");
      return '<div class="out' + cls + '" data-pick="' + k.id + '" role="button" tabindex="0" aria-pressed="' + (k.id === st.pick) + '">' + av(k) + '<div class="who"><div class="n">' + esc(k.name) + '</div><div class="l">' + esc(k.lane) + '<span class="wm">' + trunc(k.wallet) + '</span></div><span class="bar" aria-hidden="true"><i data-w="' + pct(o.pct) + '"></i></span></div><div class="w">' + trunc(k.wallet) + '</div><div class="pc">' + pct(o.pct) + '<i>%</i></div>' + (d.status === "open" ? '<span class="buy' + (k.id === st.pick ? " on" : "") + '">Buy</span>' : '') + '</div>';
    }).join("") + (d.outcomes.length > 8 ? '<button class="more" type="button" id="more">' + (st.showAll ? "Show top 8" : "Show all " + d.outcomes.length + " wallets") + '</button>' : "");
    $("rules").innerHTML =
      '<p><b>Only graduated coins.</b> ' + sym(d.symbol) + ' graduated ' + ago(d.graduatedAt) + (d.launchpad ? ' on ' + esc(d.launchpad) : "") + '. Mint <a href="https://solscan.io/token/' + d.mint + '" target="_blank" rel="noopener">' + trunc(d.mint) + '</a>.</p>' +
      '<p><b>First buy from these wallets settles the market.</b> The first listed wallet to buy ' + sym(d.symbol) + ' after the market opened wins. Earlier slot first, then earlier in the block.</p>' +
      '<p>Each wallet is that KOL\u2019s main wallet for their lane, shown next to their name. Buys from any other wallet do not count.</p>' +
      '<p>If you call the first buy right, you get paid. Bets on the other wallets lose their stake. WPM keeps a ' + CFG.feePct + '% fee on winnings. If no listed wallet buys within ' + CFG.marketWindowHours + ' hours, every stake is refunded.</p>';
    $("acts").innerHTML = d.activity.length ? d.activity.map(function (a) {
      var hue = ["#2B4BD8", "#1F8F78", "#B8572B", "#7A4FD1", "#B08A1F"][a.wallet.charCodeAt(0) % 5];
      return '<div class="act"><div class="ck" style="background:' + hue + '">' + esc(a.wallet.charAt(0)) + '</div><div class="tx"><b>' + trunc(a.wallet) + '</b> bet ' + fmt(a.amount) + ' $WPM on ' + esc(a.kol.name) + '</div><div class="ago">' + agoShort(a.at) + '</div></div>';
    }).join("") : '<div class="act"><div class="tx">No bets yet. Be the first.</div></div>';
    renderBet(); drawChart(); fillBars();
    var more = $("more"); if (more) more.addEventListener("click", function () { st.showAll = !st.showAll; renderMarket(); });
  }
  function renderBet() {
    var d = st.detail, o = outcome(st.pick), k = o.kol, q = quoteLocal(), open = d.status === "open";
    $("bet").classList.toggle("closed", !open);
    $("bet-sel").innerHTML = av(k) + '<div class="t"><div class="n">' + esc(k.name) + '</div><div class="l">' + esc(k.lane) + ' ' + trunc(k.wallet) + '</div></div><div class="od">' + pct(o.pct) + '<i>%</i></div>';
    $("i-odds").textContent = pct(o.pct) + "%";
    $("i-win").textContent = fmt(q.net) + " $WPM";
    var cta = $("cta");
    if (!open) {
      cta.disabled = d.myBets.length === 0;
      $("c1").textContent = d.myBets.length ? "See your result" : (d.status === "settled" ? "This market is settled" : "This market was refunded");
      $("c2").textContent = d.status === "settled" ? d.winner.name + " bought first" : "Every stake went back";
    } else {
      cta.disabled = st.busy;
      $("c1").textContent = st.busy ? "Placing bet" : (st.me && st.me.wallet ? "Bet " + fmt(st.amount) + " $WPM on " + k.name : "Connect wallet to bet");
      $("c2").textContent = "To win " + fmt(q.net) + " $WPM";
    }
    if (document.activeElement !== $("amt")) $("amt").value = st.amount;
    all("#quick button").forEach(function (b) { b.classList.toggle("on", +b.getAttribute("data-a") === st.amount); });
  }
  $("outs").addEventListener("click", function (e) {
    var o = e.target.closest(".out"); if (!o) return; st.pick = o.getAttribute("data-pick"); renderMarket();
  });
  $("outs").addEventListener("keydown", function (e) { if ((e.key === "Enter" || e.key === " ") && e.target.classList.contains("out")) { e.preventDefault(); e.target.click(); } });
  $("quick").addEventListener("click", function (e) { var b = e.target.closest("button"); if (!b) return; st.amount = +b.getAttribute("data-a"); renderBet(); });
  $("amt").addEventListener("input", function () { st.amount = Math.max(0, parseInt(this.value.replace(/\D/g, ""), 10) || 0); renderBet(); });
  $("cta").addEventListener("click", async function () {
    var d = st.detail; if (!d || st.busy) return;
    if (d.status !== "open") { if (d.myBets.length) location.hash = "#/market/" + d.id + "/result"; return; }
    if (!st.me || !st.me.wallet) { walletSheet(function () { renderBet(); }); return; }
    if (st.amount < CFG.minBet) { toast("Minimum bet is " + CFG.minBet + " $WPM."); return; }
    st.busy = true; renderBet();
    try {
      var r = await api("/api/markets/" + d.id + "/bets", { method: "POST", body: { kol: st.pick, amount: st.amount } });
      st.me.balance = r.balance; paintMe();
      toast("Bet " + fmt(st.amount) + " $WPM on " + outcome(st.pick).kol.name);
      st.busy = false; await loadMarket(d.id, true);
    } catch (e) {
      st.busy = false; renderBet();
      if (e.status === 401) walletSheet(); else toast(e.message);
    }
  });

  async function loadMarket(id, keep) {
    try {
      st.detail = await api("/api/markets/" + id);
      if (!keep) st.showAll = false;
      renderMarket();
      if (st.view === "won") renderWon();
    } catch (e) {
      $("m-q").textContent = $("m-q2").textContent = e.status === 404 ? "This market does not exist." : "Market did not load.";
    }
  }

  /* ---------- result ---------- */
  function renderWon() {
    var d = st.detail; if (!d) return;
    var mine = d.myBets, staked = 0, paid = 0;
    mine.forEach(function (b) { staked += b.amount; paid += b.payout; });
    var won = mine.some(function (b) { return b.status === "won"; });
    var html = "";
    if (d.status === "settled") {
      var k = d.winner, net = paid - staked;
      html += '<div class="won-check' + (won ? "" : " lost") + '"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">' + (won ? '<path d="M5 12.5l4.5 4.5L19 7.5"/>' : '<path d="M6 6l12 12M18 6L6 18"/>') + '</svg></div>';
      html += '<h1 class="display">' + esc(k.name) + ' bought first.' + (won ? ' You won ' + fmt(Math.max(0, net)) + ' $WPM' : "") + '</h1>';
      html += '<p class="sub">' + esc(k.name) + ' bought ' + sym(d.symbol) + ' ' + d.proof.secondsAfterOpen + ' seconds after the market opened. ' + (won ? "You called it, so you got paid." : mine.length ? "Your pick did not buy first." : "You had no bet on this one.") + '</p>';
      html += '<div class="won-amt"><div class="k">' + (won ? "Paid to your wallet" : mine.length ? "Stake lost" : "Total pool") + '</div><div class="v' + (won ? "" : " lost") + '">' + fmt(won ? paid : mine.length ? staked : d.volume) + '<small>$WPM</small></div></div>';
      var pick = mine.length ? mine[mine.length - 1].kol : null;
      html += '<div class="won-list">' + (mine.length ? '<div><span class="k">Your bet</span><b>' + fmt(staked) + ' $WPM</b></div><div><span class="k">Your pick</span><span class="won-who">' + av(pick) + '<b>' + esc(pick.name) + '</b></span></div>' : "") +
        '<div><span class="k">First buy</span><span class="won-who">' + av(k) + '<b>' + esc(k.name) + '</b></span></div>' +
        '<div><span class="k">Proof</span><a href="' + d.proof.solscan + '" target="_blank" rel="noopener"><b>' + trunc(d.proof.signature) + ' on Solscan</b></a></div></div>';
    } else if (d.status === "void") {
      html += '<div class="won-check lost"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><path d="M5 12h14"/></svg></div><h1 class="display">Refunded.</h1><p class="sub">' + esc(d.voidReason || "") + '</p><div class="won-amt"><div class="k">Back in your wallet</div><div class="v lost">' + fmt(paid) + '<small>$WPM</small></div></div>';
    } else {
      html += '<h1 class="display">Not settled yet.</h1><p class="sub">This market settles the moment a listed wallet buys ' + sym(d.symbol) + '.</p>';
    }
    html += '<div class="won-back"><a class="btn" href="#/">Back to graduated coins</a></div>';
    $("won").innerHTML = html;
  }

  /* ---------- my bets ---------- */
  async function loadBets() {
    var sub = $("bets-sub"), box = $("blist");
    if (!st.me || !st.me.wallet) { sub.innerHTML = 'Connect your wallet to see your bets.'; box.hidden = true; return; }
    try {
      var rows = await api("/api/me/bets");
      sub.textContent = rows.length ? fmt(st.me.balance) + " $WPM available." : "No bets yet. Pick a wallet on any open market.";
      box.hidden = !rows.length;
      box.innerHTML = rows.map(function (b) {
        var label = b.status === "won" ? "+" + fmt(b.payout - b.amount) : b.status === "lost" ? "Lost" : b.status === "refunded" ? "Refunded" : "Open";
        var small = b.status === "open" ? "waiting on the first buy" : b.status === "won" ? "$WPM won" : b.status === "lost" && b.winner ? esc(b.winner.name) + " bought" : "";
        var href = "#/market/" + b.marketId + (b.status === "open" ? "" : "/result");
        return '<a class="bl" href="' + href + '"><img class="ck" src="' + b.image + '" alt="" loading="lazy"><div class="tx"><b>' + fmt(b.amount) + ' $WPM</b> on <b>' + esc(b.kol.name) + '</b> to buy ' + sym(b.symbol) + ' first<br>' + agoShort(b.placedAt) + '</div><div class="st ' + b.status + '">' + label + '<small>' + small + '</small></div></a>';
      }).join("");
    } catch (e) { sub.textContent = e.message; }
  }

  /* ---------- shared ---------- */
  function fillBars() {
    var bars = all(".bar i[data-w]");
    var reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    bars.forEach(function (el) { if (!el.style.width) el.style.width = reduce ? el.getAttribute("data-w") + "%" : "0%"; });
    requestAnimationFrame(function () { requestAnimationFrame(function () { bars.forEach(function (el) { el.style.width = el.getAttribute("data-w") + "%"; }); }); });
  }
  function route() {
    var h = location.hash || "#/", mm = h.match(/^#\/market\/([1-9A-HJ-NP-Za-km-z]{32,44})(\/result)?/);
    var prev = st.view;
    if (mm) { st.view = mm[2] ? "won" : "market"; if (st.m !== mm[1]) { st.detail = null; st.m = mm[1]; } }
    else if (h === "#/bets") st.view = "bets";
    else st.view = "list";
    document.body.dataset.view = st.view;
    all(".tabs .tab").forEach(function (t) { t.classList.toggle("on", t.getAttribute("data-tab") === st.view); });
    if (st.view === "list") { document.title = "Wallet Prediction Market"; loadList(); }
    else if (st.view === "bets") loadBets();
    else loadMarket(st.m);
    if (prev !== st.view || st.view !== "list") window.scrollTo(0, 0);
  }
  all("[data-back]").forEach(function (b) { b.addEventListener("click", function (e) { e.preventDefault(); location.hash = "#/"; }); });
  window.addEventListener("hashchange", route);
  var rt; window.addEventListener("resize", function () { clearTimeout(rt); rt = setTimeout(function () { if (st.view !== "list") drawChart(); }, 100); });
  document.addEventListener("keydown", function (e) { if (e.key === "Escape") closeSheet(); });

  /* live refresh: markets and the open market every 15 seconds */
  setInterval(function () {
    if (document.hidden || document.querySelector(".sheet-bg")) return;
    if (st.view === "list") loadList();
    else if ((st.view === "market" || st.view === "won") && st.m && document.activeElement !== $("amt") && !st.busy) loadMarket(st.m, true);
  }, 15000);

  loadMe().then(route);
})();
