'use strict';

;(() => {
  const _log = console.log.bind(console)
  const _warn = console.warn.bind(console)
  const _error = console.error.bind(console)
  const stamp = () => new Date().toISOString().slice(11, 23)

  console.log = (...args) => _log(`[${stamp()}]`, ...args)
  console.warn = (...args) => _warn(`[${stamp()}]`, ...args)
  console.error = (...args) => _error(`[${stamp()}]`, ...args)
})();

const mineflayer = require('mineflayer')
const config = require('./config')
const { delay } = require('./utils/delay')
const { createLoadoutManager } = require('./utils/loadout')
const { fetchEventsAndStore, pickPreferredEvent } = require('./services/telegramEvents')

let bot = null
let bot2 = null
let loadoutManager = null
let postHubOutcome = null
let reconnectTimer = null
let reconnectTimer2 = null

let eventPollingTimer = null
let eventFlowRunning = false
let eventFlowPaused = false
let loadoutReady = false
let loadoutRetryTimer = null

let flyingTicker = null
let mimicTimeouts = []
let mimicActive = false
let mimicDisabled = false
let afterAuthDone = false
let eventCountdownTimer = null
let currentEventTarget = null
let currentEventActivationAtMs = null
let lastTeleportElapsedMs = null
let lastPearlFlightMs = null
let pearlReturnWatchId = 0
let pearlReturnSpawnTimer = null
let lastAuthAttemptAtMs = 0

let flyingTicker2 = null
let mimicTimeouts2 = []
let mimicActive2 = false
let mimicDisabled2 = false
let afterAuthDone2 = false
let lastAuthAttemptAtMs2 = 0

let bot2PlanTimeouts = []
let lastMainServerCmd = null
let homeLootJobId = 0


const AUTO_EAT_MIN_FOOD = 16
const AUTO_EAT_REGEN_MIN_FOOD = 18
const AUTO_EAT_CHECK_EVERY_MS = 1000
let autoEatInProgress = false
let autoEatNextCheckAt = 0
let autoEatLastAt = 0
let autoEatNoFoodLogAt = 0

const MIN_EVENT_ACTIVATION_SECONDS = 240
const TEST_EVENT_OVERRIDE = {
  server: 211,
  eventType: 'Метеоритный дождь',
  tier: 'Богатый',
  activationSeconds: 180,
  coordinates: '-2014 69 363'
}

const HOME_NAME = 'home'


const ENABLE_TEST_EVENT_OVERRIDE = false
const captchaSuccessTriggers = normalizeTriggerList(config.messages?.captchaPassed).concat([
  '[✾] Войдите в игру ⇝ /login <Пароль>'
])
captchaSuccessTriggers.push('успешно прошли проверку', 'Успешно прошли проверку', 'Зарегистрируйтесь')
const afterAuthTriggers = normalizeTriggerList(config.messages?.afterAuth)
afterAuthTriggers.push('инициализация')

if (captchaSuccessTriggers.length === 0) {
  console.log('[конфиг] messages.captchaPassed пуст, авто-регистрация не сработает')
}
if (afterAuthTriggers.length === 0) {
  console.log('[конфиг] messages.afterAuth пуст, команды после авторизации не сработают')
}

startBot()

function getBot2Config () {
  const raw = config?.secondBot ?? config?.bot2 ?? config?.secondaryBot ?? {}
  const enabled = raw?.enabled !== false
  const usernameRaw = raw?.username
  const username = typeof usernameRaw === 'string' && usernameRaw.length > 0 ? usernameRaw : `${config.username}2`
  const passwordRaw = raw?.password
  const password = typeof passwordRaw === 'string' && passwordRaw.length > 0 ? passwordRaw : config.password
  const afterAuthCommandRaw = raw?.afterAuthCommand
  const afterAuthCommand =
    typeof afterAuthCommandRaw === 'string' && afterAuthCommandRaw.length > 0 ? afterAuthCommandRaw : config.afterAuthCommand
  const tpaLeadMsRaw = raw?.tpaLeadMs
  const tpaLeadMs = Number.isFinite(Number(tpaLeadMsRaw)) ? Math.max(0, Number(tpaLeadMsRaw)) : 2000


  if (username === config.username) {
    return { enabled: false, reason: 'конфликт имени', username, password, afterAuthCommand, tpaLeadMs }
  }

  return { enabled, username, password, afterAuthCommand, tpaLeadMs }
}

function startBot () {
  cleanupLoadoutManager()
  cleanupBot2()
  resetRuntimeFlags()
  resetRuntimeFlags2()

  const { host, port, username } = config
  console.log('[бот] спавнк с конфигом:', { host, port, username })

  bot = mineflayer.createBot({
    host,
    port,
    username,
    version: '1.18.2',
    auth: 'offline',
    brand: 'vanilla',
    viewDistance: 'normal',
    enableTextFiltering: true
  })

  patchMainChatToMirrorServerCommands()

  loadoutManager = createLoadoutManager(bot, config.loadout)

  bindBotEvents()
  bindLoadoutEvents()
  startBot2()
}

function startBot2 () {
  resetRuntimeFlags2()
  const bot2Cfg = getBot2Config()
  if (!bot2Cfg.enabled) {
    if (bot2Cfg.reason) console.log('[бот2] спавнчен:', bot2Cfg.reason)
    return
  }

  const { host, port } = config
  console.log('[бот2] спавнк с конфигом:', { host, port, username: bot2Cfg.username })

  bot2 = mineflayer.createBot({
    host,
    port,
    username: bot2Cfg.username,
    version: '1.18.2',
    auth: 'offline',
    brand: 'vanilla',
    viewDistance: 'normal',
    enableTextFiltering: true
  })

  bindBot2Events()
}

function patchMainChatToMirrorServerCommands () {
  if (!bot || typeof bot.chat !== 'function') return false
  if (bot.chat?.__mirrorMainToBot2 === true) return true

  const original = bot.chat.bind(bot)
  const wrapped = (msg) => {
    original(msg)
    try {
      mirrorMainServerCommand(msg)
    } catch (err) {
      console.log('[бот2] спавна зеркалирования', err)
    }
    try {
      maybeStartHomeHomeLootFlow(msg)
    } catch (err) {
      console.log('[лут] ошибка лута /home homeика', err)
    }
  }
  wrapped.__mirrorMainToBot2 = true
  bot.chat = wrapped
  console.log('[бот2] хук зеркалирования чата основного бота установлен')
  return true
}

function shouldMirrorToBot2 (msg) {
  if (typeof msg !== 'string') return false
  const trimmed = msg.trim()

  return trimmed.startsWith('/hub') || trimmed.startsWith('/an') || trimmed.startsWith('/server')
}

function mirrorMainServerCommand (msg) {
  if (!shouldMirrorToBot2(msg)) return
  lastMainServerCmd = msg
  if (!bot2 || !afterAuthDone2) return

  try {
    console.log('[бот2] команда основного -> бот2:', msg)
    setTimeout(() => {
      try { bot2?.chat(msg) } catch {}
    }, 250)
  } catch {}
}

function bindBotEvents () {
  bot.on('login', () => {
    patchMainChatToMirrorServerCommands()
    console.log('[бот] вход выполнен как', bot.username)
    setTimeout(() => {
      if (!mimicActive) startVanillaMimicTimers()
    }, 200)
  })

  bot.on('spawn', () => {
    console.log('[бот] спавн')
    startVanillaMimicTimers()
  })

  bot.on('message', async (message) => {
    patchMainChatToMirrorServerCommands()
    const text = message.toString()
    console.log(`[чат] ${text}`)

    if (!afterAuthDone && matchesTrigger(text, captchaSuccessTriggers)) {
      const now = Date.now()
      if (now - lastAuthAttemptAtMs < 6000) {
        return
      }
      lastAuthAttemptAtMs = now

      console.log('[бот] окно авторизации, выполняю регистрацию и вход...')

      mimicDisabled = true
      stopVanillaMimicTimers()

      await delay(100)
      bot.chat(`/reg ${config.password}`)
      await delay(100)
      bot.chat(`/login ${config.password}`)
    }

    if (!afterAuthDone && matchesTrigger(text, afterAuthTriggers)) {
      afterAuthDone = true

      mimicDisabled = true
      stopVanillaMimicTimers()

      console.log('[бот] авторизован, выполняю команды после входа...')
      await delay(2000)
      if (config.afterAuthCommand && typeof config.afterAuthCommand === 'string') {
        bot.chat(config.afterAuthCommand)
      }

      await delay(3000)
      bot.chat(`/tpa ${config.tpaTarget}`)

      if (loadoutManager) {
        console.log('[снаряжение] начинаю экипировку...')
        loadoutManager.start()
      }
    }
  })

  bot.on('kicked', (reason) => {
    console.log(`[бот] кикнут: ${reason}`)
    stopVanillaMimicTimers()
    cleanupLoadoutManager()
    bot = null
    scheduleReconnect(`kicked: ${reason}`)
  })

  bot.on('end', (reason) => {
    console.log(`[лут] соединение закрыто: ${reason}`)
    stopVanillaMimicTimers()
    cleanupLoadoutManager()
    bot = null
    scheduleReconnect(`end: ${reason}`)
  })

  bot.on('error', (err) => {
    console.log(`[бот] ошибка: ${err}`)
  })
}

function bindBot2Events () {
  bot2.on('login', () => {
    console.log('[бот2] вход выполнен как', bot2.username)
    setTimeout(() => {
      if (!mimicActive2) startVanillaMimicTimers2()
    }, 200)
  })

  bot2.on('spawn', () => {
    console.log('[бот2] спавн')
    startVanillaMimicTimers2()
  })

  bot2.on('message', async (message) => {
    const text = message.toString()
    console.log(`[чат2] ${text}`)

    if (!afterAuthDone2 && matchesTrigger(text, captchaSuccessTriggers)) {
      const now = Date.now()
      if (now - lastAuthAttemptAtMs2 < 6000) {
        return
      }
      lastAuthAttemptAtMs2 = now

      console.log('[бот2] окно авторизации, выполняю регистрацию и вход...')

      mimicDisabled2 = true
      stopVanillaMimicTimers2()

      const bot2Cfg = getBot2Config()
      await delay(100)
      bot2.chat(`/reg ${bot2Cfg.password}`)
      await delay(100)
      bot2.chat(`/login ${bot2Cfg.password}`)
    }

    if (!afterAuthDone2 && matchesTrigger(text, afterAuthTriggers)) {
      afterAuthDone2 = true

      mimicDisabled2 = true
      stopVanillaMimicTimers2()

      console.log('[бот2] авторизован, выполняю команды после входа...')
      const bot2Cfg = getBot2Config()
      await delay(1000)
      if (bot2Cfg.afterAuthCommand && typeof bot2Cfg.afterAuthCommand === 'string') {
        bot2.chat(bot2Cfg.afterAuthCommand)
      }


      if (lastMainServerCmd && shouldMirrorToBot2(lastMainServerCmd)) {
        await delay(800)
        try {
          console.log('[бот2] синхронизация с командой основного:', lastMainServerCmd)
          bot2.chat(lastMainServerCmd)
        } catch {}
      }
    }
  })

  bot2.on('kicked', (reason) => {
    console.log(`[бот2] кикнут: ${reason}`)
    resetRuntimeFlags2()
    bot2 = null
    scheduleReconnect2(`kicked: ${reason}`)
  })

  bot2.on('end', (reason) => {
    console.log(`[бот2] соединение закрыто: ${reason}`)
    resetRuntimeFlags2()
    bot2 = null
    scheduleReconnect2(`end: ${reason}`)
  })

  bot2.on('error', (err) => {
    console.log(`[бот2] ошибка: ${err}`)
  })
}

function bindLoadoutEvents () {
  if (!loadoutManager) return
  if (typeof loadoutManager.removeAllListeners === 'function') {
    loadoutManager.removeAllListeners()
  }
  loadoutManager.on('loadout:ready', () => {
    loadoutReady = true
    triggerPostHubAction(true).catch((err) => console.log('[после-хаба] ошибка действия (loadout:ready)', err))
  })
  loadoutManager.on('loadout:needsItems', () => {
    loadoutReady = false
    stopEventPolling()
    triggerPostHubAction(false).catch((err) => console.log('[после-хаба] ошибка действия (loadout:needsItems)', err))
  })
}

function stopVanillaMimicTimers () {
  for (const t of mimicTimeouts) clearTimeout(t)
  mimicTimeouts = []
  if (flyingTicker !== null) {
    clearInterval(flyingTicker)
    flyingTicker = null
  }
  mimicActive = false
  console.log('[бот] vanilla-mimic остановлен')
}

function stopVanillaMimicTimers2 () {
  for (const t of mimicTimeouts2) clearTimeout(t)
  mimicTimeouts2 = []
  if (flyingTicker2 !== null) {
    clearInterval(flyingTicker2)
    flyingTicker2 = null
  }
  mimicActive2 = false
  console.log('[бот2] vanilla-mimic остановлен')
}

function startVanillaMimicTimers () {
  if (mimicDisabled || mimicActive) return
  stopVanillaMimicTimers()
  mimicActive = true
  console.log('[бот] vanilla-mimic запущен')

  const swingDelay = 430 + Math.floor(Math.random() * 70)
  const jitter = Math.floor(Math.random() * 30)

  const schedule = (fn, delayMs) => {
    const t = setTimeout(() => {
      mimicTimeouts = mimicTimeouts.filter((id) => id !== t)
      fn()
    }, delayMs)
    mimicTimeouts.push(t)
  }

  const sendArm = (hand) => {
    if (!bot?._client || bot._client.ended) return
    try {
      console.log('[бот] vanilla-mimic: рука ->', hand)
      bot._client.write('arm_animation', { hand })
    } catch (err) {
      console.log('[бот] vanilla-mimic: ошибка анимации руки', err)
    }
  }

  const sendFlying = () => {
    if (!bot?._client || bot._client.ended) return
    const onGround = !!bot.entity?.onGround
    try {
      console.log('[бот] vanilla-mimic: полет ->', onGround)
      bot._client.write('flying', { onGround })
    } catch (err) {
      console.log('[бот] vanilla-mimic: ошибка полета', err)
    }
  }

  schedule(() => sendArm(0), 280 + jitter)
  schedule(() => sendArm(1), 320 + jitter)

  schedule(sendFlying, 420 + jitter)
  schedule(sendFlying, 480 + jitter)
  schedule(sendFlying, 540 + jitter)

  const flyingInterval = 760 + Math.floor(Math.random() * 80)
  flyingTicker = setInterval(sendFlying, flyingInterval)
}

function startVanillaMimicTimers2 () {
  if (mimicDisabled2 || mimicActive2) return
  stopVanillaMimicTimers2()
  mimicActive2 = true
  console.log('[бот2] vanilla-mimic запущен')

  const swingDelay = 430 + Math.floor(Math.random() * 70)
  const jitter = Math.floor(Math.random() * 30)

  const schedule = (fn, delayMs) => {
    const t = setTimeout(() => {
      mimicTimeouts2 = mimicTimeouts2.filter((id) => id !== t)
      fn()
    }, delayMs)
    mimicTimeouts2.push(t)
  }

  const sendArm = (hand) => {
    if (!bot2?._client || bot2._client.ended) return
    try {
      console.log('[бот2] vanilla-mimic: рука ->', hand)
      bot2._client.write('arm_animation', { hand })
    } catch (err) {
      console.log('[бот2] vanilla-mimic: ошибка анимации руки', err)
    }
  }

  const sendFlying = () => {
    if (!bot2?._client || bot2._client.ended) return
    const onGround = !!bot2.entity?.onGround
    try {
      console.log('[бот2] vanilla-mimic: полет ->', onGround)
      bot2._client.write('flying', { onGround })
    } catch (err) {
      console.log('[бот2] vanilla-mimic: ошибка полета', err)
    }
  }

  schedule(() => sendArm(0), 280 + jitter)
  schedule(() => sendArm(1), 320 + jitter)

  schedule(sendFlying, 420 + jitter)
  schedule(sendFlying, 480 + jitter)
  schedule(sendFlying, 540 + jitter)

  const flyingInterval = 760 + Math.floor(Math.random() * 80)
  flyingTicker2 = setInterval(sendFlying, flyingInterval)
}

function cleanupLoadoutManager () {
  if (!loadoutManager) return
  if (typeof loadoutManager.removeAllListeners === 'function') {
    loadoutManager.removeAllListeners()
  }
  loadoutManager.stop?.()
  loadoutManager = null
}

function cleanupBot2 () {
  if (reconnectTimer2) {
    clearTimeout(reconnectTimer2)
    reconnectTimer2 = null
  }
  clearBot2PlanTimeouts()

  if (!bot2) return
  try {
    if (typeof bot2.removeAllListeners === 'function') bot2.removeAllListeners()
  } catch {}
  try { bot2.end?.() } catch {}
  bot2 = null
  stopVanillaMimicTimers2()
}

function clearBot2PlanTimeouts () {
  for (const t of bot2PlanTimeouts) clearTimeout(t)
  bot2PlanTimeouts = []
}

function resetRuntimeFlags () {
  postHubOutcome = null
  afterAuthDone = false
  lastAuthAttemptAtMs = 0
  mimicDisabled = false
  mimicActive = false
  mimicTimeouts = []
  loadoutReady = false
  eventFlowRunning = false
  eventFlowPaused = false
  stopEventPolling()
  if (loadoutRetryTimer) {
    clearTimeout(loadoutRetryTimer)
    loadoutRetryTimer = null
  }
  if (eventCountdownTimer) {
    clearInterval(eventCountdownTimer)
    eventCountdownTimer = null
  }
  currentEventTarget = null
  stopVanillaMimicTimers()
}

function resetRuntimeFlags2 () {
  afterAuthDone2 = false
  lastAuthAttemptAtMs2 = 0
  mimicDisabled2 = false
  mimicActive2 = false
  mimicTimeouts2 = []
  stopVanillaMimicTimers2()
  clearBot2PlanTimeouts()
}

function scheduleReconnect (reason) {
  if (config.reconnect?.enabled === false) return
  if (eventFlowPaused) return
  if (reconnectTimer) return
  const delayMs = config.reconnect?.delayMs ?? 10000
  console.log(`[реконнект] ${reason}, переподключение через ${delayMs}мс`)
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    startBot()
  }, delayMs)
}

function scheduleReconnect2 (reason) {
  if (config.reconnect?.enabled === false) return
  if (eventFlowPaused) return
  if (reconnectTimer2) return
  const delayMs = config.reconnect?.delayMs ?? 10000
  console.log(`[реконнект] бот2 ${reason}, переподключение через ${delayMs}мс`)
  reconnectTimer2 = setTimeout(() => {
    reconnectTimer2 = null
    startBot2()
  }, delayMs)
}

