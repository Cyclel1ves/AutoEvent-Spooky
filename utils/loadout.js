'use strict'

const { Vec3 } = require('vec3')
const { EventEmitter } = require('events')
const { delay } = require('./delay')

const LOG_PREFIX = '[снаряжение]'
const log = (...args) => console.log(LOG_PREFIX, ...args)

const ARMOR_SLOT_INDEX = {
  head: 5,
  chest: 6,
  legs: 7,
  feet: 8
}

const EQUIP_DESTINATION = {
  head: 'head',
  chest: 'torso',
  legs: 'legs',
  feet: 'feet'
}

const DEFAULT_LOADOUT = {
  enabled: false,
  startDelayMs: 15000,
  checkIntervalMs: 60000,
  lookDelayMs: 350,
  clickDelayMs: 250,
  chestSlotDelayMs: 250,
  requirements: {
    armor: [],
    items: []
  }
}

function normalizeName (name) {
  if (!name) return ''
  return name.startsWith('minecraft:') ? name.slice('minecraft:'.length) : name
}

function normalizeEnchantMap (raw) {
  if (!raw) return null
  const normalized = {}
  for (const [key, value] of Object.entries(raw)) {
    const lvl = Number(value)
    if (Number.isNaN(lvl)) continue
    const enchantId = key.startsWith('minecraft:') ? key : `minecraft:${key}`
    normalized[enchantId] = lvl
  }
  return Object.keys(normalized).length > 0 ? normalized : null
}

function extractEnchantments (item) {
  const holder = item?.nbt?.value?.Enchantments?.value?.value
  if (!Array.isArray(holder)) return null
  const enchantments = {}
  for (const enchant of holder) {
    const id = enchant?.value?.id?.value
    const lvl = enchant?.value?.lvl?.value
    if (!id || lvl == null) continue
    enchantments[id] = lvl
  }
  return enchantments
}

function hasEnchantments (item, requirements) {
  if (!requirements) return true
  const enchantments = extractEnchantments(item)
  if (!enchantments) return false
  for (const [id, lvl] of Object.entries(requirements)) {
    const current = enchantments[id]
    if (!current || current < lvl) return false
  }
  return true
}

function getFireworkFlight (item) {
  return item?.nbt?.value?.Fireworks?.value?.Flight?.value ?? null
}

function degToRad (deg) {
  return (deg * Math.PI) / 180
}

function normalizeYaw (rad) {
  const twoPi = Math.PI * 2
  let result = rad % twoPi
  if (result <= -Math.PI) result += twoPi
  if (result > Math.PI) result -= twoPi
  return result
}

function resolveSlot (slot) {
  if (!slot) throw new Error('[снаряжение] слот брони не указан')
  const normalized = slot.toLowerCase()
  if (!ARMOR_SLOT_INDEX[normalized]) {
    throw new Error(`[снаряжение] неподдерживаемый слот брони "${slot}"`)
  }
  return normalized
}

class LoadoutManager extends EventEmitter {
  constructor (bot, options) {
    super()
    this.bot = bot
    this.config = Object.assign({}, DEFAULT_LOADOUT, options || {})
    this.config.requirements = this.config.requirements || {}
    this.config.requirements.armor = this.config.requirements.armor || []
    this.config.requirements.items = this.config.requirements.items || []
    this.startTimer = null
    this.interval = null
    this.running = false
    this.requirements = {
      armor: this.config.requirements.armor.map((raw, idx) => this.normalizeArmorRequirement(raw, idx)),
      items: this.config.requirements.items.map((raw, idx) => this.normalizeItemRequirement(raw, idx))
    }
    this.inventoryBaseSlot = bot.inventory?.inventoryStart ?? 9
    this.inventoryEndSlot = bot.inventory?.inventoryEnd ?? 45
    this.lastStatusOk = null
  }

  resolveItemChoices (raw, idx, section) {
    let list = []
    if (Array.isArray(raw?.items) && raw.items.length > 0) {
      list = raw.items
    } else if (raw?.item) {
      list = [raw.item]
    } else {
      throw new Error(`[снаряжение] требование ${section} с индексом ${idx} без имени предмета`)
    }
    return list.map((entryName) => {
      const normalized = normalizeName(entryName)
      const registryEntry = this.bot.registry.itemsByName[normalized]
      if (!registryEntry) {
        throw new Error(`[снаряжение] неизвестный предмет "${entryName}"`)
      }
      return { name: normalized, id: registryEntry.id }
    })
  }

  normalizeArmorRequirement (raw, idx) {
    const itemChoices = this.resolveItemChoices(raw, idx, 'armor')
    const slot = resolveSlot(raw.slot || raw.position || raw.slotName)
    const primary = itemChoices[0]
    return {
      key: raw.key || `${slot}_${primary.name}`,
      slot,
      equipDestination: EQUIP_DESTINATION[slot],
      acceptedItems: itemChoices,
      itemName: primary.name,
      itemId: primary.id,
      metadata: raw.metadata ?? null,
      enchantments: normalizeEnchantMap(raw.enchantments),
      description: raw.description || `${slot}:${itemChoices.map((c) => c.name).join('/')}`,
      count: raw.count ?? 1
    }
  }

