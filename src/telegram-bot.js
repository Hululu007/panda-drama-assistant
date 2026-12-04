import { ProxyAgent, fetch as undiciFetch } from "undici";
import {
  APP_NAME,
  TELEGRAM_API_ORIGIN,
} from "./constants.js";
import {
  normalizeNotificationSettings,
  normalizeTelegramBotToken,
  normalizeTelegramChatId,
} from "./notifications.js";
import { buildSeasonUpdateSchedule } from "../public/calendar-schedule.js";
import { parseReservationExpectedDate } from "../public/calendar-reservations.js";
import { sanitizeSystemLogText } from "./system-log.js";

const TELEGRAM_MESSAGE_LIMIT = 4_096;
const TELEGRAM_SAFE_MESSAGE_LENGTH = 3_800;
const TELEGRAM_REQUEST_TIMEOUT_MS = 15_000;
const TELEGRAM_POLL_TIMEOUT_SECONDS = 25;
const TELEGRAM_IDLE_DELAY_MS = 4_000;
const TELEGRAM_ERROR_DELAY_MS = 5_000;
const TELEGRAM_PROGRESS_THROTTLE_MS = 1_500;
const CALENDAR_FORECAST_DAYS = 14;
const MAX_UPDATE_ROWS = 12;
const MAX_CALENDAR_ROWS = 24;
const MAX_LOG_ROWS = 10;
const MAX_PENDING_ROWS = 6;
const SHANGHAI_TIME_ZONE = "Asia/Shanghai";
const WEEKDAY_LABELS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

const LEVEL_LABELS = Object.freeze({
  info: "信息",
  success: "成功",
  warning: "警告",
  error: "错误",
});

const EVENT_TYPE_LABELS = Object.freeze({
  baseline: "首次记录",
  episode: "集更新",
  season: "新季",
  completed: "完结",
  error: "错误",
});

const dateTimeFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: SHANGHAI_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const dateKeyFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: SHANGHAI_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export const TELEGRAM_BOT_COMMANDS = Object.freeze([
  { command: "menu", description: "打开操作菜单" },
  { command: "check", description: "立即检查全部追更" },
  { command: "updates", description: "查看最近更新列表" },
  { command: "calendar", description: "查看未来更新日历" },
  { command: "sync", description: "同步红果账号收藏和预约" },
  { command: "add", description: "添加追更，后接分享链接或文本" },
  { command: "logs", description: "查看最近系统日志" },
  { command: "events", description: "查看最新追更动态" },
  { command: "status", description: "查看运行状态" },
]);

const MENU_ALIASES = Object.freeze({
  菜单: "menu",
  立即检查: "check",
  更新列表: "updates",
  更新日历: "calendar",
  账号同步: "sync",
  添加追更: "add",
  查看日志: "logs",
  系统日志: "logs",
  最新动态: "events",
  运行状态: "status",
});

export class TelegramBotError extends Error {
  constructor(message, code = "TELEGRAM_BOT_ERROR") {
    super(message);
    this.name = "TelegramBotError";
    this.code = code;
  }
}

function cleanText(value, maxLength = Number.POSITIVE_INFINITY) {
  const text = sanitizeSystemLogText(value)
    .replace(/\s+/g, " ")
    .trim();
  if (!Number.isFinite(maxLength) || text.length <= maxLength) {
    return text;
  }
  return `${text.slice(0, Math.max(1, maxLength - 1))}…`;
}

function formatDateTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  const parts = Object.fromEntries(
    dateTimeFormatter
      .formatToParts(date)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value]),
  );
  return `${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

export function dateKeyInShanghai(value = new Date()) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  const parts = Object.fromEntries(
    dateKeyFormatter
      .formatToParts(date)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function parseDateKey(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ""));
  if (!match) {
    return null;
  }
  const date = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])),
  );
  if (
    date.getUTCFullYear() !== Number(match[1]) ||
    date.getUTCMonth() !== Number(match[2]) - 1 ||
    date.getUTCDate() !== Number(match[3])
  ) {
    return null;
  }
  return date;
}

function addDaysToDateKey(dateKey, days) {
  const date = parseDateKey(dateKey);
  if (!date) {
    return "";
  }
  date.setUTCDate(date.getUTCDate() + Number(days || 0));
  return date.toISOString().slice(0, 10);
}

function formatDateKeyLabel(dateKey) {
  const date = parseDateKey(dateKey);
  if (!date) {
    return cleanText(dateKey);
  }
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${month}-${day} ${WEEKDAY_LABELS[date.getUTCDay()]}`;
}

function telegramTimeLabel(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  const parts = Object.fromEntries(
    dateTimeFormatter
      .formatToParts(date)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value]),
  );
  return `${parts.hour}:${parts.minute}`;
}

