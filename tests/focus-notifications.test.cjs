const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../app.js"), "utf8");
const plain = value => JSON.parse(JSON.stringify(value));

function setup(options = {}) {
  const effects = { readyReads: 0, subscriptionReads: 0, notifications: [], warnings: [], banners: [], cancellations: [] };
  const failure = new Error("notification unavailable");
  const registration = {
    pushManager: {
      async getSubscription() {
        effects.subscriptionReads++;
        if (options.failure === "subscription") throw failure;
        return options.subscription === null ? null : { endpoint: "https://push.example/device" };
      },
    },
    async showNotification(title, notificationOptions) {
      if (options.failure === "show") throw failure;
      effects.notifications.push({ title, options: plain(notificationOptions) });
    },
  };
  const serviceWorker = {
    get ready() {
      effects.readyReads++;
      return options.failure === "ready" ? Promise.reject(failure) : Promise.resolve(registration);
    },
  };
  const ctx = vm.createContext({
    console: { warn: (...args) => effects.warnings.push(args) },
    ...(options.notificationMissing ? {} : { Notification: { permission: options.permission ?? "granted" } }),
    navigator: options.serviceWorkerMissing ? {} : { serviceWorker },
    window: options.pushManagerMissing ? {} : { PushManager: function PushManager() {} },
    showFocusAlertBanner: (title, subtitle) => effects.banners.push({ title, subtitle }),
    cancelFarmPushNotification: (kind, subjectKey) => effects.cancellations.push({ kind, subjectKey }),
  });
  for (const name of ["isFarmPushSupported", "showFocusSystemNotification", "notifyFocusPhaseComplete"]) {
    const match = source.match(new RegExp(`(?:async )?function ${name}\\([^]*?^\\}`, "m"));
    assert.ok(match, name);
    vm.runInContext(match[0], ctx);
  }
  return { ctx, effects };
}

test("focus completion shows a native popup on the subscribed device with a focus-page destination", async () => {
  const { ctx, effects } = setup();
  await ctx.showFocusSystemNotification("습관 목표 시간을 채웠어", "오늘 목표를 달성했어");
  assert.equal(effects.subscriptionReads, 1);
  assert.deepEqual(effects.notifications, [{
    title: "습관 목표 시간을 채웠어",
    options: {
      body: "오늘 목표를 달성했어",
      icon: "./assets/icons/pixel-clock-192.png?v=268",
      tag: "farmodoro-timer-end",
      data: { url: "./#focus" },
    },
  }]);
  assert.equal(effects.warnings.length, 0);
});

test("disabling device notifications prevents a native focus popup despite granted browser permission", async () => {
  const { ctx, effects } = setup({ subscription: null });
  await ctx.showFocusSystemNotification("집중 시간이 끝났어", "쉬어도 좋아");
  assert.equal(effects.subscriptionReads, 1);
  assert.equal(effects.notifications.length, 0);
  assert.equal(effects.warnings.length, 0);
});

for (const [description, options] of [
  ["denied permission", { permission: "denied" }],
  ["permission not yet granted", { permission: "default" }],
  ["missing Notification API", { notificationMissing: true }],
  ["missing service worker support", { serviceWorkerMissing: true }],
  ["missing push support", { pushManagerMissing: true }],
]) {
  test(`focus popup safely skips ${description} without accessing device registration`, async () => {
    const { ctx, effects } = setup(options);
    await ctx.showFocusSystemNotification("집중 시간이 끝났어", "쉬어도 좋아");
    assert.equal(effects.readyReads, 0);
    assert.equal(effects.subscriptionReads, 0);
    assert.equal(effects.notifications.length, 0);
    assert.equal(effects.warnings.length, 0);
  });
}

for (const failure of ["ready", "subscription", "show"]) {
  test(`a ${failure} failure does not reject focus completion`, async () => {
    const { ctx, effects } = setup({ failure });
    await assert.doesNotReject(ctx.showFocusSystemNotification("집중 시간이 끝났어", "쉬어도 좋아"));
    assert.equal(effects.notifications.length, 0);
    assert.equal(effects.warnings.length, 1);
  });
}

