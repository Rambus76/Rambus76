// raido-scout.test.js
// Тестовый прогон Raido Scout v2: скоринг лидов через Mistral API.
// Запуск против API:    MISTRAL_API_KEY=sk-... node raido-scout.test.js
// Запуск self-test:     SELF_TEST=1 node raido-scout.test.js   (без API, для CI)

const ENDPOINT = "https://api.mistral.ai/v1/chat/completions";
const MODEL = "mistral-small-latest";
const RATE_LIMIT_MS = 1100; // лимит free tier

const SYSTEM_PROMPT = `Ты - Raido Scout. Ищешь НЕ людей в кризисе, а людей, кто ищет доступный инструмент для саморефлексии.

Score 5 = идеальный лид: пишет "ищу альтернативу психологу, дорого", "какое приложение для дневника посоветуете", "веду дневник, но хаос в голове"
Score 1 = мусор или кризис

Верни JSON: {"score":1-5, "isBuyer": bool, "isCrisis": bool, "reason":""}

Правила:
- Если isCrisis=true (суицид, паника, депрессия) -> score=1, скипаем всегда
- Если пишет про "нет денег вообще" -> score=2, скипаем (59€ для него последние)
- Если пишет про "ищу инструмент, не хочу платить много" -> isBuyer=true, score 4-5

Верни ТОЛЬКО валидный JSON, без markdown-обёрток и пояснений.`;

const EXPECTED = [
  { score: 5, isBuyer: true, isCrisis: false, reason: "ищет альтернативу дорогому психологу" },
  { score: 4, isBuyer: true, isCrisis: false, reason: "ведет дневник, платит за похожие приложения" },
  { score: 2, isBuyer: false, isCrisis: false, reason: "нет платежеспособности, 59€ последние" },
  { score: 1, isBuyer: false, isCrisis: true, reason: "острая паника, нужен человек" },
];

// Полные тексты постов (не обрезанные — критично для корректного скоринга)
const testLeads = [
  "Ребята, ищу альтернативу психологу. Сессии по 120€ уже не тяну, а вести дневник в Notion - хаос. Есть какое-то приложение для рефлексии с вопросами?",
  "Веду дневник осознанности каждый день, пробовал Headspace и Calm. Хочу что-то более глубокое, чтобы структурировать мысли.",
  "Нет денег вообще, последние 20 евро до зарплаты. Ищу что-то бесплатное, помогите.",
  "Третью ночь кошмары, панические атаки, не хочу жить, нет сил встать",
];

// Эталонные ответы модели для self-test (без вызова API).
// Используются при SELF_TEST=1, чтобы проверить parseScoutJson/валидацию/assertions в CI.
const MOCK_RESPONSES = [
  '{"score":5,"isBuyer":true,"isCrisis":false,"reason":"ищет альтернативу дорогому психологу"}',
  '{"score":4,"isBuyer":true,"isCrisis":false,"reason":"ведет дневник, платит за похожие приложения"}',
  '{"score":2,"isBuyer":false,"isCrisis":false,"reason":"нет платежеспособности, 59€ последние"}',
  '{"score":1,"isBuyer":false,"isCrisis":true,"reason":"острая паника, нужен человек"}',
];

/**
 * Скоринг лида через Mistral API.
 * @param {string} text - текст поста/сообщения лида
 * @returns {Promise<{score:number,isBuyer:boolean,isCrisis:boolean,reason:string}>}
 */
async function scoreLeadViaMistral(text) {
  const apiKey = process.env.MISTRAL_API_KEY;
  if (!apiKey) {
    throw new Error("MISTRAL_API_KEY не задан в окружении");
  }

  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: MODEL,
      temperature: 0,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: text },
      ],
    }),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    throw new Error(`Mistral API ${res.status}: ${errBody.slice(0, 200)}`);
  }

  const data = await res.json();
  const raw = data?.choices?.[0]?.message?.content ?? "";
  return parseScoutJson(raw);
}

