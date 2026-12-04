import assert from "node:assert/strict";
import test from "node:test";
import {
  TelegramBotService,
  formatCalendarMessage,
  formatCheckResult,
  formatLogsMessage,
  formatUpdatesMessage,
  parseTelegramCommand,
  resolveTelegramBotGroups,
  splitTelegramMessage,
  telegramChatAuthorized,
  telegramMenuKeyboard,
} from "../src/telegram-bot.js";

const BOT_TOKEN = "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcd";
const CHAT_ID = "123456789";

function notificationSettings(overrides = {}) {
  return {
    items: [
      {
        id: "telegram-main",
        type: "telegram",
        enabled: true,
        botToken: BOT_TOKEN,
        chatId: CHAT_ID,
      },
    ],
    ...overrides,
  };
}

function createStore(settings = notificationSettings()) {
  return {
    async read() {
      return {
        settings: {
          notifications: settings,
        },
      };
    },
  };
}

function createTelegramFetch({ updates = [] } = {}) {
  const calls = [];
  let messageId = 100;
  let updateIndex = 0;
  const fetchImpl = async (url, options) => {
    const endpoint = new URL(url);
    const method = endpoint.pathname.split("/").at(-1);
    const payload = JSON.parse(options.body || "{}");
    calls.push({ method, payload, options });
    if (method === "setMyCommands") {
      return Response.json({ ok: true, result: true });
    }
    if (method === "getUpdates") {
      const result = updates[updateIndex] || [];
      updateIndex += 1;
      return Response.json({ ok: true, result });
    }
    if (method === "sendMessage") {
      messageId += 1;
      return Response.json({
        ok: true,
        result: {
          message_id: messageId,
          chat: { id: payload.chat_id },
          text: payload.text,
        },
      });
    }
    if (method === "editMessageText") {
      return Response.json({
        ok: true,
        result: {
          message_id: payload.message_id,
          chat: { id: payload.chat_id },
          text: payload.text,
        },
      });
    }
    if (method === "answerCallbackQuery") {
      return Response.json({ ok: true, result: true });
    }
    throw new Error(`unexpected Telegram method: ${method}`);
  };
  return { calls, fetchImpl };
}

function createServiceMock(overrides = {}) {
  const calls = {
    addSubscription: [],
    checkAll: [],
    getDashboard: 0,
  };
  return {
    calls,
    async getDashboard() {
      calls.getDashboard += 1;
      return {
        app: {
          checking: false,
          nextCheckAt: "2026-12-04T15:50:00.000Z",
        },
        subscriptions: [
          {
            id: "sub_1",
            title: "测试短剧",
            displayTitle: "测试短剧",
            hasUnreadUpdate: true,
            latestContentActivityAt: "2026-12-04T02:00:00.000Z",
            lastCheckedAt: "2026-12-04T02:10:00.000Z",
            seasonCount: 1,
            seasons: [
              {
                seriesId: "7000000000000000001",
                title: "测试短剧",
                status: "updating",
                episodeCount: 20,
                highWaterEpisodeCount: 20,
                updateRule: "每天10:00更新2集",
                isLatest: true,
              },
            ],
          },
        ],
      };
    },
    async checkAll(options, onProgress) {
      calls.checkAll.push(options);
      onProgress?.({
        overall: { label: "检查进度", current: 1, total: 2 },
        stage: { label: "正在检查更新", current: 1, total: 2 },
      });
      return {
        subscriptions: 1,
        checkedSubscriptions: 1,
        updatedSeasons: 1,
        discoveredSeasons: 0,
        failedSubscriptions: 0,
        skippedCompleted: 0,
        skippedInactive: 0,
        skippedPaused: 0,
      };
    },
    async addSubscription(input) {
      calls.addSubscription.push(input);
      return {
        action: "created",
        title: "新加入短剧",
        episodeCount: 12,
      };
    },
    ...overrides,
  };
}

async function waitFor(predicate, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("等待 Telegram Bot 操作超时。");
}