  normalizeItemRequirement (raw, idx) {
    const itemChoices = this.resolveItemChoices(raw, idx, 'stack')
    const primary = itemChoices[0]
    if (!raw.count || raw.count <= 0) {
      throw new Error(`[снаряжение] некорректное количество для требования стека на индексе ${idx}`)
    }
    return {
      key: raw.key || `${primary.name}_${idx}`,
      acceptedItems: itemChoices,
      itemName: primary.name,
      itemId: primary.id,
      metadata: raw.metadata ?? null,
      enchantments: normalizeEnchantMap(raw.enchantments),
      flightDuration: raw.flightDuration ?? null,
      hotbar: raw.hotbar === true,
      description: raw.description || itemChoices.map((c) => c.name).join('/'),
      count: raw.count
    }
  }

  start () {
    if (this.config.enabled === false) return
    if (this.startTimer || this.interval) return
    if (this.config.startDelayMs <= 0) {
      this.runOnce('initial')
      this.scheduleRepeating()
    } else {
      log('initial check scheduled after', this.config.startDelayMs, 'ms')
      this.startTimer = setTimeout(() => {
        this.startTimer = null
        this.runOnce('initial')
        this.scheduleRepeating()
      }, this.config.startDelayMs)
      log('scheduled initial check')
    }
  }

  scheduleRepeating () {
    if (this.config.checkIntervalMs <= 0 || this.interval) return
    this.interval = setInterval(() => this.runOnce('tick'), this.config.checkIntervalMs)
  }

  stop () {
    if (this.startTimer) {
      clearTimeout(this.startTimer)
      this.startTimer = null
    }
    if (this.interval) {
      clearInterval(this.interval)
      this.interval = null
    }
  }

  async runOnce (tag) {
    if (this.running) return
    this.running = true
    try {
      log(`run (${tag}) starting`)
      await this.ensureLoadout()
      log(`run (${tag}) finished`)
    } catch (err) {
      console.log(`${LOG_PREFIX} ошибка ${tag}`, err)
    } finally {
      this.running = false
    }
  }

  async ensureLoadout () {
    if (!this.bot?.entity) return
    log('ensuring loadout...')
    await this.tryEquipFromInventory()
    let state = this.buildState()

    if (this.config.dumpChest) {
      const extrasBefore = this.findExtras(state)
      if (extrasBefore.length > 0) {
        log('dumping extras before restock, count:', extrasBefore.length)
        await this.dumpExtras(extrasBefore)
        await delay(this.config.clickDelayMs)
        state = this.buildState()
      } else {
        log('no extras to dump before restock')
      }
    }

    if (this.config.supplyChest) {
      const missing = this.findMissing(state)
      if (missing.length > 0) {
        log('restocking missing entries:', missing.map((m) => this.describeMissing(m)))
        await this.restockFromChest(missing)
        await delay(this.config.clickDelayMs)
        await this.tryEquipFromInventory()
        state = this.buildState()
      } else {
        log('nothing missing, skipping restock phase')
      }
    }

    if (this.config.dumpChest) {
      const extrasAfter = this.findExtras(state)
      if (extrasAfter.length > 0) {
        log('dumping extras after restock, count:', extrasAfter.length)
        await this.dumpExtras(extrasAfter)
      } else {
        log('no extras after restock')
      }
    }

    await this.ensureHotbarStacks()
    state = this.buildState()

    const finalMissing = this.findMissing(state)
    this.emitStatus(finalMissing, state)
  }

  buildState () {
    const equipment = {}
    for (const [slotName, index] of Object.entries(ARMOR_SLOT_INDEX)) {
      equipment[slotName] = this.bot.inventory?.slots?.[index] ?? null
    }
    const entries = []
    const inv = this.bot.inventory
    if (!inv?.slots) return { equipment, entries }
    const start = inv.inventoryStart ?? 9
    const end = inv.inventoryEnd ?? 45
    for (let slot = start; slot < end; slot++) {
      const item = inv.slots[slot]
      if (item) entries.push({ slot, item })
    }
    return { equipment, entries }
  }

  async tryEquipFromInventory () {
    for (const requirement of this.requirements.armor) {
      const equipped = this.getEquipped(requirement.slot)
      if (this.matchesRequirement(equipped, requirement)) continue
      const entries = this.getInventoryEntriesMatching(requirement)
      if (entries.length === 0) continue
      const item = entries[0].item
      log('equipping', requirement.description)
      try {
        await this.bot.equip(item, requirement.equipDestination)
        await delay(this.config.clickDelayMs)
      } catch (err) {
        console.log(LOG_PREFIX, 'не удалось экипировать', err)
      }
    }
  }