function scheduleBot2TpaBeforeMainRtp (rtpCmdAt) {
  const bot2Cfg = getBot2Config()
  if (!bot2Cfg.enabled) return
  if (!Number.isFinite(Number(rtpCmdAt))) return

  clearBot2PlanTimeouts()

  const tpaCmdAt = Number(rtpCmdAt) - bot2Cfg.tpaLeadMs
  const now = Date.now()
  const waitMs = tpaCmdAt - now

  console.log('[бот2] после спавна: планирую /tpa к основному', {
    main: config.username,
    bot2: bot2Cfg.username,
    tpaLeadMs: bot2Cfg.tpaLeadMs,
    tpaCmdAt: new Date(tpaCmdAt).toISOString(),
    rtpCmdAt: new Date(rtpCmdAt).toISOString(),
    waitMs: Math.max(0, waitMs)
  })

  const fire = () => {
    const cmd = `/tpa ${config.username}`
    if (!bot2 || !afterAuthDone2) {
      console.log('[бот2] после спавна: пропуск /tpa (бот2 не готов)', { cmd, bot2: Boolean(bot2), afterAuthDone2 })
      return
    }
    try {
      console.log('[бот2] после спавна: отправляю', cmd)
      bot2.chat(cmd)
    } catch (err) {
      console.log('[бот2] после спавна: ошибка /tpa', err)
    }
  }

  if (waitMs <= 0) {
    fire()
    return
  }

  const t = setTimeout(() => {
    bot2PlanTimeouts = bot2PlanTimeouts.filter((id) => id !== t)
    fire()
  }, waitMs)
  bot2PlanTimeouts.push(t)
}

async function bot2BackOffFor (ms = 1000) {
  const b = bot2
  if (!b) return

  const safeMs = Number.isFinite(Number(ms)) ? Math.max(0, Number(ms)) : 1000

  try { b.setControlState('back', true) } catch {}
  try {
    await delay(safeMs)
  } finally {
    try { b.setControlState('back', false) } catch {}
  }
}

async function bot2OnMainRtpTeleported () {
  const bot2Cfg = getBot2Config()
  if (!bot2Cfg.enabled) return


  if (bot2 && afterAuthDone2) {
    const cmd = `/tpaccept`
    try {
      console.log('[бот2] после спавна: отправляю', cmd)
      bot2.chat(cmd)
      bot2BackOffFor(1000).catch((err) => console.log('[бот2] после спавна: ошибка паузы', err))
    } catch (err) {
      console.log('[бот2] после спавна: ошибка /tpaccept', err)
    }
  } else {
    console.log('[бот2] после спавна: пропуск /tpaccept (бот2 не готов)', { bot2: Boolean(bot2), afterAuthDone2 })
  }


  if (bot && bot2Cfg.username) {
    const cmd = `/tpaccept`
    await delay(250)
    try {
      console.log('[бот] после спавна: принимаю tpa от бот2:', cmd)
      bot.chat(cmd)
    } catch (err) {
      console.log('[бот] после спавна: ошибка tpaccept для бот2', err)
    }
  }
}

async function triggerPostHubAction (wasSuccessful) {
  loadoutManager?.stop()
  if (eventFlowPaused) return
  if (!bot) {
    postHubOutcome = wasSuccessful
    return
  }

  if (!wasSuccessful) {
    loadoutReady = false
    stopEventPolling()
    console.log('[ивенты] снаряжение не готово -> пропуск ивентов')

    if (postHubOutcome !== false) {
      postHubOutcome = false
      console.log('[после-хаба] снаряжение не готово, иду в хаб...')
      await delay(500)
      bot.chat('/hub')
    }

    scheduleLoadoutRetry()
    return
  }

  loadoutReady = true
  if (postHubOutcome !== true) {
    postHubOutcome = true
    console.log('[после-хаба] снаряжение готово, иду в хаб...')
    await delay(500)
    bot.chat('/hub')
  }

  if (!config.telegram?.enabled) {
    console.log('[телеграм] конфиг отключен, пропускаю получение ивентов')
    return
  }

  startEventPolling()
}

function stopEventPolling () {
  if (!eventPollingTimer) return
  clearInterval(eventPollingTimer)
  eventPollingTimer = null
}

function startEventPolling () {
  if (!bot) return
  if (eventFlowPaused) return
  if (!config.telegram?.enabled) return
  if (!loadoutReady) return
  if (eventFlowRunning) return
  if (eventPollingTimer) return

  const pollMsRaw = config.telegram?.pollMs
  const pollMs = Number(pollMsRaw ?? 60000)
  const safePollMs = Number.isFinite(pollMs) ? Math.max(5000, pollMs) : 60000

  let tickRunning = false

  const tick = async () => {
    if (tickRunning) return
    if (eventFlowPaused) return
    if (!bot || !loadoutReady || eventFlowRunning || currentEventActivationAtMs) return

    tickRunning = true
    try {
      const parsed = await fetchEventsAndStore(config.telegram)
      const entries = parsed?.entries
      if (!Array.isArray(entries) || entries.length === 0) {
        console.log(`[ивенты] ивенты не получены, повтор через ${Math.round(safePollMs / 1000)}с`)
        return
      }
      await handlePreferredEvent(parsed)
    } catch (err) {
      console.log('[телеграм] не удалось получить ивенты', err)
    } finally {
      tickRunning = false
    }
  }

  tick().catch((err) => console.log('[ивенты] ошибка тика опроса', err))
  eventPollingTimer = setInterval(() => {
    tick().catch((err) => console.log('[ивенты] ошибка тика опроса', err))
  }, safePollMs)
}

function scheduleLoadoutRetry () {
  if (!loadoutManager) return
  if (loadoutRetryTimer) return

  const retryMsRaw = config.loadout?.retryMs ?? config.loadout?.checkIntervalMs
  const retryMs = Number(retryMsRaw)
  if (!Number.isFinite(retryMs) || retryMs <= 0) return

  const safeRetryMs = Math.max(30000, retryMs)
  console.log(`[снаряжение] повтор через ${Math.round(safeRetryMs / 1000)}с`)
  loadoutRetryTimer = setTimeout(() => {
    loadoutRetryTimer = null
    if (!loadoutManager) return
    if (loadoutReady) return
    console.log('[снаряжение] начинаю экипировку...')
    loadoutManager.start()
  }, safeRetryMs)
}

function normalizeTriggerList (raw) {
  if (!raw) return []
  const list = Array.isArray(raw) ? raw : [raw]
  return list
    .filter((entry) => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter(Boolean)
}

function matchesTrigger (text, triggers) {
  if (!text || !Array.isArray(triggers) || triggers.length === 0) return false
  return triggers.some((trigger) => text.includes(trigger))
}

async function waitForTeleportAfterCommand ({
  timeoutMs = 45000,
  minDistance = 32,
  minDistanceXZ = null,
  ignoreY = false
} = {}) {
  if (!bot?.entity?.position) return { ok: false, via: 'no-entity' }

  const startPos = bot.entity.position.clone()
  const formatPos = (pos) => ({
    x: Number(pos.x.toFixed(2)),
    y: Number(pos.y.toFixed(2)),
    z: Number(pos.z.toFixed(2))
  })
  const minDist3dSq = minDistance * minDistance

  const hasMinDistanceXZ =
    minDistanceXZ !== null &&
    minDistanceXZ !== undefined &&
    minDistanceXZ !== '' &&
    Number.isFinite(Number(minDistanceXZ)) &&
    Number(minDistanceXZ) > 0
  const minDistXZ = hasMinDistanceXZ ? Number(minDistanceXZ) : minDistance
  const minDistXZSq = minDistXZ * minDistXZ
  const startedAtMs = Date.now()
  let sawTeleportChat = false
  let sawTeleportWarmupChat = false
  let sawTeleportExecutingChat = false

  const successChatTriggers = [
    'Вы успешно телепортировались',
    'успешно телепортировались',
    'Teleportation successful',
    'You have been teleported'
  ]

  const pendingChatTriggers = ['Телепортация', 'Teleportation!']

  const executingChatTriggers = ['Телепортирование', 'Teleporting...']

  return await new Promise((resolve) => {
    let done = false
    let timeout = null
    let poller = null

    const cleanup = () => {
      if (timeout) clearTimeout(timeout)
      if (poller) clearInterval(poller)
      if (bot) {
        bot.removeListener('message', onMessage)
        bot.removeListener('move', onMove)
        bot.removeListener('forcedMove', onMove)
      }
    }

    const finish = (result) => {
      if (done) return
      done = true
      cleanup()
      const elapsedMs = Date.now() - startedAtMs
      if (result && typeof result === 'object') result.elapsedMs = elapsedMs
      if (result && result.ok) lastTeleportElapsedMs = elapsedMs
      resolve(result)
    }

    const checkDistance = () => {
      if (!bot?.entity?.position) return



      try {
        maybeAutoEat('teleport-wait').catch(() => {})
      } catch {}

      const pos = bot.entity.position
      const dx = pos.x - startPos.x
      const dy = pos.y - startPos.y
      const dz = pos.z - startPos.z
      const dist3dSq = dx * dx + dy * dy + dz * dz
      const distXZSq = dx * dx + dz * dz

      const okByXZ = distXZSq >= minDistXZSq
      const okBy3d = dist3dSq >= minDist3dSq
      const ok = ignoreY ? okByXZ : (okByXZ || okBy3d)

      if (ok) {
        finish({
          ok: true,
          via: 'position',
          distance: Math.sqrt(dist3dSq),
          distanceXZ: Math.sqrt(distXZSq),
          sawTeleportChat,
          sawTeleportWarmupChat,
          sawTeleportExecutingChat,
          from: formatPos(startPos),
          to: formatPos(pos)
        })
      }
    }

    const onMessage = (message) => {
      const text = message.toString()
      if (successChatTriggers.some((trigger) => text.includes(trigger))) {
        sawTeleportChat = true
        const pos = bot?.entity?.position
        const dx = pos ? pos.x - startPos.x : 0
        const dy = pos ? pos.y - startPos.y : 0
        const dz = pos ? pos.z - startPos.z : 0
        const distSq = dx * dx + dy * dy + dz * dz
        finish({
          ok: true,
          via: 'chat',
          text,
          distance: pos ? Math.sqrt(distSq) : null,
          sawTeleportChat,
          from: formatPos(startPos),
          to: pos ? formatPos(pos) : null
        })
        return
      }
      if (pendingChatTriggers.some((trigger) => text.includes(trigger))) {
        sawTeleportChat = true
        sawTeleportWarmupChat = true
      }
      if (executingChatTriggers.some((trigger) => text.includes(trigger))) {
        sawTeleportChat = true
        sawTeleportExecutingChat = true
      }
    }

    const onMove = () => {
      checkDistance()
    }

    bot.on('message', onMessage)
    bot.on('move', onMove)
    bot.on('forcedMove', onMove)

    poller = setInterval(checkDistance, 100)
    timeout = setTimeout(() => {
      const pos = bot?.entity?.position
      const dx = pos ? pos.x - startPos.x : 0
      const dy = pos ? pos.y - startPos.y : 0
      const dz = pos ? pos.z - startPos.z : 0
      const dist3dSq = dx * dx + dy * dy + dz * dz
      const distXZSq = dx * dx + dz * dz
      checkDistance()
      finish({
        ok: false,
        via: 'timeout',
        sawTeleportChat,
        sawTeleportWarmupChat,
        sawTeleportExecutingChat,
        distance: pos ? Math.sqrt(dist3dSq) : null,
        distanceXZ: pos ? Math.sqrt(distXZSq) : null,
        from: formatPos(startPos),
        to: pos ? formatPos(pos) : null
      })
    }, timeoutMs)

    checkDistance()
  })
}

async function waitForPositionJump ({
  timeoutMs = 12000,
  pollMs = 50,
  minJump = 8,
  minJumpY = 10
} = {}) {
  if (!bot?.entity?.position) return { ok: false, via: 'no-entity' }

  const formatPos = (pos) => ({
    x: Number(pos.x.toFixed(2)),
    y: Number(pos.y.toFixed(2)),
    z: Number(pos.z.toFixed(2))
  })

  const startedAtMs = Date.now()
  let prev = bot.entity.position.clone()

  return await new Promise((resolve) => {
    let done = false
    let timeout = null
    let poller = null

    const cleanup = () => {
      if (timeout) clearTimeout(timeout)
      if (poller) clearInterval(poller)
    }

    const finish = (res) => {
      if (done) return
      done = true
      cleanup()
      const elapsedMs = Date.now() - startedAtMs
      if (res && typeof res === 'object') res.elapsedMs = elapsedMs
      resolve(res)
    }

    poller = setInterval(() => {
      if (!bot?.entity?.position) return
      const cur = bot.entity.position
      const dx = cur.x - prev.x
      const dy = cur.y - prev.y
      const dz = cur.z - prev.z
      const jump = Math.sqrt(dx * dx + dy * dy + dz * dz)



      if (jump >= minJump && Math.abs(dy) >= minJumpY) {
        finish({
          ok: true,
          via: 'position-jump',
          jump,
          from: formatPos(prev),
          to: formatPos(cur)
        })
        return
      }

      prev = cur.clone()
    }, Math.max(20, Number(pollMs) || 50))

    timeout = setTimeout(() => finish({ ok: false, via: 'timeout' }), Math.max(200, Number(timeoutMs) || 12000))
  })
}

function maybeStartHomeHomeLootFlow (msg) {
  if (typeof msg !== 'string') return
  if (!bot || !afterAuthDone) return

  const normalized = msg.trim().replace(/\s+/g, ' ')
  if (normalized.toLowerCase() !== '/home home') return

  homeLootJobId += 1
  const jobId = homeLootJobId
  console.log('[лут] обнаружена команда:', normalized, { jobId })

  runHomeHomeLootFlow(jobId).catch((err) => console.log('[лут] ошибка лута /home home', err))
}

function isContainerWindow (window) {
  if (!window?.type) return false
  const type = window.type.toString()
  const allowedTokens = ['chest', 'generic', 'container', 'shulker', 'barrel', 'hopper', 'dispenser', 'dropper']
  return allowedTokens.some(token => type.includes(token))
}

function getNearbyChestBlocks ({ maxDistance = 8, count = 64 } = {}) {
  if (!bot?.entity) return []
  const ids = []
  const byName = bot.registry?.blocksByName
  const pushId = (name) => {
    const id = byName?.[name]?.id
    if (Number.isFinite(id)) ids.push(id)
  }
  pushId('chest')
  pushId('ender_chest')

  if (ids.length === 0) return []

  const positions = bot.findBlocks({
    matching: ids,
    maxDistance: Number.isFinite(Number(maxDistance)) ? Math.max(1, Number(maxDistance)) : 8,
    count: Number.isFinite(Number(count)) ? Math.max(1, Number(count)) : 64
  })

  return (positions || [])
    .map((pos) => bot.blockAt(pos))
    .filter(Boolean)
}

function pickChestRightOrNearest (blocks) {
  if (!bot?.entity?.position) return null
  if (!Array.isArray(blocks) || blocks.length === 0) return null

  const wrapRadPi = (rad) => {
    const twoPi = Math.PI * 2
    let r = (rad + Math.PI) % twoPi
    if (r < 0) r += twoPi
    return r - Math.PI
  }

  const getYawTo = (from, to) => {
    const dx = to.x - from.x
    const dz = to.z - from.z
    const notchianYaw = Math.atan2(-dx, dz)
    return wrapRadPi(Math.PI - notchianYaw)
  }

  const ent = bot.entity
  const from = ent.position
  const yaw0 = Number.isFinite(ent.yaw) ? ent.yaw : 0

  const scored = blocks
    .filter((b) => b?.position)
    .map((b) => {
      const to = b.position.offset(0.5, 0.5, 0.5)
      const dx = to.x - from.x
      const dy = to.y - from.y
      const dz = to.z - from.z
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz)
      const yawTo = getYawTo(from, to)
      const deltaYaw = wrapRadPi(yawTo - yaw0)
      return { block: b, dist, deltaYaw }
    })
    .filter((row) => Number.isFinite(row.dist))

  if (scored.length === 0) return null

  const right = scored.filter((row) => row.deltaYaw > 0)
  const list = right.length > 0 ? right : scored
  list.sort((a, b) => a.dist - b.dist)
  return list[0]?.block ?? null
}

function sendUseBlockIgnoringEntities (block) {
  if (!bot?._client || !block?.position) return false
  const pos = block.position
  const direction = 1

  try {
    if (bot.supportFeature('blockPlaceHasHandAndIntCursor')) {
      bot._client.write('block_place', {
        location: pos,
        direction,
        hand: 0,
        cursorX: 8,
        cursorY: 8,
        cursorZ: 8
      })
    } else if (bot.supportFeature('blockPlaceHasHandAndFloatCursor')) {
      bot._client.write('block_place', {
        location: pos,
        direction,
        hand: 0,
        cursorX: 0.5,
        cursorY: 0.5,
        cursorZ: 0.5
      })
    } else if (bot.supportFeature('blockPlaceHasInsideBlock')) {
      bot._client.write('block_place', {
        location: pos,
        direction,
        hand: 0,
        cursorX: 0.5,
        cursorY: 0.5,
        cursorZ: 0.5,
        insideBlock: false,
        sequence: 0,
        worldBorderHit: false
      })
    } else if (typeof bot.activateBlock === 'function') {
      bot.activateBlock(block).catch(() => {})
      return true
    } else {
      return false
    }

    try { bot.swingArm() } catch {}
    return true
  } catch {
    return false
  }
}

async function waitForContainerWindowOpen (timeoutMs = 4000) {
  const safeTimeout = Number.isFinite(Number(timeoutMs)) ? Math.max(100, Number(timeoutMs)) : 4000
  if (!bot) return null

  return await new Promise((resolve) => {
    let done = false
    let t = null

    const cleanup = () => {
      if (t) clearTimeout(t)
      if (bot) bot.removeListener('windowOpen', onOpen)
    }

    const finish = (window) => {
      if (done) return
      done = true
      cleanup()
      resolve(window)
    }

    const onOpen = (window) => {
      if (!isContainerWindow(window)) return
      finish(window)
    }

    bot.on('windowOpen', onOpen)
    t = setTimeout(() => finish(null), safeTimeout)
  })
}

async function openChestWindowWithSpam (block, { timeoutMs = 4000, clickEveryMs = 100 } = {}) {
  if (!bot || !block?.position) return null
  const safeTimeout = Number.isFinite(Number(timeoutMs)) ? Math.max(200, Number(timeoutMs)) : 4000
  const safeClickEvery = Number.isFinite(Number(clickEveryMs)) ? Math.max(50, Number(clickEveryMs)) : 100

  const windowPromise = waitForContainerWindowOpen(safeTimeout)
  const startedAt = Date.now()


  try { bot.lookAt(block.position.offset(0.5, 0.5, 0.5), true).catch(() => {}) } catch {}

  while (Date.now() - startedAt < safeTimeout) {
    sendUseBlockIgnoringEntities(block)
    const win = await Promise.race([windowPromise, delay(safeClickEvery).then(() => null)])
    if (win) return win
  }

  return await windowPromise
}

