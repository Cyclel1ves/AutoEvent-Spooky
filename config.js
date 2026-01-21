'use strict'

module.exports = {
  host: 'SpookyTime.net',
  port: 25565,

  username: 'wtf',
  password: process.env.MC_PASSWORD || '',

  afterAuthCommand: '/an501',
  tpaTarget: '123123',

  telegram: {
    enabled: true,
    apiId: Number(process.env.TELEGRAM_API_ID) || 0,
    apiHash: process.env.TELEGRAM_API_HASH || '',
    session: process.env.TELEGRAM_SESSION || '',
    botUsername: 'SpookyTimeBot',
    outputDir: 'events',
    outputFile: 'latest-events.json'
  },

  messages: {
    captchaPassed: [
      'Вы успешно прошли капчу! :)'
    ],
    afterAuth: [
      '[✾] Успешная авторизация! Приятной игры!',
      '[✾] Успешная регистрация! Приятной игры!'
    ]
  },

  loadout: {
    enabled: true,
    startDelayMs: 20000,
    checkIntervalMs: 60000,
    supplyChest: { yaw: 0, pitch: 25, maxDistance: 5 },
    dumpChest: { yaw: 90, pitch: 25, maxDistance: 5 },
    clickDelayMs: 250,
    requirements: {
      armor: [
        {
          slot: 'head',
          items: ['netherite_helmet', 'diamond_helmet'],
          description: 'Любой шлем'
        },
        {
          slot: 'chest',
          items: ['elytra'],
          description: 'Элитра (надеть)'
        },
        {
          slot: 'legs',
          items: ['netherite_leggings', 'diamond_leggings'],
          description: 'Любые поножи'
        },
        {
          slot: 'feet',
          items: ['netherite_boots', 'diamond_boots'],
          description: 'Любые ботинки'
        }
      ],
      items: [
        { item: 'ender_pearl', description: '16 жемчужин', count: 16, hotbar: true },
        { item: 'firework_rocket', description: '64 ракеты, уровень 1', count: 64, flightDuration: 1, hotbar: true },
        { item: 'golden_carrot', description: '32 золотых морковки', count: 64, hotbar: true },
        {
          items: ['netherite_chestplate', 'diamond_chestplate'],
          description: 'Запасной нагрудник',
          count: 1
        }
      ]
    }
  }
}
