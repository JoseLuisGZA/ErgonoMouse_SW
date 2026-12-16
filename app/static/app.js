let motionStages = [];
const SERIAL_POLL_INTERVAL_MS = 16;

function buildMotionStages() {
  const settings = settingsFromForm();
  const stages = [];
  const controls = [];
  if (settings.base_variant === "six_keys") {
    [10, 16, 14, 1, 0, 15].forEach((pin, index) => controls.push({ index, label: `Key ${index + 1} · D${pin}` }));
  }
  if (["buttons", "full"].includes(settings.control_variant)) {
    const offset = controls.length;
    const labels = settings.controller_buttons_mode === "kill"
      ? ["Rotation lock · D5", "Movement lock · D7"]
      : ["Top shortcut 1 · D5", "Top shortcut 2 · D7"];
    labels.forEach((label, index) => controls.push({ index: offset + index, label }));
  }
  if (controls.length) {
    stages.push({ autoStart: true, kind: "buttons", mode: "1", controls, title: "Press every key", help: "Press and release each key once. Detected keys turn green automatically.", done: "All keys detected", wait: 0 });
  }
  if (["wheel", "full"].includes(settings.control_variant)) {
    stages.push({ autoStart: true, mode: "9", title: "Turn the wheel both ways", help: "Rotate the wheel clockwise and counter-clockwise, then confirm both directions respond.", done: "Wheel responds both ways", wait: 0 });
  }
  if (["buttons", "full"].includes(settings.control_variant) && settings.controller_buttons_mode === "kill") {
    stages.push({ autoStart: true, mode: "6", title: "Try the precision buttons", help: "Hold Rotation lock for translation only, or Movement lock for rotation only. Double-click either button to toggle one-axis-only precision for its remaining motion group.", done: "Both locks work", wait: 0 });
  }
  stages.push(
    { autoStart: false, mode: "11", title: "Find the centre", help: "Take your hand off the controller. It will measure its resting position and idle noise.", start: "Find centre", done: "Centre found", wait: 2600 },
    { autoStart: false, mode: "20", title: "Capture full travel", help: "Take your time for 30 seconds. Push, pull, twist, and tilt fully in every direction, reaching full travel. Disconnect cannot cancel capture; reconnect after about 33 seconds from start.", start: "Start 30-second check", done: "Travel captured", wait: 32500 },
    { autoStart: true, mode: "4", title: "Verify all six motions", help: "Check move left/right, forward/back, up/down, and rotation around all three axes.", done: "All motions work", wait: 0 },
  );
  return stages;
}

const state = {
  currentScreen: 0,
  status: null,
  configured: false,
  canTune: false,
  installed: false,
  installing: false,
  completed: false,
  session: null,
  connecting: false,
  settingsReady: false,
  travelUntil: 0,
  savingAxes: false,
  refreshing: false,
  disconnecting: false,
  discovery: { candidate: "", ambiguous: false, manual: false, failed: false },
  serialSequence: 0,
  serialTimer: null,
  serialPollInFlight: false,
  statusTimer: null,
  installProgressTimer: null,
  motionStage: 0,
  motionStageRunning: false,
  motionStageActivating: false,
  connectedForCalibration: false,
  detectedControls: new Set(),
  tuningBackScreen: 5,
  autoConnecting: false,
  autoConnectAttempted: false,
  telemetry: { translation: [0, 0, 0], rotation: [0, 0, 0], keys: [], wheel: 0 },
  keyMapping: [],
  axisMapping: { inverted: [], swapGroups: false },
  inspectMode: new URLSearchParams(window.location.search).has("inspect"),
};

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const escapeHtml = (value) => String(value)
  .replaceAll("&", "&amp;")
  .replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;")
  .replaceAll("'", "&#039;");

function toast(message, isError = false) {
  const element = $("#toast");
  element.textContent = message;
  element.classList.toggle("error", isError);
  element.classList.add("visible");
  window.clearTimeout(toast.timer);
  toast.timer = window.setTimeout(() => element.classList.remove("visible"), 4200);
}

async function request(path, options = {}) {
  const session = path.startsWith("/api/serial/") ? state.session : null;
  const response = await fetch(path, {
    ...(path.startsWith("/api/serial/") && { signal: AbortSignal.timeout(path.includes("/output") ? 4000 : 12000) }),
    headers: { "Content-Type": "application/json", ...(session && { "X-Setup-Session": session }) },
    ...options,
  });
  const payload = await response.json();
  if (session && path !== "/api/serial/close" && (session !== state.session || (payload.session && payload.session !== session))) throw new Error("Controller session changed.");
  if (!response.ok) throw new Error(payload.error || `Request failed (${response.status})`);
  return payload;
}

function showScreen(index, updateHistory = true) {
  const bounded = Math.max(0, Math.min(7, Number(index)));
  const previous = state.currentScreen;
  state.currentScreen = bounded;
  $$(".setup-screen").forEach((screen) => {
    const active = Number(screen.dataset.screen) === bounded;
    screen.classList.toggle("active", active);
    screen.setAttribute("aria-hidden", String(!active));
  });
  $$("[data-rail-step]").forEach((item) => {
    const step = Number(item.dataset.railStep);
    item.classList.toggle("active", step === bounded);
    item.classList.toggle("complete", step < bounded || (step === 7 && state.completed));
  });
  $("#mobileProgressBar").style.width = `${bounded === 0 ? 0 : (bounded / 7) * 100}%`;
  if (updateHistory) window.history.replaceState(null, "", bounded ? `#step-${bounded}` : "#welcome");
  if (bounded !== 1) clearSuggestion();
  if (bounded === 0) state.discovery.manual = false;
  updateActionAvailability();
  if (bounded === 1 || bounded === 4) refreshStatus(true);
  if (bounded === 5) {
    if (previous !== 5) state.autoConnectAttempted = false;
    prepareMotionConnection();
  }
  if (bounded === 4) updateReview();
  if (bounded === 6) updateTuningAvailability();
  window.scrollTo({ top: 0, behavior: "smooth" });
  const heading = $(`.setup-screen[data-screen="${bounded}"] h1`);
  if (heading) {
    heading.tabIndex = -1;
    window.setTimeout(() => heading.focus({ preventScroll: true }), 120);
  }
}

function settingsFromForm() {
  const edition = document.querySelector('input[name="edition"]:checked').value;
  return {
    edition,
    controller_style: $("#controllerStyle").value,
    handedness: edition === "free" ? "symmetric" : $("#handedness").value,
    base_variant: edition === "free" ? "simple" : $("#baseVariant").value,
    control_variant: edition === "free" ? "simple" : $("#controlVariant").value,
    controller_buttons_mode: $("#buttonMode").value,
    wheel_axis: Number($("#wheelAxis").value),
    led_ring_enabled: false,
    led_count: 24,
    progmode_enabled: true,
    exclusive_mode: $("#exclusiveMode").checked,
    priority_z: $("#exclusiveMode").checked,
  };
}