test("Telegram bot groups only enabled and configured chats by token", () => {
  const groups = resolveTelegramBotGroups({
    proxy: {
      enabled: true,
      url: "http://127.0.0.1:7890",
      channels: { telegram: true },
    },
    items: [
      {
        id: "telegram-one",
        type: "telegram",
        enabled: true,
        botToken: BOT_TOKEN,
        chatId: CHAT_ID,
      },
      {
        id: "telegram-two",
        type: "telegram",
        enabled: true,
        botToken: BOT_TOKEN,
        chatId: "@demo_channel",
      },
      {
        id: "telegram-disabled",
        type: "telegram",
        enabled: false,
        botToken: "987654321:ABCDEFGHIJKLMNOPQRSTUVWXYZabcd",
        chatId: "987654321",
      },
    ],
  });

  assert.equal(groups.length, 1);
  assert.equal(groups[0].token, BOT_TOKEN);
  assert.equal(groups[0].proxyUrl, "http://127.0.0.1:7890/");
  assert.deepEqual([...groups[0].chats], [CHAT_ID, "@demo_channel"]);
  assert.equal(
    telegramChatAuthorized(groups[0], {
      id: 777,
      username: "Demo_Channel",
    }),
    true,
  );
  assert.equal(telegramChatAuthorized(groups[0], { id: 777 }), false);
});

test("Telegram command menu and command parser expose all operations", () => {
  const keyboard = telegramMenuKeyboard().inline_keyboard.flat();
  assert.deepEqual(
    keyboard.map((button) => button.text),
    [
      "立即检查",
      "更新列表",
      "更新日历",
      "账号同步",
      "添加追更",
      "查看日志",
      "最新动态",
      "运行状态",
    ],
  );
  assert.deepEqual(parseTelegramCommand("/check@demo_bot now"), {
    command: "check",
    args: "now",
  });
  assert.deepEqual(parseTelegramCommand("更新日历"), {
    command: "calendar",
    args: "",
  });
  assert.equal(parseTelegramCommand("普通消息"), null);
});

test("Telegram polling registers commands, handles check, and advances offset", async () => {
  const updates = [
    [
      {
        update_id: 41,
        message: {
          message_id: 1,
          text: "/check",
          chat: { id: Number(CHAT_ID), type: "private" },
        },
      },
    ],
  ];
  const { calls, fetchImpl } = createTelegramFetch({ updates });
  const service = createServiceMock();
  const bot = new TelegramBotService({
    store: createStore(),
    service,
    fetchImpl,
    progressThrottleMs: 0,
  });
  bot.stopped = false;
  const [group] = resolveTelegramBotGroups(notificationSettings());

  await bot.pollGroup(group);
  await waitFor(() => service.calls.checkAll.length === 1);
  await waitFor(() =>
    calls.some(
      (call) =>
        call.method === "editMessageText" &&
        /检查完成/.test(call.payload.text),
    ),
  );

  assert.equal(
    calls.some((call) => call.method === "setMyCommands"),
    true,
  );
  assert.deepEqual(service.calls.checkAll[0], {
    trigger: "telegram",
    notify: true,
  });
  assert.equal(bot.offsets.get(BOT_TOKEN), 42);
  assert.match(
    calls.find((call) => call.method === "sendMessage").payload.text,
    /立即检查已开始/,
  );
  assert.match(calls.at(-1).payload.text, /检查完成/);
});

test("Telegram check result separates check errors from discovery retries", () => {
  const text = formatCheckResult({
    subscriptions: 59,
    checkedSubscriptions: 55,
    skippedCompleted: 3,
    skippedInactive: 1,
    skippedPaused: 0,
    errors: 0,
    discoveryFailures: 5,
    updatedSeasons: 0,
    discoveredSeasons: 0,
  });

  assert.match(text, /系列 59 部｜已检查 55 部/);
  assert.match(text, /跳过 4 部｜检查错误 0 项/);
  assert.match(text, /多季核验未完成 5 部，稍后自动重试/);
  assert.doesNotMatch(text, /失败 5 部/);
});

test("Telegram check progress sends the latest throttled state", async () => {
  const progressTexts = [];
  const service = {
    async checkAll(_options, onProgress) {
      onProgress({
        overall: { label: "检查进度", current: 1, total: 10 },
        stage: { label: "正在检查更新", current: 1, total: 10 },
      });
      onProgress({
        overall: { label: "检查进度", current: 2, total: 10 },
        stage: { label: "正在检查更新", current: 2, total: 10 },
      });
      onProgress({
        overall: { label: "检查进度", current: 3, total: 10 },
        stage: { label: "正在检查更新", current: 3, total: 10 },
      });
      await new Promise((resolve) => setTimeout(resolve, 35));
      return {
        subscriptions: 1,
        checkedSubscriptions: 1,
        updatedSeasons: 0,
        discoveredSeasons: 0,
        errors: 0,
        discoveryFailures: 0,
      };
    },
  };
  const bot = new TelegramBotService({
    store: createStore(),
    service,
    progressThrottleMs: 20,
  });
  bot.editMessage = async (_group, _chatId, _messageId, text) => {
    progressTexts.push(text);
  };

  await bot.performCheck({}, CHAT_ID, { message_id: 100 });

  assert.equal(
    progressTexts.some((text) => text.includes("检查进度 30%")),
    true,
  );
  assert.match(progressTexts.at(-1), /检查完成/);
});

