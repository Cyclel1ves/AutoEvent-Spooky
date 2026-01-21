'use strict'

const fs = require('fs')
const path = require('path')
const { delay } = require('../utils/delay')

const TRACKED_EVENT_TYPES = ['Маяк убийца', 'Мистический сундук', 'Метеоритный дождь']
const TRACKED_EVENT_SET = new Set(TRACKED_EVENT_TYPES)
const EVENT_TIER_ORDER = ['Обычный', 'Солидный', 'Богатый', 'Элитный', 'Легендарный']
const EVENT_TIER_PRIORITY = EVENT_TIER_ORDER.reduce((acc, tier, idx) => {
  acc[tier] = idx
  return acc
}, {})

async function fetchEventsAndStore (config) {
  if (!config || config.enabled === false) {
    console.log('[телеграм] конфиг отключен, пропускаю получение ивентов')
    return null
  }
  const { TelegramClient, StringSession } = loadTelegramDeps()
  const {
    apiId,
    apiHash,
    session,
    botUsername = 'SpookyTimeBot',
    outputDir = 'events',
    outputFile = 'latest-events.json',
    responseDelayMs = 1500,
    responseHistoryLimit = 5
  } = config
  if (!apiId || !apiHash || !session) {
    throw new Error('[телеграм] для получения ивентов нужны apiId/apiHash/session')
  }
  const client = new TelegramClient(new StringSession(session), apiId, apiHash, { connectionRetries: 5 })
  try {
    await client.connect()
    attachUpdateLoopGuard(client)
    if (!(await client.checkAuthorization())) {
      throw new Error('[телеграм] сессия не авторизована. Обновите config.telegram.session')
    }
    const entity = await client.getEntity(botUsername)
    await client.sendMessage(entity, { message: '/events' })
    await delay(responseDelayMs)
    const history = await client.getMessages(entity, { limit: responseHistoryLimit })
    const latest = history.find((message) => {
      if (!message || message.out) return false
      const text = message.message?.trim()
      if (!text || text.startsWith('/')) return false
      return true
    })
    const text = latest?.message || ''
    if (!text) {
      throw new Error('[телеграм] получен пустой ответ с ивентами')
    }
    const parsed = parseEventsText(text)
    await persistEvents(parsed, text, outputDir, outputFile)
    console.log(`[телеграм] ивенты сохранены в ${path.join(outputDir, outputFile)}`)
    return parsed
  } finally {
    try {
      await client.destroy()
    } catch (err) {}
  }
}

function parseEventsText (rawText) {
  const text = rawText.replace(/\r/g, '').trim()
  const results = []
  const regex = /Анархия\s+(\d+):([\s\S]*?)(?=(?:\nАнархия\s+\d+:)|$)/g
  let match
  while ((match = regex.exec(text)) !== null) {
    const id = Number(match[1])
    const body = match[2].trim()
    const lines = body.split('\n').map((line) => line.trim()).filter(Boolean)
    const entry = { server: id }
    if (lines.length > 0) {
      entry.title = lines[0]
    }
    enrichEventEntry(entry, lines)
    for (const line of lines.slice(1)) {
      if (line.startsWith('Уровень лута:')) {
        entry.lootLevel = line.replace('Уровень лута:', '').trim()
      } else if (line.startsWith('Статус:')) {
        entry.status = line.replace('Статус:', '').trim()
      } else if (line.startsWith('Координаты:')) {
        entry.coordinates = line.replace('Координаты:', '').trim()
      } else if (line.startsWith('Локация:')) {
        entry.location = line.replace('Локация:', '').trim()
      } else if (line.includes('Следующий ивент')) {
        entry.nextEvent = line.trim()
      } else if (!entry.details) {
        entry.details = line
      }
    }
    results.push(entry)
  }
  return {
    generatedAt: new Date().toISOString(),
    entries: results
  }
}

async function persistEvents (parsed, text, dir, file) {
  const baseDir = path.resolve(dir)
  await fs.promises.mkdir(baseDir, { recursive: true })
  const payload = {
    ...parsed,
    raw: text
  }
  await fs.promises.writeFile(path.join(baseDir, file), JSON.stringify(payload, null, 2), 'utf8')
}