function applySettings(settings) {
  const edition = document.querySelector(`input[name="edition"][value="${settings.edition}"]`);
  const shape = document.querySelector(`input[name="controllerStyleChoice"][value="${settings.controller_style}"]`);
  if (edition) edition.checked = true;
  if (shape) shape.checked = true;
  $("#controllerStyle").value = settings.controller_style;
  $("#handedness").value = settings.handedness;
  $("#baseVariant").value = settings.base_variant;
  $("#controlVariant").value = settings.control_variant;
  $("#buttonMode").value = settings.controller_buttons_mode;
  $("#wheelAxis").value = String(settings.wheel_axis);
  $("#exclusiveMode").checked = settings.exclusive_mode;
  updateVariantUI(false);
}

function checkTemplate(label, ok, detail) {
  return `<div class="${ok ? "ok" : "warn"}"><b>${ok ? "✓" : "!"} ${escapeHtml(label)}</b><small>${escapeHtml(detail)}</small></div>`;
}

function renderStatus(data) {
  const oldDevice = selectedDevice();
  const previous = state.status?.device.details;
  state.status = data;
  const portable = data.mode === "portable";
  const installReady = portable ? data.installer.ready : data.platformio.ok;
  const ports = data.device.ports || [];

  $("#checks").innerHTML = [
    checkTemplate("Setup app", true, portable ? "Portable edition" : `Python ${data.python.version}`),
    checkTemplate(portable ? "Verified firmware" : "Build tools", installReady, portable ? `${data.installer.variantCount} variants ready` : (data.platformio.version || "PlatformIO missing")),
    checkTemplate("Configuration", data.config.ok, data.config.ok ? "Saved locally" : "Created before installation"),
    checkTemplate("Serial ports", data.device.ok, data.device.ok ? ports.join(", ") : "Not connected"),
  ].join("");

  state.configured = data.config.ok;
  populatePorts(ports, oldDevice);
  discoverPort(previous, oldDevice);
  configureInstallMode(portable);
  updateActionAvailability();
}

function clearSuggestion() {
  state.discovery.candidate = "";
  state.discovery.ambiguous = false;
}

// Only an observed arrival is a suggestion. The first snapshot is a baseline,
// even with just one port. Never replace a pending choice under the pointer.
function discoverPort(previous, selected) {
  const discovery = state.discovery;
  const { details, ports } = state.status.device;
  if (!previous || state.currentScreen > 1 || selected.port || discovery.manual || state.inspectMode) {
    clearSuggestion();
    if (!selectedDevice().port) discovery.failed = false;
    return;
  }
  const pending = discovery.candidate;
  const added = ports.filter(port => !Object.hasOwn(previous, port));
  if (pending && JSON.stringify(details[pending]) !== JSON.stringify(previous[pending])) {
    clearSuggestion();
    discovery.ambiguous = Boolean(details[pending] || added.length);
  } else if (added.length) {
    discovery.ambiguous = Boolean(pending || added.length > 1);
    discovery.candidate = discovery.ambiguous ? "" : added[0];
  }
  if (state.currentScreen === 0 && (discovery.candidate || discovery.ambiguous)) showScreen(1);
}

function renderConnection(port) {
  const { manual, candidate, ambiguous, failed } = state.discovery;
  const live = state.connectedForCalibration;
  const busy = state.connecting;
  const guided = state.currentScreen <= 1 && !manual && !port;
  $("#manualPort").hidden = !guided;
  $("#portTools").hidden = guided;
  $("#autoPort").hidden = state.currentScreen > 1 || guided || live || busy;
  if (state.currentScreen > 1) return;
  $("#welcomeGuide").textContent = port
    ? "Port selected. Connect to check the controller or continue with a new installation."
    : "Plug in your controller. Already plugged in? Unplug it, wait a moment, then reconnect it.";
  const name = port || candidate;
  const info = state.status?.device.details[name];
  let title = "Waiting for a device…";
  let hint = "Already plugged in? Unplug it, wait a moment, then reconnect it.";
  if (busy) {
    title = state.disconnecting ? "Disconnecting…" : "Checking firmware…";
    hint = "Keep the controller plugged in.";
  } else if (live) {
    title = "ErgonoMouse connected";
    hint = "Firmware recognized. You can tune without reinstalling.";
  } else if (port) {
    title = failed ? "Couldn’t verify this controller" : "Port selected";
    hint = failed ? "Check the cable and close other serial apps, then retry. For a new board, continue with setup."
      : "Check the firmware to fine-tune, or continue with setup for a new controller.";
  } else if (manual) {
    title = "Choose your controller in the Port menu above";
    hint = "If you’re unsure, unplug it and look for the port that returns when you reconnect.";
  } else if (ambiguous) {
    title = "More than one device may have changed";
    hint = "Unplug just the controller, wait a moment, then reconnect it. Or choose a port manually.";
  } else if (candidate) {
    title = info.usb ? "New USB device detected" : "New serial port detected";
    hint = "Is this the controller you just plugged in?";
  }
  $("#connectGuide").textContent = live ? "Your controller is ready to tune."
    : "Use a USB data cable. Checking the device won’t install firmware.";
  $("#connectStage").classList.toggle("detected", live);
  $("#connectionTitle").textContent = title;
  $("#connectionHint").textContent = hint;
  $("#connectionDevice").hidden = !name;
  const description = info?.description || "";
  $("#connectionDevice").textContent = description.endsWith(`(${name})`) || description === name
    ? description : [description, name].filter(Boolean).join(" · ");
  $("#connectionTick").hidden = !live || busy;
  $("#connectionSpinner").hidden = !busy && Boolean(name || manual || ambiguous);
  $("#confirmDevice").hidden = !name || live || busy;
  $("#confirmDevice").textContent = candidate ? "Yes, use this device" : failed ? "Try again" : "Check firmware";
  $("#rejectDevice").hidden = !candidate;
  $("#guidedTune").hidden = !live || busy;
  $("#connectContinue").disabled = !port || busy;
  $("#connectContinue").hidden = !port || busy;
  $("#connectContinue").classList.toggle("primary-button", !live);
  $("#connectContinue").classList.toggle("secondary-button", live);
  $("#connectContinue").textContent = live ? "Set up again" : "Continue with setup →";
  $("#refreshStatus").hidden = busy || Boolean(name);
}

async function confirmDevice() {
  if (state.currentScreen !== 1 || state.connecting || state.connectedForCalibration) return;
  const discovery = state.discovery;
  if (discovery.candidate) {
    $("#devicePort").value = discovery.candidate;
    $("#bootloaderPort").checked = false;
    clearSuggestion();
  }
  if (!selectedDevice().port) return;
  // The server compares the full snapshot again before opening this exact port.
  discovery.failed = false;
  if (!await connectCalibration()) {
    discovery.failed = true;
    updateActionAvailability();
    await refreshStatus(true);
  }
}