export function splitTelegramMessage(
  value,
  maxLength = TELEGRAM_SAFE_MESSAGE_LENGTH,
) {
  const text = String(value || "").replace(/\r\n?/g, "\n").trim();
  if (!text) {
    return [];
  }
  const limit = Math.max(
    256,
    Math.min(TELEGRAM_MESSAGE_LIMIT - 1, Number(maxLength) || 0),
  );
  const chunks = [];
  let current = "";

  const pushCurrent = () => {
    const chunk = current.trim();
    if (chunk) {
      chunks.push(chunk);
    }
    current = "";
  };

  for (const line of text.split("\n")) {
    const candidate = current ? `${current}\n${line}` : line;
    if (candidate.length <= limit) {
      current = candidate;
      continue;
    }
    pushCurrent();
    if (line.length <= limit) {
      current = line;
      continue;
    }
    for (const character of line) {
      if (current.length + character.length > limit) {
        pushCurrent();
      }
      current += character;
    }
  }
  pushCurrent();
  return chunks;
}

export function telegramMenuKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: "立即检查", callback_data: "menu:check" },
        { text: "更新列表", callback_data: "menu:updates" },
      ],
      [
        { text: "更新日历", callback_data: "menu:calendar" },
        { text: "账号同步", callback_data: "menu:sync" },
      ],
      [
        { text: "添加追更", callback_data: "menu:add" },
        { text: "查看日志", callback_data: "menu:logs" },
      ],
      [
        { text: "最新动态", callback_data: "menu:events" },
        { text: "运行状态", callback_data: "menu:status" },
      ],
    ],
  };
}

export function resolveTelegramBotGroups(settings) {
  const normalized = normalizeNotificationSettings(settings);
  const groups = new Map();
  for (const item of normalized.items) {
    if (item.type !== "telegram" || item.enabled !== true) {
      continue;
    }
    let token;
    let chatId;
    try {
      token = normalizeTelegramBotToken(item.botToken);
      chatId = normalizeTelegramChatId(item.chatId);
    } catch {
      continue;
    }
    const group = groups.get(token) || {
      token,
      chats: new Set(),
      proxyUrl:
        normalized.proxy.enabled &&
        normalized.proxy.channels.telegram === true
          ? normalized.proxy.url
          : "",
    };
    group.chats.add(chatId);
    groups.set(token, group);
  }
  return [...groups.values()];
}

export function telegramChatAuthorized(group, chat) {
  if (!group || !chat) {
    return false;
  }
  const chatId = String(chat.id ?? "");
  const username = cleanText(chat.username).replace(/^@/, "");
  for (const configured of group.chats || []) {
    if (configured === chatId) {
      return true;
    }
    if (
      configured.startsWith("@") &&
      username &&
      configured.slice(1).toLocaleLowerCase("en-US") ===
        username.toLocaleLowerCase("en-US")
    ) {
      return true;
    }
  }
  return false;
}

export function parseTelegramCommand(text) {
  const value = String(text || "").trim();
  const match = /^\/([A-Za-z0-9_]+)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/.exec(
    value,
  );
  if (match) {
    return {
      command: match[1].toLocaleLowerCase("en-US"),
      args: String(match[2] || "").trim(),
    };
  }
  const alias = MENU_ALIASES[value];
  return alias ? { command: alias, args: "" } : null;
}

function formatProgressText(title, progress) {
  const overall = progress?.overall || {};
  const current = Math.max(0, Number(overall.current) || 0);
  const total = Math.max(1, Number(overall.total) || 1);
  const percent = Math.min(100, Math.round((current / total) * 100));
  const lines = [title, `${overall.label || "执行进度"} ${percent}%`];
  const stageLabel = cleanText(progress?.stage?.label);
  if (stageLabel) {
    const stageCurrent = Number(progress?.stage?.current);
    const stageTotal = Number(progress?.stage?.total);
    const stageCount =
      Number.isFinite(stageCurrent) &&
      Number.isFinite(stageTotal) &&
      stageTotal > 0
        ? ` ${Math.min(stageCurrent, stageTotal)}/${stageTotal}`
        : "";
    lines.push(`${stageLabel}${stageCount}`);
  }
  const currentTitle = cleanText(progress?.stage?.currentTitle, 80);
  if (currentTitle) {
    lines.push(`当前：${currentTitle}`);
  }
  const detail = cleanText(progress?.detail, 120);
  if (detail) {
    lines.push(detail);
  }
  return lines.join("\n");
}

export function formatCheckResult(result = {}) {
  const discoveryFailures = Number(result.discoveryFailures) || 0;
  const errors = Number(result.errors) || 0;
  const lines = [
    "检查完成",
    `系列 ${Number(result.subscriptions) || 0} 部｜已检查 ${Number(result.checkedSubscriptions) || 0} 部`,
    `集数变化 ${Number(result.updatedSeasons) || 0} 季｜新季 ${Number(result.discoveredSeasons) || 0} 个`,
    `跳过 ${(Number(result.skippedCompleted) || 0) + (Number(result.skippedInactive) || 0) + (Number(result.skippedPaused) || 0)} 部｜检查错误 ${errors} 项`,
  ];
  if (discoveryFailures > 0) {
    lines.push(`多季核验未完成 ${discoveryFailures} 部，稍后自动重试`);
  }
  return lines.join("\n");
}

