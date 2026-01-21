const { TelegramClient } = require("telegram");
const { StringSession } = require("telegram/sessions");
const input = require("input");

const apiId = Number(process.env.TELEGRAM_API_ID) || 0;
const apiHash = process.env.TELEGRAM_API_HASH || '';

const stringSession = new StringSession("");

(async () => {
  console.log("Запуск авторизации Telegram...");

  const client = new TelegramClient(stringSession, apiId, apiHash, {
    connectionRetries: 5,
  });

  await client.start({
    phoneNumber: async () =>
      await input.text("Введи номер телефона (с +7 / +380 / ...): "),
    password: async () =>
      await input.text("Пароль 2FA (если включён, иначе просто Enter): "),
    phoneCode: async () =>
      await input.text("Код из Telegram (СМС / в приложении): "),
    onError: (err) => console.error("Ошибка авторизации:", err),
  });

  console.log("Успешно авторизовано.");
  const sessionString = client.session.save();
  console.log("\n=== ВАША СТРОКА СЕССИИ ===\n");
  console.log(sessionString);
  console.log("\n=== Сохраните ЭТУ СТРОКУ в надёжном месте! ===\n");

  process.exit(0);
})();