function selectedDevice() {
  const port = $("#devicePort").value;
  return { port, device: state.status?.device.details?.[port] };
}

function populatePorts(ports, previous) {
  const select = $("#devicePort");
  const options = [new Option(ports.length ? "Select the Pro Micro port" : "No serial ports found", "")];
  for (const port of ports) {
    const { description, usb } = state.status.device.details[port];
    options.push(new Option([port, description, usb].filter(Boolean).join(" · "), port));
  }
  // Do not collapse a native dropdown on every automatic refresh.
  if (JSON.stringify(options.map(o => o.text)) !== JSON.stringify([...select.options].map(o => o.text))) {
    select.replaceChildren(...options);
  }
  const current = state.status.device.details[previous.port];
  if (previous.port && current && JSON.stringify(current) === JSON.stringify(previous.device)) {
    select.value = previous.port;
  } else {
    select.value = "";
    $("#bootloaderPort").checked = false;
    if (previous.port) toast("Port missing or changed. Select the controller again.", true);
  }
}

function configureInstallMode(portable) {
  $("#installHelp").textContent = portable
    ? "We found the right verified firmware. Keep the controller connected and still."
    : "We’ll build the matching firmware, then install it on the connected controller.";
  $("#installFirmware").firstChild.textContent = portable ? "Install firmware " : "Build and install ";
}

function updateActionAvailability() {
  const { port, device } = selectedDevice();
  const locked = state.installing || state.connecting || state.connectedForCalibration;
  const hasDevice = Boolean(port && device);
  $("#devicePort").disabled = locked;
  $("#refreshPorts").hidden = state.connectedForCalibration;
  $("#refreshPorts").disabled = locked;
  $("#releasePort").hidden = !state.connectedForCalibration;
  $("#bootloaderPort").disabled = locked || !hasDevice;
  renderConnection(port);
  $("#installContinue").disabled = !hasDevice;
  state.canTune = hasDevice && state.configured;
  $("#installFirmware").disabled = locked || !hasDevice || !state.configured;
  $("#connectCalibration").disabled = !hasDevice || locked;
  $("#resumeTuning").hidden = !state.configured || !hasDevice;
  $("#resumeTuning").disabled = !state.canTune || locked;
  $("#readyFineTune").disabled = !hasDevice || locked;
}

async function refreshStatus(silent = false) {
  if (state.refreshing || state.installing || state.connectedForCalibration || state.connecting) return;
  state.refreshing = true;
  if (!silent) $("#refreshStatus").disabled = true;
  try {
    if (state.currentScreen <= 1 && state.status) {
      const { details } = await request("/api/ports", { signal: AbortSignal.timeout(4000) });
      if (state.currentScreen > 1 || state.installing || state.connecting || state.connectedForCalibration) return;
      if (JSON.stringify(details) === JSON.stringify(state.status.device.details)) return;
      const ports = Object.keys(details);
      renderStatus({ ...state.status, device: { ok: Boolean(ports.length), ports, details } });
      return;
    }
    const data = await request("/api/status");
    if (!state.installing && !state.connecting && !state.connectedForCalibration) renderStatus(data);
  } catch (error) {
    if (!state.installing && !state.connecting && !state.connectedForCalibration) {
      $("#devicePort").value = "";
      $("#bootloaderPort").checked = false;
      clearSuggestion();
      state.status = null;
      updateActionAvailability();
      toast(error.message, true);
    }
  } finally {
    state.refreshing = false;
    if (!silent) $("#refreshStatus").disabled = false;
  }
}

function updateVariantUI(markDirty = true) {
  const shape = document.querySelector('input[name="controllerStyleChoice"]:checked');
  if (shape) $("#controllerStyle").value = shape.value;
  const edition = document.querySelector('input[name="edition"]:checked').value;
  updateDependentModelOptions(edition === "free");
  const settings = settingsFromForm();
  const isFree = settings.edition === "free";
  const hasWheel = ["wheel", "full"].includes(settings.control_variant);
  const hasButtons = ["buttons", "full"].includes(settings.control_variant);
  $("#completeOptions").hidden = isFree;
  $$(".wheel-option").forEach((element) => { element.hidden = !hasWheel; });
  $$(".button-option").forEach((element) => { element.hidden = !hasButtons; });
  $("#precisionButtonGuide").hidden = !hasButtons || settings.controller_buttons_mode !== "kill";
  $("#buttonModeHelp").textContent = settings.controller_buttons_mode === "kill"
    ? "Steady difficult 6DOF moves by temporarily removing either rotation or movement."
    : "Use the two controller buttons as additional shortcuts sent directly to your CAD application.";
  $("#modelContinue").disabled = false;
  updateReview();
  setupMotionStages();
  renderKeyMapping();
  if (markDirty) {
    state.configured = false;
    state.installed = false;
    state.completed = false;
    resetInstallUI();
    updateActionAvailability();
  }
}

function hidKeyCount(settings = settingsFromForm()) {
  const base = settings.base_variant === "six_keys" ? 6 : 0;
  const top = ["buttons", "full"].includes(settings.control_variant) && settings.controller_buttons_mode === "hid" ? 2 : 0;
  return base + top;
}

function renderLiveController() {
  const settings = settingsFromForm();
  const hasBaseKeys = settings.base_variant === "six_keys";
  const hasSideKeys = ["buttons", "full"].includes(settings.control_variant);
  const key = (index) => `<i data-live-key="${index}">${index + 1}</i>`;
  $("#liveTopKeys").innerHTML = hasBaseKeys ? [0, 1, 2].map(key).join("") : "";
  $("#liveBottomKeys").innerHTML = hasBaseKeys ? [3, 4, 5].map(key).join("") : "";
  const sideOffset = hasBaseKeys ? 6 : 0;
  $("#liveSideKeys").innerHTML = hasSideKeys ? [sideOffset, sideOffset + 1].map(key).join("") : "";
  $(".controller-silhouette").classList.toggle("no-wheel", !["wheel", "full"].includes(settings.control_variant));
}