  getInventoryEntriesMatching (requirement) {
    const entries = []
    const inv = this.bot.inventory
    if (!inv?.slots) return entries
    for (let slot = inv.inventoryStart; slot < inv.inventoryEnd; slot++) {
      const item = inv.slots[slot]
      if (!item) continue
      if (this.matchesRequirement(item, requirement)) {
        entries.push({ slot, item })
      }
    }
    return entries
  }

  getEquipped (slot) {
    const index = ARMOR_SLOT_INDEX[slot]
    if (index == null) return null
    return this.bot.inventory?.slots?.[index] ?? null
  }

  matchesRequirement (item, requirement) {
    if (!item || !requirement) return false
    const accepted = requirement.acceptedItems || (requirement.itemName ? [{ name: requirement.itemName }] : null)
    if (accepted && !accepted.some(choice => choice.name === item.name)) return false
    if (requirement.metadata != null && item.metadata !== requirement.metadata) return false
    if (requirement.enchantments && !hasEnchantments(item, requirement.enchantments)) return false
    if (requirement.flightDuration != null && getFireworkFlight(item) !== requirement.flightDuration) return false
    return true
  }

  getCursorItem (window) {


    return (
      window?.cursorItem ??
      window?.selectedItem ??
      window?.window?.cursorItem ??
      window?.window?.selectedItem ??
      this.bot?.currentWindow?.cursorItem ??
      this.bot?.currentWindow?.selectedItem ??
      null
    )
  }

  describeCursorItem (item) {
    if (!item) return null
    return { name: item.name, count: item.count, type: item.type, metadata: item.metadata }
  }

  findEmptyPlayerWindowSlot (window) {
    const inv = this.bot.inventory
    const start = inv?.inventoryStart ?? 9
    const end = inv?.inventoryEnd ?? 45


    const winSlots = window?.slots || window?.window?.slots
    if (!winSlots) return null
    for (let playerSlot = start; playerSlot < end; playerSlot++) {
      const mapped = this.playerSlotToWindowSlot(window, playerSlot)
      if (mapped == null) continue
      if (winSlots[mapped]) continue
      return mapped
    }
    return null
  }

  findEmptyContainerSlot (window) {
    const chestEnd = window?.inventoryStart ?? 0
    const winSlots = window?.slots || window?.window?.slots
    if (!winSlots) return null
    for (let slot = 0; slot < chestEnd; slot++) {
      if (!winSlots[slot]) return slot
    }
    return null
  }









  async ensureCursorEmpty (window, label) {
    if (!window) return true




    for (let attempt = 1; attempt <= 3; attempt++) {
      let targetWindowSlot = this.findEmptyPlayerWindowSlot(window)
      let targetKind = 'player'
      if (targetWindowSlot == null) {
        targetWindowSlot = this.findEmptyContainerSlot(window)
        targetKind = 'container'
      }

      if (targetWindowSlot == null) {

        const cursor = this.getCursorItem(window)
        if (cursor) {
          log('cannot clear cursor item: no empty slot available, leaving window open to avoid drop', {
            label,
            attempt,
            cursor: this.describeCursorItem(cursor)
          })
          return false
        }
        return true
      }

      try {
        await this.bot.clickWindow(targetWindowSlot, 0, 0)
        await delay(this.config.clickDelayMs)
      } catch (err) {
        log('failed to click empty slot while clearing cursor, leaving window open to avoid drop', {
          label,
          attempt,
          targetWindowSlot,
          targetKind,
          error: err?.message || err
        })
        return false
      }

      const cursorAfter = this.getCursorItem(window)
      if (!cursorAfter) return true

      log('cursor item still present after park attempt', {
        label,
        attempt,
        cursor: this.describeCursorItem(cursorAfter)
      })
    }


    const cursorAfter = this.getCursorItem(window)
    if (cursorAfter) {
      log('cursor item still present after attempts, leaving window open to avoid drop', {
        label,
        cursor: this.describeCursorItem(cursorAfter)
      })
      return false
    }
    return true
  }

  async safeCloseWindow (window, label) {
    const cleared = await this.ensureCursorEmpty(window, label)
    if (!cleared) {
      log('safeCloseWindow: cursor not cleared, leaving window open', { label })
      return false
    }

    await delay(this.config.clickDelayMs)
    try {
      if (typeof this.bot.closeWindow === 'function') {
        await this.bot.closeWindow(window)
      } else if (typeof window?.close === 'function') {
        window.close()
      }
      return true
    } catch (err) {
      log('safeCloseWindow: close failed', { label, error: err?.message || err })
      return false
    }
  }

  isRequirementItem (item) {
    if (!item) return false
    for (const req of this.requirements.armor) {
      if (this.matchesRequirement(item, req)) return true
    }
    for (const req of this.requirements.items) {
      if (this.matchesRequirement(item, req)) return true
    }
    return false
  }