async function waitForOnGroundStable ({
  timeoutMs = 30000,
  pollMs = 50,
  stableMs = 350
} = {}) {
  if (!bot?.entity) return { ok: false, reason: 'no-entity' }

  const safeTimeout = Number.isFinite(Number(timeoutMs)) ? Math.max(200, Number(timeoutMs)) : 30000
  const safePoll = Number.isFinite(Number(pollMs)) ? Math.max(20, Number(pollMs)) : 50
  const safeStable = Number.isFinite(Number(stableMs)) ? Math.max(0, Number(stableMs)) : 350

  const startedAtMs = Date.now()
  let stableSince = null
  let prevPos = bot.entity.position?.clone?.() ?? null
  let lastDebug = null

  while (Date.now() - startedAtMs < safeTimeout) {
    const ent = bot?.entity
    if (!ent) return { ok: false, reason: 'no-entity' }

    const pos = ent.position
    const onGround = Boolean(ent.onGround)
    const vyRaw = ent.velocity?.y ?? 0
    const vy = Number.isFinite(vyRaw) ? vyRaw : 0




    const dy = prevPos && pos ? pos.y - prevPos.y : null
    const verticalSettled = dy == null ? false : Math.abs(dy) < 0.003
    const vyOk = verticalSettled ? true : Math.abs(vy) < 0.08

    let supported = false
    let belowName = null
    let belowBB = null
    try {
      const below = bot?.blockAt?.(pos?.offset?.(0, -0.5, 0))
      if (below) {
        belowName = below.name ?? null
        belowBB = below.boundingBox ?? null
        supported = belowBB != null && belowBB !== 'empty'
      }
    } catch {}

    const stablePrimary = onGround && vyOk
    const stableFallback = !onGround && !ent.elytraFlying && supported && verticalSettled
    const stableNow = stablePrimary || stableFallback
    const via = stablePrimary ? 'onGround' : stableFallback ? 'support' : null

    lastDebug = {
      via,
      onGround,
      elytraFlying: Boolean(ent.elytraFlying),
      vy: Number(vy.toFixed(4)),
      dy: dy == null ? null : Number(dy.toFixed(4)),
      supported,
      below: belowName ? { name: belowName, boundingBox: belowBB } : null,
      pos: pos ? { x: Number(pos.x.toFixed(2)), y: Number(pos.y.toFixed(2)), z: Number(pos.z.toFixed(2)) } : null
    }

    if (stableNow) {
      if (stableSince == null) stableSince = Date.now()
      if (Date.now() - stableSince >= safeStable) {
        return { ok: true, elapsedMs: Date.now() - startedAtMs, ...lastDebug }
      }
    } else {
      stableSince = null
    }

    prevPos = pos?.clone?.() ?? prevPos
    await delay(safePoll)
  }

  return { ok: false, reason: 'timeout', elapsedMs: Date.now() - startedAtMs, last: lastDebug }
}

async function lootAllFromWindow (window, { stackDelayMs = 200, maxStacks = 200 } = {}) {
  if (!bot || !window) return { ok: false, reason: 'no-window' }
  const invStart = Number(window.inventoryStart ?? 0)
  const invEnd = Number(window.inventoryEnd ?? 0)
  if (!Number.isFinite(invStart) || !Number.isFinite(invEnd) || invEnd <= invStart) {
    try { bot.closeWindow(window) } catch {}
    return { ok: false, reason: 'bad-window', invStart, invEnd }
  }

  const safeDelay = Number.isFinite(Number(stackDelayMs)) ? Math.max(0, Number(stackDelayMs)) : 200
  const safeMaxStacks = Number.isFinite(Number(maxStacks)) ? Math.max(1, Number(maxStacks)) : 200

  let movedStacks = 0
  let movedItems = 0
  let stoppedBy = 'empty'

  try {
    while (movedStacks < safeMaxStacks) {
      const slots = window?.slots
      const item = Array.isArray(slots) ? slots.slice(0, invStart).find(Boolean) : null
      if (!item) break

      const count = Number(item.count ?? 0)
      if (!Number.isFinite(count) || count <= 0) break

      await bot.transfer({
        window,
        itemType: item.type,
        metadata: item.metadata,
        count,
        nbt: item.nbt,
        sourceStart: 0,
        sourceEnd: invStart,
        destStart: invStart,
        destEnd: invEnd
      })

      movedStacks += 1
      movedItems += count

      if (safeDelay > 0) await delay(safeDelay)
    }
  } catch (err) {
    stoppedBy = 'error'
    console.log('[лут] перенос не удался', err?.message || err)
  } finally {
    try { bot.closeWindow(window) } catch {}
  }

  return { ok: true, movedStacks, movedItems, stoppedBy }
}

async function runHomeHomeLootFlow (jobId) {
  const isStale = () => jobId !== homeLootJobId
  if (!bot?.entity) return

  console.log('[лут] старт лута /home home...', { jobId })
  const tp = await waitForTeleportAfterCommand({ timeoutMs: 45000, minDistanceXZ: 32, ignoreY: true })
  if (isStale()) return

  if (!tp?.ok) {
    console.log('[лут] телепорт /home home не обнаружен', tp)
    return
  }
  console.log('[лут] телепорт /home home обнаружен', tp)

  const landed = await waitForOnGroundStable({ timeoutMs: 30000, pollMs: 50, stableMs: 350 })
  if (isStale()) return

  if (!landed?.ok) {
    console.log('[лут] приземление после /home home не обнаружено', landed)
    return
  }

  try { bot.setControlState('forward', false) } catch {}
  try { bot.setControlState('back', false) } catch {}
  try { bot.setControlState('left', false) } catch {}
  try { bot.setControlState('right', false) } catch {}
  try { bot.setControlState('jump', false) } catch {}
  try { bot.setControlState('sprint', false) } catch {}

  console.log('[лут] приземлился -> ищу сундуки...', { jobId })

  const scanUntil = Date.now() + 4000
  let chestBlock = null
  while (!isStale() && Date.now() < scanUntil) {
    const blocks = getNearbyChestBlocks({ maxDistance: 8, count: 64 })
    chestBlock = pickChestRightOrNearest(blocks)
    if (chestBlock) break
    await delay(200)
  }
  if (isStale()) return

  if (!chestBlock) {
    console.log('[лут] рядом сундуки не найдены')
    return
  }

  console.log('[лут] выбран сундук', { name: chestBlock.name, pos: chestBlock.position })
  const window = await openChestWindowWithSpam(chestBlock, { timeoutMs: 4000, clickEveryMs: 100 })
  if (isStale()) {
    try { if (window) bot.closeWindow(window) } catch {}
    return
  }

  if (!window) {
    console.log('[лут] не удалось открыть окно сундука', { pos: chestBlock.position })
    return
  }

  console.log('[лут] сундук открыт -> лутаю...', { type: window.type })
  const looted = await lootAllFromWindow(window, { stackDelayMs: 200, maxStacks: 200 })
  console.log('[лут] лут завершен', { jobId, ...looted })
}

async function handlePreferredEvent (parsed) {
  if (!bot || !parsed?.entries) return
  if (eventFlowPaused) return
  if (!loadoutReady) {
    console.log('[ивенты] снаряжение не готово -> пропуск ивентов')
    return
  }
  if (eventFlowRunning) return
  let bestEvent = pickPreferredEvent(parsed.entries, { minActivationSeconds: MIN_EVENT_ACTIVATION_SECONDS })
  if (!bestEvent) {
    console.log('[ивенты] нет подходящих ивентов на анархиях')
    return
  }

  stopEventPolling()
  eventFlowRunning = true
  let skipHubAfterFlow = false
  let activationAtMs = null
  try {
    if (ENABLE_TEST_EVENT_OVERRIDE) {
      bestEvent = { ...bestEvent, ...TEST_EVENT_OVERRIDE }
      console.log('[ивенты] применен TEST_EVENT_OVERRIDE', TEST_EVENT_OVERRIDE)
    }
    const coords = bestEvent.coordinates || 'n/a'
    const activationSeconds = typeof bestEvent.activationSeconds === 'number' ? bestEvent.activationSeconds : null
    activationAtMs = activationSeconds != null ? Date.now() + activationSeconds * 1000 : null
    const activationIso = activationAtMs ? new Date(activationAtMs).toISOString() : 'unknown'
    const prettyMsg = `events Анархия ${bestEvent.server}: ${bestEvent.eventType} (${bestEvent.tier}), до активации ${activationSeconds}с`
    console.log('[ивенты] выбран ивент:', prettyMsg)
    console.log('[ивенты] детали:', { anarchy: bestEvent.server, seconds: activationSeconds, coordinates: coords, activationAt: activationIso })
    startEventCountdown(bestEvent, activationAtMs)
    if (bot && bestEvent.server != null) {
      const cmd = `/an${bestEvent.server}`
      console.log('[ивенты] отправляю команду', cmd)
      bot.chat(cmd)
      if (config.tpaTarget) {
        await delay(2000)
        const delCmd = `/delhome home`
        console.log('[ивенты] отправляю delhome перед rtp:', delCmd)
        bot.chat(delCmd)
        await delay(180)
        const tpaCmd = `/rtp`
        console.log('[ивенты] отправляю rtp после /an:', tpaCmd)
        bot.chat(tpaCmd)
        const teleportResult = await waitForTeleportAfterCommand({ timeoutMs: 45000, minDistance: 32 })
        await delay(2000)
        if (!teleportResult.ok) {
          console.log('[ивенты] телепорт /rtp не обнаружен, подъем пропущен', teleportResult)
          return
        }
        console.log('[ивенты] телепорт получен', teleportResult)
        console.log('[ивенты] детали телепорта', {
          from: teleportResult.from,
          to: teleportResult.to,
          via: teleportResult.via,
          distance: teleportResult.distance
        })
        const desiredPitchRad = (ASCENT_PITCH_DEG * Math.PI) / 180
        await forceLookUpAfterTeleport(desiredPitchRad)
        try {
          await launchToHeight(350, bestEvent)
          const glideResult = await glideToEventTarget(bestEvent, {
            cruiseAltitude: 350,
            minAltitude: 280,
            maxAltitude: 380,
            tickMs: 50
          })
          if (glideResult?.ok) {
            const target = parseEventCoordinatesXYZ(bestEvent?.coordinates)
            if (!target) {
              console.log('[ивенты] пропущено: плохие координаты', { coordinates: bestEvent?.coordinates })
              return
            }
            const diveResult = await eagleDiveHomeSpawn(target, {
              tickMs: 50,
              sethomeName: HOME_NAME,
              secondRocketYAbove: 55,
              sethomeTriggerYAbove: 50,
              sethomeMaxAbsXZ: 1.2,
              pitchFarDeg: -65,
              pitchNearDeg: -80,
              pitchFinalDeg: -90,
              maxDeltaYawDeg: 55
            })

            skipHubAfterFlow = Boolean(diveResult?.spawned)

            if (!diveResult?.sethomeSent) {
              console.log('[ивенты] sethome не отправлен', diveResult)
            }
            if (!diveResult?.ok) {
              console.log('[ивенты] eagleDive не удался', diveResult)
            }
          }
        } catch (err) {
          console.log('[ивенты] ошибка полета', err)
        }
      }
    }
  } catch (err) {
    console.log('[ивенты] ошибка выполнения ивента', err)
  } finally {
    if (!bot) {
      eventFlowRunning = false
      return
    }
    if (eventFlowPaused) {
      eventFlowRunning = false
      return
    }

    if (skipHubAfterFlow) {

      try {
        await delay(9000)
        await runPostSpawnPreEventPlan(bestEvent, activationAtMs, { homeName: HOME_NAME })
      } catch (err) {
        console.log('[ивенты] ошибка плана после спавна', err)
      } finally {
        eventFlowRunning = false
        startEventPolling()
      }
      return
    }

    eventFlowRunning = false
    await delay(500)
    bot.chat('/hub')
    await delay(500)
    startEventPolling()
  }
}

function startEventCountdown (eventEntry, activationAtMs) {

  stopEventPolling()

  if (eventCountdownTimer) {
    clearTimeout(eventCountdownTimer)
    eventCountdownTimer = null
  }

  currentEventTarget = eventEntry || null
  currentEventActivationAtMs = activationAtMs || null
  if (!eventEntry || !activationAtMs) return

  const label = `anarchy ${eventEntry.server}`
  const coords = eventEntry.coordinates || 'n/a'
  const fmt = (ms) => Math.max(0, Math.ceil(ms / 1000))
  console.log(`[ивенты] запущен отсчет для ${label}, активация в ${new Date(activationAtMs).toISOString()} (осталось ${fmt(activationAtMs - Date.now())}с), координаты: ${coords}`)

  const tick = () => {
    if (!currentEventActivationAtMs) return
    const remainingMs = activationAtMs - Date.now()
    if (remainingMs <= 0) {
      console.log(`[ивенты] отсчет для ${label} завершен`)
      eventCountdownTimer = null
      return
    }
    const remainingSec = fmt(remainingMs)
    console.log(`[ивенты] ${label}: осталось ${remainingSec}с, координаты: ${coords}`)


    let nextDelay = 10000
    if (remainingSec <= 20) nextDelay = 1000
    else if (remainingSec <= 60) nextDelay = 2000
    else if (remainingSec <= 120) nextDelay = 5000

    eventCountdownTimer = setTimeout(tick, nextDelay)
  }

  eventCountdownTimer = setTimeout(tick, 10000)
}

function getHotbarRange () {
  const inv = bot?.inventory
  const end = inv?.inventoryEnd ?? 45
  const hotbarStart = inv?.hotbarStart ?? (end - 9)
  return { hotbarStart, hotbarEnd: hotbarStart + 9 }
}

function findGoldenCarrotHotbarSlot () {
  const inv = bot?.inventory
  if (!inv?.slots) return null
  const carrotId = bot.registry?.itemsByName?.golden_carrot?.id
  const { hotbarStart, hotbarEnd } = getHotbarRange()
  for (let slot = hotbarStart; slot < hotbarEnd; slot++) {
    const item = inv.slots[slot]
    if (!item) continue
    if (carrotId != null && item.type === carrotId) return slot
    if (item.name === 'golden_carrot') return slot
  }
  return null
}

function shouldAutoEatNow () {
  const food = bot?.food
  if (!Number.isFinite(Number(food))) return false
  if (Number(food) <= AUTO_EAT_MIN_FOOD) return true

  const health = bot?.health
  if (Number.isFinite(Number(health)) && Number(health) < 20 && Number(food) < AUTO_EAT_REGEN_MIN_FOOD) return true

  return false
}

async function maybeAutoEat (reason = 'afk', nowMs = Date.now()) {
  if (!bot?.entity) return false
  if (autoEatInProgress) return false
  if (!shouldAutoEatNow()) return false

  if (nowMs < autoEatNextCheckAt) return false
  autoEatNextCheckAt = nowMs + AUTO_EAT_CHECK_EVERY_MS

  if (nowMs - autoEatLastAt < 1200) return false
  if (bot?.currentWindow) return false

  const slot = findGoldenCarrotHotbarSlot()
  if (slot == null) {
    if (nowMs - autoEatNoFoodLogAt >= 15000) {
      autoEatNoFoodLogAt = nowMs
      console.log('[ивенты] авто-еда пропущена: нет golden_carrot в хотбаре', { reason, food: bot?.food, health: bot?.health })
    }
    return false
  }

  autoEatInProgress = true
  const prevQuick = bot.quickBarSlot
  try {
    await setHotbarSlot(slot)
    await bot.consume()
    autoEatLastAt = Date.now()
    console.log('[ивенты] авто-еда', { reason, food: bot?.food, health: bot?.health })
    return true
  } catch (err) {
    return false
  } finally {
    autoEatInProgress = false
    try {
      if (Number.isFinite(prevQuick) && prevQuick >= 0 && prevQuick <= 8 && bot.quickBarSlot !== prevQuick) {
        bot.setQuickBarSlot(prevQuick)
      }
    } catch {}
  }
}

const ROCKET_COOLDOWN_MIN_MS = 900
const ROCKET_COOLDOWN_MAX_MS = 1000
const RECOVER_COOLDOWN_MIN_MS = 1000
const RECOVER_COOLDOWN_MAX_MS = 1500
const NO_BOOST_CHECK_MIN_MS = 500
const NO_BOOST_CHECK_MAX_MS = 700
const NO_BOOST_MIN_DELTA_Y = 0.3

let nextFireworkAllowedAt = 0
let lastFireworkAt = 0
let nextRecoverAllowedAt = 0



const ROCKET_BOOST_BASE_MS = 1100
let rocketBoostUntilMs = 0

function randInt (min, max) {
  const lo = Math.ceil(Number(min))
  const hi = Math.floor(Number(max))
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return 0
  if (hi <= lo) return lo
  return lo + Math.floor(Math.random() * (hi - lo + 1))
}

function canUseFireworkNow (nowMs = Date.now()) {
  return nowMs >= nextFireworkAllowedAt
}

function getFireworkCooldownRemainingMs (nowMs = Date.now()) {
  return Math.max(0, nextFireworkAllowedAt - nowMs)
}

function markFireworkUsed (usedAtMs = Date.now()) {
  lastFireworkAt = usedAtMs
  nextFireworkAllowedAt = usedAtMs + randInt(ROCKET_COOLDOWN_MIN_MS, ROCKET_COOLDOWN_MAX_MS)



  rocketBoostUntilMs = Math.max(rocketBoostUntilMs, usedAtMs + ROCKET_BOOST_BASE_MS + randInt(0, 120))
}

function isRocketBoostActive (nowMs = Date.now()) {
  return nowMs < rocketBoostUntilMs
}

function findFireworkHotbarSlot () {
  const inv = bot?.inventory
  if (!inv?.slots) return null
  const fireworkId = bot.registry?.itemsByName?.firework_rocket?.id
  const { hotbarStart, hotbarEnd } = getHotbarRange()
  for (let slot = hotbarStart; slot < hotbarEnd; slot++) {
    const item = inv.slots[slot]
    if (!item) continue
    if (fireworkId != null && item.type === fireworkId) return slot
    if (item.name === 'firework_rocket') return slot
  }
  return null
}

async function setHotbarSlot (slot) {
  if (slot == null) return
  const { hotbarStart } = getHotbarRange()
  const quickIndex = slot - hotbarStart
  if (quickIndex < 0 || quickIndex > 8) return
  if (bot.quickBarSlot === quickIndex) return
  bot.setQuickBarSlot(quickIndex)
  await delay(150)
}