function updateLiveVisualization(telemetry) {
  if (!telemetry) return;
  state.telemetry = telemetry;
  const translation = telemetry.translation || [0, 0, 0];
  const rotation = telemetry.rotation || [0, 0, 0];
  const clamp = (value, limit) => Math.max(-limit, Math.min(limit, Number(value) || 0));
  const tx = clamp(translation[0] / 350, 1);
  const ty = clamp(translation[1] / 350, 1);
  const tz = clamp(translation[2] / 350, 1);
  const rx = clamp(rotation[0] / 350, 1);
  const ry = clamp(rotation[1] / 350, 1);
  const rz = clamp(rotation[2] / 350, 1);
  // The telemetry follows HID axis names. In the perspective view, HID TY is depth and HID TZ is
  // vertical. The cube rotations use the matching drawn axes, with signs chosen for physical motion.
  $("#motionCubePosition").style.transform = `translate3d(${tx * 27}px, ${tz * 25}px, ${ty * 30}px) scale(${1 + ty * 0.08})`;
  $("#motionCube").style.transform = `rotateX(${-18 - rx * 38}deg) rotateY(${28 - rz * 42}deg) rotateZ(${-ry * 40}deg)`;
  const knobScale = 1 - tz * 0.18;
  $("#liveKnob").style.transform = `translate(${tx * 8}px, ${ty * 8}px) scale(${knobScale}) rotateX(${-rx * 8}deg) rotateY(${-ry * 8}deg) rotateZ(${rz * 8}deg)`;
  const pressed = new Set(telemetry.keys || []);
  $$('[data-live-key]').forEach((key) => key.classList.toggle("pressed", pressed.has(Number(key.dataset.liveKey))));
  const wheelDirection = Number(telemetry.wheelDirection) || 0;
  $("#liveWheelUp").classList.toggle("active", wheelDirection > 0);
  $("#liveWheelDown").classList.toggle("active", wheelDirection < 0);
  const values = [...translation, ...rotation].map((value) => Math.abs(Number(value) || 0));
  const maxValue = Math.max(...values);
  const activeKeys = pressed.size;
  $("#motionSummary").textContent = activeKeys
    ? `${activeKeys} key${activeKeys === 1 ? "" : "s"} pressed`
    : maxValue > 8 ? "Live 6DOF motion detected" : "Controller resting at centre";
}

function updateDependentModelOptions(isFree) {
  const select = $("#baseVariant");
  const previous = select.value;
  const symmetric = isFree || $("#handedness").value === "symmetric";
  const options = symmetric
    ? [["simple", "No Base Keys"]]
    : [["simple", "No Base Keys"], ["six_keys", "6 Base Keys"]];
  select.innerHTML = options.map(([value, label]) => `<option value="${value}">${label}</option>`).join("");
  select.value = options.some(([value]) => value === previous) ? previous : "simple";
}

function updateReview() {
  const settings = settingsFromForm();
  const edition = settings.edition === "free" ? "Free / Simple" : "Complete / Custom";
  const shape = settings.controller_style === "knob" ? "Knob" : "Joystick";
  const build = settings.edition === "free" ? "" : ` · ${settings.base_variant === "six_keys" ? "6 Base Keys" : "No Base Keys"}`;
  $("#reviewModel").textContent = `${edition} · ${shape}${build}`;
  const features = [];
  if (["wheel", "full"].includes(settings.control_variant)) features.push("Wheel");
  if (["buttons", "full"].includes(settings.control_variant)) features.push("Top buttons");
  if (settings.exclusive_mode) features.push("Intentional motion");
  $("#reviewFeatures").textContent = features.length ? features.join(" · ") : "Simple controls";
}

async function saveConfiguration() {
  const result = await request("/api/configure", {
    method: "POST",
    body: JSON.stringify(settingsFromForm()),
  });
  $("#configPreview").textContent = result.preview;
  state.configured = true;
  if (state.status && result.installer) state.status.installer = result.installer;
  updateActionAvailability();
  return result;
}

async function prepareFirmware() {
  const button = $("#prepareFirmware");
  button.disabled = true;
  button.innerHTML = 'Preparing… <span class="spinner"></span>';
  try {
    await saveConfiguration();
    await refreshStatus(true);
    showScreen(4);
  } catch (error) {
    toast(error.message, true);
  } finally {
    button.disabled = false;
    button.innerHTML = "Continue <span>→</span>";
  }
}

function showInstallState(name) {
  $$(".install-state").forEach((element) => {
    element.hidden = element.id !== name;
    element.classList.toggle("active", element.id === name);
  });
}

function startInstallProgress() {
  let value = 10;
  $("#installProgressBar").style.width = `${value}%`;
  window.clearInterval(state.installProgressTimer);
  state.installProgressTimer = window.setInterval(() => {
    value = Math.min(88, value + Math.max(2, Math.round((90 - value) / 7)));
    $("#installProgressBar").style.width = `${value}%`;
  }, 420);
}

function resetInstallUI() {
  window.clearInterval(state.installProgressTimer);
  state.installing = false;
  showInstallState("installIdle");
  $("#installContinue").hidden = true;
  $("#installFirmware").hidden = false;
  $("#installFirmware").innerHTML = "Install firmware <span>→</span>";
}

async function installFirmware() {
  if (state.installing) return;
  const target = { ...selectedDevice(), bootloader: $("#bootloaderPort").checked };
  if (!target.port || !target.device) {
    toast("Connect the ErgonoMouse before installing.", true);
    showScreen(1);
    return;
  }
  const portable = state.status.mode === "portable";
  const button = $("#installFirmware");
  state.installing = true;
  updateActionAvailability();
  button.disabled = true;
  showInstallState("installWorking");
  startInstallProgress();
  try {
    let result;
    if (portable) {
      result = await request("/api/install", {
        method: "POST",
        body: JSON.stringify(target),
      });
      if (!result.ok) throw new Error(result.message);
    } else {
      $("#installWorkingText").textContent = "Building the matching firmware. Don’t unplug the controller.";
      const build = await request("/api/build", { method: "POST", body: "{}" });
      $("#terminalOutput").textContent = build.output || "";
      if (!build.ok) throw new Error("Firmware could not be built. Open technical details for the log.");
      $("#installWorkingText").textContent = "Installing firmware. Don’t unplug the controller.";
      result = await request("/api/flash", { method: "POST", body: JSON.stringify(target) });
      $("#terminalOutput").textContent += `\n${result.output || ""}`;
      if (!result.ok) throw new Error(result.message || "Firmware could not be installed. Open technical details for the log.");
    }
    window.clearInterval(state.installProgressTimer);
    $("#installProgressBar").style.width = "100%";
    state.installing = false;
    state.installed = true;
    showInstallState("installSuccess");
    button.hidden = true;
    $("#installContinue").hidden = false;
    toast("After restart, choose your controller again in the Port menu.");
  } catch (error) {
    window.clearInterval(state.installProgressTimer);
    state.installing = false;
    state.installed = false;
    $("#installRecovery").textContent = error.message;
    showInstallState("installFailure");
    button.hidden = false;
    button.disabled = false;
    button.innerHTML = "Try again <span>↻</span>";
    toast(error.message, true);
  } finally {
    $("#devicePort").value = "";
    $("#bootloaderPort").checked = false;
    updateActionAvailability();
    await refreshStatus(true);
  }
}

