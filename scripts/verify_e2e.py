"""Exercise the production build using an isolated, local-only demo server."""
import os
import subprocess
import tempfile
import time
import urllib.request
import xml.etree.ElementTree as ET
from contextlib import contextmanager
from pathlib import Path

from playwright.sync_api import Error, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
ART = ROOT / "artifacts"
BASE = "http://127.0.0.1:18086"
CUSTOM = "north-pole/sleigh-control"


def browser_for(playwright):
    failures = []
    for channel in ("chrome", "msedge", None):
        try:
            return playwright.chromium.launch(channel=channel, headless=True)
        except Error as exc:
            failures.append(str(exc))
    raise RuntimeError("\n".join(failures))


def check_width(page):
    size = page.evaluate("""() => [document.documentElement.scrollWidth,
                                document.body.scrollWidth, innerWidth]""")
    assert max(size[:2]) == size[2], f"Horizontal overflow: {size}"


def exercise(browser, mobile, errors):
    w, h = (390, 844) if mobile else (1440, 900)
    ctx = browser.new_context(viewport={"width": w, "height": h}, accept_downloads=True)
    page = ctx.new_page()
    page.set_default_timeout(45000)
    page.on("console", lambda msg: errors["console"].append(msg.text) if msg.type == "error" else None)
    page.on("pageerror", lambda err: errors["page"].append(str(err)))
    page.on("response", lambda r: errors["http"].append((r.url, r.status)) if r.status >= 400 else None)
    page.on("requestfailed", lambda r: errors["http"].append((r.url, r.failure)))
    page.goto(BASE, wait_until="networkidle")
    by_id = page.get_by_test_id
    preview = by_id("sweater-svg-preview").locator("svg")
    preview.wait_for()
    dial = by_id("ugliness-dial")
    assert dial.input_value() == "7"
    assert by_id("toggle-music").get_attribute("aria-pressed") == "false"
    assert "VERIFIED" in by_id("audit-chain-pill").inner_text()
    assert "ZERO SECRETS" in by_id("zero-secret-pill").inner_text()
    assert not by_id("provider-mismatch").count()
    assert set(by_id("repo-source").all_text_contents()) == {"DEMO FIXTURE"}
    assert by_id("visitor-counter").is_visible() and by_id("retro-marquee").is_visible()
    check_width(page)
    page.screenshot(path=ART / ("e2e-04-mobile.png" if mobile else "e2e-01-hero-sweater.png"))
    for level in range(1, 12):
        dial.fill(str(level))
        assert page.locator("output").inner_text() == str(level)
        check_width(page)
    assert "NUCLEAR GRANDMA" in page.locator(".dial").inner_text()
    for toggle in ("toggle-snow", "toggle-music"):
        before = by_id(toggle).get_attribute("aria-pressed")
        by_id(toggle).click()
        assert by_id(toggle).get_attribute("aria-pressed") != before
        by_id(toggle).click()
    assert page.locator("tbody tr").count() == 10
    if not mobile:
        page.screenshot(path=ART / "e2e-02-dial-11-checks.png", full_page=True)
    by_id("repo-input").fill(CUSTOM)
    by_id("audit-repo-btn").click()
    by_id("selected-repo").filter(has_text=CUSTOM).wait_for()
    check_width(page)
    version = by_id("sweater-svg-preview").get_attribute("data-version")
    assert version and version in preview.locator("metadata").text_content()
    preview_xml = preview.evaluate("el => el.outerHTML")
    with page.expect_download() as download:
        by_id("download-sweater-btn").click()
    assert download.value.suggested_filename == "sweater_north-pole_sleigh-control.svg"
    svg = ET.parse(download.value.path()).getroot()
    assert svg.attrib["viewBox"] == "0 0 880 620"
    assert CUSTOM in "".join(svg.itertext())
    assert version in svg.find("{*}metadata").text
    assert svg.find("{*}metadata").text == ET.fromstring(preview_xml).find("{*}metadata").text
    assert not svg.findall(".//{*}script")
    by_id("tab-approvals").click()
    assert not page.locator(".key").count()
    check_width(page)
    action = page.locator(".queue article").filter(has_text=CUSTOM).nth(int(mobile))
    action.locator("summary").click()
    check_width(page)
    action.get_by_test_id("approve").click()
    action.get_by_text("EXECUTED", exact=True).wait_for()
    check_width(page)
    by_id("tab-architecture").click()
    by_id("reverify-btn").click()
    by_id("status-toast").filter(has_text="high-water mark").wait_for()
    check_width(page)
    if not mobile:
        after_verify = []
        page.on("request", lambda req: after_verify.append(req.url))
        page.once("dialog", lambda dialog: dialog.dismiss())
        page.get_by_role("button", name="Reset demo").click()
        assert not after_verify, after_verify
        by_id("status-toast").click()
        page.evaluate("window.scrollTo(0,0)")
        page.screenshot(path=ART / "e2e-03-approvals-ledger.png", full_page=True)
    by_id("tab-judge").click()
    preview.wait_for()
    check_width(page)
    # Exercise both card labels and the alert without contacting a live provider.
    snapshot = ctx.request.get(BASE + "/api/state").json()
    snapshot.update(providerMismatch=True, snapshotSource="mixed")
    snapshot["repos"][0]["source"] = "github"
    page.route("**/api/state", lambda route: route.fulfill(json=snapshot))
    page.reload(wait_until="networkidle")
    by_id("provider-mismatch").wait_for()
    assert set(by_id("repo-source").all_text_contents()) == {"GITHUB LIVE", "DEMO FIXTURE"}
    check_width(page)
    ctx.close()
    print(f"PASS {w}x{h} | levels 1-11 | 0 overflow | audit, SVG, approval, ledger")