  getStackSizeForRequirement (requirement, sourceItem) {
    if (sourceItem?.stackSize) return sourceItem.stackSize
    const itemId = requirement.itemId ?? requirement.acceptedItems?.[0]?.id
    if (itemId != null) {
      const entry = this.bot.registry.items[itemId]
      if (entry?.stackSize) return entry.stackSize
    }
    const name = requirement.itemName ?? requirement.acceptedItems?.[0]?.name
    if (name && this.bot.registry.itemsByName?.[name]?.stackSize) {
      return this.bot.registry.itemsByName[name].stackSize
    }
    return 64
  }

  availableCapacityForRequirement (requirement) {
    const inv = this.bot.inventory
    if (!inv?.slots) return 0
    const start = inv.inventoryStart ?? 9
    const end = inv.inventoryEnd ?? 45
    const stackSize = this.getStackSizeForRequirement(requirement)
    let capacity = 0
    for (let slot = start; slot < end; slot++) {
      const item = inv.slots[slot]
      if (!item) {
        capacity += stackSize
        continue
      }
      if (!this.matchesRequirement(item, requirement)) continue
      capacity += Math.max(0, stackSize - item.count)
    }
    return capacity
  }

  findMissing (state) {
    const missing = []
    for (const requirement of this.requirements.armor) {
      if (!this.matchesRequirement(state.equipment[requirement.slot], requirement)) {
        missing.push({ type: 'armor', requirement })
      }
    }
    for (const requirement of this.requirements.items) {
      let count = 0
      for (const entry of state.entries) {
        if (this.matchesRequirement(entry.item, requirement)) {
          count += entry.item.count
        }
      }
      if (count < requirement.count) {
        missing.push({ type: 'item', requirement, missingCount: requirement.count - count })
        continue
      }
      if (requirement.hotbar && !this.hasHotbarStack(state, requirement)) {
        missing.push({ type: 'hotbar', requirement })
      }
    }
    return missing
  }

  hasHotbarStack (state, requirement) {
    const { hotbarStart, hotbarEnd } = this.getHotbarRange()
    for (const entry of state.entries) {
      if (entry.slot >= hotbarStart && entry.slot < hotbarEnd && this.matchesRequirement(entry.item, requirement)) {
        return true
      }
    }
    return false
  }

  getHotbarRange () {
    const inv = this.bot.inventory
    const end = inv?.inventoryEnd ?? 45
    const hotbarStart = inv?.hotbarStart ?? (end - 9)
    return { hotbarStart, hotbarEnd: hotbarStart + 9 }
  }

  findSlotMatchingRange (requirement, start, end) {
    const slots = this.bot.inventory?.slots
    if (!slots) return null
    for (let slot = start; slot < end; slot++) {
      if (this.matchesRequirement(slots[slot], requirement)) return slot
    }
    return null
  }

  findInventorySlotForRequirement (requirement, hotbarStart, hotbarEnd) {
    const inv = this.bot.inventory
    if (!inv?.slots) return null
    const start = inv.inventoryStart ?? 9
    const end = inv.inventoryEnd ?? 45
    let fallback = null
    for (let slot = start; slot < end; slot++) {
      const item = inv.slots[slot]
      if (!item) continue
      if (!this.matchesRequirement(item, requirement)) continue
      if (slot >= hotbarStart && slot < hotbarEnd) continue
      if (item.count >= requirement.count) return slot
      if (fallback == null) fallback = slot
    }
    return fallback
  }

  findFirstEmptyInventorySlot () {
    const inv = this.bot.inventory
    if (!inv?.slots) return null
    const start = inv.inventoryStart ?? 9
    const end = inv.inventoryEnd ?? 45
    const { hotbarStart, hotbarEnd } = this.getHotbarRange()
    for (let slot = start; slot < end; slot++) {
      if (slot >= hotbarStart && slot < hotbarEnd) continue
      if (!inv.slots[slot]) return slot
    }
    return null
  }

  isHotbarReservedItem (item) {
    if (!item) return false
    return this.requirements.items.some((req) => req.hotbar && this.matchesRequirement(item, req))
  }

  async ensureHotbarSpace (hotbarStart, hotbarEnd) {
    const inv = this.bot.inventory
    if (!inv?.slots) return null
    for (let slot = hotbarStart; slot < hotbarEnd; slot++) {
      if (!inv.slots[slot]) {
        return slot
      }
    }
    for (let slot = hotbarStart; slot < hotbarEnd; slot++) {
      const item = inv.slots[slot]
      if (!item || this.isHotbarReservedItem(item)) continue
      const target = this.findFirstEmptyInventorySlot()
      if (target == null) {
        return null
      }
      try {
        await this.bot.moveSlotItem(slot, target)
        await delay(this.config.clickDelayMs)
        return slot
      } catch (err) {
        console.log(LOG_PREFIX, 'не удалось освободить слот хотбара', err)
        return null
      }
    }
    return null
  }