function setupMotionStages() {
  motionStages = buildMotionStages();
  state.motionStage = 0;
  state.motionStageRunning = false;
  state.motionStageActivating = false;
  state.detectedControls = new Set();
  const dots = $("#stageDots");
  dots.innerHTML = motionStages.map((_, index) => `<button type="button" aria-label="Check ${index + 1}" data-stage-dot="${index}"></button>`).join("");
  renderMotionStage();
  renderLiveController();
}

function renderMotionStage() {
  const index = Math.min(state.motionStage, motionStages.length - 1);
  const stage = motionStages[index];
  const checklist = $("#controlChecklist");
  const isButtonCheck = state.motionStage < motionStages.length && stage.kind === "buttons";
  checklist.hidden = !isButtonCheck;
  checklist.innerHTML = isButtonCheck
    ? stage.controls.map((control) => `<span class="${state.detectedControls.has(control.index) ? "detected" : ""}" data-control-index="${control.index}">${escapeHtml(control.label)}</span>`).join("")
    : "";
  $("#motionCounter").textContent = state.motionStage >= motionStages.length ? "Checks complete" : `Check ${index + 1} of ${motionStages.length}`;
  $("#motionStageTitle").textContent = state.motionStage >= motionStages.length ? "Everything responds" : stage.title;
  $("#motionStageHelp").textContent = state.motionStage >= motionStages.length ? "The controller is ready to finish setup." : stage.help;
  const detectedAll = !isButtonCheck || stage.controls.every((control) => state.detectedControls.has(control.index));
  $("#runMotionStage").textContent = state.motionStageActivating
    ? "Preparing…"
    : state.motionStageRunning
      ? (isButtonCheck && !detectedAll ? `${state.detectedControls.size} of ${stage.controls.length} detected` : stage.done)
      : (stage.start || "Waiting for connection");
  $("#runMotionStage").disabled = !state.connectedForCalibration || state.motionStage >= motionStages.length || state.motionStageActivating || (state.motionStageRunning && !detectedAll);
  $$('[data-stage-dot]').forEach((dot, dotIndex) => {
    dot.classList.toggle("active", dotIndex === state.motionStage);
    dot.classList.toggle("complete", dotIndex < state.motionStage);
  });
  $("#finishCalibration").disabled = true;
  if (state.motionStage >= motionStages.length) {
    $("#finishCalibration").disabled = !state.connectedForCalibration;
    $("#runMotionStage").hidden = true;
  } else {
    $("#runMotionStage").hidden = false;
    if (stage.autoStart && state.connectedForCalibration && !state.motionStageRunning && !state.motionStageActivating) {
      window.setTimeout(activateAutomaticMotionStage, 0);
    }
  }
}

async function startCurrentMotionStage() {
  if (!state.connectedForCalibration || state.currentScreen !== 5 || state.motionStage >= motionStages.length || state.motionStageRunning || state.motionStageActivating) return;
  const stage = motionStages[state.motionStage];
  const button = $("#runMotionStage");
  state.motionStageActivating = true;
  renderMotionStage();
  try {
    await request("/api/serial/command", { method: "POST", body: JSON.stringify({ mode: stage.mode }) });
    if (stage.mode === "20") state.travelUntil = Date.now() + stage.wait;
    if (stage.kind === "buttons") state.detectedControls = new Set();
    state.motionStageRunning = true;
    state.motionStageActivating = false;
    renderMotionStage();
    if (stage.wait) {
      button.disabled = true;
      button.textContent = "Measuring…";
      const session = state.session;
      window.setTimeout(() => {
        if (!session || session !== state.session) return;
        button.disabled = false;
        button.textContent = stage.done;
      }, stage.wait);
    }
    $("#calibrationTerminal").hidden = false;
  } catch (error) {
    state.motionStageActivating = false;
    renderMotionStage();
    toast(error.message, true);
  }
}

function activateAutomaticMotionStage() {
  const stage = motionStages[state.motionStage];
  if (stage?.autoStart) startCurrentMotionStage();
}

async function connectCalibration() {
  const target = selectedDevice();
  if (!target.port || !target.device || state.connecting || state.connectedForCalibration) return false;
  state.connecting = true;
  updateActionAvailability();
  state.autoConnectAttempted = true;
  $("#connectCalibration").disabled = true;
  try {
    const result = await request("/api/serial/open", {
      method: "POST",
      body: JSON.stringify(target),
    });
    if (!result.ok || !result.live || !result.session || result.port !== target.port) {
      throw new Error("No verified controller response.");
    }
    state.session = result.session;
    state.connectedForCalibration = true;
    $("#calibrationConnectCard").classList.add("connected");
    $("#calibrationConnectTitle").textContent = "Live connection ready";
    $("#calibrationConnectHelp").textContent = result.port;
    $("#connectCalibration").hidden = true;
    $("#disconnectCalibration").hidden = false;
    $("#disconnectCalibration").disabled = false;
    $("#calibrationTerminal").hidden = false;
    $("#calibrationOutput").textContent = "Connected. Live checks begin automatically.\n";
    $("#calibrationOutputPreview").textContent = "Connected. Live checks begin automatically.";
    setLiveDataExpanded(false);
    state.serialSequence = 0;
    window.clearInterval(state.serialTimer);
    state.serialTimer = window.setInterval(pollSerialOutput, SERIAL_POLL_INTERVAL_MS);
    renderMotionStage();
    return true;
  } catch (error) {
    $("#calibrationConnectTitle").textContent = "Connection failed";
    $("#calibrationConnectHelp").textContent = error.message;
    toast(error.message, true);
    return false;
  } finally {
    state.connecting = false;
    updateActionAvailability();
  }
}

async function prepareMotionConnection() {
  if (state.inspectMode || state.connectedForCalibration || state.autoConnecting || state.autoConnectAttempted) return;
  state.autoConnecting = true;
  try {
    await refreshStatus(true);
    if (!selectedDevice().port || state.currentScreen !== 5) return;
    $("#calibrationConnectTitle").textContent = "Connecting automatically…";
    $("#calibrationConnectHelp").textContent = "Opening the local live link to your controller.";
    await connectCalibration();
  } finally {
    state.autoConnecting = false;
  }
}