export function formatAccountSyncResult(result = {}) {
  const lines = [
    "账号同步完成",
    `导入 ${Number(result.importedCount) || 0} 部｜上传 ${Number(result.uploadedCount) || 0} 部`,
    `账号侧移除 ${Number(result.removedRemoteCount) || 0} 部｜系统侧移除 ${Number(result.removedLocalCount) || 0} 部`,
  ];
  const errors = Array.isArray(result.errors)
    ? result.errors.map((error) => cleanText(error, 160)).filter(Boolean)
    : [];
  if (errors.length) {
    lines.push(`异常 ${errors.length} 项`);
    lines.push(...errors.slice(0, 5).map((error) => `• ${error}`));
  }
  return lines.join("\n");
}

function subscriptionSortTime(subscription) {
  return (
    Date.parse(subscription?.latestContentActivityAt || "") ||
    Date.parse(subscription?.lastCheckedAt || "") ||
    Date.parse(subscription?.updatedAt || "") ||
    0
  );
}

function subscriptionSeason(subscription) {
  const seasons = Array.isArray(subscription?.seasons)
    ? subscription.seasons
    : [];
  return (
    seasons.find((season) => season.isLatest === true) ||
    seasons[0] ||
    null
  );
}

export function formatUpdatesMessage(dashboard = {}) {
  const subscriptions = Array.isArray(dashboard.subscriptions)
    ? [...dashboard.subscriptions].sort(
        (left, right) => subscriptionSortTime(right) - subscriptionSortTime(left),
      )
    : [];
  if (!subscriptions.length) {
    return "最近更新\n还没有追更系列。";
  }
  const rows = subscriptions.slice(0, MAX_UPDATE_ROWS).map((subscription) => {
    const title = cleanText(
      subscription.title ||
        subscription.displayTitle ||
        subscription.firstSeasonTitle,
      80,
    );
    const season = subscriptionSeason(subscription);
    const seasonTitle = cleanText(season?.title, 70);
    const seasonPart =
      seasonTitle && seasonTitle !== title ? `｜${seasonTitle}` : "";
    const episodeCount =
      Number(season?.highWaterEpisodeCount ?? season?.episodeCount) || 0;
    const episodePart = episodeCount > 0 ? `｜${episodeCount} 集` : "";
    const time = formatDateTime(
      subscription.latestContentActivityAt ||
        subscription.lastCheckedAt ||
        subscription.updatedAt,
    );
    const marker = subscription.hasUnreadUpdate ? "●" : "•";
    return `${marker} ${title}${seasonPart}${episodePart}${time ? `｜${time}` : ""}`;
  });
  const unreadCount = subscriptions.filter(
    (subscription) => subscription.hasUnreadUpdate,
  ).length;
  return [
    `最近更新｜${subscriptions.length} 部系列${unreadCount ? `｜${unreadCount} 部有更新` : ""}`,
    ...rows,
    subscriptions.length > rows.length
      ? `另有 ${subscriptions.length - rows.length} 部系列未显示。`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function normalizedAccountReservations(accountStatus) {
  const items =
    accountStatus?.snapshot?.categories?.reservationsUpcoming?.items;
  return Array.isArray(items) ? items : [];
}

export async function formatCalendarMessage(
  dashboard = {},
  {
    now = new Date(),
    accountStatus = null,
    forecastDays = CALENDAR_FORECAST_DAYS,
  } = {},
) {
  const todayDateKey = dateKeyInShanghai(now);
  const endDateKey = addDaysToDateKey(todayDateKey, forecastDays);
  const entries = [];
  const pending = [];
  const seen = new Set();

  for (const subscription of Array.isArray(dashboard.subscriptions)
    ? dashboard.subscriptions
    : []) {
    const seriesTitle = cleanText(
      subscription.title ||
        subscription.displayTitle ||
        subscription.firstSeasonTitle ||
        "未命名系列",
      80,
    );
    for (const season of Array.isArray(subscription.seasons)
      ? subscription.seasons
      : []) {
      const schedule = buildSeasonUpdateSchedule({
        season,
        todayDateKey,
        now,
        forecastDays,
      });
      for (const occurrence of schedule) {
        if (
          !occurrence.dateKey ||
          occurrence.dateKey < todayDateKey ||
          occurrence.dateKey > endDateKey
        ) {
          continue;
        }
        const key = `${subscription.id}:${season.seriesId}:${occurrence.dateKey}`;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        entries.push({
          dateKey: occurrence.dateKey,
          timeLabel: occurrence.timeKnown ? occurrence.timeLabel : "时间待定",
          title: seriesTitle,
          seasonTitle: cleanText(season.title, 70),
          detail:
            Number(occurrence.plannedEpisodes) > 0
              ? `预计 +${Number(occurrence.plannedEpisodes)} 集`
              : "预计更新",
        });
      }
    }

    for (const placeholder of Array.isArray(
      subscription.discovery?.unpublishedSeasons,
    )
      ? subscription.discovery.unpublishedSeasons
      : []) {
      const dateKey =
        placeholder.scheduleDateKey ||
        (placeholder.schedulePublishAt
          ? dateKeyInShanghai(placeholder.schedulePublishAt)
          : "");
      const title = cleanText(placeholder.title || seriesTitle, 80);
      if (
        dateKey &&
        dateKey >= todayDateKey &&
        dateKey <= endDateKey
      ) {
        const key = `placeholder:${placeholder.seriesId || title}:${dateKey}`;
        if (!seen.has(key)) {
          seen.add(key);
          entries.push({
            dateKey,
            timeLabel: "待上线",
            title,
            seasonTitle: "",
            detail: "新季上线",
          });
        }
      } else if (!dateKey) {
        pending.push(`• ${title}`);
      }
    }
  }

  for (const reservation of normalizedAccountReservations(accountStatus)) {
    const title = cleanText(reservation.title, 80);
    if (!title) {
      continue;
    }
    const dateKey = parseReservationExpectedDate(
      reservation.expectedDate ||
        reservation.expectedDateKey ||
        reservation.expectedPublishDate ||
        reservation.expectedText,
      todayDateKey,
    );
    if (
      dateKey &&
      dateKey >= todayDateKey &&
      dateKey <= endDateKey
    ) {
      const key = `reservation:${reservation.seriesId || title}:${dateKey}`;
      if (!seen.has(key)) {
        seen.add(key);
        entries.push({
          dateKey,
          timeLabel: "待上线",
          title,
          seasonTitle: "",
          detail: "账号预约",
        });
      }
    }
  }

  entries.sort(
    (left, right) =>
      left.dateKey.localeCompare(right.dateKey) ||
      left.timeLabel.localeCompare(right.timeLabel, "zh-CN"),
  );
  const rows = entries.slice(0, MAX_CALENDAR_ROWS).map((entry) => {
    const season =
      entry.seasonTitle && entry.seasonTitle !== entry.title
        ? `｜${entry.seasonTitle}`
        : "";
    return `${formatDateKeyLabel(entry.dateKey)} ${entry.timeLabel}｜${entry.title}${season}｜${entry.detail}`;
  });
  const lines = [`更新日历｜未来 ${forecastDays} 天`];
  if (rows.length) {
    lines.push(...rows);
    if (entries.length > rows.length) {
      lines.push(`另有 ${entries.length - rows.length} 项未显示。`);
    }
  } else {
    lines.push("暂无预计更新。");
  }
  if (pending.length) {
    lines.push("", `日期待公布｜${pending.length} 项`);
    lines.push(...pending.slice(0, MAX_PENDING_ROWS));
    if (pending.length > MAX_PENDING_ROWS) {
      lines.push(`另有 ${pending.length - MAX_PENDING_ROWS} 项未显示。`);
    }
  }
  return lines.join("\n");
}

export function formatLogsMessage(page = {}) {
  const entries = Array.isArray(page.entries) ? page.entries : [];
  if (!entries.length) {
    return "系统日志\n暂无系统日志。";
  }
  return [
    `系统日志｜最近 ${Math.min(entries.length, MAX_LOG_ROWS)} 条`,
    ...entries.slice(0, MAX_LOG_ROWS).map((entry) => {
      const time = formatDateTime(entry.createdAt);
      const level = LEVEL_LABELS[entry.level] || "信息";
      const message = cleanText(entry.message, 220);
      return `• ${time} [${level}] ${message}`;
    }),
  ].join("\n");
}

export function formatEventsMessage(page = {}) {
  const events = Array.isArray(page.events) ? page.events : [];
  if (!events.length) {
    return "最新动态\n暂无追更动态。";
  }
  return [
    `最新动态｜最近 ${Math.min(events.length, MAX_LOG_ROWS)} 条`,
    ...events.slice(0, MAX_LOG_ROWS).map((event) => {
      const time = formatDateTime(event.createdAt);
      const type = EVENT_TYPE_LABELS[event.type] || "动态";
      const title = cleanText(event.seasonTitle || event.title, 100);
      const message = cleanText(event.message, 180);
      return `• ${time} [${type}]${title ? ` ${title}` : ""}${
        message ? `｜${message}` : ""
      }`;
    }),
  ].join("\n");
}

function menuText() {
  return [
    APP_NAME,
    "选择要执行的操作，也可以直接使用 /check、/updates、/calendar、/sync、/add、/logs。",
  ].join("\n");
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class TelegramBotService {
  constructor({
    store,
    service,
    accountService = null,
    accountSyncService = null,
    eventLog = null,
    systemLog = null,
    fetchImpl = undiciFetch,
    createProxyDispatcher = (url) => new ProxyAgent(url),
    pollTimeoutSeconds = TELEGRAM_POLL_TIMEOUT_SECONDS,
    idleDelayMs = TELEGRAM_IDLE_DELAY_MS,
    errorDelayMs = TELEGRAM_ERROR_DELAY_MS,
    progressThrottleMs = TELEGRAM_PROGRESS_THROTTLE_MS,
    now = () => new Date(),
    logger = null,
  } = {}) {
    if (!store || typeof store.read !== "function") {
      throw new TypeError("Telegram Bot 需要 state store。");
    }
    if (!service) {
      throw new TypeError("Telegram Bot 需要追更服务。");
    }
    this.store = store;
    this.service = service;
    this.accountService = accountService;
    this.accountSyncService = accountSyncService;
    this.eventLog = eventLog || store.eventLog || null;
    this.systemLog = systemLog || null;
    this.fetchImpl = fetchImpl;
    this.createProxyDispatcher = createProxyDispatcher;
    this.pollTimeoutSeconds = Math.max(
      1,
      Math.min(50, Number(pollTimeoutSeconds) || 0),
    );
    this.idleDelayMs = Math.max(50, Number(idleDelayMs) || 0);
    this.errorDelayMs = Math.max(50, Number(errorDelayMs) || 0);
    this.progressThrottleMs = Math.max(0, Number(progressThrottleMs) || 0);
    this.clock =
      typeof now === "function" ? now : () => new Date(now);
    this.logger = typeof logger === "function" ? logger : null;
    this.offsets = new Map();
    this.registeredMenus = new Set();
    this.dispatchers = new Map();
    this.activeControllers = new Set();
    this.operations = new Set();
    this.stopped = true;
    this.loopPromise = null;
  }

  start() {
    if (this.loopPromise) {
      return;
    }
    this.stopped = false;
    this.loopPromise = this.runLoop()
      .catch((error) => {
        this.logError("telegram.bot.loop.failed", error);
      })
      .finally(() => {
        this.loopPromise = null;
      });
  }

  async stop() {
    this.stopped = true;
    for (const controller of this.activeControllers) {
      controller.abort();
    }
    this.activeControllers.clear();
    const loopPromise = this.loopPromise;
    if (loopPromise) {
      await Promise.race([loopPromise, delay(1_000)]);
    }
    for (const dispatcher of this.dispatchers.values()) {
      try {
        await dispatcher.close?.();
      } catch {
        // A closing proxy connection should not prevent shutdown.
      }
    }
    this.dispatchers.clear();
  }

  async runLoop() {
    while (!this.stopped) {
      let groups = [];
      try {
        const state = await this.store.read();
        groups = resolveTelegramBotGroups(state.settings?.notifications);
      } catch (error) {
        this.logError("telegram.bot.settings.failed", error);
      }
      if (!groups.length) {
        await delay(this.idleDelayMs);
        continue;
      }
      await Promise.all(
        groups.map(async (group) => {
          try {
            await this.pollGroup(group);
          } catch (error) {
            if (!this.stopped) {
              this.logError("telegram.bot.poll.failed", error);
              await delay(this.errorDelayMs);
            }
          }
        }),
      );
    }
  }

  async pollGroup(group) {
    await this.ensureCommandMenu(group);
    const offset = this.offsets.get(group.token);
    const payload = {
      timeout: this.pollTimeoutSeconds,
      allowed_updates: ["message", "callback_query"],
    };
    if (Number.isFinite(offset)) {
      payload.offset = offset;
    }
    const updates = await this.callApi(group, "getUpdates", payload, {
      timeoutMs: (this.pollTimeoutSeconds + 15) * 1_000,
    });
    for (const update of Array.isArray(updates) ? updates : []) {
      try {
        await this.dispatchUpdate(group, update);
      } catch (error) {
        this.logError("telegram.bot.update.failed", error);
      } finally {
        if (Number.isInteger(update?.update_id)) {
          this.offsets.set(group.token, update.update_id + 1);
        }
      }
    }
  }

  async ensureCommandMenu(group) {
    const key = `${group.token}\u0000${group.proxyUrl || ""}`;
    if (this.registeredMenus.has(key)) {
      return;
    }
    await this.callApi(group, "setMyCommands", {
      commands: TELEGRAM_BOT_COMMANDS,
    });
    this.registeredMenus.add(key);
  }

  async callApi(group, method, payload = {}, { timeoutMs } = {}) {
    if (this.stopped) {
      throw new TelegramBotError("Telegram Bot 已停止。", "BOT_STOPPED");
    }
    const endpoint = new URL(
      `/bot${encodeURIComponent(group.token)}/${method}`,
      TELEGRAM_API_ORIGIN,
    );
    if (endpoint.origin !== TELEGRAM_API_ORIGIN) {
      throw new TelegramBotError(
        "Telegram API 地址无效。",
        "INVALID_TELEGRAM_ENDPOINT",
      );
    }
    const controller = new AbortController();
    this.activeControllers.add(controller);
    const timer = setTimeout(
      () => controller.abort(),
      Math.max(1_000, Number(timeoutMs) || TELEGRAM_REQUEST_TIMEOUT_MS),
    );
    try {
      const response = await this.fetchImpl(endpoint, {
        method: "POST",
        signal: controller.signal,
        headers: {
          "content-type": "application/json; charset=utf-8",
          accept: "application/json",
        },
        body: JSON.stringify(payload),
        ...(group.proxyUrl
          ? { dispatcher: this.proxyDispatcher(group.proxyUrl) }
          : {}),
      });
      let result = null;
      try {
        result = await response.json();
      } catch {
        // The HTTP status remains authoritative for proxy error pages.
      }
      if (!response.ok || result?.ok === false) {
        const description = cleanText(result?.description, 180);
        throw new TelegramBotError(
          description
            ? `Telegram API 返回错误：${description}`
            : `Telegram API 返回 HTTP ${response.status}。`,
          "TELEGRAM_API_ERROR",
        );
      }
      return result?.result;
    } catch (error) {
      if (error instanceof TelegramBotError) {
        throw error;
      }
      if (this.stopped) {
        throw new TelegramBotError("Telegram Bot 已停止。", "BOT_STOPPED");
      }
      if (error?.name === "AbortError") {
        throw new TelegramBotError(
          "Telegram 请求超时。",
          "TELEGRAM_TIMEOUT",
        );
      }
      throw new TelegramBotError(
        "无法连接 Telegram，请检查网络或通知代理。",
        "TELEGRAM_REQUEST_FAILED",
      );
    } finally {
      clearTimeout(timer);
      this.activeControllers.delete(controller);
    }
  }

  proxyDispatcher(url) {
    let dispatcher = this.dispatchers.get(url);
    if (!dispatcher) {
      dispatcher = this.createProxyDispatcher(url);
      this.dispatchers.set(url, dispatcher);
    }
    return dispatcher;
  }

  async sendMessage(group, chatId, text, options = {}) {
    const chunks = splitTelegramMessage(text);
    let firstMessage = null;
    for (const chunk of chunks) {
      const message = await this.callApi(group, "sendMessage", {
        chat_id: chatId,
        text: chunk,
        disable_web_page_preview: true,
        ...(options.replyMarkup
          ? { reply_markup: options.replyMarkup }
          : {}),
      });
      firstMessage ||= message;
    }
    return firstMessage;
  }

  async editMessage(group, chatId, messageId, text) {
    return this.callApi(group, "editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text: splitTelegramMessage(text)[0] || "",
      disable_web_page_preview: true,
    });
  }

  async dispatchUpdate(group, update) {
    if (update?.callback_query) {
      return this.dispatchCallback(group, update.callback_query);
    }
    const message = update?.message;
    if (!message?.text) {
      return;
    }
    const chatId = message.chat?.id;
    if (!telegramChatAuthorized(group, message.chat)) {
      await this.sendMessage(
        group,
        chatId,
        "当前会话未配置为本系统 Bot 的操作会话，请先在设置中添加对应 Chat ID。",
      );
      return;
    }
    const parsed = parseTelegramCommand(message.text);
    if (!parsed) {
      return;
    }
    await this.dispatchCommand(
      group,
      message.chat,
      parsed.command,
      parsed.args,
      message,
    );
  }

  async dispatchCallback(group, callback) {
    const chat = callback?.message?.chat || callback?.from;
    const chatId = chat?.id;
    const callbackId = callback?.id;
    if (callbackId) {
      try {
        await this.callApi(group, "answerCallbackQuery", {
          callback_query_id: callbackId,
        });
      } catch (error) {
        this.logError("telegram.bot.callback-answer.failed", error);
      }
    }
    if (!telegramChatAuthorized(group, chat)) {
      await this.sendMessage(
        group,
        chatId,
        "当前会话未配置为本系统 Bot 的操作会话，请先在设置中添加对应 Chat ID。",
      );
      return;
    }
    const match = /^menu:([a-z_]+)$/.exec(String(callback?.data || ""));
    if (!match) {
      return;
    }
    await this.dispatchCommand(group, chat, match[1], "", callback.message);
  }

  async dispatchCommand(group, chat, command, args, message) {
    if (command === "start" || command === "help" || command === "menu") {
      await this.sendMessage(group, chat.id, menuText(), {
        replyMarkup: telegramMenuKeyboard(),
      });
      return;
    }
    if (command === "check") {
      await this.startCheck(group, chat.id);
      return;
    }
    if (command === "updates") {
      await this.sendMessage(
        group,
        chat.id,
        formatUpdatesMessage(await this.service.getDashboard()),
      );
      return;
    }
    if (command === "calendar") {
      const [dashboard, accountStatus] = await Promise.all([
        this.service.getDashboard(),
        this.accountService?.status?.() || null,
      ]);
      await this.sendMessage(
        group,
        chat.id,
        await formatCalendarMessage(dashboard, {
          now: this.clock(),
          accountStatus,
        }),
      );
      return;
    }
    if (command === "sync") {
      await this.startAccountSync(group, chat.id);
      return;
    }
    if (command === "add") {
      const payload =
        args ||
        message?.reply_to_message?.text ||
        message?.reply_to_message?.caption ||
        "";
      await this.startAddSubscription(group, chat.id, payload);
      return;
    }
    if (command === "logs") {
      if (!this.systemLog?.readPage) {
        await this.sendMessage(group, chat.id, "系统日志暂不可用。");
        return;
      }
      const page = await this.systemLog.readPage({
        offset: 0,
        limit: MAX_LOG_ROWS,
      });
      await this.sendMessage(group, chat.id, formatLogsMessage(page));
      return;
    }
    if (command === "events") {
      if (!this.eventLog?.readPage) {
        await this.sendMessage(group, chat.id, "追更动态暂不可用。");
        return;
      }
      const page = await this.eventLog.readPage({
        offset: 0,
        limit: MAX_LOG_ROWS,
      });
      await this.sendMessage(group, chat.id, formatEventsMessage(page));
      return;
    }
    if (command === "status") {
      await this.sendMessage(
        group,
        chat.id,
        await this.formatStatusMessage(),
      );
      return;
    }
    await this.sendMessage(group, chat.id, menuText(), {
      replyMarkup: telegramMenuKeyboard(),
    });
  }

  reserveOperation(name) {
    if (this.operations.has(name)) {
      return false;
    }
    this.operations.add(name);
    return true;
  }

  releaseOperation(name) {
    this.operations.delete(name);
  }

  async startCheck(group, chatId) {
    if (!this.reserveOperation("check")) {
      await this.sendMessage(group, chatId, "已有检查任务正在执行，请稍候。");
      return;
    }
    let statusMessage = null;
    try {
      statusMessage = await this.sendMessage(
        group,
        chatId,
        "立即检查已开始，正在读取追更数据。",
      );
    } catch (error) {
      this.releaseOperation("check");
      throw error;
    }
    void this.performCheck(group, chatId, statusMessage)
      .catch((error) => {
        this.logError("telegram.bot.check.failed", error);
      })
      .finally(() => {
        this.releaseOperation("check");
      });
  }

  async performCheck(group, chatId, statusMessage) {
    let latestProgressText = "";
    let lastEditAt = 0;
    let editChain = Promise.resolve();
    let progressTimer = null;
    const queueProgressEdit = (text) => {
      lastEditAt = Date.now();
      editChain = editChain
        .then(() =>
          this.editMessage(group, chatId, statusMessage?.message_id, text),
        )
        .catch(() => {});
    };
    const scheduleProgressEdit = () => {
      if (progressTimer) {
        return;
      }
      const elapsedMs = Date.now() - lastEditAt;
      const delayMs = Math.max(0, this.progressThrottleMs - elapsedMs);
      progressTimer = setTimeout(() => {
        progressTimer = null;
        if (latestProgressText) {
          queueProgressEdit(latestProgressText);
        }
      }, delayMs);
    };
    const reportProgress = (progress) => {
      latestProgressText = formatProgressText("立即检查进行中", progress);
      const nowMs = Date.now();
      if (
        this.progressThrottleMs > 0 &&
        nowMs - lastEditAt < this.progressThrottleMs
      ) {
        scheduleProgressEdit();
        return;
      }
      if (progressTimer) {
        clearTimeout(progressTimer);
        progressTimer = null;
      }
      queueProgressEdit(latestProgressText);
    };
    try {
      const result = await this.service.checkAll(
        {
          trigger: "telegram",
          notify: true,
        },
        reportProgress,
      );
      if (progressTimer) {
        clearTimeout(progressTimer);
        progressTimer = null;
      }
      await editChain;
      await this.finishProgressMessage(
        group,
        chatId,
        statusMessage,
        formatCheckResult(result),
      );
    } catch (error) {
      if (progressTimer) {
        clearTimeout(progressTimer);
        progressTimer = null;
      }
      await editChain;
      await this.finishProgressMessage(
        group,
        chatId,
        statusMessage,
        `立即检查失败\n${cleanText(error?.message, 240) || "未知错误"}`,
      );
    }
  }

  async startAccountSync(group, chatId) {
    if (!this.accountSyncService?.sync) {
      await this.sendMessage(group, chatId, "账号同步服务暂不可用。");
      return;
    }
    if (!this.reserveOperation("sync")) {
      await this.sendMessage(group, chatId, "已有账号同步任务正在执行，请稍候。");
      return;
    }
    let statusMessage = null;
    try {
      statusMessage = await this.sendMessage(
        group,
        chatId,
        "账号同步已开始，正在刷新账号收藏和预约。",
      );
    } catch (error) {
      this.releaseOperation("sync");
      throw error;
    }
    void this.performAccountSync(group, chatId, statusMessage)
      .catch((error) => {
        this.logError("telegram.bot.sync.failed", error);
      })
      .finally(() => {
        this.releaseOperation("sync");
      });
  }

  async performAccountSync(group, chatId, statusMessage) {
    let lastEditAt = 0;
    let editChain = Promise.resolve();
    const reportProgress = (progress) => {
      const nowMs = Date.now();
      if (
        this.progressThrottleMs > 0 &&
        nowMs - lastEditAt < this.progressThrottleMs
      ) {
        return;
      }
      lastEditAt = nowMs;
      const text = formatProgressText("账号同步进行中", progress);
      editChain = editChain
        .then(() =>
          this.editMessage(group, chatId, statusMessage?.message_id, text),
        )
        .catch(() => {});
    };
    try {
      const result = await this.accountSyncService.sync(
        { trigger: "telegram" },
        reportProgress,
      );
      await editChain;
      await this.finishProgressMessage(
        group,
        chatId,
        statusMessage,
        formatAccountSyncResult(result),
      );
    } catch (error) {
      await editChain;
      await this.finishProgressMessage(
        group,
        chatId,
        statusMessage,
        `账号同步失败\n${cleanText(error?.message, 240) || "未知错误"}`,
      );
    }
  }

  async startAddSubscription(group, chatId, payload) {
    const input = String(payload || "").trim();
    if (!input) {
      await this.sendMessage(
        group,
        chatId,
        "请发送 /add 分享链接或分享文本，也可以回复一条包含分享内容的 Telegram 消息后发送 /add。",
      );
      return;
    }
    if (!this.reserveOperation("add")) {
      await this.sendMessage(group, chatId, "已有追更正在添加，请稍候。");
      return;
    }
    let statusMessage = null;
    try {
      statusMessage = await this.sendMessage(
        group,
        chatId,
        "正在解析分享内容并添加追更。",
      );
    } catch (error) {
      this.releaseOperation("add");
      throw error;
    }
    void this.performAddSubscription(group, chatId, statusMessage, input)
      .catch((error) => {
        this.logError("telegram.bot.add.failed", error);
      })
      .finally(() => {
        this.releaseOperation("add");
      });
  }

  async performAddSubscription(group, chatId, statusMessage, input) {
    try {
      const result = await this.service.addSubscription(input);
      const action =
        result.action === "season_added"
          ? "已添加到已有系列"
          : "已添加追更";
      const text = [
        action,
        cleanText(result.title || result.seasonTitle, 120),
        Number(result.episodeCount) > 0
          ? `当前 ${Number(result.episodeCount)} 集`
          : "",
      ]
        .filter(Boolean)
        .join("\n");
      await this.finishProgressMessage(
        group,
        chatId,
        statusMessage,
        text,
      );
    } catch (error) {
      await this.finishProgressMessage(
        group,
        chatId,
        statusMessage,
        `添加追更失败\n${cleanText(error?.message, 240) || "未知错误"}`,
      );
    }
  }

  async finishProgressMessage(group, chatId, statusMessage, text) {
    const chunks = splitTelegramMessage(text);
    if (!chunks.length) {
      return;
    }
    if (statusMessage?.message_id) {
      try {
        await this.editMessage(
          group,
          chatId,
          statusMessage.message_id,
          chunks[0],
        );
        for (const chunk of chunks.slice(1)) {
          await this.callApi(group, "sendMessage", {
            chat_id: chatId,
            text: chunk,
            disable_web_page_preview: true,
          });
        }
        return;
      } catch {
        // Fall back to a new message when the original progress message is gone.
      }
    }
    await this.sendMessage(group, chatId, text);
  }

  async formatStatusMessage() {
    const dashboard = await this.service.getDashboard();
    const subscriptions = Array.isArray(dashboard.subscriptions)
      ? dashboard.subscriptions
      : [];
    const seasonCount = subscriptions.reduce(
      (sum, subscription) => sum + (Number(subscription.seasonCount) || 0),
      0,
    );
    const unreadCount = subscriptions.filter(
      (subscription) => subscription.hasUnreadUpdate,
    ).length;
    const lines = [
      "运行状态",
      `系列 ${subscriptions.length} 部｜已确认季 ${seasonCount} 个｜有更新 ${unreadCount} 部`,
      dashboard.app?.checking ? "检查状态：正在检查" : "检查状态：空闲",
      dashboard.app?.nextCheckAt
        ? `下次检查：${formatDateTime(dashboard.app.nextCheckAt)}`
        : "",
    ];
    if (this.accountSyncService?.status) {
      try {
        const syncStatus = await this.accountSyncService.status();
        const latest = syncStatus.latest;
        lines.push(syncStatus.running ? "账号同步：正在同步" : "账号同步：空闲");
        if (latest?.completedAt) {
          lines.push(
            `上次同步：${formatDateTime(latest.completedAt)}｜${
              latest.result === "error" ? "失败" : "完成"
            }`,
          );
        }
      } catch {
        // Account sync status is optional for the general status view.
      }
    }
    if (this.accountService?.status) {
      try {
        const account = await this.accountService.status();
        lines.push(
          account?.authenticated
            ? `红果账号：${cleanText(account.profile?.name || account.profile?.id, 80) || "已登录"}`
            : "红果账号：未登录",
        );
      } catch {
        // Keep the rest of the status output when account state is unavailable.
      }
    }
    return lines.filter(Boolean).join("\n");
  }

  logError(action, error) {
    if (!this.logger) {
      return;
    }
    const message = cleanText(error?.message, 500) || "未知错误";
    try {
      Promise.resolve(
        this.logger({
          category: "telegram",
          action,
          level: "warning",
          message,
        }),
      ).catch(() => {});
    } catch {
      // Logging failures must not stop Telegram polling.
    }
  }
}
