/* Phantom and Solflare, straight from the injected providers. Sign in = sign one text message. */
(function () {
  var A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  function b58(bytes) {
    var digits = [0];
    for (var i = 0; i < bytes.length; i++) {
      var carry = bytes[i];
      for (var j = 0; j < digits.length; j++) { carry += digits[j] << 8; digits[j] = carry % 58; carry = (carry / 58) | 0; }
      while (carry) { digits.push(carry % 58); carry = (carry / 58) | 0; }
    }
    var out = "";
    for (var k = 0; k < bytes.length && bytes[k] === 0; k++) out += "1";
    for (var q = digits.length - 1; q >= 0; q--) out += A[digits[q]];
    return out;
  }

  var WALLETS = [
    { id: "phantom", name: "Phantom", color: "#AB9FF2",
      get: function () { return (window.phantom && window.phantom.solana && window.phantom.solana.isPhantom) ? window.phantom.solana : (window.solana && window.solana.isPhantom ? window.solana : null); },
      deeplink: function (u) { return "https://phantom.app/ul/browse/" + encodeURIComponent(u) + "?ref=" + encodeURIComponent(location.origin); },
      install: "https://phantom.app/download" },
    { id: "solflare", name: "Solflare", color: "#FFEF46",
      get: function () { return (window.solflare && window.solflare.isSolflare) ? window.solflare : null; },
      deeplink: function (u) { return "https://solflare.com/ul/v1/browse/" + encodeURIComponent(u) + "?ref=" + encodeURIComponent(location.origin); },
      install: "https://solflare.com/download" }
  ];

  async function connect(id) {
    var w = WALLETS.filter(function (x) { return x.id === id; })[0];
    var p = w && w.get();
    if (!p) throw new Error(w ? w.name + " is not installed here." : "Unknown wallet.");
    var res = await p.connect();
    var pk = (res && res.publicKey) || p.publicKey;
    if (!pk) throw new Error("The wallet did not share an address.");
    return { provider: p, address: pk.toString() };
  }

  async function signText(provider, text) {
    var bytes = new TextEncoder().encode(text);
    var out = await provider.signMessage(bytes, "utf8");
    var sig = out && out.signature ? out.signature : out;
    if (!(sig instanceof Uint8Array)) sig = new Uint8Array(sig);
    return b58(sig);
  }

  function fromB64(b64) { var bin = atob(b64), out = new Uint8Array(bin.length); for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; }
  /* the connected wallet whose address matches; the wallet signs and sends the transfer, the site never holds a key */
  function providerFor(address) {
    for (var i = 0; i < WALLETS.length; i++) {
      var p = WALLETS[i].get();
      if (p && p.publicKey && p.publicKey.toString() === address) return p;
    }
    return null;
  }
  async function sendTx(address, b64) {
    var p = providerFor(address);
    if (!p) throw new Error("Reconnect your wallet.");
    var bytes = fromB64(b64);
    var out = (p.isPhantom && p.request)
      ? await p.request({ method: "signAndSendTransaction", params: { message: b58(bytes) } })
      : await p.signAndSendTransaction(bytes);
    var sig = out && (out.signature || out);
    if (typeof sig !== "string") throw new Error("The wallet did not return a transaction.");
    return sig;
  }

  window.WPMWallet = { sendTx: sendTx, WALLETS: WALLETS, connect: connect, signText: signText, b58: b58 };
})();
