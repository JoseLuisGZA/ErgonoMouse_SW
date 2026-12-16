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
      if (url === "/api/ports") return json({ details });
      if (url === "/api/status") return json({
        mode: "portable", installer: { ready: true }, config: { ok: true },
        device: { ok: true, ports: Object.keys(details), details }
      });
      if (url === "/api/settings") return json({ settings: { edition: "free", controller_style: "knob" } });
      if (url === "/api/install" || url === "/api/serial/open") {
        targets.push([url, data.port]);
        if (url === "/api/serial/open" && failure === "unknown-device") {
          return route.fulfill({ status: 400, json: { error: "No verified controller response." } });
        }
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
    await page.click("#manualPort");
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
    await page.click("#manualPort");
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
    // Guided discovery: never select or open a device on enumeration alone.
    const guidedStart = targets.length;
    const writes = [];
    page.on("request", req => {
      const url = new URL(req.url()).pathname;
      if (req.method() !== "GET" && !["/api/serial/open", "/api/serial/close"].includes(url)) writes.push(url);
    });
    delete details.COM5;
    await page.goto("http://setup.test/");
    await page.waitForFunction(() => state.statusTimer !== null);
    const scan = async () => {
      await page.waitForFunction(() => !state.refreshing);
      await page.evaluate(() => refreshStatus(true));
    };
    assert.ok(await page.isHidden("#devicePort"));
    assert.equal(await port.inputValue(), "");
    await page.click('[data-go="1"]');
    await scan();
    assert.ok(await page.isHidden("#confirmDevice"), "one existing port is only a baseline");
    const board = { description: "Pro Micro", usb: "USB 1234:5678", serial: "A" };
    details.COM5 = board;
    details.COM6 = { description: "Other" };
    await scan();
    assert.match(await page.textContent("#connectionTitle"), /More than one/);
    delete details.COM6;
    await scan();
    assert.ok(await page.isHidden("#confirmDevice"), "do not guess by elimination");
    delete details.COM5;
    await scan();
    details.COM5 = board;
    await scan();
    assert.match(await page.textContent("#connectionDevice"), /Pro Micro · COM5/);
    await page.click("#rejectDevice");
    await scan();
    assert.ok(await page.isHidden("#confirmDevice"));
    delete details.COM5;
    await scan();
    details.COM5 = board;
    await scan();
    delete details.COM5;
    await scan();
    assert.ok(await page.isHidden("#confirmDevice"), "unplugging cancels the offer");
    details.COM5 = board;
    await scan();
    details.COM5 = { ...board, serial: "B" };
    await scan();
    assert.ok(await page.isHidden("#confirmDevice"), "changed identity invalidates offer");
    delete details.COM5;
    await scan();
    await page.click("#brandHome");
    details.COM5 = board;
    await page.waitForSelector("#confirmDevice"); // real timer on welcome
    assert.equal(await port.inputValue(), "");
    assert.equal(targets.length, guidedStart);
    failure = "unknown-device";
    await page.click("#confirmDevice");
    await page.waitForFunction(() => state.discovery.failed);
    assert.ok(await page.isHidden("#guidedTune"));
    assert.ok(await page.isEnabled("#connectContinue"), "new boards can use full setup");
    await page.click("#autoPort");
    assert.equal(await port.inputValue(), "");
    delete details.COM5;
    await scan();
    details.COM5 = board;
    await scan();
    failure = "";
    await page.click("#confirmDevice");
    await page.waitForSelector("#guidedTune");
    assert.match(await page.textContent("#connectionTitle"), /ErgonoMouse connected/);
    await page.click("#guidedTune");
    await page.waitForSelector("#applyTuning:enabled");
    assert.deepEqual(targets.slice(guidedStart), [["/api/serial/open", "COM5"], ["/api/serial/open", "COM5"]]);
    await page.click("#tuningBack");
    await page.waitForFunction(() => state.currentScreen === 1 && !state.session);
    assert.ok(await page.isHidden("#guidedTune"));
    assert.deepEqual(writes, [], "discovery and entering Tune must not install or save");
    assert.deepEqual(errors, []);
    console.log("PASS: guided discovery, decline, ambiguous and replaced devices, verification, session reuse, named picker, refresh, Tune readback, stale disconnect, Install, travel disconnect, selective writes, reconnect save, stale and failed saves, explicit Apply and Finish");
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