function hasElytraEquipped () {
  try {
    const torsoSlot = bot?.getEquipmentDestSlot?.('torso')
    if (torsoSlot != null) {
      const torsoItem = bot?.inventory?.slots?.[torsoSlot] ?? null
      return torsoItem?.name === 'elytra'
    }
  } catch {}

  const eq = bot?.entity?.equipment
  if (Array.isArray(eq)) return eq.some((it) => it && it.name === 'elytra')
  return false
}

async function useFireworkAtSlot (slot) {
  if (slot == null) return false
  if (!bot?.entity) return false

  if (!canUseFireworkNow()) return false

  if (bot.entity.onGround) {
    console.log('[ивенты] useFireworkAtSlot: на земле, пропуск')
    return false
  }

  const { hotbarStart } = getHotbarRange()
  const quickIndex = slot - hotbarStart
  if (quickIndex < 0 || quickIndex > 8) {
    console.log('[ивенты] useFireworkAtSlot: слот не в хотбаре', { slot, quickIndex })
    return false
  }

  try {
    if (bot.quickBarSlot !== quickIndex) {
      bot.setQuickBarSlot(quickIndex)
      await delay(120 + Math.floor(Math.random() * 61))
    } else {
      await delay(30)
    }

    bot.activateItem()
    markFireworkUsed(Date.now())
    await delay(50 + Math.floor(Math.random() * 51))
    return true
  } catch (err) {
    console.log('[ивенты] не удалось активировать фейерверк', err)
    return false
  }
}

const ASCENT_PITCH_DEG = 90
const BOOST_PITCH_DEG = 50

function speedXZ (entity = bot?.entity) {
  if (!entity) return 0
  const vx = entity.velocity?.x ?? 0
  const vz = entity.velocity?.z ?? 0
  return Math.hypot(vx, vz)
}

function detectFlightFailure ({ entity = bot?.entity, noBoostEffect = false } = {}) {
  if (!entity) {
    return {
      failed: false,
      reason: null,
      onGround: true,
      vy: 0,
      speedXZ: 0,
      fallingLike: false,
      stalled: false,
      noBoostEffect: Boolean(noBoostEffect)
    }
  }

  const onGround = Boolean(entity.onGround)
  const vy = entity.velocity?.y ?? 0
  const xz = speedXZ(entity)

  const fallingLike = !onGround && vy < -0.15
  const stalled = !onGround && xz < 0.1
  const stallFall = stalled && fallingLike

  const noBoost = Boolean(noBoostEffect)
  const failed = stallFall || noBoost
  const reason = noBoost ? 'noBoost' : stallFall ? 'stall+fall' : null

  return {
    failed,
    reason,
    onGround,
    vy,
    speedXZ: xz,
    fallingLike,
    stalled,
    noBoostEffect: noBoost
  }
}

async function ensurePitch (pitchDeg = ASCENT_PITCH_DEG) {
  try {
    if (!bot?.entity) return
    const yaw = bot.entity.yaw ?? 0
    const pitchRad = (pitchDeg * Math.PI) / 180
    await bot.look(yaw, pitchRad, true)
    await delay(60)
    const yaw2 = bot.entity.yaw ?? yaw
    await bot.look(yaw2, pitchRad, true)
  } catch (err) {
    console.log('[ивенты] ensurePitch: не удалось выставить pitch', err)
  }
}

async function ensureLookUp (pitchDeg = ASCENT_PITCH_DEG) {
  return ensurePitch(pitchDeg)
}

async function forceLookUpAfterTeleport (
  desiredPitchRad,
  { repeats = 6, intervalMinMs = 80, intervalMaxMs = 120 } = {}
) {
  if (!bot?.entity) return { ok: false, reason: 'no-entity', applied: 0 }

  const safeRepeats = Math.max(5, Math.min(10, repeats))
  const safeIntervalMinMs = Math.max(80, Math.min(120, intervalMinMs))
  const safeIntervalMaxMs = Math.max(safeIntervalMinMs, Math.min(120, intervalMaxMs))

  let applied = 0
  for (let i = 0; i < safeRepeats; i++) {
    if (!bot?.entity) break
    const yaw = bot.entity.yaw ?? 0
    try {
      await bot.look(yaw, desiredPitchRad, true)
    } catch {}
    applied++
    const pauseMs =
      safeIntervalMinMs +
      Math.floor(Math.random() * (safeIntervalMaxMs - safeIntervalMinMs + 1))
    await delay(pauseMs)
  }

  console.log(`[ивенты] поднятие взгляда после телепорта, применено ${applied} раз`)
  return { ok: applied > 0, applied }
}

async function recoverFlight (modeLabel = 'flight') {
  const now = Date.now()
  if (now < nextRecoverAllowedAt) {
    recoverFlight.last = {
      ok: false,
      skipped: true,
      modeLabel,
      rocketsUsed: 0,
      nextAllowedInMs: Math.max(0, nextRecoverAllowedAt - now)
    }
    return false
  }

  nextRecoverAllowedAt = now + randInt(RECOVER_COOLDOWN_MIN_MS, RECOVER_COOLDOWN_MAX_MS)

  if (!bot?.entity) {
    recoverFlight.last = { ok: false, skipped: false, modeLabel, rocketsUsed: 0, reason: 'no-entity' }
    return false
  }

  if (!hasElytraEquipped()) {
    console.log('[ивенты] recoverFlight прерван: элитра не надета', { modeLabel })
    recoverFlight.last = { ok: false, skipped: false, modeLabel, rocketsUsed: 0, reason: 'no-elytra' }
    return false
  }

  const ent0 = bot.entity
  const y0 = ent0.position?.y ?? 0
  const vy0 = ent0.velocity?.y ?? 0
  const xz0 = speedXZ(ent0)

  const ascentPitchRad = (ASCENT_PITCH_DEG * Math.PI) / 180
  try {
    await forceLookUpAfterTeleport(ascentPitchRad, { repeats: 5, intervalMinMs: 80, intervalMaxMs: 80 })
  } catch {}

  try {
    bot._client.write('entity_action', {
      entityId: ent0.id,
      actionId: 8,
      jumpBoost: 0
    })
  } catch {}

  await delay(randInt(150, 250))

  let rocketsUsed = 0
  let rocketY = null
  let rocketAt = null

  const ent1 = bot.entity
  const vy1 = ent1?.velocity?.y ?? 0
  if (ent1 && !ent1.onGround && vy1 < -0.3) {
    const slot = findFireworkHotbarSlot()
    if (slot != null) {
      await ensurePitch(BOOST_PITCH_DEG)
      const fired = await useFireworkAtSlot(slot)
      if (fired) {
        rocketsUsed = 1
        rocketY = ent1.position?.y ?? null
        rocketAt = Date.now()
        await delay(randInt(600, 900))
      }
    }
  }

  const ent2 = bot.entity
  let ok = false
  if (ent2 && typeof ent2.elytraFlying === 'boolean') {
    ok = ent2.elytraFlying
  } else if (ent2) {
    ok = !ent2.onGround && !detectFlightFailure({ entity: ent2, noBoostEffect: false }).failed
  }

  recoverFlight.last = {
    ok,
    skipped: false,
    modeLabel,
    rocketsUsed,
    rocketAt,
    rocketY,
    before: {
      y: Number(y0.toFixed(2)),
      vy: Number(vy0.toFixed(3)),
      speedXZ: Number(xz0.toFixed(3))
    }
  }

  console.log('[ивенты] результат recoverFlight', {
    modeLabel,
    ok,
    rocketsUsed
  })

  return ok
}

recoverFlight.last = null

async function startElytraFlight (fireworkSlot) {
  if (!bot?.entity) return { ok: false, reason: 'no-entity' }

  const ent0 = bot.entity
  console.log('[ивенты] startElytraFlight: начало', {
    y: Number(ent0.position.y.toFixed(2)),
    onGround: ent0.onGround,
    vy: Number((ent0.velocity?.y ?? 0).toFixed(3))
  })

  bot.setControlState('forward', false)


  const accelPitchDeg = 90
  const accelDelay = 0




  const climbPitchDeg = 90



  if (bot.entity.onGround) {
    bot.setControlState('jump', true)
    await delay(150 + Math.floor(Math.random() * 51))
    bot.setControlState('jump', false)
  } else {
    bot.setControlState('jump', false)
  }


  const deadline = Date.now() + 800
  let isOffGround = false
  while (bot.entity && Date.now() < deadline) {
    const ent = bot.entity
    if (!ent.onGround) {
      isOffGround = true
      break
    }
    await delay(25)
  }

  if (!isOffGround) {
    const ent = bot.entity
    console.log('[ивенты] startElytraFlight: таймаут отрыва от земли', {
      y: Number((ent?.position?.y ?? 0).toFixed(2)),
      onGround: ent?.onGround,
      vy: Number((ent?.velocity?.y ?? 0).toFixed(3))
    })
    return { ok: false, reason: 'offGround-timeout' }
  }

  try {
    bot._client.write('entity_action', {
      entityId: bot.entity.id,
      actionId: 8,
      jumpBoost: 0
    })
  } catch (err) {
    console.log('[ивенты] startElytraFlight: ошибка отправки пакета', err)
    return { ok: false, reason: 'packet-failed', err }
  }

  try {
    const yaw = bot.entity.yaw ?? 0
    const pitchRad = (ASCENT_PITCH_DEG * Math.PI) / 180
    await bot.look(yaw, pitchRad, true)
  } catch {}

  const firstRocketDelayMs = 50 + Math.floor(Math.random() * 71)
  await delay(firstRocketDelayMs)

  bot.setControlState('forward', false)
  const slot = fireworkSlot ?? findFireworkHotbarSlot()
  const firstRocketFired = slot != null ? await useFireworkAtSlot(slot) : false

  const ent1 = bot.entity
  console.log('[ивенты] startElytraFlight: отправлен start_fall_flying', {
    y: Number((ent1?.position?.y ?? 0).toFixed(2)),
    onGround: ent1?.onGround,
    vy: Number((ent1?.velocity?.y ?? 0).toFixed(3)),
    fireworkSlot: slot,
    firstRocketDelayMs,
    firstRocketFired
  })
  return { ok: true, firstRocketFired }
}

async function startElytraFlightWithRetries (fireworkSlot, opts = {}) {
  const attemptsRaw = opts.attempts ?? 3
  const attempts = Number.isFinite(Number(attemptsRaw)) ? Math.max(1, Math.min(5, Number(attemptsRaw))) : 3
  const context = typeof opts.context === 'string' ? opts.context : 'takeoff'
  const hubOnFail = opts.hubOnFail !== false

  for (let i = 1; i <= attempts; i++) {
    const res = await startElytraFlight(fireworkSlot)
    if (res?.ok) {

      await delay(250)
      const ent = bot?.entity
      const ok2 = Boolean(ent?.elytraFlying) || (ent && !ent.onGround)
      console.log(`[ивенты] ${context}: попытка взлета ${i}/${attempts}, проверка`, {
        ok: ok2,
        y: Number((ent?.position?.y ?? 0).toFixed(2)),
        onGround: ent?.onGround,
        vy: Number((ent?.velocity?.y ?? 0).toFixed(3)),
        elytraFlying: Boolean(ent?.elytraFlying)
      })
      if (ok2) return { ok: true, attempts: i, firstRocketFired: Boolean(res.firstRocketFired) }
    } else {
      console.log(`[ивенты] ${context}: попытка взлета ${i}/${attempts} не удалась`, res)
    }


    await delay(450 + i * 250)
    const until = Date.now() + 2500
    while (bot?.entity && !bot.entity.onGround && Date.now() < until) {
      await delay(50)
    }
  }

  console.log(`[ивенты] ${context}: взлет не удался после ${attempts} попыток -> иду в хаб`)
  if (hubOnFail && bot) {
    try {
      await delay(200)
      bot.chat('/hub')
    } catch {}
  }
  return { ok: false, reason: 'takeoff-failed', attempts }
}

async function launchToHeight (targetY = 350, eventEntry, opts = {}) {
  if (!bot?.entity) return

  const deadlineMs = Number.isFinite(Number(opts.deadlineMs)) ? Number(opts.deadlineMs) : null

  const startY = bot.entity.position.y
  console.log(`[ивенты] подъем: старт y=${Number(startY.toFixed(2))}, цель=${targetY}`)

  const pitchDeg = ASCENT_PITCH_DEG
  const maxFireworks = 80
  const maxRecoveryAttempts = 5

  if (!hasElytraEquipped()) {
    console.log('[ивенты] подъем прерван: элитра не надета')
    return
  }

  if (findFireworkHotbarSlot() == null) {
    console.log('[ивенты] подъем прерван: нет фейерверков в хотбаре')
    return
  }

  let slot = findFireworkHotbarSlot()
  const started = await startElytraFlightWithRetries(slot, { attempts: 10, context: 'ascent', hubOnFail: true })
  if (!started.ok) {
    console.log('[ивенты] подъем прерван: не удалось начать полет на элитре')
    return
  }

  bot.setControlState('forward', false)

  let used = started.firstRocketFired ? 1 : 0
  let step = 0
  let recoveryAttempts = 0
  let noBoostActive = false
  let rocketProbe = started.firstRocketFired
    ? {
        rocketY: bot.entity.position.y,
        checkAt: Date.now() + randInt(NO_BOOST_CHECK_MIN_MS, NO_BOOST_CHECK_MAX_MS)
      }
    : null

  while (bot.entity && bot.entity.position.y < targetY && used < maxFireworks) {
    if (deadlineMs != null && Date.now() >= deadlineMs) {
      console.log('[ивенты] подъем прерван: истек дедлайн', { now: new Date().toISOString(), deadlineMs })
      break
    }
    const ent = bot.entity
    const y = ent.position.y
    const vy = ent.velocity?.y ?? 0
    const onGround = ent.onGround
    const xz = speedXZ(ent)
    let now = Date.now()

    bot.setControlState('forward', false)
    await ensurePitch(pitchDeg)
    now = Date.now()

    slot = findFireworkHotbarSlot()
    if (slot == null) {
      console.log('[ивенты] подъем: нет фейерверков в хотбаре, прекращаю')
      break
    }

    if (onGround) {
      console.log('[ивенты] подъем: onGround, перезапускаю полет на элитре')
      noBoostActive = false
      rocketProbe = null
      const restart = await startElytraFlight(slot)
      if (!restart.ok) {
        console.log('[ивенты] подъем: перезапуск не удался, прекращаю')
        break
      }
      if (restart.firstRocketFired) used++
      if (restart.firstRocketFired && bot.entity) {
        rocketProbe = {
          rocketY: bot.entity.position.y,
          checkAt: Date.now() + randInt(NO_BOOST_CHECK_MIN_MS, NO_BOOST_CHECK_MAX_MS)
        }
      }
    }

    const quickBarSlot = bot.quickBarSlot
    let fired = false

    if (rocketProbe && now >= rocketProbe.checkAt) {
      const currentY = bot.entity?.position?.y ?? y
      const deltaY = currentY - rocketProbe.rocketY
      if (deltaY < NO_BOOST_MIN_DELTA_Y) {
        noBoostActive = true
      }
      rocketProbe = null
    }

    const failure = detectFlightFailure({ entity: ent, noBoostEffect: noBoostActive })
    if (failure.failed) {
      if (!hasElytraEquipped()) {
        console.log('[ивенты] подъем прерван: элитра не надета (mid-flight)')
        break
      }

      console.log('[ивенты] подъем: восстановление полета', {
        y: Number(y.toFixed(2)),
        onGround,
        vy: Number(vy.toFixed(3)),
        speedXZ: Number(xz.toFixed(3)),
        reason: failure.reason
      })

      const ok = await recoverFlight('ascent')
      const meta = recoverFlight.last || {}
      if (!meta.skipped) recoveryAttempts++
      if (meta.rocketsUsed) used += meta.rocketsUsed
      if (meta.rocketsUsed && bot.entity) {
        rocketProbe = {
          rocketY: bot.entity.position.y,
          checkAt: Date.now() + randInt(NO_BOOST_CHECK_MIN_MS, NO_BOOST_CHECK_MAX_MS)
        }
      }
      if (ok) noBoostActive = false

      console.log('[ивенты] подъем: восстановление завершено', {
        ok,
        attempts: recoveryAttempts,
        rocketsUsed: meta.rocketsUsed ?? 0,
        usedRocketsTotal: used
      })

      if (recoveryAttempts >= maxRecoveryAttempts) {
        console.log('[ивенты] подъем прерван: достигнут лимит попыток восстановления', {
          attempts: recoveryAttempts,
          usedRocketsTotal: used
        })
        break
      }

      step++
      await delay(200)
      continue
    }

    if (!onGround && !noBoostActive && canUseFireworkNow(now)) {
      const ok = await useFireworkAtSlot(slot)
      if (ok) {
        used++
        fired = true
        rocketProbe = {
          rocketY: bot.entity?.position?.y ?? y,
          checkAt: Date.now() + randInt(NO_BOOST_CHECK_MIN_MS, NO_BOOST_CHECK_MAX_MS)
        }
      }
    }

    const currentPitchRad = ent.pitch ?? 0
    const currentPitchDeg = (currentPitchRad * 180) / Math.PI

    console.log('[ивенты] подъем: тик', {
      step,
      y: Number(y.toFixed(2)),
      targetY,
      onGround,
      vy: Number(vy.toFixed(3)),
      speedXZ: Number(xz.toFixed(3)),
      usedRockets: used,
      currentPitchDeg: Number(currentPitchDeg.toFixed(1)),
      desiredPitchDeg: pitchDeg,
      quickBarSlot,
      fireworkSlot: slot,
      fired,
      nextRocketInMs: getFireworkCooldownRemainingMs(now),
      noBoostActive,
      recoveryAttempts
    })

    step++
    await delay(200)
  }

  bot.setControlState('forward', false)
  bot.setControlState('jump', false)
  bot.setControlState('sprint', true)
  console.log('[ивенты] подъем завершен', { startY, endY: bot.entity?.position.y, used })
}

function parseEventCoordinatesXYZ (raw) {
  if (raw == null) return null
  const text = String(raw).trim()
  if (!text) return null
  const nums = text.match(/-?\d+(?:\.\d+)?/g)
  if (!nums || nums.length < 3) return null
  const x = Number(nums[0])
  const y = Number(nums[1])
  const z = Number(nums[2])
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null
  return { x, y, z }
}