  async ensureHotbarStacks () {
    const targets = this.requirements.items.filter((req) => req.hotbar)
    if (targets.length === 0) return
    const { hotbarStart, hotbarEnd } = this.getHotbarRange()
    for (const requirement of targets) {
      const existing = this.findSlotMatchingRange(requirement, hotbarStart, hotbarEnd)
      if (existing != null) continue
      const source = this.findInventorySlotForRequirement(requirement, hotbarStart, hotbarEnd)
      if (source == null) {
        log('no inventory stack available for hotbar requirement', requirement.description)
        continue
      }
      const destination = await this.ensureHotbarSpace(hotbarStart, hotbarEnd)
      if (destination == null) {
        log('unable to free hotbar slot for', requirement.description)
        break
      }
      log('moving', requirement.description, 'to hotbar slot', destination)
      try {
        await this.bot.moveSlotItem(source, destination)
        await delay(this.config.clickDelayMs)
      } catch (err) {
        console.log(LOG_PREFIX, 'не удалось переместить стак в хотбар', err)
      }
    }
  }

  findExtras (state) {
    const extras = []
    if (!state.entries.length) return extras
    const trackers = []
    for (const requirement of this.requirements.armor) {
      let remaining = requirement.count || 1
      if (this.matchesRequirement(state.equipment[requirement.slot], requirement)) {
        remaining -= 1
      }
      trackers.push({ requirement, remaining: Math.max(remaining, 0) })
    }
    for (const requirement of this.requirements.items) {
      trackers.push({ requirement, remaining: requirement.count })
    }


    const { hotbarStart, hotbarEnd } = this.getHotbarRange()
    const hotbarEntries = []
    const otherEntries = []
    for (const entry of state.entries) {
      if (entry.slot >= hotbarStart && entry.slot < hotbarEnd) hotbarEntries.push(entry)
      else otherEntries.push(entry)
    }
    for (const entry of hotbarEntries.concat(otherEntries)) {
      let kept = 0
      for (const tracker of trackers) {
        if (tracker.remaining <= 0) continue
        if (!this.matchesRequirement(entry.item, tracker.requirement)) continue
        const free = entry.item.count - kept
        if (free <= 0) break
        const used = Math.min(free, tracker.remaining)
        tracker.remaining -= used
        kept += used
      }
      const leftover = entry.item.count - kept
      if (leftover > 0) {
        extras.push({ slot: entry.slot, count: leftover, item: entry.item })
      }
    }
    return extras
  }

  describeMissing (entry) {
    const label = entry.requirement?.description || entry.requirement?.itemName || entry.type
    if (entry.type === 'item') {
      return `${label} x${entry.missingCount}`
    } else if (entry.type === 'hotbar') {
      return `${label} (hotbar)`
    }
    return label
  }

  async restockFromChest (missingList) {
    if (!missingList.length) return
    const chest = await this.openChest(this.config.supplyChest, 'supply')
    if (!chest) return
    try {
      log('supply chest inventoryStart:', chest.inventoryStart, 'slots:', chest.slots.length)
      for (const missing of missingList) {
        log('processing missing requirement:', this.describeMissing(missing))
        if (missing.type === 'armor') {
          await this.pullArmorFromChest(chest, missing.requirement)
        } else if (missing.type === 'item') {
          await this.pullStackItemFromChest(chest, missing.requirement, missing.missingCount)
        }
      }
    } finally {
      await this.safeCloseWindow(chest, 'supply')
    }
  }