test("Telegram bot rejects an unconfigured chat before running commands", async () => {
  const { calls, fetchImpl } = createTelegramFetch();
  const service = createServiceMock();
  const bot = new TelegramBotService({
    store: createStore(),
    service,
    fetchImpl,
  });
  bot.stopped = false;
  const [group] = resolveTelegramBotGroups(notificationSettings());

  await bot.dispatchUpdate(group, {
    update_id: 1,
    message: {
      message_id: 1,
      text: "/check",
      chat: { id: 999, type: "private" },
    },
  });

  assert.equal(service.calls.checkAll.length, 0);
  assert.match(calls[0].payload.text, /未配置/);
});

test("Telegram callbacks and add command route to the configured services", async () => {
  const { calls, fetchImpl } = createTelegramFetch();
  const service = createServiceMock();
  const bot = new TelegramBotService({
    store: createStore(),
    service,
    fetchImpl,
    progressThrottleMs: 0,
  });
  bot.stopped = false;
  const [group] = resolveTelegramBotGroups(notificationSettings());

  await bot.dispatchUpdate(group, {
    update_id: 2,
    callback_query: {
      id: "callback-1",
      data: "menu:add",
      from: { id: Number(CHAT_ID) },
      message: {
        message_id: 10,
        chat: { id: Number(CHAT_ID), type: "private" },
      },
    },
  });
  assert.match(
    calls.find((call) => call.method === "sendMessage").payload.text,
    /\/add/,
  );

  await bot.dispatchUpdate(group, {
    update_id: 3,
    message: {
      message_id: 3,
      text: "/add https://hongguoduanju.com/share/test",
      chat: { id: Number(CHAT_ID), type: "private" },
    },
  });
  await waitFor(() => service.calls.addSubscription.length === 1);
  assert.equal(
    service.calls.addSubscription[0],
    "https://hongguoduanju.com/share/test",
  );
});

test("Telegram requests use the configured proxy dispatcher", async () => {
  const { calls, fetchImpl } = createTelegramFetch();
  const dispatcher = { marker: "telegram-proxy" };
  const proxyCalls = [];
  const bot = new TelegramBotService({
    store: createStore(),
    service: createServiceMock(),
    fetchImpl,
    createProxyDispatcher(url) {
      proxyCalls.push(url);
      return dispatcher;
    },
  });
  bot.stopped = false;
  const group = {
    token: BOT_TOKEN,
    chats: new Set([CHAT_ID]),
    proxyUrl: "http://127.0.0.1:7890/",
  };

  await bot.sendMessage(group, CHAT_ID, "测试代理");
  await bot.sendMessage(group, CHAT_ID, "再次发送");

  assert.deepEqual(proxyCalls, ["http://127.0.0.1:7890/"]);
  assert.equal(calls[0].options.dispatcher, dispatcher);
  assert.equal(calls[1].options.dispatcher, dispatcher);
});

test("Telegram message helpers split long text and sanitize log secrets", () => {
  const chunks = splitTelegramMessage(
    Array.from({ length: 30 }, (_, index) => `第 ${index} 行 ${"内容".repeat(80)}`).join(
      "\n",
    ),
    500,
  );
  assert.ok(chunks.length > 1);
  assert.equal(chunks.every((chunk) => chunk.length <= 500), true);

  const logs = formatLogsMessage({
    entries: [
      {
        level: "error",
        createdAt: "2026-12-04T02:00:00.000Z",
        message:
          "token: super-secret password=hello 13800138000 请求失败",
      },
    ],
  });
  assert.equal(logs.includes("super-secret"), false);
  assert.equal(logs.includes("password=hello"), false);
  assert.equal(logs.includes("13800138000"), false);
  assert.match(logs, /请求失败/);
});

test("Telegram update and calendar formatters keep compact readable rows", async () => {
  const service = createServiceMock();
  const dashboard = await service.getDashboard();
  const updates = formatUpdatesMessage(dashboard);
  assert.match(updates, /测试短剧/);
  assert.match(updates, /有更新/);
  assert.match(updates, /20 集/);

  const calendar = await formatCalendarMessage(dashboard, {
    now: new Date("2026-12-04T08:00:00+08:00"),
    forecastDays: 3,
  });
  assert.match(calendar, /更新日历/);
  assert.match(calendar, /测试短剧/);
  assert.match(calendar, /预计 \+2 集/);
  assert.equal(formatCheckResult({}).includes("检查完成"), true);
});