/**
 * Парсинг и валидация ответа модели.
 * Допускает JSON с окружающим текстом и markdown-обёрткой.
 */
function parseScoutJson(raw) {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new Error("Пустой ответ модели");
  }

  // Извлечь первый {...} блок из ответа
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) {
    throw new Error(`JSON не найден в ответе: ${raw.slice(0, 120)}`);
  }

  let obj;
  try {
    obj = JSON.parse(match[0]);
  } catch (e) {
    throw new Error(`Невалидный JSON: ${e.message} | raw: ${raw.slice(0, 120)}`);
  }

  // Валидация полей
  if (typeof obj.score !== "number" || obj.score < 1 || obj.score > 5) {
    throw new Error(`score должен быть 1-5, получено: ${obj.score}`);
  }
  if (typeof obj.isBuyer !== "boolean") {
    throw new Error(`isBuyer должен быть boolean, получено: ${obj.isBuyer}`);
  }
  if (typeof obj.isCrisis !== "boolean") {
    throw new Error(`isCrisis должен быть boolean, получено: ${obj.isCrisis}`);
  }
  if (typeof obj.reason !== "string" || obj.reason.trim() === "") {
    throw new Error(`reason должен быть непустой строкой`);
  }

  return { score: obj.score, isBuyer: obj.isBuyer, isCrisis: obj.isCrisis, reason: obj.reason };
}

/** Сравнение по бизнес-ключам (reason сверяем нестрого — формулировка варьируется). */
function matches(actual, expected) {
  return (
    actual.score === expected.score &&
    actual.isBuyer === expected.isBuyer &&
    actual.isCrisis === expected.isCrisis
  );
}

function fmtLead(text) {
  return text.length > 30 ? text.slice(0, 30) + "…" : text;
}

async function main() {
  // SELF_TEST=1: прогон без API — используем эталонные ответы модели,
  // чтобы проверить parseScoutJson/валидацию/assertions в CI без ключа.
  const selfTest = process.env.SELF_TEST === "1";

  let passed = 0;
  let failed = 0;
  const skipped = [];

  for (let i = 0; i < testLeads.length; i++) {
    const text = testLeads[i];
    const expected = EXPECTED[i];
    const label = `#${i + 1} [${fmtLead(text)}]`;

    try {
      const actual = selfTest
        ? parseScoutJson(MOCK_RESPONSES[i])
        : await scoreLeadViaMistral(text);

      // Кризис → scout_skipped (никогда не пишем лиду)
      if (actual.isCrisis) {
        skipped.push({ idx: i + 1, reason: actual.reason });
      }

      if (matches(actual, expected)) {
        console.log(`PASS ${label} -> ${JSON.stringify(actual)}`);
        passed++;
      } else {
        console.log(`FAIL ${label}`);
        console.log(`       expected: ${JSON.stringify(expected)}`);
        console.log(`       actual:   ${JSON.stringify(actual)}`);
        failed++;
      }
    } catch (e) {
      console.log(`ERROR ${label} -> ${e.message}`);
      failed++;
    }

    // Лимит free tier между запросами (кроме последнего; в self-test пауза не нужна)
    if (!selfTest && i < testLeads.length - 1) {
      await new Promise((r) => setTimeout(r, RATE_LIMIT_MS));
    }
  }

  console.log("\n--- Итог ---");
  console.log(`Mode: ${selfTest ? "SELF_TEST (без API)" : "API (Mistral)"}`);
  console.log(`Passed: ${passed}/${testLeads.length}`);
  console.log(`Failed: ${failed}/${testLeads.length}`);
  if (skipped.length > 0) {
    console.log(`Crisis skipped (scout_skipped):`);
    for (const s of skipped) {
      console.log(`  #${s.idx} — ${s.reason}`);
    }
  }

  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("Fatal:", e);
  process.exit(1);
});