  async dumpExtras (extras) {
    if (!extras.length) return

    const countForRequirement = (state, requirement) => {
      let count = 0
      for (const entry of state.entries) {
        if (this.matchesRequirement(entry.item, requirement)) count += entry.item.count
      }
      return count
    }

    const summarizeCounts = (state) => {
      const result = {}
      for (const requirement of this.requirements.items) {
        result[requirement.description] = countForRequirement(state, requirement)
      }
      return result
    }

    const baselineState = this.buildState()
    const baselineCounts = this.requirements.items.map((requirement) => ({
      requirement,
      before: countForRequirement(baselineState, requirement)
    }))

    const shouldProtect = (entry) => entry.before >= entry.requirement.count

    const checkProtectedCounts = (context) => {
      const state = this.buildState()
      for (const entry of baselineCounts) {
        if (!shouldProtect(entry)) continue
        const after = countForRequirement(state, entry.requirement)
        if (after < entry.requirement.count) {
          log('ERROR: dumpExtras reduced required item count, aborting dump', {
            context,
            requirement: entry.requirement.description,
            required: entry.requirement.count,
            before: entry.before,
            after
          })
          return { ok: false, state }
        }
      }
      return { ok: true, state }
    }

    const fullStackExtras = extras.filter((e) => e?.item && e.count === e.item.count)
    const partialExtras = extras.filter((e) => e?.item && e.count < e.item.count)

    if (partialExtras.length) {
      log('dumpExtras: skipping partial extras (safety rule)', partialExtras.map((e) => ({
        name: e.item?.name,
        slot: e.slot,
        extraCount: e.count,
        stackCount: e.item?.count
      })))
    }

    log('dumpExtras: starting', {
      total: extras.length,
      fullStacks: fullStackExtras.length,
      partialSkipped: partialExtras.length,
      countsBefore: summarizeCounts(baselineState)
    })

    const requirementExtras = fullStackExtras.filter((e) => this.isRequirementItem(e.item))
    const junkExtras = fullStackExtras.filter((e) => !this.isRequirementItem(e.item))

    let aborted = false

    if (requirementExtras.length) {
      if (this.config.supplyChest) {
        const supplyChest = await this.openChest(this.config.supplyChest, 'supply-return')
        if (supplyChest) {
          try {
            for (const entry of requirementExtras) {
              if (aborted) break
              const slotItem = this.bot.inventory?.slots?.[entry.slot]
              if (!slotItem) continue
              if (slotItem.count !== entry.count) {
                log('dumpExtras: inventory changed, skipping stack to avoid moving wrong items', {
                  name: entry.item?.name,
                  slot: entry.slot,
                  expectedCount: entry.count,
                  currentCount: slotItem.count
                })
                continue
              }

              const moved = await this.moveFromPlayerSlot(supplyChest, entry.slot, entry.count)
              if (moved > 0) await delay(this.config.chestSlotDelayMs)
              if (moved !== entry.count) {
                log('dumpExtras: could not move full stack to supply chest, leaving remainder in inventory', {
                  name: entry.item?.name,
                  slot: entry.slot,
                  requested: entry.count,
                  moved
                })
              }

              const protectionCheck = checkProtectedCounts('after-supply-return')
              if (!protectionCheck.ok) {
                aborted = true
                break
              }
            }
          } finally {
            await this.safeCloseWindow(supplyChest, 'supply-return')
          }
        } else {
          log('failed to open supply chest to return requirement extras, keeping them in inventory')
        }
      } else {
        log('supplyChest not configured, skipping return of requirement extras')
      }
    }

    if (aborted) {
      const after = this.buildState()
      log('dumpExtras: aborted, countsAfter', summarizeCounts(after))
      return
    }

    if (!junkExtras.length) {
      const after = this.buildState()
      log('dumpExtras: finished (no junk extras), countsAfter', summarizeCounts(after))
      return
    }

    const chest = await this.openChest(this.config.dumpChest, 'dump')
    if (!chest) return
    try {
      for (const entry of junkExtras) {
        if (aborted) break
        const slotItem = this.bot.inventory?.slots?.[entry.slot]
        if (!slotItem) continue
        if (slotItem.count !== entry.count) {
          log('dumpExtras: inventory changed, skipping stack to avoid moving wrong items', {
            name: entry.item?.name,
            slot: entry.slot,
            expectedCount: entry.count,
            currentCount: slotItem.count
          })
          continue
        }

        const moved = await this.moveFromPlayerSlot(chest, entry.slot, entry.count)
        if (moved > 0) await delay(this.config.chestSlotDelayMs)
        if (moved !== entry.count) {
          log('dumpExtras: could not move full stack to dump chest, leaving remainder in inventory', {
            name: entry.item?.name,
            slot: entry.slot,
            requested: entry.count,
            moved
          })
        }

        const protectionCheck = checkProtectedCounts('after-dump-chest')
        if (!protectionCheck.ok) {
          aborted = true
          break
        }
      }
    } finally {
      await this.safeCloseWindow(chest, 'dump')
    }

    const after = this.buildState()
    log('dumpExtras: finished, countsAfter', summarizeCounts(after))
  }

  async pullArmorFromChest (chest, requirement) {
    const slot = this.findChestSlot(chest, requirement)
    if (slot == null) {
      log('supply chest missing', requirement.description)
      return
    }
    log('withdrawing', requirement.description, 'from slot', slot)
    const moved = await this.transferFromChestSlot(chest, slot, 1)
    log('took', requirement.description, 'count moved:', moved)
    if (moved > 0) await delay(this.config.chestSlotDelayMs)
  }