@contextmanager
def demo_server(work, public=False):
    # Limit inheritance so even credentials under arbitrary host names stay out.
    keep = {"PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "TMP", "TEMP", "TMPDIR"}
    env = {k: v for k, v in os.environ.items() if k.upper() in keep}
    data = work / ("public" if public else "local")
    env.update(SWEATER_MODE="demo", SWEATER_PUBLIC_VIEW="1" if public else "0",
               HOST="127.0.0.1", PORT="18086", SWEATER_DATA_DIR=str(data))
    server = subprocess.Popen(["node", "dist/server/server/index.js"], cwd=ROOT, env=env)
    try:
        for _ in range(300):
            if server.poll() is not None:
                raise RuntimeError("Demo server exited before startup")
            try:
                with urllib.request.urlopen(BASE + "/api/health", timeout=1) as response:
                    if b"SANDBOX DEMO" in response.read() and (data / "operator.key").exists():
                        break
            except OSError:
                pass
            time.sleep(.15)
        else:
            raise RuntimeError("Isolated demo server did not start on port 18086")
        yield data
    finally:
        server.terminate()
        try:
            server.wait(timeout=10)
        except subprocess.TimeoutExpired:
            server.kill()
            server.wait(timeout=10)


def check_public_unlock(browser, data, errors):
    context = browser.new_context()
    try:
        page = context.new_page()
        page.set_default_timeout(45000)
        page.on("pageerror", lambda err: errors["page"].append(str(err)))
        page.on("console", lambda msg: errors["console"].append(msg.text) if msg.type == "error" else None)
        page.on("response", lambda r: errors["http"].append((r.url, r.status)) if r.status >= 400 else None)
        page.on("requestfailed", lambda r: errors["http"].append((r.url, r.failure)))
        page.goto(BASE, wait_until="networkidle")
        state = context.request.get(BASE + "/api/state").json()
        assert state["operatorRequired"] and not state["auditNeedsKey"]
        path = BASE + "/api/actions/" + state["actions"][0]["id"] + "/approve"
        denied = context.request.post(path)
        assert denied.status == 401 and denied.json()["error"] == "OPERATOR_KEY_REQUIRED"
        page.get_by_test_id("tab-approvals").click()
        page.locator(".key summary").click()
        page.get_by_label("Operator key").fill((data / "operator.key").read_text().strip())
        page.get_by_role("button", name="Unlock", exact=True).click()
        with page.expect_response(path) as approved:
            page.get_by_test_id("approve").first.click()
        assert approved.value.status == 200
        page.get_by_text("EXECUTED", exact=True).first.wait_for()
        page.reload(wait_until="networkidle")
        page.get_by_test_id("tab-approvals").click()
        assert "unlock" in page.locator(".key summary").inner_text()
        print("PASS public view | 401 before unlock | 200 after unlock | reload clears key")
    finally:
        context.close()


def run(work):
    for key in ("TMP", "TEMP", "TMPDIR"):
        os.environ[key] = str(work)
    errors = {"console": [], "page": [], "http": []}
    with sync_playwright() as playwright:
        browser = browser_for(playwright)
        try:
            with demo_server(work):
                for mobile in (False, True):
                    exercise(browser, mobile, errors)
            with demo_server(work, public=True) as data:
                check_public_unlock(browser, data, errors)
        finally:
            browser.close()
    assert not any(errors.values()), errors
    print("SWEATERCLAUS_E2E_PASS | 0 console errors | 0 page errors | 0 HTTP failures | 4 screenshots")


if __name__ == "__main__":
    ART.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=ART, prefix="e2e-") as folder:
        run(Path(folder))