async function glideToEventTarget (eventEntry, opts = {}) {
  if (!bot?.entity) return { ok: false, reason: 'no-entity' }

  if (!hasElytraEquipped()) {
    console.log('[ивенты] глайд прерван: элитра не надета')
    return { ok: false, reason: 'no-elytra' }
  }

  const target = parseEventCoordinatesXYZ(eventEntry?.coordinates)
  if (!target) {
    console.log('[ивенты] глайд прерван: плохие координаты', { coordinates: eventEntry?.coordinates })
    return { ok: false, reason: 'bad-coordinates' }
  }

  const clamp = (value, min, max) => Math.max(min, Math.min(max, value))

  const cruiseAltitude = Number.isFinite(Number(opts.cruiseAltitude)) ? Number(opts.cruiseAltitude) : 350
  const minAltitude = Number.isFinite(Number(opts.minAltitude)) ? Number(opts.minAltitude) : 280
  const maxAltitude = Number.isFinite(Number(opts.maxAltitude)) ? Number(opts.maxAltitude) : 380
  const tickMs = 50
  const logEveryMs = 12000

  const pitchUpDeg = BOOST_PITCH_DEG
  const pitchUpRad = (pitchUpDeg * Math.PI) / 180
  const rocketMinY = minAltitude

  const wrapRadPi = (rad) => {
    const twoPi = Math.PI * 2
    let r = (rad + Math.PI) % twoPi
    if (r < 0) r += twoPi
    return r - Math.PI
  }

  const getYawToTarget = (pos) => {
    const dx = target.x - pos.x
    const dz = target.z - pos.z


    const notchianYaw = Math.atan2(-dx, dz)
    return wrapRadPi(Math.PI - notchianYaw)
  }

  const getAltitudeHoldPitchDeg = (y) => {

    if (y > maxAltitude) {
      const overshoot = y - maxAltitude
      return {
        pitchDeg: -clamp(8 + overshoot * 0.5, 8, 18),
        rocketsAllowed: false,
        mode: 'too-high'
      }
    }

    if (y >= minAltitude) {
      const span = Math.max(1, maxAltitude - minAltitude)
      const t = clamp((y - minAltitude) / span, 0, 1)
      return {
        pitchDeg: clamp(2 - t * 8, -6, 2),
        rocketsAllowed: false,
        mode: 'glide'
      }
    }

    return { pitchDeg: 12, rocketsAllowed: true, mode: 'below-min' }
  }

  console.log('[ивенты] глайд: старт', {
    target,
    cruiseAltitude,
    minAltitude,
    maxAltitude,
    rocketMinY,
    tickMs
  })


  {
    const pos0 = bot.entity.position
    const dx0 = target.x - pos0.x
    const dz0 = target.z - pos0.z
    const distXZ0 = Math.hypot(dx0, dz0)
    console.log('[ивенты] глайд без preclimb', {
      distXZ: Number(distXZ0.toFixed(1)),
      y: Number(pos0.y.toFixed(2)),
      cruiseAltitude,
      minAltitude,
      maxAltitude
    })
  }

  let step = 0
  let lastLogAt = Date.now()
  let firedSinceLog = false

  const maxRecoveryAttempts = 8
  let recoveryAttempts = 0
  let noBoostActive = false
  let rocketProbe = null


  let rocketState = null




  const ROCKET_ANTISPAM_REARM_Y_ABOVE = 10
  const ROCKET_ANTISPAM_PANIC_Y_BELOW = 3
  let rocketAntiSpamUntilY = null

  const savedForward = Boolean(bot?.controlState?.forward)
  const savedSprint = Boolean(bot?.controlState?.sprint)

  try {
    while (bot?.entity) {
    const ent = bot.entity
    const pos = ent.position

    const dx = target.x - pos.x
    const dz = target.z - pos.z
    const distXZ = Math.hypot(dx, dz)

    if (distXZ <= 20) {
      console.log('[ивенты] глайд завершен', {
        step,
        distXZ: Number(distXZ.toFixed(2)),
        pos: { x: Number(pos.x.toFixed(2)), y: Number(pos.y.toFixed(2)), z: Number(pos.z.toFixed(2)) }
      })
      return { ok: true, reason: 'reached', distXZ }
    }

    if (ent.onGround) {
      console.log('[ивенты] глайд прерван: onGround', {
        step,
        distXZ: Number(distXZ.toFixed(1)),
        y: Number(pos.y.toFixed(2))
      })
      return { ok: false, reason: 'on-ground', distXZ }
    }

    bot.setControlState('forward', true)
    bot.setControlState('jump', false)
    bot.setControlState('sprint', true)

    const vx = ent.velocity?.x ?? 0
    const vy = ent.velocity?.y ?? 0
    const vz = ent.velocity?.z ?? 0
    const speedXZ = Math.hypot(vx, vz)
    const y = pos.y

    const yaw = getYawToTarget(pos)
    const now = Date.now()

    if (rocketProbe && now >= rocketProbe.checkAt) {
      const currentY = bot.entity?.position?.y ?? y
      const deltaY = currentY - rocketProbe.rocketY
      if (deltaY < NO_BOOST_MIN_DELTA_Y) {
        noBoostActive = true
      }
      rocketProbe = null
    }

    const failure = detectFlightFailure({ entity: ent, noBoostEffect: noBoostActive })
    if (failure.failed) {
      if (!hasElytraEquipped()) {
        console.log('[ивенты] глайд прерван: элитра не надета (mid-flight)')
        return { ok: false, reason: 'no-elytra', distXZ }
      }

      console.log('[ивенты] глайд: восстановление полета', {
        distXZ: Number(distXZ.toFixed(1)),
        y: Number(y.toFixed(2)),
        onGround: ent.onGround,
        vy: Number(vy.toFixed(3)),
        speedXZ: Number(speedXZ.toFixed(3)),
        reason: failure.reason
      })

      rocketState = null
      const ok = await recoverFlight('glide')
      const meta = recoverFlight.last || {}
      if (!meta.skipped) recoveryAttempts++
      if (meta.rocketsUsed && bot.entity) {
        rocketProbe = {
          rocketY: bot.entity.position.y,
          checkAt: Date.now() + randInt(NO_BOOST_CHECK_MIN_MS, NO_BOOST_CHECK_MAX_MS)
        }
      }
      if (ok) noBoostActive = false

      console.log('[ивенты] глайд: восстановление завершено', {
        ok,
        attempts: recoveryAttempts,
        rocketsUsed: meta.rocketsUsed ?? 0
      })

      if (recoveryAttempts >= maxRecoveryAttempts) {
        console.log('[ивенты] глайд прерван: достигнут лимит попыток восстановления', {
          attempts: recoveryAttempts,
          distXZ: Number(distXZ.toFixed(1)),
          y: Number(y.toFixed(2))
        })
        return { ok: false, reason: 'recover-failed', distXZ }
      }

      step++
      await delay(tickMs)
      continue
    }

    const altitudeHold = getAltitudeHoldPitchDeg(y)


    if (rocketAntiSpamUntilY != null && y >= rocketAntiSpamUntilY) rocketAntiSpamUntilY = null


    if (y > maxAltitude && rocketState) rocketState = null

    let desiredPitchRad = (altitudeHold.pitchDeg * Math.PI) / 180
    let pitchDegForLog = altitudeHold.pitchDeg
    let mode = altitudeHold.mode


    const altitudeNeed = y < rocketMinY
    const antiSpamBlocks = rocketAntiSpamUntilY != null &&
      y > (minAltitude - ROCKET_ANTISPAM_PANIC_Y_BELOW) &&
      y < rocketAntiSpamUntilY

    const canRocket = !noBoostActive &&
      altitudeHold.rocketsAllowed &&
      altitudeNeed &&
      !antiSpamBlocks &&
      vy < -0.25 &&
      canUseFireworkNow(now)

    if (!rocketState && canRocket) {
      const slot = findFireworkHotbarSlot()
      if (slot != null && hasElytraEquipped()) {
        console.log('[ивенты] глайд: запуск ракеты', {
          y: Number(y.toFixed(2)),
          vy: Number(vy.toFixed(3)),
          minAltitude
        })
        const preWaitMs = 80 + Math.floor(Math.random() * 41)
        rocketState = { phase: 'pre', slot, fireAt: now + preWaitMs, holdUntil: 0 }
      }
    }

    if (rocketState) {
      desiredPitchRad = pitchUpRad
      pitchDegForLog = pitchUpDeg
      mode = rocketState.phase === 'pre' ? 'rocket-pre' : 'rocket-hold'

      if (rocketState.phase === 'pre') {
        if (y > maxAltitude) {
          rocketState = null
        } else if (y >= rocketMinY) {

          rocketState = null
        } else if (!canUseFireworkNow(now)) {
          rocketState = null
        } else if (now >= rocketState.fireAt) {
          let fired = false
          try {
            if (y < rocketMinY && hasElytraEquipped()) {
              console.log('[ивенты] глайд: запуск ракеты', {
                y: Number(y.toFixed(2)),
                vy: Number(vy.toFixed(3)),
                minAltitude
              })
              fired = await useFireworkAtSlot(rocketState.slot)
            }
          } catch {}

          if (fired) {
            firedSinceLog = true
            rocketAntiSpamUntilY = minAltitude + ROCKET_ANTISPAM_REARM_Y_ABOVE
            rocketProbe = {
              rocketY: bot.entity?.position?.y ?? y,
              checkAt: Date.now() + randInt(NO_BOOST_CHECK_MIN_MS, NO_BOOST_CHECK_MAX_MS)
            }
          }

          const holdMs = randInt(600, 900)
          const afterFireAt = Date.now()
          rocketState.phase = 'hold'
          rocketState.holdUntil = afterFireAt + holdMs

          if (!fired) rocketState = null
        }
      } else if (rocketState.phase === 'hold') {
        if (y > maxAltitude || now >= rocketState.holdUntil) {
          rocketState = null
        }
      }
    }

    try {
      await bot.look(yaw, desiredPitchRad, true)
    } catch {}

    if (now - lastLogAt >= logEveryMs) {
      lastLogAt = now
      console.log('[ивенты] глайд: тик', {
        distXZ: Number(distXZ.toFixed(1)),
        y: Number(y.toFixed(2)),
        vy: Number(vy.toFixed(3)),
        speedXZ: Number(speedXZ.toFixed(3)),
        pitchDeg: Number(pitchDegForLog.toFixed(1)),
        fired: firedSinceLog,
        mode
      })
      firedSinceLog = false
    }

    step++
    await delay(tickMs)
    }
  } finally {
    try { bot.setControlState('forward', savedForward) } catch {}
    try { bot.setControlState('sprint', savedSprint) } catch {}
  }

  return { ok: false, reason: 'no-entity' }
}



async function eagleDiveHomeSpawn (target, opts = {}) {
  if (!bot?.entity) return { ok: false, reason: 'no-entity' }
  if (!hasElytraEquipped()) return { ok: false, reason: 'no-elytra' }

  const tickMs = Number.isFinite(Number(opts.tickMs)) ? Number(opts.tickMs) : 50
  const sethomeName = typeof opts.sethomeName === 'string' && opts.sethomeName.length > 0 ? opts.sethomeName : HOME_NAME

  const secondRocketYAbove = Number.isFinite(Number(opts.secondRocketYAbove)) ? Number(opts.secondRocketYAbove) : 10
  const sethomeTriggerYAbove = Number.isFinite(Number(opts.sethomeTriggerYAbove)) ? Number(opts.sethomeTriggerYAbove) : 10
  const sethomeMaxAbsXZ = Number.isFinite(Number(opts.sethomeMaxAbsXZ)) ? Number(opts.sethomeMaxAbsXZ) : 1.2

  const pitchFarDeg = Number.isFinite(Number(opts.pitchFarDeg)) ? Number(opts.pitchFarDeg) : -65
  const pitchNearDeg = Number.isFinite(Number(opts.pitchNearDeg)) ? Number(opts.pitchNearDeg) : -80
  const pitchFinalDeg = Number.isFinite(Number(opts.pitchFinalDeg)) ? Number(opts.pitchFinalDeg) : -90

  const maxDeltaYawDeg = Number.isFinite(Number(opts.maxDeltaYawDeg)) ? Number(opts.maxDeltaYawDeg) : 55
  const maxDeltaYawRad = (maxDeltaYawDeg * Math.PI) / 180

  const clamp = (value, min, max) => Math.max(min, Math.min(max, value))
  const wrapRadPi = (rad) => {
    const twoPi = Math.PI * 2
    let r = (rad + Math.PI) % twoPi
    if (r < 0) r += twoPi
    return r - Math.PI
  }

  const getYawToTarget = (pos) => {
    const dx = target.x - pos.x
    const dz = target.z - pos.z
    const notchianYaw = Math.atan2(-dx, dz)
    return wrapRadPi(Math.PI - notchianYaw)
  }

  const fireworkSlot = findFireworkHotbarSlot()
  const savedForward = Boolean(bot?.controlState?.forward)
  const savedSprint = Boolean(bot?.controlState?.sprint)
  let firedFirst = false
  let firedSecond = false
  let sethomeSent = false
  let spawned = false

  const startedAt = Date.now()
  const timeoutMs = 20000

  console.log('[ивенты] старт eagleDive', {
    target,
    tickMs,
    sethomeName,
    secondRocketYAbove,
    sethomeTriggerYAbove,
    sethomeMaxAbsXZ
  })


  try {
    if (!spawned) {
      bot.chat('/spawn')
      spawned = true
    }
    console.log('[ивенты] eagleDive: запущен прогрев /spawn')
  } catch {}


  if (fireworkSlot != null) {
    firedFirst = await useFireworkAtSlot(fireworkSlot)
    console.log('[ивенты] eagleDive: ракета (вторая)', { fired: firedFirst, fireworkSlot })
  } else {
    console.log('[ивенты] eagleDive: слот фейерверка не найден')
  }

  const PERIODIC_ROCKET_INTERVAL_MS = 1000
  let nextPeriodicRocketAt = Date.now() + PERIODIC_ROCKET_INTERVAL_MS
  let periodicRocketsFired = 0

  try {
    while (bot?.entity) {
    const ent = bot.entity
    const pos = ent.position

    const dx = target.x - pos.x
    const dz = target.z - pos.z
    const distXZ = Math.hypot(dx, dz)
    const absXZ = distXZ
    const yAbove = pos.y - target.y

    const vx = ent.velocity?.x ?? 0
    const vz = ent.velocity?.z ?? 0
    const xzSpeed = Math.hypot(vx, vz)

    const now = Date.now()
    if (now - startedAt > timeoutMs) {
      return { ok: false, reason: 'timeout', distXZ, absXZ, yAbove, sethomeSent, spawned }
    }

    if (ent.onGround) {

      if (!sethomeSent && absXZ <= sethomeMaxAbsXZ) {
        bot.chat(`/sethome home`)
        sethomeSent = true
        await delay(120)
        if (!spawned) {
          bot.chat('/spawn')
          spawned = true
        }
        console.log('[ивенты] eagleDive: sethome+spawn (на земле)', { absXZ: Number(absXZ.toFixed(3)), y: Number(pos.y.toFixed(2)) })
        await escapeFlyUpAfterSpawn()
        return { ok: true, reason: 'onGround', distXZ, absXZ, yAbove, sethomeSent, spawned }
      }
      return { ok: false, reason: 'onGround', distXZ, absXZ, yAbove, sethomeSent, spawned }
    }




    const vyDown = -(ent.velocity?.y ?? 0)
    const timeToTargetSec = vyDown > 0.01 ? (yAbove / (vyDown * 20)) : Infinity
    const holdRocketsForFinal =



      yAbove <= (sethomeTriggerYAbove + 60) ||
      timeToTargetSec < 1.8

    if (fireworkSlot != null && !holdRocketsForFinal) {
      if (now >= nextPeriodicRocketAt && canUseFireworkNow(now)) {
        const fired = await useFireworkAtSlot(fireworkSlot)
        if (fired) {
          periodicRocketsFired++
          nextPeriodicRocketAt = Date.now() + PERIODIC_ROCKET_INTERVAL_MS
          console.log('[ивенты] eagleDive: ракета (периодическая)', { fired, periodicRocketsFired })
        }
      }
    }


    if (!firedSecond && fireworkSlot != null && yAbove <= secondRocketYAbove && yAbove > -5) {
      firedSecond = await useFireworkAtSlot(fireworkSlot)
      console.log('[ивенты] eagleDive: ракета (вторая)', { fired: firedSecond, yAbove: Number(yAbove.toFixed(2)) })
    }



    if (!sethomeSent && yAbove <= sethomeTriggerYAbove && absXZ <= sethomeMaxAbsXZ) {
      bot.chat(`/sethome home`)
      sethomeSent = true
      await delay(120)

      console.log('[ивенты] eagleDive: sethome (в воздухе)', {
        absXZ: Number(absXZ.toFixed(3)),
        distXZ: Number(distXZ.toFixed(3)),
        y: Number(pos.y.toFixed(2)),
        targetY: target.y,
        spawned
      })

      await escapeFlyUpAfterSpawn()
      return { ok: true, reason: 'sethome', distXZ, absXZ, yAbove, sethomeSent, spawned }
    }


    let pitchDeg = pitchFarDeg
    if (absXZ <= 3.0) pitchDeg = pitchNearDeg
    if (absXZ <= 0.45) pitchDeg = pitchFinalDeg


    if (absXZ > 0.45 && xzSpeed < 0.12) {
      pitchDeg = clamp(pitchDeg, -55, -35)
    }

    const desiredYaw = getYawToTarget(pos)
    const curYaw = ent.yaw ?? 0

    const deltaYaw = wrapRadPi(desiredYaw - curYaw)



    let yawCmd = desiredYaw
    if (!isRocketBoostActive(now)) {
      yawCmd = wrapRadPi(curYaw + clamp(deltaYaw, -maxDeltaYawRad, maxDeltaYawRad))
    }


    bot.setControlState('forward', absXZ > 0.8)
    bot.setControlState('sprint', absXZ > 0.8)

    try {
      await bot.look(yawCmd, (pitchDeg * Math.PI) / 180, true)
    } catch {}

    await delay(tickMs)
    }
  } finally {
    try { bot.setControlState('forward', savedForward) } catch {}
    try { bot.setControlState('sprint', savedSprint) } catch {}
  }

  return { ok: false, reason: 'no-entity', sethomeSent, spawned }
}