function loadTelegramDeps () {
  try {
    const telegram = require('telegram')
    const sessions = require('telegram/sessions')
    return { TelegramClient: telegram.TelegramClient, StringSession: sessions.StringSession }
  } catch (err) {
    throw new Error(`[телеграм] не удалось загрузить зависимость "telegram": ${err.message}`)
  }
}

function enrichEventEntry (entry, lines) {
  if (!Array.isArray(lines)) return
  for (const line of lines) {
    if (!entry.eventType) {
      const typeMatch = extractEventType(line)
      if (typeMatch) {
        entry.eventType = typeMatch.name
        if (typeMatch.tier && !entry.tier) entry.tier = typeMatch.tier
      }
    }
    if (!entry.tier) {
      const tier = extractTier(line)
      if (tier) entry.tier = tier
    }
    if (entry.activationSeconds == null) {
      const seconds = extractActivationSeconds(line)
      if (seconds != null) {
        entry.activationSeconds = seconds
      }
    }
  }
}

function extractEventType (line) {
  if (!line) return null
  for (const name of TRACKED_EVENT_TYPES) {
    if (line.includes(name)) {
      return {
        name,
        tier: extractTier(line)
      }
    }
  }
  return null
}

function extractTier (line) {
  if (!line) return null
  const lower = line.toLowerCase()
  for (const tier of EVENT_TIER_ORDER) {
    if (lower.includes(tier.toLowerCase())) {
      return tier
    }
  }
  return null
}

function extractActivationSeconds (line) {
  if (!line) return null
  const lower = line.toLowerCase()
  if (!lower.includes('активац')) return null
  const info = line.slice(lower.indexOf('активац'))
  const colonMatch = info.match(/(\d+)\s*:\s*(\d+)/)
  if (colonMatch) {
    const minutes = Number(colonMatch[1]) || 0
    const seconds = Number(colonMatch[2]) || 0
    return (minutes * 60) + seconds
  }
  let minutes = 0
  let seconds = 0
  let matched = false
  const minuteMatch = info.match(/(\d+)\s*(?:м|мин)/i)
  if (minuteMatch) {
    minutes = Number(minuteMatch[1]) || 0
    matched = true
  }
  const secondMatch = info.match(/(\d+)\s*(?:с|сек)/i)
  if (secondMatch) {
    seconds = Number(secondMatch[1]) || 0
    matched = true
  }
  if (!matched) {
    const numbers = info.match(/\d+/g)
    if (numbers && numbers.length > 0) {
      if (numbers.length >= 2) {
        minutes = Number(numbers[0]) || 0
        seconds = Number(numbers[1]) || 0
      } else {
        seconds = Number(numbers[0]) || 0
      }
      matched = true
    }
  }
  return matched ? (minutes * 60) + seconds : null
}

function pickPreferredEvent (entries, options = {}) {
  if (!Array.isArray(entries)) return null
  const minActivationSeconds = options.minActivationSeconds ?? 120
  let bestEntry = null
  let bestTierScore = -1
  let bestActivation = -1
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    if (!entry.eventType || !TRACKED_EVENT_SET.has(entry.eventType)) continue
    if (!entry.tier || EVENT_TIER_PRIORITY[entry.tier] == null) continue
    if (typeof entry.activationSeconds !== 'number') continue
    if (entry.activationSeconds < minActivationSeconds) continue
    const tierScore = EVENT_TIER_PRIORITY[entry.tier]
    const activation = entry.activationSeconds
    const shouldReplace =
      tierScore > bestTierScore ||
      (tierScore === bestTierScore && activation > bestActivation) ||
      (tierScore === bestTierScore && activation === bestActivation && compareServer(entry.server, bestEntry?.server) < 0)
    if (shouldReplace) {
      bestEntry = entry
      bestTierScore = tierScore
      bestActivation = activation
    }
  }
  return bestEntry || null
}

function compareServer (a, b) {
  if (typeof a !== 'number' || typeof b !== 'number') return 0
  return a - b
}

function attachUpdateLoopGuard (client) {
  const handle = client?._updatesHandle
  if (!handle?.catch || handle.__guarded) return
  handle.__guarded = true
  handle.catch((err) => {
    if (!err || err.message === 'TIMEOUT') {
      return null
    }
    console.log('[телеграм] ошибка цикла обновлений', err)
    return null
  })
}

module.exports = {
  fetchEventsAndStore,
  parseEventsText,
  pickPreferredEvent
}