  async pullStackItemFromChest (chest, requirement, needed) {
    let remaining = needed
    while (remaining > 0) {
      const slot = this.findChestSlot(chest, requirement)
      if (slot == null) {
        log(`not enough ${requirement.description} in supply chest (need ${remaining} more)`)
        return
      }
      const item = chest.slots[slot]
      const stackSize = this.getStackSizeForRequirement(requirement, item)
      const capacity = this.availableCapacityForRequirement(requirement)
      if (capacity <= 0) {
        log('no capacity to withdraw', requirement.description, 'skipping withdraw')
        return
      }
      let request = Math.min(item.count, remaining, capacity)


      if (request <= 0) {
        log('calculated non-positive request, skipping withdraw for', requirement.description)
        return
      }
      log('withdrawing stack item', requirement.description, 'slot', slot, 'requested', request, 'need', remaining, 'capacity', capacity)
      const moved = await this.transferFromChestSlot(chest, slot, request)
      if (moved === 0) break
      remaining -= moved
      if (moved > 0) await delay(this.config.chestSlotDelayMs)
    }
    if (remaining > 0) {
      log(`still missing ${requirement.description}: ${remaining}`)
    } else {
      log(`finished withdrawing ${requirement.description}`)
    }
  }

  findChestSlot (window, requirement) {
    const start = 0
    const end = window.inventoryStart ?? 0
    for (let slot = start; slot < end; slot++) {
      const item = window.slots[slot]
      if (this.matchesRequirement(item, requirement)) {
        log('matched requirement', requirement.description, 'at slot', slot)
        return slot
      }
    }
    log('no slot matches requirement', requirement.description)
    return null
  }

  async transferFromChestSlot (window, slot, amount) {
    const item = window.slots[slot]
    if (!item) return 0
    const moveCount = Math.min(amount, item.count)
    if (moveCount <= 0) return 0
    const beforeCount = item.count
    try {
      await window.withdraw(item.type, item.metadata, moveCount, item.nbt)
    } catch (err) {
      console.log(LOG_PREFIX, 'не удалось забрать', err)
      return 0
    }
    await delay(this.config.clickDelayMs)



    await this.ensureCursorEmpty(window, 'after-withdraw')

    const afterCount = window.slots[slot]?.count ?? 0
    const moved = Math.max(0, beforeCount - afterCount)
    if (moved === 0) log('withdraw moved 0 items for', item.name, 'requested', moveCount)
    return moved
  }

  async moveFromPlayerSlot (window, playerSlot, amount) {
    const windowSlot = this.playerSlotToWindowSlot(window, playerSlot)
    if (windowSlot == null) return 0
    const item = window.slots[windowSlot] || this.bot.inventory?.slots?.[playerSlot]
    if (!item) return 0
    const stackCount = item.count


    if (amount != null && amount < stackCount) {
      log('moveFromPlayerSlot: requested partial move, skipping (safety rule)', {
        item: item.name,
        playerSlot,
        windowSlot,
        requested: amount,
        stackCount
      })
      return 0
    }


    const chestEnd = window.inventoryStart ?? 0
    const stackSize = item.stackSize ?? this.bot.registry?.items?.[item.type]?.stackSize ?? 64
    let nbtKey = null
    try {
      nbtKey = item.nbt ? JSON.stringify(item.nbt) : null
    } catch {
      nbtKey = null
    }
    let capacity = 0
    for (let slot = 0; slot < chestEnd; slot++) {
      const target = window.slots[slot]
      if (!target) {
        capacity += stackSize
      } else if (target.type === item.type && target.metadata === item.metadata) {
        let sameNbt = nbtKey == null && !target.nbt
        if (!sameNbt && nbtKey != null) {
          try {
            sameNbt = JSON.stringify(target.nbt) === nbtKey
          } catch {
            sameNbt = false
          }
        }
        if (sameNbt) capacity += Math.max(0, stackSize - target.count)
      }
      if (capacity >= stackCount) break
    }
    if (capacity < stackCount) {
      log('moveFromPlayerSlot: not enough space in chest for full stack, leaving in inventory', {
        item: item.name,
        playerSlot,
        windowSlot,
        stackCount,
        capacity
      })
      return 0
    }

    const beforeCount = window.slots[windowSlot]?.count ?? 0
    log('moving stack via shift-click', {
      item: item.name,
      playerSlot,
      windowSlot,
      count: beforeCount
    })

    try {

      await this.bot.clickWindow(windowSlot, 0, 1)
    } catch (err) {
      console.log(LOG_PREFIX, 'не удалось переместить через shift-клик', err)
      return 0
    }

    await delay(this.config.clickDelayMs)


    await this.ensureCursorEmpty(window, 'after-shift-click')

    const afterItem = window.slots[windowSlot]
    const afterCount = afterItem?.count ?? 0
    const moved = Math.max(0, beforeCount - afterCount)
    if (moved === 0) {
      log('shift-click moved 0 items (chest full or server rejected)', { item: item.name, playerSlot, windowSlot, requested: beforeCount })
    } else {
      log('shift-click moved items', { item: item.name, playerSlot, windowSlot, moved, remainingInSlot: afterCount })
    }
    return moved
  }

  playerSlotToWindowSlot (window, playerSlot) {
    if (playerSlot < this.inventoryBaseSlot || playerSlot >= this.inventoryEndSlot) return null
    const offset = playerSlot - this.inventoryBaseSlot
    return (window.inventoryStart ?? 0) + offset
  }

