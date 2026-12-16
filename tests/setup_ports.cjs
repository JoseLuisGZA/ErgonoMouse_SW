// Optional browser smoke: node tests/setup_ports.cjs (Playwright + Chromium).
// No server, hardware, or network access required.
const { chromium } = require("playwright");
const assert = require("node:assert/strict");
const path = require("node:path");

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(4000);
    const errors = [], targets = [], saves = [], tunes = [], keys = [];
    let session, currentPort;
    let live = true, replaced = false, finishes = 0;
    let failure = "";
    // Opening the same port again preserves RAM, not necessarily EEPROM.
    let runtime = { inverted: ["TZ"], swapGroups: false };
    let stored = runtime;
    const details = { COM1: { description: "Onboard" }, COM7: { description: "Pro Micro", usb: "USB 1234:5678" } };
    page.on("pageerror", e => errors.push(e.message));
    await page.route("**/*", route => {
      const req = route.request();
      const url = new URL(req.url()).pathname;
      if (["/", "/app.js", "/app.css"].includes(url)) {
        return route.fulfill({ path: path.join(__dirname, "../app/static", url === "/" ? "index.html" : url) });
      }
      const data = req.postDataJSON();
      const json = body => route.fulfill({ json: body });
      if (url === "/api/status") return json({
        mode: "portable", installer: { ready: true }, config: { ok: true },
        device: { ok: true, ports: Object.keys(details), details }
      });
      if (url === "/api/settings") return json({ settings: { edition: "free", controller_style: "knob" } });
      if (url === "/api/install" || url === "/api/serial/open") {
        targets.push([url, data.port]);
        session = "test-" + targets.length;
        currentPort = data.port;
        return json({ ok: true, port: currentPort, live: true, session });
      }
      if (url === "/api/setup/complete") finishes++;
      if (url.startsWith("/api/serial/")) {
        if (req.headers()["x-setup-session"] !== session) errors.push("missing session");
        if (url.endsWith("/output")) return json({ live, session, port: currentPort, lines: [], sequence: 0 });
        if (url.endsWith("/tune")) tunes.push([currentPort, data]);
        if (url.endsWith("/keymap") && data) keys.push(data);
        if (url.endsWith("/axis-mapping")) {
          const status = { ok: true, live, session: replaced ? "different-session" : session };
          if (!data) return json({ ...status, mapping: failure === "unknown" ? {} : runtime });
          saves.push(data);
          runtime = { inverted: data.inverted, swapGroups: data.swapGroups };
          const saveAcknowledged = data.save && failure !== "no-ack";
          if (saveAcknowledged) stored = runtime;
          const mapping = failure === "mismatch" ? { ...runtime, swapGroups: !runtime.swapGroups } : runtime;
          return json({ ...status, mapping, applied: true, saveAcknowledged, persistenceVerified: false });
        }
      }
      return json({ ok: true });
    });
    await page.goto("http://setup.test/");
    const port = page.locator("#devicePort");
    await page.waitForFunction(() => document.querySelector("#devicePort").options.length === 3);
    assert.equal(await port.inputValue(), "");
    assert.match(await port.textContent(), /COM7 · Pro Micro · USB 1234:5678/);
    await port.selectOption("COM7");
    await page.click("#refreshPorts");
    await page.waitForFunction(() => !state.refreshing);
    assert.equal(await port.inputValue(), "COM7");
    await page.click("#resumeTuning");
    await page.waitForSelector("#applyTuning:enabled");
    assert.ok(await port.isDisabled());
    await page.click(".axis-invert-grid label:first-child");
    await page.click("#applyTuning");
    await page.waitForFunction(() => !state.savingAxes);
    assert.deepEqual(saves, [false, true].map(save => ({ inverted: ["TX", "TZ"], swapGroups: false, save })));
    assert.deepEqual(tunes, []);
    await page.locator("#translationTune").press("ArrowRight");
    await page.waitForFunction(() => !state.savingAxes);
    assert.deepEqual(tunes, [["COM7", { movement: 6 }]]);
    live = false;
    await page.waitForSelector("#devicePort:enabled");
    assert.ok(await page.isDisabled("#applyTuning"));
    await page.evaluate(() => showScreen(4));
    await page.click("#installFirmware");
    await page.waitForSelector("#installContinue");
    assert.equal(await port.inputValue(), "");
    assert.ok(await page.isDisabled("#installContinue"));
    live = true;
    await port.selectOption("COM7");
    await page.click("#installContinue");
    await page.waitForSelector("#disconnectCalibration");
    assert.deepEqual(targets, [["/api/serial/open","COM7"], ["/api/install","COM7"], ["/api/serial/open","COM7"]]);
    await page.evaluate(async () => {
      state.motionStage = motionStages.findIndex(stage => stage.mode === "20");
      state.motionStageRunning = false;
      await startCurrentMotionStage();
    });
    await page.click("#disconnectCalibration");
    await page.waitForSelector("#devicePort:enabled");
    assert.match(await page.textContent("#calibrationConnectHelp"), /33 seconds/);
    delete details.COM7;
    stored = runtime = { inverted: ["TZ"], swapGroups: false };
    details.COM5 = { description: "Second controller" };
    await page.click("#refreshPorts");
    await page.waitForFunction(() => !state.refreshing);
    assert.equal(await port.inputValue(), "");
    assert.ok(await page.isDisabled("#connectCalibration"));
    await page.evaluate(() => showScreen(0));
    await port.selectOption("COM5");
    await page.click("#resumeTuning");
    await page.waitForSelector("#finishTuning:enabled");
    assert.equal(await page.inputValue("#translationTune"), "5");
    // A different controller: preview, disconnect without applying, reconnect.
    await page.click(".axis-invert-grid label:first-child");
    await page.waitForFunction(() => !state.savingAxes);
    const preview = { inverted: ["TX", "TZ"], swapGroups: false };
    assert.deepEqual(runtime, preview);
    assert.notDeepEqual(stored, preview);
    const oldSession = session;
    await page.click("#releasePort");
    await page.waitForSelector("#devicePort:enabled");
    await page.click("#tuningBack");
    await page.click("#resumeTuning");
    await page.waitForSelector("#finishTuning:enabled");
    assert.notEqual(session, oldSession);
    assert.ok(await page.isChecked('[data-axis-invert="TX"]'));
    replaced = true;
    await page.click("#finishTuning");
    await page.waitForFunction(() => !state.savingAxes);
    assert.equal(finishes, 0);
    assert.match(await page.textContent("#tuningStatus"), /session changed/);
    replaced = false;
    const before = saves.length;
    failure = "unknown";
    await page.click("#finishTuning");
    await page.waitForFunction(() => !state.savingAxes);
    assert.equal(finishes, 0);
    assert.equal(saves.length, before, "unknown axes must not be persisted");
    failure = "";
    runtime = stored;
    await page.click("#applyTuning");
    await page.waitForFunction(() => !state.savingAxes);
    assert.equal(saves.length, before, "stale UI must not overwrite changed flags");
    runtime = preview;
    for (failure of ["no-ack", "mismatch"]) {
      await page.click("#finishTuning");
      await page.waitForFunction(() => !state.savingAxes);
      assert.equal(finishes, 0, failure + " must not complete setup");
      assert.deepEqual(saves.at(-1), { ...preview, save: true });
      assert.equal(await page.evaluate(() => state.currentScreen), 6);
    }
    failure = "";
    const count = saves.length;
    await page.click("#finishTuning");
    await page.waitForFunction(() => state.currentScreen === 7);
    assert.deepEqual(tunes, [["COM7", { movement: 6 }]]);
    assert.equal(finishes, 1);
    assert.equal(saves.length, count + 1);
    assert.deepEqual(saves.at(-1), { ...preview, save: true });
    assert.deepEqual(stored, preview);
    assert.match(await page.textContent(".complete-screen .lead"), /power-cycle/i);
    await page.click("#readyFineTune");
    await page.waitForSelector("#applyTuning:enabled");
    await page.click("#applyTuning");
    await page.waitForFunction(() => !state.savingAxes);
    assert.equal(saves.length, count + 2, "Apply saves even with no new edits");
    assert.deepEqual(saves.at(-1), { ...preview, save: true });
    assert.deepEqual(tunes, [["COM7", { movement: 6 }]]);
    // Clean path: a new preview survives closing the port in RAM only.
    await page.click(".axis-invert-grid label:first-child");
    await page.waitForFunction(() => !state.savingAxes);
    const unsaved = runtime;
    assert.notDeepEqual(unsaved, stored);
    const lastSession = session;
    await page.click("#releasePort");
    await page.waitForSelector("#devicePort:enabled");
    await page.click("#tuningBack");
    await page.click("#readyFineTune");
    await page.waitForSelector("#finishTuning:enabled");
    assert.notEqual(session, lastSession);
    const reconnectCount = saves.length;
    await page.click("#finishTuning");
    await page.waitForFunction(() => state.currentScreen === 7);
    assert.equal(finishes, 2);
    assert.deepEqual(saves.slice(reconnectCount), [{ ...unsaved, save: true }]);
    assert.deepEqual(stored, unsaved);
    assert.deepEqual(tunes, [["COM7", { movement: 6 }]]);
    assert.deepEqual(keys, []);
    assert.deepEqual(errors, []);
    console.log("PASS: named picker, refresh, Tune readback, stale disconnect, Install, travel disconnect, selective writes, reconnect save, stale and failed saves, explicit Apply and Finish");
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