async function escapeFlyUpAfterSpawn () {
  if (!bot?.entity) return
  const ent = bot.entity

  const wrapRadPi = (rad) => {
    const twoPi = Math.PI * 2
    let r = (rad + Math.PI) % twoPi
    if (r < 0) r += twoPi
    return r - Math.PI
  }


  const offsetDeg = randInt(90, 180) * (Math.random() < 0.5 ? -1 : 1)
  const yaw0 = ent.yaw ?? 0
  const yaw = wrapRadPi(yaw0 + (offsetDeg * Math.PI) / 180)
  const pitchRad = (45 * Math.PI) / 180

  try {
    await bot.look(yaw, pitchRad, true)
  } catch {}

  const savedForward = Boolean(bot?.controlState?.forward)
  const savedSprint = Boolean(bot?.controlState?.sprint)

  try {
    bot.setControlState('forward', true)
    bot.setControlState('sprint', true)



    if (bot?.entity?.onGround) {
      bot.setControlState('jump', true)
      await delay(180)
      bot.setControlState('jump', false)

      const offGroundDeadline = Date.now() + 700
      while (bot?.entity?.onGround && Date.now() < offGroundDeadline) {
        await delay(25)
      }

      if (bot?.entity && !bot.entity.onGround) {
        try {
          bot._client.write('entity_action', {
            entityId: bot.entity.id,
            actionId: 8,
            jumpBoost: 0
          })
        } catch {}
        await delay(90)
      }
    }

    const slot = findFireworkHotbarSlot()
    let rocketsFired = 0

    const tryFireRocket = async (label) => {
      if (slot == null) return false
      if (!bot?.entity) return false
      if (bot.entity.onGround) return false



      let fired = await useFireworkAtSlot(slot)
      if (!fired) {
        const rem = getFireworkCooldownRemainingMs()
        if (rem > 0 && rem <= 1600) {
          await delay(rem + 25)
          fired = await useFireworkAtSlot(slot)
        }
      }

      if (fired) rocketsFired++
      console.log(`[ивенты] escapeFlyUp: ракета (${label})`, { fired, slot, rocketsFired })
      return fired
    }

    if (slot != null && bot?.entity && !bot.entity.onGround) {
      await tryFireRocket('1')
    } else {
      if (slot == null) console.log('[ивенты] escapeFlyUp: слот фейерверка не найден')
      if (bot?.entity?.onGround) console.log('[ивенты] escapeFlyUp: все еще onGround, пропуск')
      await delay(350)
    }



    const sustainUntil = Date.now() + 3000
    let nextAttemptAt = Date.now() + 900
    while (bot?.entity && Date.now() < sustainUntil) {
      const e = bot.entity
      const vy = e.velocity?.y ?? 0
      const xz = speedXZ(e)
      const now = Date.now()


      const needBoost = !e.onGround && (vy < -0.15 || xz < 0.15)

      if (needBoost && slot != null && now >= nextAttemptAt && rocketsFired < 3) {
        const fired = await tryFireRocket(`sustain-${rocketsFired + 1}`)

        const rem = getFireworkCooldownRemainingMs()
        nextAttemptAt = Date.now() + Math.max(350, rem)
        if (!fired) {
          await delay(120)
        }
      }

      await delay(200)
    }
  } finally {
    try { bot.setControlState('forward', savedForward) } catch {}
    try { bot.setControlState('sprint', savedSprint) } catch {}
  }
}



function estimateTeleportWarmupMs (fallbackMs = 7000) {
  const v = Number(lastTeleportElapsedMs)
  if (Number.isFinite(v) && v >= 4500 && v <= 13000) return Math.round(v)
  return fallbackMs
}

function findEnderPearlHotbarSlot () {
  const inv = bot?.inventory
  if (!inv?.slots) return null
  const pearlId = bot.registry?.itemsByName?.ender_pearl?.id
  const { hotbarStart, hotbarEnd } = getHotbarRange()
  for (let slot = hotbarStart; slot < hotbarEnd; slot++) {
    const item = inv.slots[slot]
    if (!item) continue
    if (pearlId != null && item.type === pearlId) return slot
    if (item.name === 'ender_pearl') return slot
  }
  return null
}

function findBestChestplateItem () {
  const items = bot?.inventory?.items?.() ?? []
  const pick = (name) => items.find((it) => it?.name === name)
  return pick('netherite_chestplate') || pick('diamond_chestplate') || null
}

async function throwEnderPearl () {
  const slot = findEnderPearlHotbarSlot()
  if (slot == null) {
    console.log('[ивенты] эндер-жемчуг: не найден в хотбаре')
    return false
  }
  await setHotbarSlot(slot)
  try {
    bot.activateItem()
    await delay(80)
    bot.deactivateItem()
    console.log('[ивенты] эндер-жемчуг: брошен', { slot })
    return true
  } catch (err) {
    console.log('[ивенты] эндер-жемчуг: ошибка', err)
    try { bot.deactivateItem() } catch {}
    return false
  }
}

async function watchPearlReturnAndSpawn ({
  eventEntry,
  homeExecAtMs,
  thrownAtMs,
  detectTimeoutMs = 20000,
  waitAfterTeleportMs = 25000,
  minJump = 8,
  minJumpY = 2,
  nearEventDist = 80
} = {}) {
  if (!bot?.entity) return

  const watchId = ++pearlReturnWatchId
  if (pearlReturnSpawnTimer) {
    clearTimeout(pearlReturnSpawnTimer)
    pearlReturnSpawnTimer = null
  }

  const safeDetectTimeoutMs = Number.isFinite(Number(detectTimeoutMs)) ? Math.max(3000, Number(detectTimeoutMs)) : 20000
  const safeWaitAfterTeleportMs =
    Number.isFinite(Number(waitAfterTeleportMs)) ? Math.max(1000, Number(waitAfterTeleportMs)) : 25000
  const safeMinJump = Number.isFinite(Number(minJump)) ? Math.max(4, Number(minJump)) : 8
  const safeMinJumpY = Number.isFinite(Number(minJumpY)) ? Math.max(0, Number(minJumpY)) : 2
  const safeNearEventDist = Number.isFinite(Number(nearEventDist)) ? Math.max(10, Number(nearEventDist)) : 80
  const homeExecAtMsNum = Number(homeExecAtMs)
  const hasHomeExecAt = Number.isFinite(homeExecAtMsNum)
  const target = parseEventCoordinatesXYZ(eventEntry?.coordinates)
  const guardAfterHomeMs = 250
  const startAtMs = Number.isFinite(Number(thrownAtMs)) ? Number(thrownAtMs) : Date.now()
  const deadlineMs = Date.now() + safeDetectTimeoutMs

  while (Date.now() < deadlineMs) {
    const remainingMs = deadlineMs - Date.now()
    const tp = await waitForPositionJump({ timeoutMs: remainingMs, minJump: safeMinJump, minJumpY: safeMinJumpY })
    if (watchId !== pearlReturnWatchId) return
    if (!tp?.ok) {
      console.log('[ивенты] возврат жемчуга не обнаружен', tp)
      return
    }

    const now = Date.now()
    if (hasHomeExecAt && now < homeExecAtMsNum + guardAfterHomeMs) {
      console.log('[ивенты] возврат жемчуга: слишком рано, пропуск', {
        now: new Date(now).toISOString(),
        homeExecAt: new Date(homeExecAtMsNum).toISOString()
      })
      continue
    }

    if (target) {
      const distFrom = Math.hypot(tp.from.x - target.x, tp.from.z - target.z)
      if (distFrom > safeNearEventDist) {
        console.log('[ивенты] возврат жемчуга: телепорт не рядом с ивентом, игнор', {
          distFrom: Number(distFrom.toFixed(2)),
          nearEventDist: safeNearEventDist
        })
        continue
      }
    }

    const flightMs = Math.max(0, Date.now() - startAtMs)
    if (Number.isFinite(flightMs)) lastPearlFlightMs = flightMs
    console.log('[ивенты] возврат жемчуга обнаружен', {
      flightMs,
      via: tp.via,
      jump: tp.jump,
      from: tp.from,
      to: tp.to
    })

    pearlReturnSpawnTimer = setTimeout(() => {
      if (watchId !== pearlReturnWatchId) return
      pearlReturnSpawnTimer = null
      let sentMain = false
      let sentBot2 = false

      if (bot) {
        try {
          bot.chat('/spawn')
          sentMain = true
        } catch {}
      }

      if (bot2 && afterAuthDone2) {
        try {
          bot2.chat('/spawn')
          sentBot2 = true
        } catch {}
      }

      if (sentMain || sentBot2) {
        console.log('[ивенты] возврат жемчуга: /spawn отправлен', {
          waitAfterTeleportMs: safeWaitAfterTeleportMs,
          sentMain,
          sentBot2
        })
      } else {
        console.log('[ивенты] возврат жемчуга: /spawn не отправлен', { waitAfterTeleportMs: safeWaitAfterTeleportMs })
      }
    }, safeWaitAfterTeleportMs)

    return
  }

  console.log('[ивенты] возврат жемчуга не обнаружен', { via: 'timeout' })
}

async function equipBestChestplate () {
  const item = findBestChestplateItem()
  if (!item) {
    console.log('[ивенты] нагрудник: не найден в инвентаре')
    return false
  }
  try {
    await bot.equip(item, 'torso')
    console.log('[ивенты] нагрудник: надет', { name: item.name })
    return true
  } catch (err) {
    console.log('[ивенты] нагрудник: не удалось надеть', err)
    return false
  }
}






async function runPostSpawnPreEventPlan (eventEntry, activationAtMs, opts = {}) {
  if (!bot?.entity) return { ok: false, reason: 'no-entity' }
  if (!eventEntry || !activationAtMs) return { ok: false, reason: 'no-activation' }

  const homeName = typeof opts.homeName === 'string' && opts.homeName.length > 0 ? opts.homeName : HOME_NAME


  const preEventLeadMs = Number.isFinite(Number(opts.preEventLeadMs)) ? Number(opts.preEventLeadMs) : 2000


  const homeWarmupMs = Number.isFinite(Number(opts.homeWarmupMs)) ? Number(opts.homeWarmupMs) : 7000

  const rtpBudgetMs = Number.isFinite(Number(opts.rtpBudgetMs)) ? Number(opts.rtpBudgetMs) : 10000


  const lookUpMs = Number.isFinite(Number(opts.lookUpMs)) ? Number(opts.lookUpMs) : 1000
  const preHomeFlyMs = Number.isFinite(Number(opts.preHomeFlyMs)) ? Number(opts.preHomeFlyMs) : 4500
  const postActionsWaitMs = Number.isFinite(Number(opts.postActionsWaitMs)) ? Number(opts.postActionsWaitMs) : 10000


  const homeCmdAt = activationAtMs - (homeWarmupMs + preEventLeadMs)
  const rtpCmdAt = homeCmdAt - rtpBudgetMs

  const remainingSecNow = () => Math.max(0, Math.round((activationAtMs - Date.now()) / 1000))

  console.log('[ивенты] старт плана после спавна', {
    activationAt: new Date(activationAtMs).toISOString(),
    preEventLeadMs,
    homeWarmupMs,
    rtpBudgetMs,
    rtpCmdAt: new Date(rtpCmdAt).toISOString(),
    homeCmdAt: new Date(homeCmdAt).toISOString(),
    lookUpMs,
    preHomeFlyMs,
    homeName
  })


  scheduleBot2TpaBeforeMainRtp(rtpCmdAt)

  const savedForward = Boolean(bot?.controlState?.forward)
  const savedSprint = Boolean(bot?.controlState?.sprint)

  try {

    const now0 = Date.now()
    if (now0 < rtpCmdAt) {
      const waitMs = rtpCmdAt - now0
      console.log('[ивенты] после спавна: жду перед /rtp', { waitMs, remainingSec: remainingSecNow() })
      await delay(waitMs)
    }


    console.log('[ивенты] после спавна: отправляю /rtp', { now: new Date().toISOString(), remainingSec: remainingSecNow() })
    try { bot.setControlState('forward', false) } catch {}
    try { bot.setControlState('sprint', false) } catch {}
    try { bot.setControlState('jump', false) } catch {}
    bot.chat('/rtp')

    const tp = await waitForTeleportAfterCommand({ timeoutMs: 45000, minDistance: 32 })
    console.log('[ивенты] после спавна: телепорт /rtp', tp)

    if (!tp?.ok) {
      console.log('[ивенты] после спавна: телепорт /rtp не обнаружен -> иду в хаб')
      try { bot.chat('/hub') } catch {}
      return { ok: false, reason: 'rtp-teleport-not-detected', tp }
    }

    bot2OnMainRtpTeleported().catch((err) => console.log('[бот2] после спавна: ошибка обработчика on-rtp', err))


    const spent = Number(tp.elapsedMs ?? 0)
    if (Number.isFinite(spent) && spent > 0 && spent < rtpBudgetMs) {
      const extraWait = rtpBudgetMs - spent
      if (extraWait > 0) {
        console.log('[ивенты] после спавна: дополнительное ожидание /rtp', { extraWait, remainingSec: remainingSecNow() })
        await delay(extraWait)
      }
    }


    const now1 = Date.now()
    if (now1 < homeCmdAt) {
      const waitMs = homeCmdAt - now1
      console.log('[ивенты] после спавна: жду перед /home', { waitMs, remainingSec: remainingSecNow() })
      await delay(waitMs)
    }


    const homeCmd = `/home ${homeName}`
    console.log('[ивенты] после спавна: отправляю', homeCmd, { now: new Date().toISOString(), remainingSec: remainingSecNow() })
    bot.chat(homeCmd)
    const homeSentAtMs = Date.now()
    const actionLeadMsRaw = opts.actionLeadMs
    const actionLeadMs = Number.isFinite(Number(actionLeadMsRaw)) ? Math.max(500, Number(actionLeadMsRaw)) : 1500
    const homeExecAtMs = homeSentAtMs + homeWarmupMs
    const actionAtMs = homeExecAtMs - actionLeadMs
    console.log('[ивенты] после спавна: окно прогрева /home', {
      homeSentAt: new Date(homeSentAtMs).toISOString(),
      homeExecAt: new Date(homeExecAtMs).toISOString(),
      actionAt: new Date(actionAtMs).toISOString(),
      actionLeadMs,
      remainingSec: remainingSecNow()
    })


    console.log('[ивенты] после спавна: начало фазы взгляда вверх', { ms: lookUpMs })
    const desiredPitchRad = (ASCENT_PITCH_DEG * Math.PI) / 180
    forceLookUpAfterTeleport(desiredPitchRad, { repeats: 5 }).catch(() => {})
    await delay(lookUpMs)
    console.log('[ивенты] после спавна: конец фазы взгляда вверх', { y: Number((bot?.entity?.position?.y ?? 0).toFixed(2)) })


    const fireworkSlot = findFireworkHotbarSlot()
    const y0 = bot?.entity?.position?.y ?? 0
    console.log('[ивенты] после спавна: старт полета перед /home', {
      y: Number(y0.toFixed(2)),
      onGround: bot?.entity?.onGround,
      fireworkSlot
    })

    const takeoff = await startElytraFlightWithRetries(fireworkSlot, { attempts: 10, context: 'post-spawn-pre-home', hubOnFail: true })
    if (!takeoff.ok) {
      console.log('[ивенты] после спавна: взлет перед /home не удался -> отмена', takeoff)
      return { ok: false, reason: 'pre-home-takeoff-failed', takeoff }
    }


    try { bot.setControlState('forward', false) } catch {}
    try { bot.setControlState('sprint', false) } catch {}
    try { await ensurePitch(ASCENT_PITCH_DEG) } catch {}

    const flyStart = Date.now()
    const flyStopAt = Math.min(flyStart + preHomeFlyMs, actionAtMs - 250)
    let lastLogAt = 0
    while (bot?.entity && Date.now() < flyStopAt) {
      const t = Date.now() - flyStart



      if (fireworkSlot != null && Date.now() < (actionAtMs - 1100)) {
        const ent = bot.entity
        const vy = ent.velocity?.y ?? 0
        if (vy < -0.25 && canUseFireworkNow()) {
          try {
            await useFireworkAtSlot(fireworkSlot)
          } catch {}
        }
      }
      if (t - lastLogAt >= 500) {
        lastLogAt = t
        const ent = bot.entity
        console.log('[ивенты] после спавна: тик полета перед /home', {
          tMs: t,
          y: Number(ent.position.y.toFixed(2)),
          vy: Number((ent.velocity?.y ?? 0).toFixed(3)),
          onGround: ent.onGround,
          elytraFlying: Boolean(ent.elytraFlying)
        })
      }
      await delay(50)
    }



    const waitToActionMs = actionAtMs - Date.now()
    if (waitToActionMs > 0) {
      console.log('[ивенты] после спавна: жду окна /home', {
        waitMs: waitToActionMs,
        remainingSec: remainingSecNow()
      })
      await delay(waitToActionMs)
    } else {
      console.log('[ивенты] после спавна: окно /home уже достигнуто', {
        lateByMs: Math.abs(waitToActionMs),
        remainingSec: remainingSecNow()
      })
    }
    let rocketFired = false
    if (fireworkSlot != null) {
      rocketFired = await useFireworkAtSlot(fireworkSlot)
      if (!rocketFired) {
        const rem = getFireworkCooldownRemainingMs()


        if (rem > 0 && rem <= 1600) {
          await delay(rem + 25)
          rocketFired = await useFireworkAtSlot(fireworkSlot)
        }
      }
    }
    console.log('[ивенты] после спавна: ракета перед /home', {
      fired: rocketFired,
      fireworkSlot,
      y: Number((bot?.entity?.position?.y ?? 0).toFixed(2)),
      remainingSec: remainingSecNow()
    })

    const pearlOk = await throwEnderPearl()
    const pearlThrownAtMs = pearlOk ? Date.now() : null
    if (pearlOk) {
      watchPearlReturnAndSpawn({
        eventEntry,
        homeExecAtMs,
        thrownAtMs: pearlThrownAtMs
      }).catch((err) => console.log('[ивенты] ошибка отслеживания жемчуга', err))
    }
    await delay(90)
    const chestOk = await equipBestChestplate()

    console.log('[ивенты] после спавна: действия для /home выполнены', {
      timeToHomeMs: homeExecAtMs - Date.now(),
      rocketFired,
      pearlOk,
      chestOk,
      remainingSec: remainingSecNow()
    })


    console.log('[ивенты] после спавна: жду после действий', { waitMs: postActionsWaitMs, remainingSec: remainingSecNow() })
    await delay(postActionsWaitMs)

    console.log('[ивенты] план после спавна завершен', { ok: true, remainingSec: remainingSecNow() })
    return { ok: true, pearlOk, chestOk, rocketFired }
  } finally {
    try { bot.setControlState('forward', savedForward) } catch {}
    try { bot.setControlState('sprint', savedSprint) } catch {}
  }
}

