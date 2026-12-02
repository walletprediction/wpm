"""Screenshots of the running app (desktop and phone) plus an automated tells check.
Usage: python3 scripts/shots.py [base url, default http://localhost:8787]
Uses a throwaway ed25519 key in data/shots-key.hex as a fake Phantom so sign-in is real end to end."""
import asyncio, json, os, sys, urllib.request
from pathlib import Path
from playwright.async_api import async_playwright
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives import serialization

ROOT = Path(__file__).resolve().parent.parent
BASE = sys.argv[1] if len(sys.argv) > 1 else "http://localhost:8787"
OUT = ROOT / "shots"; OUT.mkdir(exist_ok=True)
A = ["--no-sandbox", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"]
B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"

kp = ROOT / "data" / "shots-key.hex"
if not kp.exists():
    kp.write_text(Ed25519PrivateKey.generate().private_bytes(serialization.Encoding.Raw, serialization.PrivateFormat.Raw, serialization.NoEncryption()).hex())
KEY = Ed25519PrivateKey.from_private_bytes(bytes.fromhex(kp.read_text()))
PUB = KEY.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
def b58(b):
    n = int.from_bytes(b, "big"); s = ""
    while n: n, r = divmod(n, 58); s = B58[r] + s
    return "1" * (len(b) - len(b.lstrip(b"\0"))) + s
ADDR = b58(PUB)

FAKE_PHANTOM = """(() => {
  const pk = { toString: () => "%s", toBase58: () => "%s" };
  window.phantom = { solana: { isPhantom: true, publicKey: null,
    connect: async function () { this.publicKey = pk; return { publicKey: pk }; },
    signMessage: async (bytes) => { const hex = await window.__wpmSign(Array.from(bytes)); return { signature: new Uint8Array(hex.match(/../g).map(h => parseInt(h, 16))) }; } } };
})();""" % (ADDR, ADDR)

TELLS = """() => {
  const out = [];
  document.querySelectorAll('body *').forEach(e => {
    const c = getComputedStyle(e);
    if (c.display === 'none' || !e.getClientRects().length) return;
    if (/gradient/.test(c.backgroundImage)) out.push('gradient ' + e.className);
    if (c.boxShadow !== 'none' && !e.classList.contains('cn')) out.push('shadow ' + e.className);
    if (c.textShadow !== 'none') out.push('textshadow ' + e.className);
    if (c.textTransform === 'uppercase') out.push('uppercase ' + e.className);
    if (/mono/i.test(c.fontFamily)) out.push('mono ' + e.className);
  });
  const t = document.body.innerText;
  if (/[\\u2012-\\u2015\\u00B7\\u2022]/.test(t)) out.push('dash or dot char in text');
  if (/ - /.test(t)) out.push('spaced hyphen');
  if (/\\b\\d+\\.\\s/.test(t) && /\\n\\s*\\d+\\.\\s/.test(t)) out.push('numbered list');
  const ov = [];
  document.querySelectorAll('body *').forEach(e => { const r = e.getBoundingClientRect(); if (r.width && r.right > innerWidth + 1 && getComputedStyle(e).position !== 'fixed') ov.push(e.className || e.tagName); });
  return { out: [...new Set(out)], overflow: [...new Set(ov)].slice(0, 6) };
}"""

def api(path):
    with urllib.request.urlopen(BASE + path) as r: return json.load(r)

async def settle(pg, ms=900):
    try: await pg.wait_for_load_state("networkidle", timeout=8000)
    except Exception: pass
    await pg.evaluate("document.fonts.ready")
    await pg.evaluate("""() => Promise.race([new Promise(r => setTimeout(r, 4000)), Promise.all([...document.images].map(i => i.complete ? 0 : new Promise(r => { i.onload = i.onerror = r; })))])""")
    await pg.wait_for_timeout(ms)

async def ctx_for(b, **kw):
    ctx = await b.new_context(**kw)
    await ctx.add_init_script(FAKE_PHANTOM)
    await ctx.expose_function("__wpmSign", lambda arr: KEY.sign(bytes(arr)).hex())
    return ctx

async def main():
    markets = api("/api/markets?sort=hot")
    hot = markets[0]["id"]
    settled = [m for m in api("/api/markets?status=settled")]
    won = settled[0]["id"] if settled else None
    report = {}
    async with async_playwright() as p:
        b = await p.chromium.launch(executable_path="/usr/bin/google-chrome", args=A)

        # desktop
        ctx = await ctx_for(b, viewport={"width": 1440, "height": 900}, device_scale_factor=2)
        pg = await ctx.new_page(); errs = []
        pg.on("pageerror", lambda e: errs.append(str(e))); pg.on("console", lambda m: errs.append(m.text) if m.type == "error" else None)
        await pg.goto(BASE + "/"); await settle(pg, 1500)
        await pg.screenshot(path=str(OUT / "desktop_home.png")); report["desktop_home"] = await pg.evaluate(TELLS)
        await pg.screenshot(path=str(OUT / "desktop_home_full.png"), full_page=True)
        await pg.click(f'.card[data-m="{hot}"]'); await settle(pg, 1500)
        await pg.screenshot(path=str(OUT / "desktop_market.png")); report["desktop_market"] = await pg.evaluate(TELLS)
        await pg.screenshot(path=str(OUT / "desktop_market_full.png"), full_page=True)
        # connect wallet through the real sign-in flow, then place a bet
        await pg.click("header [data-connect]"); await pg.wait_for_timeout(400)
        await pg.screenshot(path=str(OUT / "desktop_connect.png"))
        await pg.click('.wopt[data-w="phantom"]'); await pg.wait_for_selector(".sheet-bg", state="detached"); await settle(pg, 600)
        await pg.wait_for_selector("#outs .out")
        rows = await pg.query_selector_all("#outs .out")
        await rows[1].click(); await pg.click('#quick button[data-a="100"]'); await pg.wait_for_timeout(500)
        await pg.screenshot(path=str(OUT / "desktop_bet.png")); report["desktop_bet"] = await pg.evaluate(TELLS)
        await pg.click("#cta"); await pg.wait_for_selector(".toast"); await pg.wait_for_timeout(1200)
        await pg.screenshot(path=str(OUT / "desktop_bet_placed.png"))
        if won:
            await pg.goto(BASE + f"/#/market/{won}/result"); await settle(pg, 1500)
            await pg.screenshot(path=str(OUT / "desktop_won.png")); report["desktop_won"] = await pg.evaluate(TELLS)
        await pg.goto(BASE + "/#/bets"); await settle(pg, 1000)
        await pg.screenshot(path=str(OUT / "desktop_bets.png")); report["desktop_bets"] = await pg.evaluate(TELLS)
        report["desktop_errors"] = errs
        await ctx.close()

        # phone
        ctx = await ctx_for(b, viewport={"width": 390, "height": 844}, device_scale_factor=3, is_mobile=True, has_touch=True)
        pg = await ctx.new_page(); errs = []
        pg.on("pageerror", lambda e: errs.append(str(e))); pg.on("console", lambda m: errs.append(m.text) if m.type == "error" else None)
        await pg.goto(BASE + "/"); await settle(pg, 1500)
        await pg.screenshot(path=str(OUT / "phone_home.png")); report["phone_home"] = await pg.evaluate(TELLS)
        await pg.tap(f'.card[data-m="{hot}"] .card-q'); await settle(pg, 1500)
        await pg.screenshot(path=str(OUT / "phone_market.png")); report["phone_market"] = await pg.evaluate(TELLS)
        await pg.evaluate("location.hash = '#/'"); await settle(pg, 600)
        await pg.tap("[data-mobile-connect]"); await pg.wait_for_timeout(400)
        await pg.screenshot(path=str(OUT / "phone_connect.png"))
        await pg.tap('.wopt[data-w="phantom"]'); await pg.wait_for_selector(".sheet-bg", state="detached"); await settle(pg, 600)
        await pg.tap(f'.card[data-m="{hot}"] .card-q'); await settle(pg, 1200)
        await pg.evaluate("window.scrollTo(0, 420)"); await pg.wait_for_timeout(500)
        await pg.wait_for_selector("#outs .out")
        rows = await pg.query_selector_all("#outs .out")
        await rows[2].tap(); await pg.wait_for_timeout(300)
        await pg.evaluate("window.scrollTo(0, 420)")
        await pg.tap('#quick button[data-a="500"]'); await pg.wait_for_timeout(600)
        await pg.screenshot(path=str(OUT / "phone_sheet.png")); report["phone_sheet"] = await pg.evaluate(TELLS)
        if won:
            await pg.goto(BASE + f"/#/market/{won}/result"); await settle(pg, 1500)
            await pg.screenshot(path=str(OUT / "phone_won.png")); report["phone_won"] = await pg.evaluate(TELLS)
        await pg.goto(BASE + "/#/bets"); await settle(pg, 1000)
        await pg.screenshot(path=str(OUT / "phone_bets.png"))
        report["phone_errors"] = errs
        await ctx.close(); await b.close()
    print(json.dumps(report, indent=1))

asyncio.run(main())