for (const [kind, title, subtitle] of [
  ["habit", "습관 목표 달성", "타이머 종료"],
  ["focus", "집중 완료", "타이머 종료"],
]) {
  test(`${kind} completion preserves its in-app banner and cancels the pending push while showing a native popup`, async () => {
    const { ctx, effects } = setup();
    assert.equal(ctx.notifyFocusPhaseComplete(kind), undefined);
    assert.deepEqual(effects.cancellations, [{ kind: "timer_end", subjectKey: "" }]);
    assert.deepEqual(effects.banners, [{ title, subtitle }]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(effects.notifications.length, 1);
    assert.equal(effects.notifications[0].title, title);
    assert.equal(effects.notifications[0].options.body, subtitle);
  });
}

test("a failed native popup leaves the completion banner and scheduled-push cancellation intact", async () => {
  const { ctx, effects } = setup({ failure: "show" });
  ctx.notifyFocusPhaseComplete("habit");
  assert.equal(effects.banners.length, 1);
  assert.deepEqual(effects.cancellations, [{ kind: "timer_end", subjectKey: "" }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(effects.notifications.length, 0);
  assert.equal(effects.warnings.length, 1);
});

function setupPushSettings({ permission = "default", supported = true, active = true, denyPrompt = false, saveFails = false } = {}) {
  const button = {};
  const status = {};
  const notification = { permission };
  const calls = { subscribe: 0, unsubscribe: 0, rpc: [], toasts: [] };
  let subscription = null;
  const deviceSubscription = {
    endpoint: "https://push.example/device",
    toJSON() { return { endpoint: this.endpoint, keys: { p256dh: "public", auth: "auth" } }; },
    async unsubscribe() { calls.unsubscribe++; subscription = null; return true; },
  };
  const registration = {
    active: active ? {} : null,
    pushManager: {
      async getSubscription() { return subscription; },
      async subscribe(options) {
        calls.subscribe++;
        assert.equal(options.userVisibleOnly, true);
        notification.permission = denyPrompt ? "denied" : "granted";
        if (denyPrompt) throw new DOMException("Permission denied", "NotAllowedError");
        subscription = deviceSubscription;
        return subscription;
      },
    },
  };
  const ctx = vm.createContext({
    console: { error() {}, warn() {} },
    ...(supported ? { Notification: notification } : {}),
    navigator: { serviceWorker: { getRegistration: async () => registration } },
    window: { PushManager: function PushManager() {} },
    document: { querySelector: selector => selector === "#togglePushNotifications" ? button : status },
    activeAuthUser: { id: "owner" },
    supabaseClient: {
      async rpc(name, args) {
        calls.rpc.push([name, plain(args)]);
        return { error: saveFails && name === "save_my_push_subscription" ? new Error("offline") : null };
      },
    },
    VAPID_PUBLIC_KEY: "BA",
    atob,
    showToast: message => calls.toasts.push(message),
  });
  vm.runInContext(source.slice(source.indexOf("function urlBase64ToUint8Array("), source.indexOf("// Schedules/cancels a future push")), ctx);
  return { ctx, button, status, notification, registration, calls };
}

test("the mobile settings button subscribes in the same user gesture and saves the granted subscription", async () => {
  const { ctx, button, status, calls } = setupPushSettings();
  await ctx.refreshPushNotificationSettingsUI();
  assert.equal(button.disabled, false);
  assert.match(status.textContent, /알림 권한 필요/);
  const click = ctx.toggleFarmPushNotifications();
  assert.equal(calls.subscribe, 1, "subscribe must start before yielding from the click handler");
  await ctx.toggleFarmPushNotifications();
  await click;
  assert.equal(calls.subscribe, 1);
  assert.deepEqual(calls.rpc, [["save_my_push_subscription", {
    p_endpoint: "https://push.example/device", p_p256dh: "public", p_auth: "auth",
  }]]);
  assert.equal(button.textContent, "알림 끄기");
  await ctx.toggleFarmPushNotifications();
  assert.equal(calls.unsubscribe, 1);
  assert.equal(calls.rpc[1][0], "delete_my_push_subscription");
  assert.equal(button.textContent, "알림 받기");
});

test("denied permission displays instructions and can be checked again after device settings change", async () => {
  const { ctx, button, status, notification, calls } = setupPushSettings({ permission: "denied" });
  await ctx.refreshPushNotificationSettingsUI();
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, "권한 다시 확인");
  assert.match(status.textContent, /차단됨/);
  await ctx.toggleFarmPushNotifications();
  assert.equal(calls.subscribe, 0);
  notification.permission = "granted";
  await ctx.toggleFarmPushNotifications();
  assert.equal(button.textContent, "알림 받기");
  await ctx.toggleFarmPushNotifications();
  assert.equal(calls.subscribe, 1);
  assert.equal(button.textContent, "알림 끄기");
});

test("refusing the permission prompt updates the settings without registering a device", async () => {
  const { ctx, button, status, calls } = setupPushSettings({ denyPrompt: true });
  await ctx.refreshPushNotificationSettingsUI();
  await ctx.toggleFarmPushNotifications();
  assert.equal(calls.rpc.length, 0);
  assert.equal(button.textContent, "권한 다시 확인");
  assert.match(status.textContent, /차단됨/);
});

test("an inactive service worker can be retried and an unsupported device cannot request permission", async () => {
  const { ctx, button, registration, calls } = setupPushSettings({ active: false });
  await ctx.refreshPushNotificationSettingsUI();
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, "다시 확인");
  registration.active = {};
  await ctx.toggleFarmPushNotifications();
  assert.equal(button.textContent, "알림 받기");
  await ctx.toggleFarmPushNotifications();
  assert.equal(calls.subscribe, 1);

  const unsupported = setupPushSettings({ supported: false });
  await unsupported.ctx.refreshPushNotificationSettingsUI();
  assert.equal(unsupported.button.disabled, true);
  await unsupported.ctx.toggleFarmPushNotifications();
  assert.equal(unsupported.calls.subscribe, 0);
});

test("a failed server registration removes the new browser subscription so enabling can be retried", async () => {
  const { ctx, button, calls } = setupPushSettings({ saveFails: true });
  await ctx.refreshPushNotificationSettingsUI();
  await ctx.toggleFarmPushNotifications();
  assert.equal(calls.unsubscribe, 1);
  assert.equal(button.textContent, "알림 받기");
  assert.equal(button.disabled, false);
});