async function disconnectCalibration() {
  window.clearInterval(state.serialTimer);
  state.serialTimer = null;
  if (!state.session) return;
  state.disconnecting = true;
  const closing = request("/api/serial/close", { method: "POST", body: "{}" });
  state.session = null;
  state.connectedForCalibration = false;
  state.settingsReady = false;
  state.connecting = true;
  resetResponseControls();
  state.keyMapping = [];
  state.axisMapping = { inverted: [], swapGroups: false };
  renderAxisMapping();
  renderKeyMapping();
  setupMotionStages();
  updateLiveVisualization({});
  $("#motionSummary").textContent = "No current motion data.";
  $("#calibrationTerminal").hidden = true;
  $("#calibrationOutput").textContent = "";
  $("#calibrationOutputPreview").textContent = "";
  $("#calibrationConnectCard").classList.remove("connected");
  $("#calibrationConnectTitle").textContent = "Connect for testing";
  $("#calibrationConnectHelp").textContent = "This opens a private live link to the controller.";
  if (state.travelUntil > Date.now()) {
    const warning = "Travel capture continues after disconnect. Wait about 33 seconds from its start before reconnecting.";
    $("#calibrationConnectHelp").textContent = warning;
    toast(warning, true);
  }
  state.travelUntil = 0;
  $("#connectCalibration").hidden = false;
  $("#disconnectCalibration").hidden = true;
  updateActionAvailability();
  updateTuningAvailability();
  try {
    await closing;
  } catch (error) {
    toast(error.message, true);
  } finally {
    state.disconnecting = false;
    state.connecting = false;
    updateActionAvailability();
    await refreshStatus(true);
  }
}

async function runMotionStage() {
  if (state.motionStage >= motionStages.length) return;
  if (state.motionStageRunning) {
    state.motionStage += 1;
    state.motionStageRunning = false;
    state.motionStageActivating = false;
    request("/api/serial/command", { method: "POST", body: JSON.stringify({ mode: "40" }) }).catch(() => {});
    renderMotionStage();
    return;
  }
  await startCurrentMotionStage();
}

async function pollSerialOutput() {
  const session = state.session;
  if (!session || state.serialPollInFlight) return;
  state.serialPollInFlight = true;
  try {
    const result = await request(`/api/serial/output?after=${state.serialSequence}`);
    if (!result.live || result.session !== session || result.port !== selectedDevice().port) {
      throw new Error("Controller disconnected or motion data stopped. Refresh and reconnect.");
    }
    state.serialSequence = result.sequence;
    updateLiveVisualization(result.telemetry);
    if (result.lines.length) {
      const output = $("#calibrationOutput");
      const newText = result.lines.map((line) => line.text).join("\n");
      output.textContent += `${newText}\n`;
      $("#calibrationOutputPreview").textContent = result.lines[result.lines.length - 1].text;
      if (output.textContent.length > 30000) output.textContent = output.textContent.slice(-24000);
      output.scrollTop = output.scrollHeight;
      const stage = motionStages[state.motionStage];
      if (state.motionStageRunning && stage?.kind === "buttons") {
        let changed = false;
        result.lines.forEach((line) => {
          for (const match of line.text.matchAll(/K(\d+):0/g)) {
            const index = Number(match[1]);
            if (stage.controls.some((control) => control.index === index) && !state.detectedControls.has(index)) {
              state.detectedControls.add(index);
              changed = true;
            }
          }
        });
        if (changed) renderMotionStage();
      }
    }
  } catch (error) {
    if (session === state.session) {
      toast(error.message, true);
      await disconnectCalibration();
      $("#calibrationConnectHelp").textContent = error.message;
    }
  } finally {
    state.serialPollInFlight = false;
  }
}

function setLiveDataExpanded(expanded) {
  $("#calibrationOutput").hidden = !expanded;
  $("#calibrationOutputPreview").hidden = expanded;
  $("#toggleLiveData").textContent = expanded ? "Collapse" : "Expand";
  $("#calibrationTerminal").classList.toggle("expanded", expanded);
}

function continueToTuning() {
  state.tuningBackScreen = 5;
  request("/api/serial/command", { method: "POST", body: JSON.stringify({ mode: "40" }) }).catch(() => {});
  showScreen(6);
  loadControllerSettings();
}

async function enterDirectTuning(returnScreen) {
  state.tuningBackScreen = returnScreen;
  await refreshStatus(true);
  if (!selectedDevice().port) {
    toast("Connect your ErgonoMouse before fine-tuning.", true);
    return;
  }
  if (!state.connectedForCalibration && !await connectCalibration()) return;
  showScreen(6);
  await loadControllerSettings();
}

async function loadControllerSettings() {
  const session = state.session;
  if (!session) return;
  state.settingsReady = false;
  updateTuningAvailability();
  try {
    await Promise.all([loadKeyMapping(), loadAxisMapping()]);
    if (session !== state.session) return;
    state.settingsReady = true;
    updateTuningAvailability();
  } catch (error) {
    if (session !== state.session) return;
    $("#tuningStatus").textContent = error.message;
    toast(error.message, true);
  }
}

async function leaveTuning() {
  const target = state.tuningBackScreen;
  if (target !== 5 && state.connectedForCalibration) await disconnectCalibration();
  showScreen(target);
}

const tuningLabels = ["", "Very gentle", "Gentle", "Softer", "Relaxed", "Balanced", "Responsive", "Quick", "Fast", "Very fast"];
const stabilityLabels = ["", "Very light", "Light", "Low", "Moderate", "Balanced", "Steady", "Firm", "Strong", "Very firm"];

function resetResponseControls() {
  $$(".tuning-row input").forEach((input) => { input.value = input.defaultValue; });
  $("#curveMode").value = "adaptive";
  renderTuningLabels();
}

function tuningPayload() {
  return {
    movement: Number($("#translationTune").value),
    vertical: Number($("#verticalTune").value),
    rotation: Number($("#rotationTune").value),
    stability: Number($("#stabilityTune").value),
    curveMode: $("#curveMode").value,
    curvePrecision: Number($("#curvePrecision").value),
    curveBoost: Number($("#curveBoost").value),
  };
}

function renderTuningLabels() {
  [["translationTune", tuningLabels], ["verticalTune", tuningLabels], ["rotationTune", tuningLabels], ["stabilityTune", stabilityLabels], ["curvePrecision", stabilityLabels], ["curveBoost", tuningLabels]].forEach(([id, labels]) => {
    $(`output[for="${id}"]`).textContent = labels[Number($(`#${id}`).value)];
  });
  const curveMode = $("#curveMode").value;
  $("#curveModeLabel").textContent = $("#curveMode").selectedOptions[0].textContent;
  $$(".curve-adjustment").forEach((row) => { row.hidden = curveMode === "linear"; });
  $$(".adaptive-only").forEach((row) => { row.hidden = curveMode !== "adaptive"; });
}

function renderKeyMapping(mapping = state.keyMapping) {
  const count = hidKeyCount();
  $("#keyMappingCard").hidden = count === 0;
  if (!count) {
    state.keyMapping = [];
    $("#keyMapRows").replaceChildren();
    return;
  }
  if (!Array.isArray(mapping) || mapping.length !== count) mapping = Array.from({ length: count }, (_, index) => index + 1);
  state.keyMapping = mapping;
  const options = Array.from({ length: count }, (_, index) => `<option value="${index + 1}">Key ${index + 1}</option>`).join("");
  $("#keyMapRows").innerHTML = mapping.map((logical, physical) => `<label class="key-map-row"><span>Physical ${physical + 1}</span><select aria-label="Logical key for physical key ${physical + 1}" data-key-map="${physical}">${options}</select></label>`).join("");
  $$('[data-key-map]').forEach((select, index) => {
    select.value = String(mapping[index]);
    select.disabled = !state.settingsReady;
  });
}

