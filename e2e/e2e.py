# Browser test against the real local Rex server. It creates a session named rexweb-e2e, exercises
# splits, tabs, renames, close/undo and a proxy restart, then closes the session.
# Run: uv run --with playwright python e2e/e2e.py [screenshot-dir]

import subprocess, sys, time, os
from playwright.sync_api import sync_playwright
APP = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SHOTS = sys.argv[1] if len(sys.argv) > 1 else "."
env = dict(os.environ, PORT="7699", REX_WEB_TOKEN="testtoken123")
def start_proxy():
    p = subprocess.Popen(["node", "server.js"], cwd=APP, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    p.stdout.readline(); p.stdout.readline(); return p
proxy = start_proxy()
def step(name, ok): print(("PASS " if ok else "FAIL ") + name); return ok
try:
  with sync_playwright() as pw:
    b = pw.chromium.launch(); pg = b.new_page(viewport={"width": 1280, "height": 760})
    errors = []
    pg.on("pageerror", lambda e: errors.append(str(e)))
    pg.on("console", lambda m: m.type == "error" and errors.append(m.text))
    writes = []  # terminal.write calls the page sends, to catch replies nobody typed
    pg.on("websocket", lambda ws: ws.on("framesent", lambda f: isinstance(f, str) and '.terminal.write"' in f and writes.append(f)))
    def wait_text(t, timeout=6000):
        try: pg.wait_for_function("t => [...rexWeb.panes.values()].some(p => bufferText(p).includes(t))", arg=t, timeout=timeout); return True
        except Exception: return False
    def typeline(s): pg.keyboard.type(s); pg.keyboard.press("Enter")

    # Collects notifications instead of showing them.
    pg.add_init_script("window.notes = []; window.Notification = class { static permission = 'granted'; static requestPermission() { return Promise.resolve('granted'); } constructor(title, o) { notes.push({ title, ...o }); } close() {} };")
    pg.add_init_script("window.bufferText = p => { const b = p.term.buffer.active; let s = ''; for (let i = 0; i < b.length; i++) s += (b.getLine(i)?.translateToString(true) ?? '') + '\\n'; return s; }")
    pg.goto("http://localhost:7699/#token=testtoken123")
    pg.wait_for_selector("#conn[data-state=connected]", timeout=5000)
    pg.wait_for_selector(".session-label", timeout=5000)
    before = pg.locator(".session").count()
    pg.click(".sidebar-head [data-action=new-session]")
    pg.wait_for_function(f"document.querySelectorAll('.session').length > {before}", timeout=5000)
    step("new session appears", True); pg.wait_for_timeout(600)
    sess = pg.locator(".session", has=pg.locator(".tab[aria-current=page]"))
    sess.locator(".session-label").dblclick()
    pg.keyboard.type("rexweb-e2e"); pg.keyboard.press("Enter")
    pg.wait_for_selector(".session-label:has-text('rexweb-e2e')", timeout=5000)
    step("rename session", True)
    sess = pg.locator(".session", has=pg.locator(".session-label", has_text="rexweb-e2e"))
    pg.wait_for_timeout(800); pg.locator(".pane:not([hidden]) .pane-body").first.click()
    typeline("echo ONE_$((1+1))"); step("type in new session", wait_text("ONE_2"))
    # A program turns on focus reporting and asks for device attributes and the cursor position.
    # Rex answers those itself, so the page must not send replies of its own.
    pg.wait_for_timeout(300); before = len(writes)
    sid = pg.evaluate("[...rexWeb.panes.values()].find(p => !p.el.hidden).sessionId")
    subprocess.run(["rex", "send", "-s", sid, "--", "printf '\\033[?1004h\\033[c\\033[6n'; sleep 1; printf '\\033[?1004l'; echo QUERIES_DONE"], check=True)
    subprocess.run(["rex", "send-key", "-s", sid, "enter"], check=True)
    ok = wait_text("QUERIES_DONE", 6000)
    step(f"no automatic replies sent ({len(writes) - before} writes)", ok and len(writes) == before)

    pg.click("#split-right"); pg.wait_for_function("document.querySelectorAll('.pane:not([hidden])').length === 2", timeout=5000)
    pg.wait_for_timeout(1000); typeline("echo TWO_$((2+2))"); step("split right + type in new pane", wait_text("TWO_4"))
    pg.click("#split-down"); pg.wait_for_function("document.querySelectorAll('.pane:not([hidden])').length === 3", timeout=5000)
    pg.wait_for_timeout(1200); pg.screenshot(path=f"{SHOTS}/splits.png")
    step("split down -> 3 panes", True)

    pg.click("#close-pane"); pg.wait_for_function("document.querySelectorAll('.pane:not([hidden])').length === 2", timeout=5000)
    pg.click("#message button:has-text('Undo')"); pg.wait_for_function("document.querySelectorAll('.pane:not([hidden])').length === 3", timeout=5000)
    step("close pane + undo", True)

    focused = "[...rexWeb.panes.values()].find(p => p.el.classList.contains('focused'))?.blockId"
    a = pg.evaluate(focused); pg.keyboard.press("Alt+ArrowLeft"); pg.wait_for_timeout(300)
    b_ = pg.evaluate(focused); pg.keyboard.press("Alt+ArrowRight"); pg.wait_for_timeout(300)
    c = pg.evaluate(focused)
    step("Alt+arrows move between panes", None not in (a, b_) and a != b_ and c != b_)
    pg.keyboard.press("Alt+Shift+Equal"); pg.wait_for_function("document.querySelectorAll('.pane:not([hidden])').length === 4", timeout=5000)
    pg.wait_for_timeout(800); pg.keyboard.press("Control+Shift+KeyW")
    pg.wait_for_function("document.querySelectorAll('.pane:not([hidden])').length === 3", timeout=5000)
    step("Alt+Shift+= splits, Ctrl+Shift+W closes", True)

    sess.locator(".session-row").hover(); sess.locator(".session-row button[title^='New tab']").click()
    pg.wait_for_function("[...document.querySelectorAll('.session')].find(s => s.innerText.includes('rexweb-e2e')).querySelectorAll('.tab').length === 2", timeout=5000)
    step("new tab", pg.locator(".pane:not([hidden])").count() == 1)
    pg.wait_for_timeout(800)
    tab = sess.locator(".tab[aria-current=page]"); tab.dblclick()
    pg.keyboard.type("build"); pg.keyboard.press("Enter")
    pg.wait_for_selector(".tab:has-text('build')", timeout=5000); step("rename tab", True)

    # A program in a pane of the other tab sends a desktop notification (OSC 9).
    hidden = pg.evaluate("sid => [...rexWeb.panes.values()].find(p => p.el.hidden && p.sessionId === sid).blockId", sid)  # only this test's session
    subprocess.run(["rex", "send-key", "-s", sid, "-b", hidden, "ctrl+u"], check=True)  # the cursor-position reply above leaves text on the line
    subprocess.run(["rex", "send", "-s", sid, "-b", hidden, "printf '\\033]9;e2e-note\\a'"], check=True)
    subprocess.run(["rex", "send-key", "-s", sid, "-b", hidden, "enter"], check=True)
    try: pg.wait_for_function("notes.some(n => n.body.includes('e2e-note'))", timeout=5000); noted = True
    except Exception: noted = False
    step("notification from a pane in another tab", noted and sess.locator(".tab .attention").count() == 1)
    pg.keyboard.press("Control+Shift+Tab"); pg.wait_for_timeout(500)
    step("Ctrl+Shift+Tab goes to it and clears the dot",
         "build" not in sess.locator(".tab[aria-current=page]").inner_text() and sess.locator(".tab .attention").count() == 0)
    pg.keyboard.press("Control+Tab"); pg.wait_for_selector(".tab[aria-current=page]:has-text('build')", timeout=3000)
    step("Ctrl+Tab comes back", True)

    pg.locator(".pane:not([hidden]) .pane-body").first.click()
    typeline("sleep 2; echo AFTER_$((3+3))")
    time.sleep(0.3); proxy.kill(); proxy.wait()
    pg.wait_for_selector("#conn[data-state=reconnecting]", timeout=5000); step("shows reconnecting", True)
    time.sleep(3); proxy = start_proxy()
    pg.wait_for_selector("#conn[data-state=connected]", timeout=10000); step("control reconnects", True)
    ok = wait_text("AFTER_6", 8000)
    txt = pg.evaluate("[...rexWeb.panes.values()].map(bufferText).join('\\n')")
    step(f"output produced during the outage arrives (count={txt.count('AFTER_6')})", ok and txt.count("AFTER_6") == 1)
    pg.wait_for_timeout(500); pg.locator(".pane:not([hidden]) .pane-body").first.click(); typeline("echo BACK_$((4+4))"); step("typing after reconnect", wait_text("BACK_8"))
    pg.screenshot(path=f"{SHOTS}/after-reconnect.png")


    sess.locator(".session-row").hover(); sess.locator(".session-row button[title='Close session']").click()
    pg.wait_for_function("![...document.querySelectorAll('.session-label')].some(s => s.innerText.includes('rexweb-e2e'))", timeout=5000)
    pg.click("#message button:has-text('Undo')")
    pg.wait_for_selector(".session-label:has-text('rexweb-e2e')", timeout=5000); step("close session + undo", True)
    # Rex keeps a session whose last tab closes; the page must keep working and show it as empty.
    first = sess.locator(".tab-row").first; first.hover(); first.locator("button[title='Close tab']").click()
    pg.wait_for_function("[...document.querySelectorAll('.session')].find(s => s.innerText.includes('rexweb-e2e')).querySelectorAll('.tab').length === 1", timeout=5000)
    sess.locator(".tab").first.click()
    pg.wait_for_function("[...rexWeb.panes.values()].some(p => !p.el.hidden && p.term && !p.queue)", timeout=8000)  # drawn and connected
    pg.locator(".pane:not([hidden]) .pane-body").first.click(); typeline("exit")
    try: sess.locator(".no-tabs").wait_for(timeout=5000); empty = True
    except Exception: empty = False
    step("last tab's shell exits: session shows No tabs, no dead pane left",
         empty and pg.locator(".pane:not([hidden])[data-state=closed]").count() == 0 and not any("Cannot read" in e for e in errors))
    sess.locator(".session-row").hover(); sess.locator(".session-row button[title='Close session']").click()
    pg.wait_for_function("![...document.querySelectorAll('.session-label')].some(s => s.innerText.includes('rexweb-e2e'))", timeout=5000)
    step("final cleanup close", True)
    print("errors:", errors)
    b.close()
finally:
    proxy.kill()