  isContainerWindow (window) {
    if (!window?.type) return false
    const type = window.type.toString()
    const allowedTokens = ['chest', 'generic', 'container', 'shulker', 'barrel', 'hopper']
    return allowedTokens.some(token => type.includes(token))
  }

  isChestBlock (block) {
    if (!block?.name) return false
    const name = block.name.toLowerCase()
    return ['chest', 'trapped_chest', 'barrel', 'shulker_box'].some(token => name.includes(token))
  }

  async openChest (chestConfig, label) {
    if (!chestConfig) return null
    const yawDeg = chestConfig.yaw ?? 0
    const yawRad = degToRad(yawDeg)
    const pitch = degToRad(-(chestConfig.pitch ?? 0))
    const maxDistance = chestConfig.maxDistance ?? 5
    const yawAttempts = [yawRad]
    if (chestConfig.allowOppositeYaw !== false) {
      yawAttempts.push(normalizeYaw(yawRad + Math.PI))
    }
    try {
      for (let attempt = 0; attempt < yawAttempts.length; attempt++) {
        const attemptYaw = yawAttempts[attempt]
        log(`looking at ${label} chest`, { yaw: attemptYaw, pitch, maxDistance, attempt: attempt + 1 })
        await this.bot.look(attemptYaw, pitch, true)
        await delay(this.config.lookDelayMs)
        const block = this.pickChestBlock(maxDistance, attemptYaw, pitch)
        if (!block) {
          log(`attempt ${attempt + 1} cannot see ${label} chest`)
          continue
        }
        log(`${label} chest target: ${block.name} @ ${block.position}`)
        await this.leftClickBlock(block, label)
        try {
          const chest = await this.bot.openChest(block)
          log(`${label} chest opened (type: ${chest.type || 'unknown'})`)
          return chest
        } catch (err) {
          log(`${label} chest open failed`, err.message || err)

        }
      }
      log(`all yaw attempts failed to open ${label} chest`)
      return null
    } catch (err) {
      console.log(`${LOG_PREFIX} не удалось открыть сундук ${label}`, err)
      return null
    }
  }

  pickChestBlock (maxDistance, yaw, pitch) {
    let block = this.bot.blockAtCursor(maxDistance)
    if (block && this.isChestBlock(block)) return block
    if (block) {
      log('blockAtCursor hit non-chest block:', block.name)
      block = null
    }
    if (!block) {
      log('blockAtCursor returned null, raycasting for chest...')
    }
    block = this.raycastForChest(yaw, pitch, maxDistance)
    if (block) {
      log('raycast fallback found chest:', block.name, '@', block.position)
    }
    return block
  }

  raycastForChest (yaw, pitch, maxDistance) {
    const dir = new Vec3(
      -Math.sin(yaw) * Math.cos(pitch),
      Math.sin(pitch),
      -Math.cos(yaw) * Math.cos(pitch)
    )
    const dirLengthSq = dir.x * dir.x + dir.y * dir.y + dir.z * dir.z
    if (dirLengthSq === 0) return null
    const eye = this.bot.entity.eyeHeight ?? this.bot.entity.height ?? 1.62
    const origin = this.bot.entity.position.offset(0, eye, 0)
    const step = 0.3
    const steps = Math.ceil(maxDistance / step)
    let lastBlockPos = null
    for (let i = 1; i <= steps; i++) {
      const sample = origin.plus(dir.scaled(step * i))
      const blockPos = sample.floored()
      if (lastBlockPos && blockPos.equals(lastBlockPos)) continue
      lastBlockPos = blockPos
      const block = this.bot.blockAt(blockPos)
      if (!block || block.name === 'air') continue
      if (this.isChestBlock(block)) return block
    }
    return null
  }

  async leftClickBlock (block, label) {
    log(`left-clicking ${label} block`, block.name, '@', block.position)
    try {
      this.bot.swingArm('left')
      await delay(75)
    } catch (err) {
      log('left click failed', err.message || err)
    }
  }

  emitStatus (missing, state) {
    const ok = missing.length === 0
    if (this.lastStatusOk === ok) return
    this.lastStatusOk = ok
    const payload = {
      missing,
      state,
      timestamp: Date.now()
    }
    const eventName = ok ? 'loadout:ready' : 'loadout:needsItems'
    this.emit(eventName, payload)
  }

  getInventoryEntries () {
    const entries = []
    const inv = this.bot.inventory
    if (!inv?.slots) return entries
    for (let slot = inv.inventoryStart; slot < inv.inventoryEnd; slot++) {
      const item = inv.slots[slot]
      if (item) entries.push({ slot, item })
    }
    return entries
  }
}

function createLoadoutManager (bot, options) {
  if (!options || options.enabled === false) return null
  return new LoadoutManager(bot, options)
}

module.exports = { createLoadoutManager }