async function loadKeyMapping() {
  const count = hidKeyCount();
  renderKeyMapping();
  if (!count || !state.connectedForCalibration) return;
  const result = await request("/api/serial/keymap");
  if (result.mapping.length !== count) throw new Error("Key count differs from the local configuration. Check the selected controller.");
  renderKeyMapping(result.mapping);
}

async function saveKeyMapping({ quiet = false } = {}) {
  const mapping = $$('[data-key-map]').map((select) => Number(select.value));
  if (new Set(mapping).size !== mapping.length) {
    throw new Error("Assign each logical key exactly once.");
  }
  if (!mapping.length || mapping.every((value, i) => value === state.keyMapping[i])) return false;
  const result = await request("/api/serial/keymap", { method: "POST", body: JSON.stringify({ mapping }) });
  renderKeyMapping(result.mapping);
  if (!quiet) toast("Key assignments saved to the controller.");
  return true;
}

function renderAxisMapping(mapping = state.axisMapping) {
  const inverted = new Set(mapping?.inverted || []);
  state.axisMapping = { inverted: [...inverted], swapGroups: mapping?.swapGroups === true };
  $("#swapAxisGroups").checked = state.axisMapping.swapGroups;
  $$('[data-axis-invert]').forEach((control) => {
    control.checked = inverted.has(control.dataset.axisInvert);
    control.disabled = !state.settingsReady;
  });
}

function axisMappingPayload() {
  return {
    inverted: $$('[data-axis-invert]:checked').map((control) => control.dataset.axisInvert),
    swapGroups: $("#swapAxisGroups").checked,
  };
}

function sameAxes(mapping, expected) {
  return mapping?.swapGroups === expected.swapGroups && Array.isArray(mapping.inverted) &&
    mapping.inverted.length === expected.inverted.length &&
    mapping.inverted.every((axis, i) => axis === expected.inverted[i]);
}

async function readCurrentAxes() {
  const result = await request("/api/serial/axis-mapping");
  const mapping = result.mapping;
  if (!state.session || result.session !== state.session || !result.live ||
      typeof mapping?.swapGroups !== "boolean" || !Array.isArray(mapping.inverted)) {
    throw new Error("Cannot verify controller axes. Reconnect before saving.");
  }
  const axes = $$("[data-axis-invert]").map(control => control.dataset.axisInvert);
  const inverted = axes.filter(axis => mapping.inverted.includes(axis));
  if (!sameAxes(mapping, { inverted, swapGroups: mapping.swapGroups })) {
    throw new Error("Invalid axis mapping. Reconnect before saving.");
  }
  return mapping;
}

async function loadAxisMapping() {
  renderAxisMapping(await readCurrentAxes());
}

async function saveAxisMapping({ persist = false, quiet = false } = {}) {
  if (!state.connectedForCalibration || !state.settingsReady || !state.session) {
    throw new Error("Connect the controller before changing axis mapping.");
  }
  const displayed = axisMappingPayload();
  if (persist && !sameAxes(state.axisMapping, displayed)) {
    throw new Error("Axis preview not confirmed. Reopen Tune to check it.");
  }
  const result = await request("/api/serial/axis-mapping", {
    method: "POST",
    body: JSON.stringify({ ...displayed, save: persist }),
  });
  if (result.session !== state.session || !result.live || result.applied !== true ||
      (persist && result.saveAcknowledged !== true) || !sameAxes(result.mapping, displayed)) {
    throw new Error("Axis settings not confirmed. Reopen Tune to check them.");
  }
  renderAxisMapping(result.mapping);
  if (!quiet) $("#tuningStatus").textContent = "Axes applied and read back. Apply to save.";
}

function resetKeyMapping() {
  $$("[data-key-map]").forEach((select, i) => { select.value = String(i + 1); });
  $("#tuningStatus").textContent = "Default key order selected — select Apply to save";
}

async function resetCenter() {
  const button = $("#resetCenter");
  button.disabled = true;
  button.textContent = "Keep still…";
  $("#tuningStatus").textContent = "Measuring the resting position…";
  try {
    await request("/api/serial/reset-center", { method: "POST", body: "{}" });
    await request("/api/serial/command", { method: "POST", body: JSON.stringify({ mode: "40" }) });
    $("#tuningStatus").textContent = "Centre reset successfully";
    toast("Resting position reset.");
  } catch (error) {
    toast(error.message, true);
  } finally {
    button.disabled = !state.settingsReady || state.savingAxes;
    button.textContent = "Reset centre";
  }
}

function updateTuningAvailability() {
  const connected = state.connectedForCalibration && state.settingsReady && !state.savingAxes;
  $("#recommendedTuning").disabled = !connected;
  $("#tuningBack").disabled = state.savingAxes;
  $("#releasePort").disabled = state.savingAxes;
  $("#applyTuning").disabled = !connected;
  $("#finishTuning").disabled = !connected;
  $("#resetCenter").disabled = !connected;
  $("#resetKeyMap").disabled = !connected;
  $$(".tuning-row input, .tuning-row select, [data-key-map], #swapAxisGroups, [data-axis-invert]").forEach((control) => { control.disabled = !connected; });
  $("#tuningStatus").textContent = connected
    ? "Response starts at suggested values. Only edits are sent."
    : state.connectedForCalibration ? "Checking settings…" : "Reconnect from Test motion or return to Fine-tune.";
}

async function saveTuning(field) {
  const session = state.session;
  const levels = tuningPayload();
  const changes = field ? { [field]: levels[field] } : levels;
  $("#tuningStatus").textContent = "Applying response…";
  try {
    const result = await request("/api/serial/tune", { method: "POST", body: JSON.stringify(changes) });
    if (!result.ok) throw new Error(result.error || "Could not apply tuning");
    $("#tuningStatus").textContent = "Response save acknowledged";
  } catch (error) {
    // A group may be partially written. Do not let Finish hide a failed edit.
    if (session === state.session) state.settingsReady = false;
    throw new Error(error.message + " Reconnect to check settings.");
  }
}

async function persistTuningChanges() {
  const session = state.session;
  if (!session || !state.settingsReady) throw new Error("Reconnect before tuning.");
  // A reconnect reads RAM, which can still contain an unsaved preview.
  // Never infer EEPROM state from the absence of edits in this session.
  const current = await readCurrentAxes();
  if (session !== state.session || !sameAxes(current, state.axisMapping) ||
      !sameAxes(current, axisMappingPayload())) {
    throw new Error("Axis settings changed. Reopen Tune to check them.");
  }
  await saveKeyMapping({ quiet: true });
  if (session !== state.session) throw new Error("Controller session changed.");
  await saveAxisMapping({ persist: true, quiet: true });
  $("#tuningStatus").textContent = "Controller confirmed the save. Optional: unplug, reconnect and reopen Tune to check your axis settings.";
}