async function descendToEntryBand (targetEntry, opts = {}) {
  if (!bot?.entity) return { ok: false, reason: 'no-entity' }
  if (!targetEntry || !Number.isFinite(targetEntry.x) || !Number.isFinite(targetEntry.y) || !Number.isFinite(targetEntry.z)) {
    return { ok: false, reason: 'bad-targetEntry', targetEntry }
  }

  const tickMsRaw = opts.tickMs ?? 50
  const bandOffsetRaw = opts.bandOffset ?? 50
  const maxHoldDistXZRaw = opts.maxHoldDistXZ ?? 2.0
  const maxDeltaYawDegRaw = opts.maxDeltaYawDeg ?? 35

  const reachAbsXZRaw = opts.reachAbsXZ ?? 0.3
  const alignMaxMsRaw = opts.alignMaxMs ?? 8000


  const alignMinSpeedXZRaw = opts.alignMinSpeedXZ ?? 0.35

  const tickMs = Number.isFinite(Number(tickMsRaw)) ? Math.max(10, Number(tickMsRaw)) : 50
  const bandOffset = Number.isFinite(Number(bandOffsetRaw)) ? Math.max(40, Math.min(60, Number(bandOffsetRaw))) : 50
  const maxHoldDistXZ = Number.isFinite(Number(maxHoldDistXZRaw)) ? Math.max(0.2, Number(maxHoldDistXZRaw)) : 2.0
  const maxDeltaYawDegBase = Number.isFinite(Number(maxDeltaYawDegRaw)) ? Math.max(1, Number(maxDeltaYawDegRaw)) : 35

  const reachAbsXZ = Number.isFinite(Number(reachAbsXZRaw)) ? Math.max(0.05, Number(reachAbsXZRaw)) : 0.3
  const alignMaxMs = Number.isFinite(Number(alignMaxMsRaw)) ? Math.max(500, Math.min(30000, Number(alignMaxMsRaw))) : 8000
  const alignMinSpeedXZ = Number.isFinite(Number(alignMinSpeedXZRaw)) ? Math.max(0, Number(alignMinSpeedXZRaw)) : 0.35

  const entryY = targetEntry.y
  const bandY = entryY + bandOffset

  const clamp = (value, min, max) => Math.max(min, Math.min(max, value))
  const wrapRadPi = (rad) => {
    const twoPi = Math.PI * 2
    let r = (rad + Math.PI) % twoPi
    if (r < 0) r += twoPi
    return r - Math.PI
  }

  const getYawToTarget = (pos) => {
    const dx = targetEntry.x - pos.x
    const dz = targetEntry.z - pos.z
    const notchianYaw = Math.atan2(-dx, dz)
    return wrapRadPi(Math.PI - notchianYaw)
  }

  const maxDeltaYawRad = ((maxDeltaYawDegBase * tickMs) / 50) * (Math.PI / 180)

  const ent0 = bot.entity
  const pos0 = ent0.position
  const distXZ0 = Math.hypot(targetEntry.x - pos0.x, targetEntry.z - pos0.z)

  let yawCmd = Number.isFinite(ent0.yaw) ? ent0.yaw : getYawToTarget(pos0)

  console.log('[ивенты] старт спуска к входной зоне', {
    targetEntry,
    entryY,
    bandY,
    tickMs,
    maxHoldDistXZ,
    maxDeltaYawDeg: maxDeltaYawDegBase,
    distXZ: Number(distXZ0.toFixed(3))
  })

  let lastLogAt = 0
  let step = 0
  const startedAt = Date.now()
  let alignStartedAt = null

  while (bot?.entity) {
    if (eventFlowPaused) return { ok: false, reason: 'paused', step }

    const ent = bot.entity
    const pos = ent.position

    const dx = targetEntry.x - pos.x
    const dz = targetEntry.z - pos.z
    const distXZ = Math.hypot(dx, dz)
    const absXZ = Math.max(Math.abs(dx), Math.abs(dz))
    const curY = pos.y
    const xzSpeed = speedXZ(ent)

    const nowMs = Date.now()
    const boostActive = isRocketBoostActive(nowMs)

    const inBand = curY <= bandY

    if (inBand) {
      if (absXZ <= reachAbsXZ) {
        console.log('[ивенты] спуск к входной зоне завершен', {
          step,
          y: Number(curY.toFixed(2)),
          distXZ: Number(distXZ.toFixed(3)),
          absXZ: Number(absXZ.toFixed(3))
        })
        return { ok: true, reason: 'in-entry-band+aligned', step, y: curY, distXZ, absXZ }
      }

      if (alignStartedAt == null) alignStartedAt = nowMs
      const alignMs = nowMs - alignStartedAt
      if (alignMs > alignMaxMs) {
        console.log('[ивенты] спуск к входной зоне: таймаут выравнивания', {
          step,
          y: Number(curY.toFixed(2)),
          distXZ: Number(distXZ.toFixed(3)),
          absXZ: Number(absXZ.toFixed(3)),
          alignMs
        })
        return { ok: false, reason: 'align-timeout', step, y: curY, distXZ, absXZ, alignMs }
      }
    } else {
      alignStartedAt = null
    }




    if (inBand && absXZ > reachAbsXZ && !boostActive) {

      const alignMsNow = alignStartedAt == null ? 0 : (nowMs - alignStartedAt)
      const needBoost = (xzSpeed < Math.max(0.18, alignMinSpeedXZ)) || (alignMsNow > 800 && absXZ > reachAbsXZ * 1.2)
      if (needBoost) {
        const slot = findFireworkHotbarSlot()
        if (slot != null) {
          try {
            await useFireworkAtSlot(slot)
          } catch {}
        }
      }
    }

    if (ent.onGround) return { ok: false, reason: 'on-ground', step, distXZ, absXZ }
    if (!hasElytraEquipped()) return { ok: false, reason: 'no-elytra', step, distXZ, absXZ }



    bot.setControlState('forward', (distXZ > maxHoldDistXZ) || (absXZ > reachAbsXZ))
    bot.setControlState('jump', false)
    bot.setControlState('sprint', false)

    const curYaw = Number.isFinite(yawCmd) ? yawCmd : (Number.isFinite(ent.yaw) ? ent.yaw : getYawToTarget(pos))
    const desiredYaw = getYawToTarget(pos)
    if (boostActive) {

      yawCmd = wrapRadPi(desiredYaw)
    } else {
      const deltaYaw = wrapRadPi(desiredYaw - curYaw)

      yawCmd = curYaw + clamp(deltaYaw * 0.75, -maxDeltaYawRad, maxDeltaYawRad)

      yawCmd = wrapRadPi(yawCmd)
    }




    let pitchDeg

    if (inBand && absXZ > reachAbsXZ) {





      pitchDeg = boostActive ? -2 : -8
      if (xzSpeed < alignMinSpeedXZ) pitchDeg = boostActive ? -10 : -18
    } else {
      const yAbove = curY - bandY
      pitchDeg = yAbove > 160 ? -18 : yAbove > 80 ? -15 : yAbove > 30 ? -12 : -10

      if (distXZ > maxHoldDistXZ) {
        pitchDeg = xzSpeed < 1.0 ? -25 : -15
      }

    }

    const pitchRad = (pitchDeg * Math.PI) / 180

    try {
      await bot.look(yawCmd, pitchRad, true)
    } catch {}

    const now = Date.now()
    if (now - lastLogAt >= 1000) {
      lastLogAt = now
      console.log('[ивенты] спуск: тик', {
        stage: 'descendToEntryBand',
        step,
        y: Number(curY.toFixed(2)),
        distXZ: Number(distXZ.toFixed(3)),
        absXZ: Number(absXZ.toFixed(3)),
        speedXZ: Number(xzSpeed.toFixed(3)),
        yawDeg: Number(((yawCmd * 180) / Math.PI).toFixed(1)),
        pitchDeg
      })
    }

    step++
    await delay(tickMs)
  }

  return { ok: false, reason: 'no-entity' }
}

async function finalApproachXZ (targetEntry, opts = {}) {
  if (!bot?.entity) return { ok: false, reason: 'no-entity' }
  if (!targetEntry || !Number.isFinite(targetEntry.x) || !Number.isFinite(targetEntry.y) || !Number.isFinite(targetEntry.z)) {
    return { ok: false, reason: 'bad-targetEntry', targetEntry }
  }

  const tickMsRaw = opts.tickMs ?? 50
  const reachAbsXZRaw = opts.reachAbsXZ ?? opts.reachDistXZ ?? 0.3
  const reachSpeedXZRaw = opts.reachSpeedXZ ?? 0.12
  const stableHoldMsRaw = opts.stableHoldMs ?? 250
  const brakePitchMinDegRaw = opts.brakePitchMinDeg ?? 18
  const brakePitchMaxDegRaw = opts.brakePitchMaxDeg ?? 40
  const maxDeltaYawDegRaw = opts.maxDeltaYawDeg ?? 35
  const pitchMinDegRaw = opts.pitchMinDeg ?? 0
  const pitchMaxDegRaw = opts.pitchMaxDeg ?? 6

  const tickMs = Number.isFinite(Number(tickMsRaw)) ? Math.max(10, Number(tickMsRaw)) : 50
  const reachAbsXZ = Number.isFinite(Number(reachAbsXZRaw)) ? Math.max(0.05, Number(reachAbsXZRaw)) : 0.3
  const reachSpeedXZ = Number.isFinite(Number(reachSpeedXZRaw)) ? Math.max(0.01, Number(reachSpeedXZRaw)) : 0.12
  const stableHoldMs = Number.isFinite(Number(stableHoldMsRaw)) ? Math.max(0, Math.min(5000, Number(stableHoldMsRaw))) : 250
  const brakePitchMinDeg = Number.isFinite(Number(brakePitchMinDegRaw)) ? Math.max(0, Math.min(89, Number(brakePitchMinDegRaw))) : 18
  const brakePitchMaxDeg = Number.isFinite(Number(brakePitchMaxDegRaw)) ? Math.max(brakePitchMinDeg, Math.min(89, Number(brakePitchMaxDegRaw))) : 40
  const maxDeltaYawDegBase = Number.isFinite(Number(maxDeltaYawDegRaw)) ? Math.max(1, Number(maxDeltaYawDegRaw)) : 35
  const pitchMinDeg = Number.isFinite(Number(pitchMinDegRaw)) ? Number(pitchMinDegRaw) : 0
  const pitchMaxDeg = Number.isFinite(Number(pitchMaxDegRaw)) ? Number(pitchMaxDegRaw) : 6

  const entryY = targetEntry.y

  const clamp = (value, min, max) => Math.max(min, Math.min(max, value))
  const wrapRadPi = (rad) => {
    const twoPi = Math.PI * 2
    let r = (rad + Math.PI) % twoPi
    if (r < 0) r += twoPi
    return r - Math.PI
  }

  const getYawToTarget = (pos) => {
    const dx = targetEntry.x - pos.x
    const dz = targetEntry.z - pos.z
    const notchianYaw = Math.atan2(-dx, dz)
    return wrapRadPi(Math.PI - notchianYaw)
  }

  const maxDeltaYawRad = ((maxDeltaYawDegBase * tickMs) / 50) * (Math.PI / 180)

  console.log('[ивенты] выравнивание XZ', {
    phase: 'start',
    targetEntry,
    tickMs,
    reachAbsXZ,
    maxDeltaYawDeg: maxDeltaYawDegBase,
    pitchMinDeg,
    pitchMaxDeg
  })

  let lastProgressAt = 0
  let step = 0
  let stableMs = 0

  let yawCmd = Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : getYawToTarget(bot.entity.position)

  while (bot?.entity) {
    if (eventFlowPaused) return { ok: false, reason: 'paused', step }

    const ent = bot.entity
    const pos = ent.position

    const dx = targetEntry.x - pos.x
    const dz = targetEntry.z - pos.z
    const distXZ = Math.hypot(dx, dz)
    const absXZ = Math.max(Math.abs(dx), Math.abs(dz))
    const curY = pos.y
    const xzSpeed = speedXZ(ent)

    if (absXZ <= reachAbsXZ && xzSpeed <= reachSpeedXZ) stableMs += tickMs
    else stableMs = 0

    if (stableMs >= stableHoldMs) {
      console.log('[ивенты] выравнивание XZ', {
        phase: 'finished',
        step,
        stableMs,
        distXZ: Number(distXZ.toFixed(3)),
        absXZ: Number(absXZ.toFixed(3)),
        speedXZ: Number(xzSpeed.toFixed(3)),
        pos: { x: Number(pos.x.toFixed(2)), y: Number(pos.y.toFixed(2)), z: Number(pos.z.toFixed(2)) }
      })
      return { ok: true, reason: 'xz-aligned+slow', step, distXZ, absXZ, y: curY, speedXZ: xzSpeed }
    }

    if (ent.onGround) return { ok: false, reason: 'on-ground', step, distXZ }
    if (!hasElytraEquipped()) return { ok: false, reason: 'no-elytra', step, distXZ }

    bot.setControlState('forward', false)
    bot.setControlState('jump', false)
    bot.setControlState('sprint', false)
    bot.setControlState('sneak', false)

    const curYaw = Number.isFinite(ent.yaw) ? ent.yaw : yawCmd
    const desiredYaw = getYawToTarget(pos)
    const deltaYaw = wrapRadPi(desiredYaw - curYaw)
    yawCmd = curYaw + clamp(deltaYaw, -maxDeltaYawRad, maxDeltaYawRad)



    const yAboveEntry = curY - entryY
    let pitchDeg = distXZ > 1.2 ? 0 : distXZ > 0.6 ? 2 : 4
    if (yAboveEntry < 20) pitchDeg = Math.max(pitchDeg, 4)
    if (yAboveEntry > 70) pitchDeg = Math.min(pitchDeg, 2)
    pitchDeg = clamp(pitchDeg, Math.min(pitchMinDeg, pitchMaxDeg), Math.max(pitchMinDeg, pitchMaxDeg))

    if (absXZ <= reachAbsXZ * 1.6 && xzSpeed > reachSpeedXZ) {
      const t = clamp((xzSpeed - reachSpeedXZ) / 0.6, 0, 1)
      pitchDeg = clamp(brakePitchMinDeg + (t * (brakePitchMaxDeg - brakePitchMinDeg)), brakePitchMinDeg, brakePitchMaxDeg)
    }
    pitchDeg = clamp(pitchDeg, Math.min(pitchMinDeg, pitchMaxDeg), Math.max(pitchMinDeg, pitchMaxDeg))

    const pitchRad = (pitchDeg * Math.PI) / 180

    try {
      await bot.look(yawCmd, pitchRad, true)
    } catch {}

    const now = Date.now()
    if (now - lastProgressAt >= 1000) {
      lastProgressAt = now
      console.log('[ивенты] выравнивание XZ', {
        phase: 'tick',
        step,
        distXZ: Number(distXZ.toFixed(3)),
        absXZ: Number(absXZ.toFixed(3)),
        y: Number(curY.toFixed(2)),
        speedXZ: Number(xzSpeed.toFixed(3)),
        yawDeg: Number(((yawCmd * 180) / Math.PI).toFixed(1)),
        pitchDeg
      })
    }

    step++
    await delay(tickMs)
  }

  return { ok: false, reason: 'no-entity' }
}

