# Browser check that hostile coin names and symbols never run as script. Needs a throwaway server on port 8831 whose database holds a coin
# named like <img src=x onerror=window.__xss=1>. Run: python3 scripts/xss-check.py
import asyncio, json
from playwright.async_api import async_playwright
A = ["--no-sandbox", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"]
M = ["w6FCHtofEuKEj8hebwRcb4iyrj4JHCbFpCoeSAzpump", "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T"]
async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(args=A)
        pg = await b.new_page(viewport={"width": 1280, "height": 900})
        dialogs = []; pg.on("dialog", lambda d: (dialogs.append(d.message), asyncio.ensure_future(d.dismiss())))
        errs = []; pg.on("pageerror", lambda e: errs.append(str(e)))
        csp = []; pg.on("console", lambda m: csp.append(m.text) if "Content Security Policy" in m.text else None)
        for route in ["#/", "#/bets", "#/rules"] + ["#/market/" + m for m in M] + ["#/market/%s/result" % m for m in M]:
            await pg.goto("http://localhost:8831/" + route); await pg.wait_for_timeout(1500)
            flag = await pg.evaluate("window.__xss === undefined")
            injected = await pg.evaluate("document.querySelectorAll('img[onerror], svg[onload], body script:not([src])').length")
            text = (await pg.inner_text("body"))[:0]
            print(route[:30], "xss-flag-clean:", flag, "injected-elements:", injected)
        await pg.goto("http://localhost:8831/#/"); await pg.wait_for_timeout(1500)
        t = await pg.inner_text("body"); print("hostile text visible as plain text:", "<img src=x" in t or "onerror" in t)
        await pg.screenshot(path="/tmp/xss-home.png")
        print("dialogs:", dialogs, "pageerrors:", errs[:3], "csp console msgs:", len(csp))
        await b.close()
asyncio.run(main())
