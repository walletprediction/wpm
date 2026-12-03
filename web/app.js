(function () {
  var CFG = window.WPM_CONFIG || { feePct: 2, feeBps: 200, escrowMode: "closed", marketWindowHours: 24 };
  var $ = function (id) { return document.getElementById(id); };
  var all = function (sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); };
  var st = { result: null, round: null, view: "home", sort: "hot", q: "", m: null, detail: null, pick: null, amount: 250, range: "6H", me: null, markets: [], showAll: false, busy: false };

  /* ---------- helpers ---------- */
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function trunc(w) { return w ? w.slice(0, 4) + "\u2026" + w.slice(-4) : ""; }
  function fmt(n) { return Math.floor(n).toLocaleString("en-US"); }
  function short(n) { if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, "") + "M"; if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1).replace(/\.0$/, "") + "K"; return fmt(n); }
  function usd(n) { return n == null ? "" : "$" + short(n); }
  function px() { var p = CFG.wpmPriceUsd; return (p > 0 && Number.isFinite(p)) ? p : null; }
  function formatUsd(n) {
    if (!Number.isFinite(n) || n < 0) return "";
    if (n === 0) return "$0.00";
    if (n >= 1e6) { var m = n / 1e6; return "$" + (m >= 10 ? m.toFixed(0) : m.toFixed(1).replace(/\.0$/, "")) + "M"; }
    if (n >= 10000) return "$" + Math.round(n).toLocaleString("en-US");
    if (n >= 1) return "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    if (n >= 0.01) return "$" + n.toFixed(2);
    if (n >= 0.0001) return "$" + n.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
    return "<$0.0001";
  }
  function usdOf(n) { var p = px(); return p == null ? "" : formatUsd(n * p); }
  function about(n) { var u = usdOf(n); return u ? "about " + u : ""; }
  function money(n, compact) {
    var a = (compact ? short(n) : fmt(n)) + " $WPM";
    var u = about(n);
    return u ? a + " (" + u + ")" : a;
  }
  function paintPrice() {
    all("#quick button").forEach(function (b) {
      var a = +b.getAttribute("data-a");
      var u = about(a);
      b.innerHTML = u ? a + '<span class="qu">' + u + "</span>" : String(a);
    });
    var el = $("amt-usd");
    if (el) {
      var u = about(st.amount);
      if (u) { el.textContent = u; el.hidden = false; }
      else if (!CFG.wpmMint) { el.textContent = "USD shows at launch"; el.hidden = false; }
      else { el.textContent = ""; el.hidden = true; }
    }
    all("[data-usd-of]").forEach(function (n) {
      var v = Number(CFG[n.getAttribute("data-usd-of")]);
      var u = about(v);
      n.textContent = u ? " (" + u + ")" : "";
    });
  }
  function pct(p) { return Math.round(p * 100); }
  function ago(t) {
    var s = Math.max(1, Math.round((Date.now() - t) / 1000));
    if (s < 60) return s + (s === 1 ? " second ago" : " seconds ago");
    var m = Math.round(s / 60); if (m < 60) return m + (m === 1 ? " minute ago" : " minutes ago");
    var h = Math.round(m / 60); if (h < 48) return h + (h === 1 ? " hour ago" : " hours ago");
    return Math.round(h / 24) + " days ago";
  }
  function dur(s) { s = Math.max(0, Math.round(s)); if (s < 90) return s + (s === 1 ? " second" : " seconds"); var m = Math.round(s / 60); if (m < 90) return m + " minutes"; var h = Math.round(m / 60); if (h < 48) return h + " hours"; return Math.round(h / 24) + " days"; }
  function agoShort(t) { var s = Math.max(1, Math.round((Date.now() - t) / 1000)); if (s < 60) return s + "s\u00a0ago"; var m = Math.round(s / 60); if (m < 60) return m + "m\u00a0ago"; var h = Math.round(m / 60); return h < 48 ? h + "h\u00a0ago" : Math.round(h / 24) + "d\u00a0ago"; }
  function left(t) { var m = Math.max(0, Math.round((t - Date.now()) / 60000)); if (m < 60) return m + " min left"; var h = Math.floor(m / 60); return h + "h " + (m % 60) + "m left"; }
  function sym(s) { return "$" + esc(s); }
  function av(k, cls) { return '<img class="av ' + (cls || "") + '" src="/' + esc(k.pfp) + '" alt="' + esc(k.name) + '" loading="lazy">'; }
  function notWpm(m) { return String(m.symbol || "").replace(/^\$/, "").toUpperCase() !== "WPM"; }
  function toast(msg) {
    var t = document.createElement("div"); t.className = "toast"; t.setAttribute("role", "status"); t.textContent = msg;
    document.body.appendChild(t); setTimeout(function () { t.remove(); }, 2600);
  }
  function offlineErr() { var e = new Error("Betting is not open yet."); e.offline = true; return e; }
  async function api(path, opts) {
    opts = opts || {};
    var r;
    try {
      r = await fetch(path, { method: opts.method || "GET", headers: opts.body ? { "content-type": "application/json" } : {}, body: opts.body ? JSON.stringify(opts.body) : undefined, credentials: "same-origin" });
    } catch (e) { throw offlineErr(); }
    var j = await r.json().catch(function () { return null; });
    if (!j || j.offline) throw offlineErr();
    if (r.status === 202) return { pending: true };
    if (!r.ok) { var err = new Error(j.error || "Something went wrong."); err.status = r.status; throw err; }
    return j;
  }

  all("[data-fee]").forEach(function (el) { el.textContent = String(CFG.feePct); });
  all("[data-window]").forEach(function (el) { el.textContent = String(CFG.marketWindowHours); });
  if (!CFG.xUrl) all(".x-link, a[href*='x.com/'], a[href*='twitter.com/']").forEach(function (el) { el.remove(); });
  all("[data-cfg]").forEach(function (el) { var v = CFG[el.getAttribute("data-cfg")]; if (v != null) el.textContent = Number(v).toLocaleString("en-US"); });

  /* ---------- account ---------- */
  function paintMe() {
    var on = !!(st.me && st.me.wallet);
    var hasBal = on && st.me.balance != null;
    all("[data-bal]").forEach(function (el) { el.hidden = !hasBal; });
    all("[data-bal-amt]").forEach(function (el) { el.textContent = hasBal ? fmt(st.me.balance) : "0"; });
    all("[data-bal-usd]").forEach(function (el) { var u = hasBal ? about(st.me.balance) : ""; el.textContent = u; el.hidden = !u; });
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
      var mark = '<img src="/wallets/' + w.id + '.svg" alt="" width="28" height="28">';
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
        err.hidden = false; err.textContent = (ex && ex.offline) ? "Betting is not open yet." : (ex && ex.message ? ex.message : "Could not connect.");
      }
    });
  }
  function accountSheet() {
    if (!st.me || !st.me.wallet) return walletSheet();
    var bg = openSheet('<h2 class="display">Your wallet</h2><div class="acct"><div><span>Address</span><b>' + trunc(st.me.wallet) + '</b></div>' + (st.me.balance != null ? '<div><span>$WPM balance</span><b>' + money(st.me.balance) + '</b></div>' : "") + '</div><div class="wopts"><a class="wopt" href="#/portfolio">Portfolio</a><button class="wopt" type="button" data-out>Disconnect</button></div>');
    bg.querySelector("a.wopt").addEventListener("click", closeSheet);
    bg.querySelector("[data-out]").addEventListener("click", async function () { await api("/api/auth/logout", { method: "POST" }); st.me = null; paintMe(); closeSheet(); route(); });
  }
  all("[data-connect]").forEach(function (b) { b.addEventListener("click", function () { st.me && st.me.wallet ? accountSheet() : walletSheet(); }); });
  all("[data-profile]").forEach(function (b) { b.addEventListener("click", accountSheet); });

  /* ---------- home ---------- */
  function cardHtml(m) {
    var live = m.volume > 0;
    var rows = m.top.map(function (o) {
      return '<div class="orow" data-pick="' + o.kol.id + '">' + av(o.kol) + '<div class="mid"><span class="nm">' + esc(o.kol.name) + '</span><span class="bar" aria-hidden="true"><i data-w="' + (live ? pct(o.pct) : 0) + '"></i></span></div><span class="pc' + (live ? "" : " idle") + '">' + (live ? pct(o.pct) + "%" : "open") + '</span></div>';
    }).join("");
    var stats = m.mcapUsd ? usd(m.mcapUsd) + " mcap" + (m.liqUsd ? "<b>" + usd(m.liqUsd) + " liquidity</b>" : "") : (m.liqUsd ? usd(m.liqUsd) + " liquidity" : "");
    var foot = '<span>' + (live ? money(m.volume, true) + " volume" : stats) + '</span><span>' + (m.lastBuy ? esc(m.lastBuy.kol.name) + " bought " + agoShort(m.lastBuy.at) : "Graduated " + ago(m.graduatedAt)) + '</span>';
    var sub = live ? "Round " + m.round.number : "Round " + m.round.number + ", no bets yet";
    return '<button class="card hl" data-m="' + esc(m.id) + '"><div class="card-head"><img class="ck" src="' + esc(m.image) + '" alt="' + sym(m.symbol) + '" loading="lazy" width="40" height="40"><div class="card-t"><div class="card-q">Who buys ' + sym(m.symbol) + ' next?</div><div class="card-round">' + sub + '</div></div></div><div class="rows">' + rows + '</div><div class="card-foot">' + foot + '</div></button>';
  }
  async function loadList() {
    var grid = $("grid");
    if (!st.markets.length) grid.innerHTML = '<div class="card hl sk"></div><div class="card hl sk"></div><div class="card hl sk"></div>';
    try {
      st.markets = (await api("/api/markets?sort=" + st.sort + "&q=" + encodeURIComponent(st.q))).filter(notWpm);
      grid.innerHTML = st.markets.length ? st.markets.map(cardHtml).join("") :
        (st.q ? '<div class="empty"><b>No coin matches that.</b>Try a ticker or a KOL name.</div>' : '<div class="empty"><b>No open markets right now.</b>A market opens as soon as the next coin graduates. This page updates on its own.</div>');
      fillBars();
    } catch (e) { st.markets = []; grid.innerHTML = '<div class="empty"><b>Markets open soon.</b>The board fills once the first fresh coin is live. This page updates on its own.</div>'; }
    loadFeeds();
    loadBuys();
  }
  async function loadFeeds() {
    var host = $("feeds"), html = "";
    try {
      var paid = await api("/api/paid");
      if (paid.length) html += '<div class="paid"><h3>Just settled</h3>' + paid.map(function (p) {
        return '<a class="pr" href="#/market/' + esc(p.marketId) + '">' + av(p.kol) + '<div class="tx"><b>' + esc(p.kol.name) + '</b> bought ' + sym(p.symbol) + ', round ' + p.round + '</div><div class="got">' + (p.paid > 0 ? money(p.paid, true) + " paid" : "settled") + '</div></a>';
      }).join("") + '</div>';
    } catch (e) { /* no feed until the API answers */ }
    host.innerHTML = html; host.hidden = !html;
  }
  function trimAmt(n, d) {
    var s = Number(n).toFixed(d);
    if (s.indexOf(".") >= 0) s = s.replace(/0+$/, "").replace(/\.$/, "");
    return s;
  }
  function buysPaid(b) {
    if (b.paidSol != null && b.paidSol > 0) return trimAmt(b.paidSol, b.paidSol >= 1 ? 2 : 3) + " SOL";
    if (b.paidUsdc != null && b.paidUsdc > 0) return trimAmt(b.paidUsdc, 2) + " USDC";
    return "";
  }
  function buysHtml(list) {
    if (!list.length) return '<p class="buys-empty">No tracked buys yet</p>';
    return '<ul class="buys-list">' + list.map(function (b) {
      var coinInner = '<img class="ck" src="' + esc(b.image) + '" alt="" width="20" height="20" loading="lazy">' + sym(b.symbol);
      var href = b.open && b.marketId ? "#/market/" + b.marketId : (b.coinUrl || b.proof || "");
      var ext = href && href.charAt(0) !== "#";
      var coin = href
        ? '<a class="trow-coin" href="' + esc(href) + '"' + (ext ? ' target="_blank" rel="noopener"' : "") + '>' + coinInner + '</a>'
        : '<span class="trow-coin">' + coinInner + '</span>';
      var tx = b.proof ? '<a class="trow-tx" href="' + esc(b.proof) + '" target="_blank" rel="noopener">Solscan</a>' : "";
      var cap = b.mcapUsd ? '<div class="trow-cap">' + usd(b.mcapUsd) + " market cap</div>" : "";
      var ago = b.at ? '<span class="trow-ago">' + agoShort(b.at) + '</span>' : "";
      return '<li class="trow">' + av(b.kol) +
        '<div class="trow-who">' + esc(b.kol.name) + '</div>' +
        '<div class="trow-sz">' + esc(buysPaid(b)) + '</div>' +
        '<div class="trow-meta">' + coin + ago + '</div>' +
        '<div class="trow-side">' + cap + tx + '</div></li>';
    }).join("") + "</ul>";
  }
  var buysKey = null;
  function paintBuys(list) {
    var html = '<h2 class="display">Tracked buys</h2>' + buysHtml(list);
    var el = $("list-buys");
    if (el) el.innerHTML = html;
  }
  async function loadBuys() {
    try {
      var b = await api("/api/buys?limit=30");
      if (!Array.isArray(b)) return;
      var key = JSON.stringify(b);
      if (key === buysKey) return;
      buysKey = key;
      paintBuys(b);
    } catch (e) {
      if (!buysKey) paintBuys([]);
    }
  }

  /* ---------- landing ---------- */
  /* illustrative $WPM showcase only: not a market, not fetched, not bettable.
     a live-looking odds chart: every second a new point is added and the window scrolls left. */
  var SAMPLE = [
    { id: "cupseyy", name: "Cupsey", pfp: "pfps/Cupseyy.jpg", base: [28, 26, 30, 33, 36, 34, 40, 43, 47, 50, 53, 55, 57, 58, 59, 60] },
    { id: "cented7", name: "Cented", pfp: "pfps/Cented7.jpg", base: [30, 31, 29, 28, 27, 29, 26, 25, 26, 24, 25, 24, 23, 24, 23, 23] },
    { id: "dior100x", name: "Dior", pfp: "pfps/Dior100x.jpg", base: [22, 21, 20, 21, 19, 20, 18, 19, 18, 17, 18, 17, 17, 16, 17, 17] }
  ];
  var SAMPLE_LEN = 32, SAMPLE_TICK = 1000;
  var sampleHist = null, sampleIncoming = null, sampleTickAt = 0, sampleRo, sampleLoop, sampleReduce = false;
  function sampleKol(row) {
    var k = (land.kols || []).filter(function (x) { return x.id === row.id; })[0];
    return k ? { id: k.id, name: k.name, pfp: k.pfp } : { id: row.id, name: row.name, pfp: row.pfp };
  }
  function sampleReduceOn() {
    try { return window.matchMedia("(prefers-reduced-motion: reduce)").matches; } catch (e) { return false; }
  }
  function sampleJitter(n) { return (Math.random() + Math.random() - 1) * n; }
  function sampleWalk(prev) {
    /* Cupsey stays the favorite in a 55-65 band; the other two split the rest. */
    var a = Math.max(55, Math.min(65, prev[0] + sampleJitter(1.4)));
    var rest = 100 - a;
    var bMin = Math.max(10, rest - 28), bMax = Math.min(32, rest - 8);
    var b = Math.max(bMin, Math.min(bMax, prev[1] + sampleJitter(1.8)));
    var c = rest - b;
    return [a, b, c];
  }
  function sampleShare(vals) {
    var p = vals.slice(), r = p.map(Math.floor), rem = 100 - r.reduce(function (s, n) { return s + n; }, 0);
    var order = [0, 1, 2].sort(function (i, j) { return (p[j] - r[j]) - (p[i] - r[i]); });
    for (var k = 0; k < rem; k++) r[order[k % 3]]++;
    return r;
  }
  function sampleSeed() {
    var hist = SAMPLE.map(function (row) { return row.base.slice(); });
    var last = [hist[0][hist[0].length - 1], hist[1][hist[1].length - 1], hist[2][hist[2].length - 1]];
    while (hist[0].length < SAMPLE_LEN) {
      last = sampleWalk(last);
      hist[0].push(last[0]); hist[1].push(last[1]); hist[2].push(last[2]);
    }
    return hist;
  }
  function sampleLatest() {
    if (sampleIncoming) return sampleIncoming;
    if (!sampleHist) return [60, 23, 17];
    var n = sampleHist[0].length;
    return [sampleHist[0][n - 1], sampleHist[1][n - 1], sampleHist[2][n - 1]];
  }
  function samplePaintPcts(vals) {
    var share = sampleShare(vals), colors = COL();
    var leg = $("sample-legend"), rows = $("sample-rows");
    if (leg) {
      var labels = leg.querySelectorAll("[data-sample-pct]");
      if (labels.length === SAMPLE.length) {
        labels.forEach(function (el, i) { el.textContent = share[i] + "%"; });
      } else {
        leg.innerHTML = SAMPLE.map(function (row, i) {
          return '<span class="lg"><i style="background:' + colors[i] + '"></i><b>' + esc(sampleKol(row).name) + '</b> <span data-sample-pct>' + share[i] + '%</span></span>';
        }).join("");
      }
    }
    if (rows) {
      var pcs = rows.querySelectorAll(".pc");
      if (pcs.length === SAMPLE.length) {
        pcs.forEach(function (el, i) { el.innerHTML = share[i] + "<span>%</span>"; });
      }
    }
  }
  function paintExample() {
    var rows = $("sample-rows"), leg = $("sample-legend");
    if (!rows || !leg) return;
    sampleReduce = sampleReduceOn();
    if (!sampleHist) sampleHist = sampleSeed();
    var colors = COL();
    var share = sampleShare(sampleLatest());
    if (!rows.childElementCount) {
      rows.innerHTML = SAMPLE.map(function (row, i) {
        var k = sampleKol(row);
        return '<div class="orow">' + av(k) + '<div class="nm">' + esc(k.name) + '</div><div class="pc">' + share[i] + '<span>%</span></div><span class="exbtn" aria-disabled="true">Example</span></div>';
      }).join("");
    } else {
      /* pfps can arrive after the first paint, once the wallet list loads */
      rows.querySelectorAll("img.av").forEach(function (img, i) {
        var k = sampleKol(SAMPLE[i]);
        if (img.getAttribute("src") !== "/" + k.pfp) { img.setAttribute("src", "/" + k.pfp); img.setAttribute("alt", k.name); }
      });
    }
    samplePaintPcts(sampleLatest());
    if (!sampleRo && typeof ResizeObserver !== "undefined") {
      sampleRo = new ResizeObserver(function () { drawSampleChart(); });
      if ($("sample-plot")) sampleRo.observe($("sample-plot"));
    }
    drawSampleChart();
    if (!sampleLoop) startSampleLoop();
  }
  function startSampleLoop() {
    if (sampleLoop) return;
    sampleLoop = true;
    if (sampleReduce) return;
    sampleIncoming = sampleWalk(sampleLatest());
    sampleTickAt = performance.now();
    var step = function (now) {
      if (!sampleLoop || sampleReduceOn()) return;
      if (now - sampleTickAt >= SAMPLE_TICK) {
        if (sampleIncoming) {
          sampleHist[0].push(sampleIncoming[0]);
          sampleHist[1].push(sampleIncoming[1]);
          sampleHist[2].push(sampleIncoming[2]);
          if (sampleHist[0].length > SAMPLE_LEN) {
            sampleHist[0].shift(); sampleHist[1].shift(); sampleHist[2].shift();
          }
          samplePaintPcts([sampleHist[0][sampleHist[0].length - 1], sampleHist[1][sampleHist[1].length - 1], sampleHist[2][sampleHist[2].length - 1]]);
        }
        sampleIncoming = sampleWalk(sampleLatest());
        sampleTickAt = now;
      }
      if (document.body.getAttribute("data-view") === "home" && !document.hidden) drawSampleChart(now);
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
  function sampleBuildChart(host, W, H, colors, reduce) {
    var padR = 32, padT = 16, padB = 6, w = W - padR, h = H - padT - padB, ymax = 80, out = "";
    for (var g = 0; g <= 4; g++) {
      var y = Math.round(padT + h - (h * g / 4)) + 0.5;
      out += '<line x1="0" x2="' + w + '" y1="' + y + '" y2="' + y + '" stroke="currentColor" stroke-width="1" shape-rendering="crispEdges"/>';
      out += '<text x="' + (W - 2) + '" y="' + (y + 3) + '" text-anchor="end">' + Math.round(ymax * g / 4) + '%</text>';
    }
    out += '<text class="plot-label" x="0" y="12">Example</text>';
    out += '<defs><clipPath id="sample-clip"><rect x="0" y="' + (padT - 2) + '" width="' + w + '" height="' + (h + 8) + '"/></clipPath></defs>';
    out += '<g clip-path="url(#sample-clip)">';
    colors.forEach(function (c, i) {
      out += '<path data-sample-line="' + i + '" d="" fill="none" stroke="' + c + '" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"/>';
      out += '<circle data-sample-dot="' + i + '" cx="0" cy="0" r="3.5" fill="' + c + '"/>';
      if (!reduce) out += '<circle class="sample-pulse" data-sample-pulse="' + i + '" cx="0" cy="0" r="3.5" fill="none" stroke="' + c + '" stroke-width="1.25"/>';
    });
    out += "</g>";
    host.innerHTML = '<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Example odds for who buys $WPM next">' + out + '</svg>';
    host.setAttribute("data-sw", W); host.setAttribute("data-sh", H); host.setAttribute("data-st", theme());
  }
  function drawSampleChart(now) {
    var host = $("sample-plot"); if (!host) return;
    var W = Math.round(host.clientWidth || 340), H = Math.max(120, Math.round(W * 0.36));
    var colors = COL();
    var padR = 32, padT = 16, padB = 6, w = W - padR, h = H - padT - padB, ymax = 80;
    var reduce = sampleReduceOn();
    if (host.getAttribute("data-sw") !== String(W) || host.getAttribute("data-sh") !== String(H) || host.getAttribute("data-st") !== theme() || !host.querySelector("svg")) {
      sampleBuildChart(host, W, H, colors, reduce);
    }
    var frac = 0, pts = [];
    if (!sampleHist) sampleHist = sampleSeed();
    for (var s = 0; s < 3; s++) pts[s] = sampleHist[s].slice();
    if (!reduce && sampleIncoming) {
      frac = Math.max(0, Math.min(1, ((now != null ? now : performance.now()) - sampleTickAt) / SAMPLE_TICK));
      pts[0].push(sampleIncoming[0]); pts[1].push(sampleIncoming[1]); pts[2].push(sampleIncoming[2]);
    }
    var span = SAMPLE_LEN - 1;
    pts.forEach(function (series, i) {
      var dd = "", py = null, px = null;
      series.forEach(function (v, k) {
        var x = w * (k - frac) / span;
        var yy = padT + h - h * Math.max(0, Math.min(ymax, v)) / ymax;
        if (k === 0) dd += "M" + x.toFixed(1) + " " + yy.toFixed(1);
        else dd += "L" + x.toFixed(1) + " " + yy.toFixed(1);
        if (x <= w) { px = x; py = yy; }
      });
      var line = host.querySelector('[data-sample-line="' + i + '"]');
      var dot = host.querySelector('[data-sample-dot="' + i + '"]');
      var pulse = host.querySelector('[data-sample-pulse="' + i + '"]');
      if (line) line.setAttribute("d", dd);
      var show = px != null && px >= 0;
      if (dot) {
        dot.setAttribute("cx", show ? px.toFixed(1) : "-20");
        dot.setAttribute("cy", show ? py.toFixed(1) : "-20");
      }
      if (pulse) {
        pulse.setAttribute("cx", show ? px.toFixed(1) : "-20");
        pulse.setAttribute("cy", show ? py.toFixed(1) : "-20");
      }
    });
  }

  var land = { kols: null, pick: null };
  function shortAddr(w) { return w.slice(0, 4) + "..." + w.slice(-4); }
  function whoHtml(k) {
    var seen = k.buysSeen > 0 ? k.buysSeen + (k.buysSeen === 1 ? " buy" : " buys") + " seen so far" : "No buys seen yet";
    return '<img class="av" src="/' + esc(k.pfp) + '" alt="" width="56" height="56"><div class="who-t"><b>' + esc(k.name) + '</b><span>@' + esc(k.handle) + ' on ' + esc(k.lane) + '</span><span>' + seen + '</span></div><a class="who-l" href="https://solscan.io/account/' + esc(k.wallet) + '" target="_blank" rel="noopener">' + shortAddr(k.wallet) + '</a>';
  }
  function pickFace(id) {
    land.pick = id;
    var k = land.kols.filter(function (x) { return x.id === id; })[0]; if (!k) return;
    all(".face").forEach(function (f) { f.classList.toggle("on", f.getAttribute("data-k") === id); });
    var w = document.querySelector(".who-card"); if (w) w.innerHTML = whoHtml(k);
  }
  function paintWall() {
    var wall = $("wall"), ks = land.kols; if (!wall || !ks || !ks.length) { if (wall) wall.innerHTML = ""; return; }
    var kc = $("kol-count"); if (kc) kc.textContent = ks.length;
    var k = ks.filter(function (x) { return x.id === land.pick; })[0] || ks[0];
    paintExample();
    wall.innerHTML = '<p class="wall-t">Watching ' + ks.length + ' wallets. Tap a face.</p>' +
      '<div class="faces-grid" role="list">' + ks.map(function (x) {
        return '<button class="face' + (x.id === k.id ? " on" : "") + '" type="button" role="listitem" data-k="' + esc(x.id) + '" aria-label="' + esc(x.name) + '">' + av(x) + '</button>';
      }).join("") + '</div><div class="who-card">' + whoHtml(k) + '</div>';
  }
  async function loadHome() {
    var h = $("land-h");
    if (h && !h.querySelector("em")) { var t = h.textContent, i = t.indexOf("? "); if (i > 0) h.innerHTML = esc(t.slice(0, i + 2)) + "<em>" + esc(t.slice(i + 2)) + "</em>"; }
    if (!land.kols) {
      try { land.kols = await api("/api/kols"); } catch (e) { land.kols = window.WPM_KOLS || []; }
      if (land.kols.length && !land.pick) land.pick = land.kols[Math.floor(Math.random() * land.kols.length)].id;
    }
    paintWall();
    try {
      var ms = (await api("/api/markets?sort=new")).filter(notWpm);
      st.markets = ms;
      $("land-live").textContent = ms.length ? ms.length + (ms.length === 1 ? " fresh coin is open right now. " : " fresh coins are open right now. ") + "Every one is at least $" + fmt(CFG.minMcapUsd || 20000) + " market cap." : "";
      $("rail").hidden = !ms.length;
      $("rail-row").innerHTML = ms.slice(0, 5).map(function (m) {
        return '<a class="rc" href="#/market/' + esc(m.id) + '"><img class="ck" src="' + esc(m.image) + '" alt="" loading="lazy" width="48" height="48"><div class="rc-t"><b>' + sym(m.symbol) + '</b><span>' + (m.mcapUsd ? usd(m.mcapUsd) + " market cap" : "Graduated " + ago(m.graduatedAt)) + '</span></div></a>';
      }).join("");
    } catch (e) { $("rail").hidden = true; $("land-live").textContent = ""; }
    loadBuys();
  }
  $("wall").addEventListener("click", function (e) { var b = e.target.closest("[data-k]"); if (b) pickFace(b.getAttribute("data-k")); });
  $("wall").addEventListener("mouseover", function (e) { var b = e.target.closest("[data-k]"); if (b && b.getAttribute("data-k") !== land.pick) pickFace(b.getAttribute("data-k")); });
  /* a coin image that fails to load is asked for once more, then the server's own fallback shows */
  document.addEventListener("error", function (e) {
    var im = e.target;
    if (!(im instanceof HTMLImageElement) || !im.classList.contains("ck") || im.dataset.retry) return;
    im.dataset.retry = "1"; setTimeout(function () { im.src = im.src.split("?")[0] + "?r=" + Date.now(); }, 1500);
  }, true);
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
    clearTimeout(qt); var v = this.value.trim(); qt = setTimeout(function () { st.q = v; if (st.view !== "list") location.hash = "#/markets"; else loadList(); }, 200);
  });

  /* ---------- chart ---------- */
  function COL() {
    return document.documentElement.getAttribute("data-theme") === "light" ? ["#3D5EF0", "#0B1228", "#5C6884"] : ["#4C6FFF", "#FFFFFF", "#8A98B8"];
  }
  var RANGE = { "1H": 3600e3, "6H": 6 * 3600e3, "1D": 24 * 3600e3, "All": Infinity };
  function drawChart() {
    var d = st.detail; if (!d) return;
    var host = $("plot"); if (!host) return;
    var W = Math.round(host.clientWidth || 340), H = Math.round(W * (W > 500 ? 0.32 : 0.40));
    var now = Date.now(), from = Math.max(d.openedAt, now - RANGE[st.range]);
    if (d.status !== "open" && d.closedAt) now = Math.max(d.closedAt, from + 1);
    var colors = COL();
    var empty = !(d.history && d.history.length);
    var ymax = 100;
    var padR = 32, padT = 8, padB = 4, w = W - padR, h = H - padT - padB, out = "";
    for (var g = 0; g <= 4; g++) {
      var y = Math.round(padT + h - (h * g / 4)) + 0.5;
      out += '<line x1="0" x2="' + w + '" y1="' + y + '" y2="' + y + '" stroke="currentColor" stroke-width="1" shape-rendering="crispEdges"/>';
      out += '<text x="' + (W - 2) + '" y="' + (y + 3) + '" text-anchor="end">' + Math.round(ymax * g / 4) + '%</text>';
    }
    if (empty) {
      out += '<text class="plot-note" x="' + (w / 2).toFixed(1) + '" y="' + (padT + h / 2).toFixed(1) + '" text-anchor="middle">No bets yet</text>';
    } else {
      var tops = d.top.slice(0, 3);
      var series = tops.map(function (_, i) {
        var pts = [], before = 0;
        d.history.forEach(function (h) { if (h.t < from) before = h.pct[i]; else pts.push([h.t, h.pct[i] * 100]); });
        pts.unshift([from, before * 100]);
        var last = pts[pts.length - 1][1]; pts.push([now, last]);
        return pts;
      });
      var mx = 0; series.forEach(function (s) { s.forEach(function (p) { if (p[1] > mx) mx = p[1]; }); });
      ymax = Math.min(100, Math.max(20, Math.ceil((mx + 4) / 20) * 20));
      out = "";
      for (var g2 = 0; g2 <= 4; g2++) {
        var y2 = Math.round(padT + h - (h * g2 / 4)) + 0.5;
        out += '<line x1="0" x2="' + w + '" y1="' + y2 + '" y2="' + y2 + '" stroke="currentColor" stroke-width="1" shape-rendering="crispEdges"/>';
        out += '<text x="' + (W - 2) + '" y="' + (y2 + 3) + '" text-anchor="end">' + Math.round(ymax * g2 / 4) + '%</text>';
      }
      var span = Math.max(1, now - from);
      series.forEach(function (s, i) {
        var dd = "", py = null;
        s.forEach(function (pt, k) {
          var x = (w * (pt[0] - from) / span).toFixed(1), yy = (padT + h - h * pt[1] / ymax).toFixed(1);
          if (k === 0) dd += "M" + x + " " + yy; else { dd += "L" + x + " " + py + "L" + x + " " + yy; }
          py = yy;
        });
        out += '<path d="' + dd + '" fill="none" stroke="' + colors[i] + '" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>';
        out += '<circle cx="' + w + '" cy="' + py + '" r="3" fill="' + colors[i] + '"/>';
      });
    }
    host.innerHTML = '<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + (empty ? "No bets yet" : "Odds over time") + '">' + out + '</svg>';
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
    return { share: total > 0 ? win / total : 0, net: Math.floor(winnings - fee), whole: winnings <= 0 };
  }
  function pickable() { return st.detail.outcomes.filter(function (o) { return !o.in; }); }
  function renderMarket() {
    var d = st.detail; if (!d) return;
    var pk = pickable();
    if (!st.pick || !pk.some(function (o) { return o.kol.id === st.pick; })) st.pick = (pk[0] || d.outcomes[0]).kol.id;
    document.title = "$" + d.symbol + " | Wallet Prediction Market";
    $("m-tkr").textContent = "$" + d.symbol;
    var ck = $("m-ck"); ck.src = d.image; ck.alt = "$" + d.symbol;
    $("m-gt").textContent = "Graduated " + ago(d.graduatedAt); $("m-gs").textContent = "";
    $("m-q2").innerHTML = $("m-q").innerHTML = "Who buys " + sym(d.symbol) + " next?";
    var open = d.status === "open", empty = open && d.poolTotal === 0;
    $("m-meta").innerHTML = '<span><b>Round ' + d.round.number + '</b></span><span><b>' + (d.volume > 0 ? money(d.volume, true) : money(0)) + '</b> volume</span><span class="gr">Graduated ' + ago(d.graduatedAt) + '</span>' + (d.mcapUsd ? '<span>' + usd(d.mcapUsd) + ' mcap</span>' : "") + (d.alreadyIn ? '<span>' + d.alreadyIn + ' of ' + d.listed + ' already in</span>' : "");
    var s = "";
    if (!open) s = '<div class="status-line"><span>' + esc(d.closeReason || "This market is closed.") + '</span></div>';
    else s = '<div class="status-line"><span>Round ' + d.round.number + ' is open, <b>' + left(d.closesAt) + '</b>. ' + d.bettors + (d.bettors === 1 ? " bettor" : " bettors") + ' so far.</span></div>';
    $("m-status").innerHTML = s;
    $("chart-sec").hidden = false;
    $("outs").classList.toggle("empty", empty);
    $("legend").innerHTML = d.top.slice(0, 3).map(function (o, i) { return '<span class="lg"><i style="background:' + COL()[i] + '"></i>' + esc(o.kol.name) + ' <b>' + (empty ? "open" : pct(o.pct) + "%") + '</b></span>'; }).join("");
    var live = pk, already = d.outcomes.filter(function (o) { return o.in; });
    var list = st.showAll ? live : live.slice(0, 8);
    if (!st.showAll && list.every(function (o) { return o.kol.id !== st.pick; })) list = list.concat([outcome(st.pick)]);
    $("outs").innerHTML = list.map(function (o) {
      var k = o.kol, cls = (k.id === st.pick ? " on" : "");
      return '<div class="out' + cls + '" data-pick="' + esc(k.id) + '" role="button" tabindex="0" aria-pressed="' + (k.id === st.pick) + '">' + av(k) + '<div class="who"><div class="n">' + esc(k.name) + '</div><div class="l">' + esc(k.lane) + '<span class="wm">' + trunc(k.wallet) + '</span></div><span class="bar" aria-hidden="true"><i data-w="' + (empty ? 0 : pct(o.pct)) + '"></i></span></div><div class="w">' + trunc(k.wallet) + '</div>' + (empty ? '<div class="pc idle">open</div>' : '<div class="pc">' + pct(o.pct) + '<i>%</i></div>') + (open ? '<span class="buy' + (k.id === st.pick ? " on" : "") + '">Buy</span>' : '') + '</div>';
    }).join("") + (live.length > 8 ? '<button class="more" type="button" id="more">' + (st.showAll ? "Show top 8" : "Show all " + live.length + " wallets") + '</button>' : "") +
    already.map(function (o) {
      var k = o.kol;
      return '<div class="out in" aria-disabled="true">' + av(k) + '<div class="who"><div class="n">' + esc(k.name) + '</div><div class="l">Bought ' + agoShort(o.boughtAt) + '</div></div><div class="inl">Already in</div></div>';
    }).join("");
    var rows = [];
    d.rounds.forEach(function (r) {
      var ws = r.winners && r.winners.length ? r.winners : (r.winner ? [{ kol: r.winner, solscan: r.proof && r.proof.solscan }] : []);
      if (r.status === "settled" && ws.length) {
        var names = ws.map(function (w) { return esc(w.kol.name); }).join(" and ");
        var proofs = ws.map(function (w) { return '<a href="' + esc(w.solscan) + '" target="_blank" rel="noopener">' + (ws.length > 1 ? "Proof for " + esc(w.kol.name) : "Proof") + '</a>'; }).join("");
        rows.push({ t: r.settledAt || 0, html: '<div class="act">' + av(ws[0].kol) + '<div class="tx"><b>' + names + '</b> bought' + (ws.length > 1 ? " in the same slot" : "") + ', round ' + r.number + '<br>' + (r.proof.secondsAfterOpen != null ? dur(r.proof.secondsAfterOpen) + ' after the round opened, ' : "") + (r.paid > 0 ? money(r.paid, true) + " paid" : r.pool > 0 ? "stakes returned" : "no bets") + '</div><div class="ago">' + proofs + '</div></div>' });
      } else rows.push({ t: r.settledAt || 0, html: '<div class="act"><div class="tx"><b>Round ' + r.number + '</b> was refunded<br>' + esc(r.voidReason || "") + '</div></div>' });
    });
    d.alsoIn.forEach(function (a) { rows.push({ t: a.at, html: '<div class="act">' + av(a.kol) + '<div class="tx"><b>' + esc(a.kol.name) + '</b> also bought<br>between rounds, no payout</div><div class="ago"><a href="' + esc(a.solscan) + '" target="_blank" rel="noopener">Proof</a></div></div>' }); });
    rows.sort(function (a, b) { return b.t - a.t; });
    var rowsHtml = rows.map(function (r) { return r.html; }).join("");
    $("hist-block").hidden = !rows.length || empty;
    $("hist").innerHTML = rowsHtml;
    /* a round with no bets: a calm note and the earlier rounds where the empty chart would be */
    /* the chart stays up with an honest empty state; this block is only earlier rounds */
    $("fresh").hidden = !empty || !rows.length;
    if (empty && rows.length) {
      $("fresh-t").textContent = "Earlier rounds";
      $("fresh-s").textContent = "";
      $("fresh-hist").hidden = false;
      $("fresh-rows").innerHTML = rowsHtml;
    }
    $("rules").innerHTML =
      '<p><b>Only graduated coins.</b> ' + sym(d.symbol) + ' graduated ' + ago(d.graduatedAt) + (d.launchpad ? ' on ' + esc(d.launchpad) : "") + '. Mint <a href="https://solscan.io/token/' + esc(d.mint) + '" target="_blank" rel="noopener">' + trunc(d.mint) + '</a>.</p>' +
      '<p><b>Any real buy from these wallets settles the round.</b> The wallet must have paid at least ' + CFG.minBuySol + ' SOL or ' + CFG.minBuyStable + ' USDC or USDT for ' + sym(d.symbol) + '. The earliest buy after the round opened wins, and a new round opens right away without the wallets that already bought. Two wallets buying in the same slot both win and split the pool.</p>' +
      '<p>Each wallet is that KOL\u2019s main wallet for their lane, shown next to their name. Buys from any other wallet do not count.</p>' +
      '<p>If you call the next buy right, you get paid. Bets on the other wallets lose their stake. WPM keeps a ' + CFG.feePct + '% fee on winnings. Bets placed in the last ' + CFG.betCutoffSeconds + ' seconds before the buy, or after it, are refunded.</p>' +
      '<p>If no listed wallet buys within ' + CFG.marketWindowHours + ' hours of a round opening, that round is refunded and the market closes. It also closes after ' + CFG.maxRounds + ' rounds, or when the coin stops trading.</p>';
    $("acts").innerHTML = d.activity.length ? d.activity.map(function (a) {
      var hue = ["#2B4BD8", "#1F8F78", "#B8572B", "#7A4FD1", "#B08A1F"][a.wallet.charCodeAt(0) % 5];
      return '<div class="act"><div class="ck" style="background:' + hue + '">' + esc(a.wallet.charAt(0)) + '</div><div class="tx"><b>' + trunc(a.wallet) + '</b> bet ' + money(a.amount) + ' on ' + esc(a.kol.name) + '</div><div class="ago">' + agoShort(a.at) + '</div></div>';
    }).join("") : '<div class="act"><div class="tx">No bets in round ' + d.round.number + ' yet. Be the first.</div></div>';
    renderBet(); drawChart(); requestAnimationFrame(drawChart); fillBars();
    var more = $("more"); if (more) more.addEventListener("click", function () { st.showAll = !st.showAll; renderMarket(); });
  }
  function renderBet() {
    var d = st.detail, o = outcome(st.pick), k = o.kol, q = quoteLocal(), open = d.status === "open";
    $("bet").classList.toggle("closed", !open);
    var empty = open && d.poolTotal === 0;
    $("bet-sel").innerHTML = av(k) + '<div class="t"><div class="n">' + esc(k.name) + '</div><div class="l">' + esc(k.lane) + ' ' + trunc(k.wallet) + '</div></div>' + (empty ? "" : '<div class="od">' + pct(o.pct) + '<i>%</i></div>');
    $("i-odds").textContent = empty ? "No bets yet" : pct(o.pct) + "%";
    $("i-win").textContent = q.whole ? "The whole pool" : money(q.net);
    paintPrice();
    var note = $("bet-note");
    note.hidden = !open;
    if (open && d.limits) note.textContent = (empty ? "Nobody else is in yet, so a win returns your stake and grows with every bet after yours. " : "") + "Up to " + money(d.limits.maxBet) + " a bet and " + money(d.limits.maxWalletRound) + " a round. Bets in the last " + d.limits.cutoffSeconds + " seconds before a buy are refunded.";
    var cta = $("cta");
    if (!open) {
      var anyBets = d.myBets.length > 0;
      cta.disabled = !anyBets;
      $("c1").textContent = anyBets ? "See your result" : "This market is closed";
      $("c2").textContent = d.roundsSettled + (d.roundsSettled === 1 ? " round settled" : " rounds settled");
    } else {
      var soon = CFG.escrowMode === "closed";
      cta.disabled = st.busy || soon;
      if (soon) { $("c1").textContent = "Betting opens at launch"; $("c2").textContent = "Round " + d.round.number; } else {
      $("c1").textContent = st.busy ? "Placing bet" : (st.me && st.me.wallet ? "Bet " + money(st.amount) + " on " + k.name : "Connect wallet to bet");
      $("c2").textContent = "Round " + d.round.number + (q.whole ? ", you would take the whole pool" : ", to win " + money(q.net)); }
    }
    if (document.activeElement !== $("amt")) $("amt").value = st.amount;
    all("#quick button").forEach(function (b) { b.classList.toggle("on", +b.getAttribute("data-a") === st.amount); });
  }
  $("outs").addEventListener("click", function (e) {
    var o = e.target.closest(".out"); if (!o || o.classList.contains("in")) return; st.pick = o.getAttribute("data-pick"); renderMarket();
  });
  $("outs").addEventListener("keydown", function (e) { if ((e.key === "Enter" || e.key === " ") && e.target.classList.contains("out")) { e.preventDefault(); e.target.click(); } });
  $("quick").addEventListener("click", function (e) { var b = e.target.closest("button"); if (!b) return; st.amount = +b.getAttribute("data-a"); renderBet(); });
  $("amt").addEventListener("input", function () { st.amount = Math.max(0, parseInt(this.value.replace(/\D/g, ""), 10) || 0); renderBet(); });
  $("cta").addEventListener("click", async function () {
    var d = st.detail; if (!d || st.busy) return;
    if (d.status !== "open") { if (d.myBets.length) location.hash = "#/market/" + d.id + "/result"; return; }
    if (!st.me || !st.me.wallet) { walletSheet(function () { renderBet(); }); return; }
    if (CFG.escrowMode === "closed") return;
    if (st.amount < CFG.minBet) { toast("Minimum bet is " + money(CFG.minBet) + "."); return; }
    st.busy = true; renderBet();
    try {
      var r;
      if (CFG.escrowMode === "real") {
        /* real $WPM: the wallet signs one transfer into the pot, the server confirms it on chain, then the bet is recorded */
        var t = await api("/api/markets/" + d.id + "/bet-tx?kol=" + encodeURIComponent(st.pick) + "&amount=" + st.amount);
        toast("Approve the transfer in your wallet");
        var tsig = await window.WPMWallet.sendTx(st.me.wallet, t.tx);
        toast("Confirming on chain");
        for (var tries = 0; tries < 40; tries++) {
          r = await api("/api/markets/" + d.id + "/bets", { method: "POST", body: { kol: st.pick, amount: st.amount, sig: tsig } });
          if (!r.pending) break;
          await new Promise(function (res) { setTimeout(res, 2500); });
        }
        if (!r || r.pending) throw new Error("Your transfer is still confirming. Check My bets in a minute; it is safe.");
      } else {
        r = await api("/api/markets/" + d.id + "/bets", { method: "POST", body: { kol: st.pick, amount: st.amount } });
      }
      if (r.balance != null) st.me.balance = r.balance; paintMe();
      toast("Bet " + money(st.amount) + " on " + outcome(st.pick).kol.name);
      st.busy = false; await loadMarket(d.id, true);
    } catch (e) {
      st.busy = false; renderBet();
      if (e.status === 401) walletSheet(); else toast(e.offline ? "Betting is not open yet." : e.message);
    }
  });

  async function loadMarket(id, keep) {
    try {
      st.detail = await api("/api/markets/" + id);
      if (st.view === "won") st.result = await api("/api/markets/" + id + "/result" + (st.round ? "?round=" + st.round : ""));
      if (!keep) st.showAll = false;
      renderMarket();
      if (st.view === "won") renderWon();
    } catch (e) {
      $("m-q").textContent = $("m-q2").textContent = e.offline ? "Markets open soon." : (e.status === 404 ? "This market does not exist." : "Market did not load.");
    }
  }

  /* ---------- result of one round ---------- */
  function renderWon() {
    var d = st.detail, r = st.result; if (!d || !r) return;
    var mine = r.mine, staked = r.staked, paid = r.paid;
    var held = mine.some(function (b) { return b.status === "held"; });
    var won = held || mine.some(function (b) { return b.status === "won"; });
    var html = "";
    if (r.status === "settled" && r.winner) {
      var k = r.winner, net = paid - staked;
      var ws = r.winners && r.winners.length ? r.winners : [{ kol: r.winner, solscan: r.proof.solscan }];
      var tie = ws.length > 1, names = ws.map(function (w) { return esc(w.kol.name); }).join(" and ");
      html += '<div class="won-check' + (won ? "" : " lost") + '"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">' + (won ? '<path d="M5 12.5l4.5 4.5L19 7.5"/>' : '<path d="M6 6l12 12M18 6L6 18"/>') + '</svg></div>';
      html += '<h1 class="display">' + names + ' bought' + (tie ? " in the same slot" : "") + '.' + (held ? " Your payout is under review." : won ? ' You won ' + money(Math.max(0, net)) : "") + '</h1>';
      html += '<p class="sub">' + names + ' bought ' + sym(d.symbol) + ' ' + dur(r.proof.secondsAfterOpen) + ' after round ' + r.round + ' opened.' + (tie ? " Both win, and their bettors split the pool." : "") + ' ' + (held ? "You called it. Your payout is being checked before it is released." : won ? "You called it, so you got paid." : mine.length ? "Your pick was not the buy that settled this round." : "You had no bet on this round.") + '</p>';
      var shown = won ? paid : mine.length ? staked : r.pool;
      html += '<div class="won-amt"><div class="k">' + (won ? "Paid to your wallet" : mine.length ? "Stake lost" : "Pool in round " + r.round) + '</div><div class="v' + (won ? "" : " lost") + '">' + fmt(shown) + '<small>$WPM</small>' + (about(shown) ? '<div class="usd">' + about(shown) + "</div>" : "") + '</div></div>';
      var pick = mine.length ? mine[mine.length - 1].kol : null;
      html += '<div class="won-list"><div><span class="k">Round</span><b>Round ' + r.round + '</b></div>' + (mine.length ? '<div><span class="k">Your bet</span><b>' + money(staked) + '</b></div><div><span class="k">Your pick</span><span class="won-who">' + av(pick) + '<b>' + esc(pick.name) + '</b></span></div>' : "") +
        '<div><span class="k">Bought</span><span class="won-who">' + ws.map(function (w) { return av(w.kol) + '<b>' + esc(w.kol.name) + '</b>'; }).join("") + '</span></div>' +
        ws.map(function (w) { return '<div><span class="k">' + (tie ? "Proof for " + esc(w.kol.name) : "Proof") + '</span><a href="' + esc(w.solscan) + '" target="_blank" rel="noopener"><b>On Solscan</b></a></div>'; }).join("") + '</div>';
    } else if (r.status === "void") {
      html += '<div class="won-check lost"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><path d="M5 12h14"/></svg></div><h1 class="display">Refunded.</h1><p class="sub">' + esc(r.voidReason || "") + '</p><div class="won-amt"><div class="k">Back in your wallet</div><div class="v lost">' + fmt(paid) + '<small>$WPM</small>' + (about(paid) ? '<div class="usd">' + about(paid) + "</div>" : "") + '</div></div>';
    } else {
      html += '<h1 class="display">No round has settled yet.</h1><p class="sub">Round ' + d.round.number + ' settles the moment a listed wallet buys ' + sym(d.symbol) + '.</p>';
    }
    var open = d.status === "open";
    html += '<div class="won-back">' + (open ? '<a class="btn" href="#/market/' + esc(d.id) + '">Bet on round ' + d.round.number + '</a><a class="alt" href="#/markets">Back to Open Markets</a>' : '<a class="btn" href="#/markets">Back to Open Markets</a>') + '</div>';
    $("won").innerHTML = html;
  }

  /* ---------- my bets ---------- */
  function usdLine(n) {
    var u = about(n);
    if (u) return u;
    if (!CFG.wpmMint) return "USD shows at launch";
    return "";
  }
  function portBetHtml(b) {
    var href = "#/market/" + esc(b.marketId) + (b.status === "open" ? "" : "/result/" + b.round);
    var label, small;
    if (b.status === "open") {
      label = b.share != null ? pct(b.share) + "%" : money(b.amount);
      small = b.share != null ? "of the pool" : "waiting on a buy";
      if (b.potentialPayout) small = "Pays " + money(b.potentialPayout) + " if it wins";
    } else if (b.status === "won") {
      label = "+" + money(b.pnl);
      small = "won";
    } else if (b.status === "lost") {
      label = "Lost " + money(b.amount);
      small = b.winner ? esc(b.winner.name) + " bought" : "lost";
    } else if (b.status === "refunded") {
      label = "Refunded";
      small = "stake back";
    } else if (b.status === "held") {
      label = "Under review";
      small = "being checked";
    } else {
      label = b.status;
      small = "";
    }
    return '<a class="bl" href="' + href + '"><img class="ck" src="' + esc(b.image) + '" alt="" loading="lazy"><div class="tx"><b>' + esc(b.kol.name) + '</b> to buy ' + sym(b.symbol) + ' next<br>Round ' + b.round + ', ' + agoShort(b.placedAt) + (b.status === "open" ? ", " + money(b.amount) + " staked" : "") + '</div><div class="st ' + esc(b.status) + '">' + label + (small ? '<small>' + small + '</small>' : "") + '</div></a>';
  }
  async function loadRules() {
    if (!land.kols) {
      try { land.kols = await api("/api/kols"); } catch (e) { land.kols = window.WPM_KOLS || []; }
    }
    var kc = $("kol-count"); if (kc && land.kols) kc.textContent = land.kols.length;
  }
  async function loadPortfolio() {
    var sub = $("port-sub"), connect = $("port-connect"), body = $("port-body");
    var sum = $("port-sum"), openH = $("port-open-h"), openBox = $("port-open");
    var settledH = $("port-settled-h"), settledBox = $("port-settled"), empty = $("port-empty");
    document.title = "Portfolio | Wallet Prediction Market";
    if (!st.me || !st.me.wallet) {
      sub.textContent = "Connect your wallet to see your $WPM, open bets, and PnL.";
      connect.hidden = false;
      body.hidden = true;
      return;
    }
    connect.hidden = true;
    try {
      var p = await api("/api/me/portfolio");
      st.me.balance = p.balance;
      paintMe();
      var open = p.open || [], settled = p.settled || [];
      var any = open.length + settled.length;
      sub.textContent = any ? "" : "Your $WPM and bets will show up here.";
      body.hidden = false;
      var rows = "";
      if (p.balance != null) rows += '<div class="row"><span class="k">Balance</span><span class="v">' + fmt(p.balance) + ' $WPM<small>' + usdLine(p.balance) + '</small></span></div>';
      if (open.length) {
        var staked = open.reduce(function (n, b) { return n + b.amount; }, 0);
        rows += '<div class="row"><span class="k">Open bets</span><span class="v">' + money(staked) + '<small>' + open.length + (open.length === 1 ? " bet" : " bets") + '</small></span></div>';
      }
      if (p.pnl != null) {
        var up = p.pnl > 0, down = p.pnl < 0;
        var signed = (up ? "+" : "") + fmt(p.pnl) + " $WPM";
        rows += '<div class="row"><span class="k">PnL</span><span class="v' + (up ? " up" : down ? " down" : "") + '">' + signed + '<small>' + usdLine(Math.abs(p.pnl)) + '</small></span></div>';
      }
      sum.innerHTML = rows;
      openH.hidden = !open.length;
      openBox.hidden = !open.length;
      openBox.innerHTML = open.map(portBetHtml).join("");
      settledH.hidden = !settled.length;
      settledBox.hidden = !settled.length;
      settledBox.innerHTML = settled.map(portBetHtml).join("");
      empty.hidden = !!any;
    } catch (e) {
      body.hidden = true;
      connect.hidden = true;
      sub.textContent = e.offline ? "Betting is not open yet." : e.message;
    }
  }

  /* ---------- shared ---------- */
  function fillBars() {
    var bars = all(".bar i[data-w]");
    var reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    bars.forEach(function (el) { if (!el.style.width) el.style.width = reduce ? el.getAttribute("data-w") + "%" : "0%"; });
    requestAnimationFrame(function () { requestAnimationFrame(function () { bars.forEach(function (el) { el.style.width = el.getAttribute("data-w") + "%"; }); }); });
  }
  function route() {
    var h = location.hash || "#/", mm = h.match(/^#\/market\/([1-9A-HJ-NP-Za-km-z]{32,44})(\/result(?:\/(\d+))?)?/);
    var prev = st.view;
    if (mm) { st.view = mm[2] ? "won" : "market"; st.round = mm[3] ? Number(mm[3]) : null; if (st.m !== mm[1]) { st.detail = null; st.m = mm[1]; } }
    else if (h === "#/bets") { location.replace("#/portfolio"); return; }
    else if (h === "#/portfolio") st.view = "portfolio";
    else if (h === "#/rules" || h === "#how") st.view = "rules";
    else if (h === "#/markets") st.view = "list";
    else st.view = "home";
    document.body.dataset.view = st.view;
    all(".tabs .tab").forEach(function (t) { t.classList.toggle("on", t.getAttribute("data-tab") === (st.view === "home" ? "list" : st.view)); });
    all(".nav-link").forEach(function (t) { t.classList.toggle("on", t.getAttribute("data-nav") === st.view); });
    if (st.view === "home") { document.title = "Wallet Prediction Market"; loadHome(); }
    else if (st.view === "list") { document.title = "Open Markets | Wallet Prediction Market"; loadList(); }
    else if (st.view === "rules") { document.title = "Rules | Wallet Prediction Market"; loadRules(); }
    else if (st.view === "portfolio") loadPortfolio();
    else loadMarket(st.m);
    if (prev !== st.view || (st.view !== "list" && st.view !== "rules")) window.scrollTo(0, 0);
  }
  all("[data-back]").forEach(function (b) { b.addEventListener("click", function (e) { e.preventDefault(); location.hash = "#/markets"; }); });
  window.addEventListener("hashchange", route);
  var rt; window.addEventListener("resize", function () { clearTimeout(rt); rt = setTimeout(function () { if (st.view !== "list") drawChart(); }, 100); });
  document.addEventListener("keydown", function (e) { if (e.key === "Escape") closeSheet(); });

  /* live refresh: markets and the open market every 15 seconds; tracked buys every 5 */
  setInterval(function () {
    if (document.hidden || document.querySelector(".sheet-bg")) return;
    if (st.view === "list") loadList();
    else if (st.view === "home") loadHome();
    else if (st.view === "portfolio" && st.me && st.me.wallet) loadPortfolio();
    else if ((st.view === "market" || st.view === "won") && st.m && document.activeElement !== $("amt") && !st.busy) loadMarket(st.m, true);
  }, 15000);
  setInterval(function () {
    if (document.hidden) return;
    if (st.view === "list" || st.view === "home") loadBuys();
  }, 5000);
  loadBuys();
  var listTabs = $("list-tabs");
  if (listTabs) listTabs.addEventListener("click", function (e) {
    var b = e.target.closest("[data-list-pane]");
    if (!b) return;
    var pane = b.getAttribute("data-list-pane");
    document.body.setAttribute("data-list-pane", pane);
    all("#list-tabs [data-list-pane]").forEach(function (x) {
      var on = x === b;
      x.classList.toggle("on", on);
      x.setAttribute("aria-selected", on ? "true" : "false");
    });
  });

  async function refreshPrice() {
    if (!CFG.wpmMint) { CFG.wpmPriceUsd = null; CFG.wpmPriceAt = null; paintPrice(); return; }
    try {
      var p = await api("/api/price");
      CFG.wpmPriceUsd = (p && p.priceUsd > 0) ? p.priceUsd : null;
      CFG.wpmPriceAt = p && p.at ? p.at : null;
      paintMe();
      paintPrice();
      if (st.view === "list") loadList();
      else if (st.view === "market" && st.detail) renderBet();
      else if (st.view === "won") renderWon();
      else if (st.view === "portfolio" && st.me && st.me.wallet) loadPortfolio();
    } catch (e) { /* keep the last live price, or nothing */ }
  }
  if (CFG.wpmMint) { refreshPrice(); setInterval(refreshPrice, 30000); }


  /* ---------- theme ---------- */
  function theme() {
    try { if (localStorage.getItem("wpm-theme") === "light") return "light"; } catch (e) {}
    return document.documentElement.getAttribute("data-theme") === "light" ? "light" : "night";
  }
  function setTheme(t) {
    if (t === "light") document.documentElement.setAttribute("data-theme", "light");
    else document.documentElement.removeAttribute("data-theme");
    try { localStorage.setItem("wpm-theme", t === "light" ? "light" : "night"); } catch (e) {}
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", t === "light" ? "#F3F5FB" : "#050B1F");
    all("[data-theme-toggle]").forEach(function (b) {
      b.textContent = t === "light" ? "Night" : "Light";
      b.setAttribute("aria-label", t === "light" ? "Switch to night mode" : "Switch to light mode");
    });
    if (st.view === "market" || st.view === "won") drawChart();
    drawSampleChart();
  }
  all("[data-theme-toggle]").forEach(function (b) {
    b.addEventListener("click", function () { setTheme(theme() === "light" ? "night" : "light"); });
  });
  setTheme(theme());

  loadMe().then(route);
})();