async function applyTuning() {
  const button = $("#applyTuning");
  button.textContent = "Applying…";
  try {
    await persistTuningChanges();
    toast($("#tuningStatus").textContent);
  } finally {
    button.textContent = "Apply";
  }
}

async function finishTuning() {
  const session = state.session;
  await persistTuningChanges();
  if (session !== state.session) throw new Error("Controller session changed.");
  await request("/api/setup/complete", { method: "POST", body: "{}" });
  if (session !== state.session) return;
  state.completed = true;
  await disconnectCalibration();
  showScreen(7);
}

async function withAxisLock(action) {
  if (state.savingAxes || !state.settingsReady || !state.session) return;
  state.savingAxes = true;
  updateTuningAvailability();
  try {
    await action();
  } catch (error) {
    renderAxisMapping();
    $("#tuningStatus").textContent = error.message;
    toast(error.message, true);
  } finally {
    state.savingAxes = false;
    const message = $("#tuningStatus").textContent;
    updateTuningAvailability();
    if (state.connectedForCalibration) $("#tuningStatus").textContent = message;
  }
}

async function navigate(index) {
  if (state.installing || state.connecting || state.savingAxes) return;
  if (state.connectedForCalibration) await disconnectCalibration();
  showScreen(index);
}

function bindEvents() {
  $$('[data-go]').forEach((button) => button.addEventListener("click", () => navigate(button.dataset.go)));
  $$('[data-back]').forEach((button) => button.addEventListener("click", () => navigate(state.currentScreen - 1)));
  $("#brandHome").addEventListener("click", (event) => { event.preventDefault(); navigate(0); });
  $("#autoPort").addEventListener("click", () => {
    $("#devicePort").value = "";
    $("#bootloaderPort").checked = false;
    state.discovery.manual = false;
    state.discovery.failed = false;
    clearSuggestion();
    showScreen(1);
  });
  $("#manualPort").addEventListener("click", () => {
    state.discovery.manual = true;
    clearSuggestion();
    updateActionAvailability();
    $("#devicePort").focus();
  });
  $("#confirmDevice").addEventListener("click", confirmDevice);
  $("#rejectDevice").addEventListener("click", () => {
    clearSuggestion();
    updateActionAvailability();
  });
  $("#guidedTune").addEventListener("click", () => {
    if (state.connectedForCalibration && !state.connecting) enterDirectTuning(1);
  });
  $("#devicePort").addEventListener("change", () => {
    clearSuggestion();
    state.discovery.failed = false;
    $("#bootloaderPort").checked = false;
    state.autoConnectAttempted = true;
    updateActionAvailability();
  });
  $("#refreshPorts").addEventListener("click", () => refreshStatus(false));
  $("#releasePort").addEventListener("click", disconnectCalibration);
  $("#refreshStatus").addEventListener("click", () => refreshStatus(false));
  $("#prepareFirmware").addEventListener("click", prepareFirmware);
  $("#installFirmware").addEventListener("click", installFirmware);
  $("#connectCalibration").addEventListener("click", connectCalibration);
  $("#disconnectCalibration").addEventListener("click", disconnectCalibration);
  $("#runMotionStage").addEventListener("click", runMotionStage);
  $("#finishCalibration").addEventListener("click", continueToTuning);
  $("#tuningBack").addEventListener("click", leaveTuning);
  $("#resumeTuning").addEventListener("click", () => enterDirectTuning(0));
  $("#readyFineTune").addEventListener("click", () => enterDirectTuning(7));
  $("#toggleLiveData").addEventListener("click", () => {
    setLiveDataExpanded($("#calibrationOutput").hidden);
  });
  $("#finishTuning").addEventListener("click", () => withAxisLock(finishTuning));
  $("#applyTuning").addEventListener("click", () => withAxisLock(applyTuning));
  $("#recommendedTuning").addEventListener("click", () => withAxisLock(async () => {
    resetResponseControls();
    await saveTuning();
  }));
  const responseFields = {
    translationTune: "movement", verticalTune: "vertical", rotationTune: "rotation",
    stabilityTune: "stability", curvePrecision: "curvePrecision", curveBoost: "curveBoost", curveMode: "curveMode",
  };
  Object.entries(responseFields).forEach(([id, field]) => {
    const input = $(`#${id}`);
    input.addEventListener("input", () => { renderTuningLabels(); $("#tuningStatus").textContent = "Release to apply"; });
    input.addEventListener("change", () => withAxisLock(() => saveTuning(field)));
  });
  $("#resetCenter").addEventListener("click", resetCenter);
  $("#resetKeyMap").addEventListener("click", resetKeyMapping);
  $$("#swapAxisGroups, [data-axis-invert]").forEach((control) => {
    control.addEventListener("change", async () => {
      await withAxisLock(saveAxisMapping);
    });
  });

  $$('input[name="edition"], input[name="controllerStyleChoice"], #handedness, #baseVariant, #controlVariant, #buttonMode, #wheelAxis, #exclusiveMode')
    .forEach((element) => element.addEventListener("change", () => updateVariantUI(true)));

  const about = $("#aboutDialog");
  $("#openAbout").addEventListener("click", () => about.showModal());
  $("#closeAbout").addEventListener("click", () => about.close());
  $("#closeAboutAction").addEventListener("click", () => about.close());
  about.addEventListener("click", (event) => { if (event.target === about) about.close(); });
}

document.addEventListener("DOMContentLoaded", async () => {
  bindEvents();
  renderTuningLabels();
  setupMotionStages();
  try {
    const payload = await request("/api/settings");
    applySettings(payload.settings);
    $("#configPreview").textContent = payload.preview;
  } catch (error) {
    toast(error.message, true);
  }
  try {
    const setupState = await request("/api/setup/state");
    state.completed = setupState.completed === true;
  } catch (error) {
    state.completed = false;
  }
  await refreshStatus(true);
  const hashStep = state.inspectMode ? Number(window.location.hash.match(/step-(\d)/)?.[1]) : 0;
  showScreen(Number.isFinite(hashStep) && hashStep > 0 ? hashStep : 0, false);
  window.setInterval(() => {
    if (state.currentScreen <= 1 && !document.hidden) refreshStatus(true);
  }, 650);
  state.statusTimer = window.setInterval(() => {
    if ([4, 5, 7].includes(state.currentScreen) && !state.connectedForCalibration) refreshStatus(true);
    if (state.currentScreen === 5 && !state.connectedForCalibration) prepareMotionConnection();
  }, 2200);
});