async function verticalDropAndSethome (targetEntry, opts = {}) {
  if (!bot?.entity) return { ok: false, reason: 'no-entity' }
  if (!targetEntry || !Number.isFinite(targetEntry.x) || !Number.isFinite(targetEntry.y) || !Number.isFinite(targetEntry.z)) {
    return { ok: false, reason: 'bad-targetEntry', targetEntry }
  }

  const tickMsRaw = opts.tickMs ?? 50
  const sethomeAbsXZRaw = opts.sethomeAbsXZ ?? 0.3
  const lateAbsXZRaw = opts.lateAbsXZ ?? 0.45
  const airbrakeMinMsRaw = opts.airbrakeMinMs ?? 300
  const airbrakeMaxMsRaw = opts.airbrakeMaxMs ?? 600
  const airbrakePitchMinDegRaw = opts.airbrakePitchMinDeg ?? 15
  const airbrakePitchMaxDegRaw = opts.airbrakePitchMaxDeg ?? 25
  const speedTargetXZRaw = opts.speedTargetXZ ?? 0.4
  const maxDeltaYawDegRaw = opts.maxDeltaYawDeg ?? 35
  const recoveryFireworkCooldownMsRaw = opts.recoveryFireworkCooldownMs ?? 1000
  const maxRecoveryAttemptsRaw = opts.maxRecoveryAttempts ?? 45

  const tickMs = Number.isFinite(Number(tickMsRaw)) ? Math.max(10, Number(tickMsRaw)) : 50
  const sethomeAbsXZ = Number.isFinite(Number(sethomeAbsXZRaw)) ? Math.max(0.05, Number(sethomeAbsXZRaw)) : 0.3
  const lateAbsXZ = Number.isFinite(Number(lateAbsXZRaw)) ? Math.max(sethomeAbsXZ, Number(lateAbsXZRaw)) : 0.45
  const airbrakeMinMs = Number.isFinite(Number(airbrakeMinMsRaw)) ? Math.max(0, Number(airbrakeMinMsRaw)) : 300
  const airbrakeMaxMs = Number.isFinite(Number(airbrakeMaxMsRaw))
    ? Math.max(airbrakeMinMs, Number(airbrakeMaxMsRaw))
    : 600
  const airbrakePitchMinDeg = Number.isFinite(Number(airbrakePitchMinDegRaw)) ? Number(airbrakePitchMinDegRaw) : 15
  const airbrakePitchMaxDeg = Number.isFinite(Number(airbrakePitchMaxDegRaw)) ? Number(airbrakePitchMaxDegRaw) : 25
  const speedTargetXZ = Number.isFinite(Number(speedTargetXZRaw)) ? Math.max(0, Number(speedTargetXZRaw)) : 0.4
  const maxDeltaYawDegBase = Number.isFinite(Number(maxDeltaYawDegRaw)) ? Math.max(1, Number(maxDeltaYawDegRaw)) : 35
  const recoveryFireworkCooldownMs = Number.isFinite(Number(recoveryFireworkCooldownMsRaw))
    ? Math.max(1000, Number(recoveryFireworkCooldownMsRaw))
    : 1000
  const maxRecoveryAttempts = Number.isFinite(Number(maxRecoveryAttemptsRaw)) ? Math.max(0, Number(maxRecoveryAttemptsRaw)) : 45

  const entryY = targetEntry.y
  const targetY = entryY - 20

  const clamp = (value, min, max) => Math.max(min, Math.min(max, value))
  const wrapRadPi = (rad) => {
    const twoPi = Math.PI * 2
    let r = (rad + Math.PI) % twoPi
    if (r < 0) r += twoPi
    return r - Math.PI
  }

  const getYawToTarget = (pos) => {
    const dx = targetEntry.x - pos.x
    const dz = targetEntry.z - pos.z
    const notchianYaw = Math.atan2(-dx, dz)
    return wrapRadPi(Math.PI - notchianYaw)
  }

  const maxDeltaYawRad = ((maxDeltaYawDegBase * tickMs) / 50) * (Math.PI / 180)

  const ent0 = bot.entity
  const pos0 = ent0.position
  const dx0 = targetEntry.x - pos0.x
  const dz0 = targetEntry.z - pos0.z
  const distXZ0 = Math.hypot(dx0, dz0)
  const absXZ0 = Math.max(Math.abs(dx0), Math.abs(dz0))

  let yawCmd = Number.isFinite(ent0.yaw) ? ent0.yaw : getYawToTarget(pos0)
  let yawLock = null
  let sethomeSent = false
  let recoveryAttempts = 0
  let lastRecoveryRocketAt = 0
  let prevY = pos0.y
  let step = 0
  let lastLogAt = 0

  const dropPitchDeg = -90
  const dropPitchRad = (dropPitchDeg * Math.PI) / 180

  const airbrakePitchDeg = clamp(randInt(airbrakePitchMinDeg, airbrakePitchMaxDeg), 0, 89)
  const airbrakePitchRad = (airbrakePitchDeg * Math.PI) / 180

  const logTick = (phase, snapshot) => {
    const now = Date.now()
    if (now - lastLogAt < 1000) return
    lastLogAt = now
    console.log('[ивенты] снимок состояния', { phase, step, ...snapshot })
  }

  const tryEmergencySpawn = async (why, snapshot) => {
    try {
      console.log('[ивенты] /spawn отправлен', { why, ...snapshot })
      bot.chat('/spawn')
    } catch {}
  }

  const maybeSendSethome = (pos, absXZ, trigger) => {
    if (sethomeSent) return false
    console.log('[ивенты] отправляю sethome', {
      trigger,
      pos: { x: Number(pos.x.toFixed(3)), y: Number(pos.y.toFixed(3)), z: Number(pos.z.toFixed(3)) },
      entryY,
      absXZ: Number(absXZ.toFixed(3))
    })
    bot.chat('/sethome h')
    sethomeSent = true
    console.log('[ивенты] sethome отправлен', { trigger })
    return true
  }

  console.log('[ивенты] снимок состояния', {
    phase: 'start',
    targetEntry,
    entryY,
    distXZ: Number(distXZ0.toFixed(3)),
    absXZ: Number(absXZ0.toFixed(3)),
    tickMs,
    sethomeAbsXZ,
    lateAbsXZ,
    airbrakeMinMs,
    airbrakeMaxMs,
    airbrakePitchDeg,
    speedTargetXZ,
    recoveryFireworkCooldownMs,
    maxRecoveryAttempts
  })



  if (airbrakeMaxMs > 0) {
    const startedAt = Date.now()
    while (bot?.entity) {
      if (eventFlowPaused) return { ok: false, reason: 'paused', sethomeSent, step, yawLock }

      const ent = bot.entity
      const pos = ent.position
      const curY = pos.y

      const dx = targetEntry.x - pos.x
      const dz = targetEntry.z - pos.z
      const distXZ = Math.hypot(dx, dz)
      const absXZ = Math.max(Math.abs(dx), Math.abs(dz))
      const xzSpeed = speedXZ(ent)

      if (ent.onGround) {
        await tryEmergencySpawn('on-ground', { step, absXZ: Number(absXZ.toFixed(3)) })
        return { ok: false, reason: 'on-ground', step, distXZ, absXZ, sethomeSent, spawned: true, yawLock }
      }

      if (!hasElytraEquipped()) return { ok: false, reason: 'no-elytra', step, distXZ, absXZ, sethomeSent, yawLock }

      bot.setControlState('forward', false)
      bot.setControlState('jump', false)
      bot.setControlState('sprint', false)
      bot.setControlState('sneak', false)

      const curYaw = Number.isFinite(ent.yaw) ? ent.yaw : yawCmd
      const desiredYaw = getYawToTarget(pos)
      const deltaYaw = wrapRadPi(desiredYaw - curYaw)
      yawCmd = wrapRadPi(curYaw + clamp(deltaYaw, -maxDeltaYawRad, maxDeltaYawRad))

      try {
        await bot.look(yawCmd, airbrakePitchRad, true)
      } catch {}

      logTick('airbrake', {
        y: Number(curY.toFixed(2)),
        distXZ: Number(distXZ.toFixed(3)),
        absXZ: Number(absXZ.toFixed(3)),
        speedXZ: Number(xzSpeed.toFixed(3)),
        yawDeg: Number(((yawCmd * 180) / Math.PI).toFixed(1)),
        pitchDeg: airbrakePitchDeg
      })

      prevY = curY
      step++

      const elapsed = Date.now() - startedAt
      if (elapsed >= airbrakeMaxMs || (elapsed >= airbrakeMinMs && xzSpeed <= speedTargetXZ)) break
      await delay(tickMs)
    }
  }


  if (!bot?.entity) return { ok: false, reason: 'no-entity', sethomeSent, yawLock }
  yawLock = getYawToTarget(bot.entity.position)

  console.log('[ивенты] снимок состояния', {
    phase: 'yaw-lock',
    yawLockDeg: Number(((yawLock * 180) / Math.PI).toFixed(1))
  })

  while (bot?.entity) {
    if (eventFlowPaused) return { ok: false, reason: 'paused', sethomeSent, step, yawLock }

    const ent = bot.entity
    const pos = ent.position
    const curY = pos.y

    const dx = targetEntry.x - pos.x
    const dz = targetEntry.z - pos.z
    const distXZ = Math.hypot(dx, dz)
    const absXZ = Math.max(Math.abs(dx), Math.abs(dz))
    const xzSpeed = speedXZ(ent)

    if (ent.onGround) {
      await tryEmergencySpawn('on-ground', { step, absXZ: Number(absXZ.toFixed(3)), sethomeSent })
      return { ok: false, reason: 'on-ground', step, distXZ, absXZ, sethomeSent, spawned: true, yawLock }
    }

    if (!hasElytraEquipped()) return { ok: false, reason: 'no-elytra', step, distXZ, absXZ, sethomeSent, yawLock }


    if (!sethomeSent && prevY > entryY && curY <= entryY + 0.5 && absXZ <= sethomeAbsXZ) {
      maybeSendSethome(pos, absXZ, 'cross')
      return { ok: true, reason: 'sethome-cross', step, distXZ, absXZ, entryY, sethomeSent, yawLock }
    }


    if (!sethomeSent && curY <= entryY - 1 && absXZ <= lateAbsXZ) {
      maybeSendSethome(pos, absXZ, 'late')
      return { ok: true, reason: 'sethome-late', step, distXZ, absXZ, entryY, sethomeSent, yawLock }
    }


    if (!sethomeSent && curY <= targetY + 5) {
      if (absXZ <= lateAbsXZ) maybeSendSethome(pos, absXZ, 'too-low')
      await tryEmergencySpawn('too-low', { step, absXZ: Number(absXZ.toFixed(3)), sethomeSent })
      return { ok: false, reason: 'too-low', step, distXZ, absXZ, entryY, sethomeSent, spawned: true, yawLock }
    }

    bot.setControlState('forward', false)
    bot.setControlState('jump', false)
    bot.setControlState('sprint', false)
    bot.setControlState('sneak', false)

    try {
      await bot.look(yawLock, dropPitchRad, true)
    } catch {}


    const elytraFlyingKnown = typeof ent.elytraFlying === 'boolean'
    const isElytraFlying = elytraFlyingKnown
      ? ent.elytraFlying
      : !detectFlightFailure({ entity: ent, noBoostEffect: false }).failed

    if (!isElytraFlying) {
      if (recoveryAttempts >= maxRecoveryAttempts) {
        await tryEmergencySpawn('recover-max', { step, recoveryAttempts, absXZ: Number(absXZ.toFixed(3)), sethomeSent })
        return {
          ok: false,
          reason: 'recover-max',
          step,
          distXZ,
          absXZ,
          entryY,
          sethomeSent,
          spawned: true,
          yawLock,
          recoveryAttempts
        }
      }

      console.log('[ивенты] снимок состояния: причина восстановления', {
        step,
        absXZ: Number(absXZ.toFixed(3)),
        speedXZ: Number(xzSpeed.toFixed(3)),
        vy: Number((ent.velocity?.y ?? 0).toFixed(3)),
        elytraFlying: elytraFlyingKnown ? ent.elytraFlying : null
      })

      const ok = await recoverFlight('final-drop')
      const meta = recoverFlight.last || {}
      if (!meta.skipped) recoveryAttempts++


      const now = Date.now()
      if (!ok && now - lastRecoveryRocketAt >= recoveryFireworkCooldownMs) {
        const slot = findFireworkHotbarSlot()
        if (slot != null) {
          try {
            const fired = await useFireworkAtSlot(slot)
            if (fired) lastRecoveryRocketAt = Date.now()
          } catch {}
        }
      }

      try {
        await bot.look(yawLock, dropPitchRad, true)
      } catch {}
    }

    logTick('drop', {
      y: Number(curY.toFixed(2)),
      distXZ: Number(distXZ.toFixed(3)),
      absXZ: Number(absXZ.toFixed(3)),
      speedXZ: Number(xzSpeed.toFixed(3)),
      pitchDeg: dropPitchDeg,
      yawLockDeg: Number(((yawLock * 180) / Math.PI).toFixed(1)),
      elytraFlying: elytraFlyingKnown ? ent.elytraFlying : null,
      recoveryAttempts
    })

    prevY = curY
    step++
    await delay(tickMs)
  }

  return { ok: false, reason: 'no-entity', sethomeSent, yawLock, recoveryAttempts }
}

async function precisionDiveAndSethome (targetEntry, opts = {}) {
  if (!bot?.entity) return { ok: false, reason: 'no-entity' }
  if (!targetEntry || !Number.isFinite(targetEntry.x) || !Number.isFinite(targetEntry.y) || !Number.isFinite(targetEntry.z)) {
    return { ok: false, reason: 'bad-targetEntry', targetEntry }
  }

  const tickMsRaw = opts.tickMs ?? 50
  const fireworkCooldownMsRaw = opts.fireworkCooldownMs ?? 1000
  const sethomeAbsXZRaw = opts.sethomeAbsXZ ?? 0.35
  const lateAbsXZRaw = opts.lateAbsXZ ?? 0.8

  const tickMs = Number.isFinite(Number(tickMsRaw)) ? Math.max(10, Number(tickMsRaw)) : 50
  const fireworkCooldownMs = Number.isFinite(Number(fireworkCooldownMsRaw))
    ? Math.max(1000, Number(fireworkCooldownMsRaw))
    : 1000
  const sethomeAbsXZ = Number.isFinite(Number(sethomeAbsXZRaw)) ? Math.max(0.05, Number(sethomeAbsXZRaw)) : 0.35
  const lateAbsXZ = Number.isFinite(Number(lateAbsXZRaw)) ? Math.max(sethomeAbsXZ, Number(lateAbsXZRaw)) : 0.8

  const entryY = targetEntry.y
  const targetY = entryY - 20

  const clamp = (value, min, max) => Math.max(min, Math.min(max, value))

  const wrapRadPi = (rad) => {
    const twoPi = Math.PI * 2
    let r = (rad + Math.PI) % twoPi
    if (r < 0) r += twoPi
    return r - Math.PI
  }

  const getYawToTarget = (pos) => {
    const dx = targetEntry.x - pos.x
    const dz = targetEntry.z - pos.z
    const notchianYaw = Math.atan2(-dx, dz)
    return wrapRadPi(Math.PI - notchianYaw)
  }

  const ent0 = bot.entity
  const pos0 = ent0.position
  const distXZ0 = Math.hypot(targetEntry.x - pos0.x, targetEntry.z - pos0.z)

  let yawTarget = getYawToTarget(pos0)
  console.log('[ивенты] старт precisionDive', {
    targetEntry,
    entryY,
    distXZ: Number(distXZ0.toFixed(3)),
    yawTargetDeg: Number(((yawTarget * 180) / Math.PI).toFixed(1)),
    tickMs,
    fireworkCooldownMs,
    sethomeAbsXZ,
    lateAbsXZ
  })


  const divePitchDeg = -70
  const divePitchRad = (divePitchDeg * Math.PI) / 180

  const yawCorrectionTriggerDistXZ = 1.2
  const yawCorrectionMaxStepRad = (2.0 * Math.PI) / 180

  let sethomeSent = false
  let lastFireworkAtLocal = 0
  let lastProgressAt = 0
  let prevY = pos0.y
  let step = 0

  while (bot?.entity) {
    if (eventFlowPaused) return { ok: false, reason: 'paused', sethomeSent, step }

    const ent = bot.entity
    const pos = ent.position

    const dx = targetEntry.x - pos.x
    const dz = targetEntry.z - pos.z
    const distXZ = Math.hypot(dx, dz)

    const absX = Math.abs(pos.x - targetEntry.x)
    const absZ = Math.abs(pos.z - targetEntry.z)
    const absXZ = Math.max(absX, absZ)

    const curY = pos.y

    if (ent.onGround) {
      console.log('[ивенты] precisionDive: onGround, аварийный /spawn', {
        step,
        pos: { x: Number(pos.x.toFixed(2)), y: Number(pos.y.toFixed(2)), z: Number(pos.z.toFixed(2)) },
        absXZ: Number(absXZ.toFixed(3))
      })
      try {
        console.log('[ивенты] отправляю команду', { cmd: '/spawn' })
        bot.chat('/spawn')
      } catch {}
      return { ok: false, reason: 'on-ground', step, distXZ, absXZ, sethomeSent, spawned: true }
    }

    if (!hasElytraEquipped()) return { ok: false, reason: 'no-elytra', step, distXZ, absXZ, sethomeSent }


    if (!sethomeSent && prevY > entryY && curY <= entryY + 0.5 && absXZ <= sethomeAbsXZ) {
      console.log('[ивенты] отправляю sethome', {
        pos: { x: Number(pos.x.toFixed(3)), y: Number(pos.y.toFixed(3)), z: Number(pos.z.toFixed(3)) },
        entryY,
        absXZ: Number(absXZ.toFixed(3))
      })
      bot.chat('/sethome h')
      sethomeSent = true
      return { ok: true, reason: 'sethome-cross', step, distXZ, absXZ, entryY, sethomeSent }
    }


    if (!sethomeSent && curY <= targetY + 5) {
      if (absXZ <= lateAbsXZ) {
        console.log('[ивенты] отправляю sethome', {
          pos: { x: Number(pos.x.toFixed(3)), y: Number(pos.y.toFixed(3)), z: Number(pos.z.toFixed(3)) },
          entryY,
          absXZ: Number(absXZ.toFixed(3))
        })
        bot.chat('/sethome h')
        sethomeSent = true
      }

      console.log('[ивенты] precisionDive: слишком низко, аварийный /spawn', {
        step,
        pos: { x: Number(pos.x.toFixed(2)), y: Number(pos.y.toFixed(2)), z: Number(pos.z.toFixed(2)) },
        absXZ: Number(absXZ.toFixed(3)),
        sethomeSent
      })
      try {
        console.log('[ивенты] отправляю команду', { cmd: '/spawn' })
        bot.chat('/spawn')
      } catch {}
      return { ok: false, reason: 'too-low', step, distXZ, absXZ, sethomeSent, spawned: true }
    }

    bot.setControlState('forward', false)
    bot.setControlState('jump', false)
    bot.setControlState('sprint', false)


    if (distXZ > yawCorrectionTriggerDistXZ) {
      const desiredYaw = getYawToTarget(pos)
      const deltaYaw = wrapRadPi(desiredYaw - yawTarget)
      yawTarget = wrapRadPi(yawTarget + clamp(deltaYaw, -yawCorrectionMaxStepRad, yawCorrectionMaxStepRad))
    }

    try {
      await bot.look(yawTarget, divePitchRad, true)
    } catch {}


    const now = Date.now()
    const canFirework =
      distXZ > 2.5 &&
      now - lastFireworkAtLocal >= fireworkCooldownMs &&
      !ent.onGround &&
      hasElytraEquipped() &&
      findFireworkHotbarSlot() != null

    if (canFirework) {
      const slot = findFireworkHotbarSlot()
      if (slot != null) {
        const fired = await useFireworkAtSlot(slot)
        if (fired) lastFireworkAtLocal = Date.now()
      }
    }

    if (now - lastProgressAt >= 1000) {
      lastProgressAt = now
      console.log('[ивенты] precisionDive', {
        step,
        distXZ: Number(distXZ.toFixed(3)),
        absXZ: Number(absXZ.toFixed(3)),
        y: Number(curY.toFixed(2)),
        yawLockedDeg: Number(((yawTarget * 180) / Math.PI).toFixed(1)),
        sethomeSent
      })
    }

    prevY = curY
    step++
    await delay(tickMs)
  }

  return { ok: false, reason: 'no-entity', sethomeSent }
}

async function escapeAfterSethome ({ yawLock } = {}) {
  if (!bot?.entity) return { ok: false, reason: 'no-entity' }
  if (eventFlowPaused) return { ok: false, reason: 'paused' }

  const wrapRadPi = (rad) => {
    const twoPi = Math.PI * 2
    let r = (rad + Math.PI) % twoPi
    if (r < 0) r += twoPi
    return r - Math.PI
  }

  console.log('[ивенты] уход после sethome', {
    yawLockDeg: Number((((Number.isFinite(yawLock) ? yawLock : bot.entity.yaw ?? 0) * 180) / Math.PI).toFixed(1))
  })

  const ent = bot.entity
  const yaw0 = Number.isFinite(yawLock) ? yawLock : ent.yaw ?? 0
  const offsetDeg = randInt(60, 120)
  const yaw = wrapRadPi(yaw0 + (offsetDeg * Math.PI) / 180)


  const pitchDeg = 30
  const pitchRad = (pitchDeg * Math.PI) / 180

  try {
    bot.setControlState('forward', false)
    bot.setControlState('jump', false)
    bot.setControlState('sprint', false)
    bot.setControlState('sneak', false)
  } catch {}

  try {
    await bot.look(yaw, pitchRad, true)
  } catch {}

  try {
    const slot = findFireworkHotbarSlot()
    if (slot != null) {
      await useFireworkAtSlot(slot)
    } else {
      console.log('[ивенты] уход: нет фейерверков в хотбаре')
    }
  } catch {}

  try {
    bot.chat('/spawn')
    console.log('[ивенты] /spawn отправлен', { cmd: '/spawn' })
  } catch {}

  await delay(4000)

  eventFlowPaused = true
  eventFlowRunning = false
  stopEventPolling()

  if (eventCountdownTimer) {
    clearInterval(eventCountdownTimer)
    eventCountdownTimer = null
  }

  if (loadoutRetryTimer) {
    clearTimeout(loadoutRetryTimer)
    loadoutRetryTimer = null
  }

  if (reconnectTimer) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }

  currentEventTarget = null
  mimicDisabled = true
  stopVanillaMimicTimers()
  loadoutManager?.stop?.()

  try {
    bot.setControlState('forward', false)
    bot.setControlState('jump', false)
    bot.setControlState('sprint', false)
    bot.setControlState('sneak', false)
  } catch {}

  console.log('[ивенты] завершение')
  return { ok: true }
}

function announcePreferredEvent (parsed) {
  if (!bot || !parsed?.entries) return
  const bestEvent = pickPreferredEvent(parsed.entries, { minActivationSeconds: MIN_EVENT_ACTIVATION_SECONDS })
  if (!bestEvent) {
    console.log('[ивенты] нет подходящих ивентов на анархиях')
    return
  }
  const message = `[ивенты] Анархия ${bestEvent.server}: ${bestEvent.eventType} (${bestEvent.tier}), до активации ${bestEvent.activationSeconds}с`
  console.log('[ивенты] выбран ивент:', message)
}
