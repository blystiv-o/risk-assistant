# Story 3. Підібрати й перевірити релевантність пошуку

Після [story 2](story2-model-classifies-only.md) тільки пошук у базі вирішує, які баги стають evidence. Потрібно підібрати параметри пошуку так, щоб в evidence потрапляли баги, схожі на поточну зміну за суттю, а не лише за темою. Результати мають бути виміряні на розміченій вибірці й відтворювані.

## 1. Поточні параметри

| Параметр | Значення | Де |
|---|---|---|
| Поріг similarity | `RISK_MIN_SIMILARITY = 0.4` | `lib/risk-assistant-stack.ts:225` |
| Кандидатів з бази | `RISK_CANDIDATE_LIMIT = 20` | `lib/risk-assistant-stack.ts:223` |
| Багів у аналіз | `RISK_ANALYSIS_LIMIT = 10` | `lib/risk-assistant-stack.ts:224` |
| Embedding-модель | `text-embedding-3-small`, 1536 вимірів | `src/risk-search.ts:15` |
| Текст запиту | Summary, Description до 12 000 символів, Project, Issue type, Priority, Status, Components, Labels, Affected versions | `buildIssueEmbeddingText`, `src/risk-search.ts:48` |
| Similarity бага | Максимум cosine similarity серед chunks: summary і description по 600 токенів з overlap 75 | `src/risk-search.ts:117`, `src/chunking.ts` |
| Порядок | Similarity, потім збіг project, components, labels, versions | `src/risk-search.ts:126` |

## 2. Що вже видно

Запуски в dev Jira 1 жовтня 2026:

| Поточний тікет | Зв'язок з багами | Similarity знайдених багів |
|---|---|---|
| SCRUM-24, hardening GitHub OAuth | Сильний | 0.727–0.748 |
| SCRUM-22, GitHub social login | Сильний | 0.657–0.690 |
| SCRUM-18, SQL `id1` у login lookup | Лише тематичний | 0.457–0.497 |
| SCRUM-2, налаштування coding agent | Немає | Нічого вище 0.4 |

- На цих даних поріг між 0.50 і 0.65 розділяє сильний і тематичний зв'язок. Звідси тимчасові 0.55 зі story 2.
- Вибірка надто мала для висновків: 13 завершених багів, з них 10 однотипних «Confidence demo».
- Для SCRUM-22 Google OAuth баги SCRUM-19–21 не потрапили в топ-10, хоча тікет прямо просить використати їх як evidence. Тобто проблема і з recall, а не лише з precision.

## 3. Кроки

### 3.1. Тестові дані в dev Jira

- Щонайменше 30 завершених Bug (In QA або Done) з 4 і більше доменів, наприклад auth, payments, notifications, reporting. Priority і Time Spent мають бути різні.
- Щонайменше 3 групи дублікатів: 2–3 баги з однією root cause, описані різними словами. Вони ж знадобляться для перевірки кластеризації.
- Щонайменше 12 поточних тікетів-запитів: по 4 із сильним зв'язком, зі слабким (той самий модуль, але інша root cause) і без зв'язку.
- Перед вимірюванням переконатись, що всі баги проіндексовані (`index_status = 'ready'`).

### 3.2. Розмітка

Файл `test/fixtures/search-relevance.json`. Для кожного запиту:

```json
[
  {
    "key": "SCRUM-24",
    "relation": "strong",
    "summary": "...",
    "description": "...",
    "issueType": "Story",
    "status": "To Do",
    "priority": "Medium",
    "components": [],
    "labels": [],
    "affectedVersions": [],
    "relevantIssueKeys": ["SCRUM-25", "SCRUM-26"]
  }
]
```

- `relation`: `strong`, `weak` або `none`.
- Замість одного `text` поля тікета лежать окремо: Lambda будує обидва варіанти тексту з експерименту B тим самим `buildIssueEmbeddingText`, що й production. `priority`, `components`, `labels`, `affectedVersions` необов'язкові. `projectKey` береться з префікса ключа.
- Баги, яких немає в `relevantIssueKeys`, вважаються нерелевантними. Розмічає людина, а не LLM.
- Скрипт перевіряє розмітку: у `strong` має бути хоча б один релевантний баг, у `none` — жодного.

### 3.3. Інструмент оцінки

- Dev-only Lambda `SearchEvaluationFunction`, яка викликається через IAM, як `DatabaseMigration`.
  - Вхід: запити з fixture.
  - Для кожного запиту будує embedding тим самим кодом і повертає до 50 кандидатів з similarity, без порогу (`minimumSimilarity: 0`) і без LLM.
- Скрипт `npm run eval:search` викликає Lambda, рахує метрики з п. 3.5 і друкує таблицю для кожного варіанту.
- Ресурси в межах free tier: одна Lambda і близько 12 embedding-запитів на прогін (24, бо експеримент B порівнює два варіанти тексту).

Як запустити:

1. `AWS_REGION=eu-central-1 npm run cdk:deploy` — створює `risk-assistant-dev-search-evaluation` (`src/search-evaluation.ts`).
2. Заповнити `test/fixtures/search-relevance.json` запитами без розмітки й виконати `npm run eval:search -- --candidates`. Скрипт для кожного запиту друкує топ-20 багів із similarity в обох варіантах тексту, щоб людині було легше розмітити `relevantIssueKeys`.
3. Після розмітки виконати `npm run eval:search`. Скрипт друкує markdown-таблиці: розподіл similarity, A+B, C і D для найкращого порогу кожного варіанту, а також розбивку найкращого налаштування по запитах. Ці таблиці треба вставити в «Результати».

Метрики рахуються в `src/search-relevance.ts`: precision і recall — micro-average по всьому набору. Пороги перебираються локально, тому Lambda викликається один раз на прогін. Найкращим вважається налаштування, що проходить критерії з п. 4, з найбільшим F1. При рівності перевага у вищого порогу й меншого ліміту.

Обраний варіант тексту задається через `RISK_QUERY_TEXT` (`full` або `summary-description`) у `lib/risk-assistant-stack.ts`, так само як поріг і ліміт. Відносний поріг D у production не реалізований: його варто додавати, лише якщо він виграє.

### 3.4. Експерименти

Кожен експеримент проганяється на тому самому наборі даних.

| # | Що змінюємо | Варіанти |
|---|---|---|
| A | `RISK_MIN_SIMILARITY` | Від 0.40 до 0.70 з кроком 0.025 |
| B | Текст запиту | Поточний або лише Summary з Description, без рядків Project, Issue type, Priority, Status і т. д. |
| C | `RISK_ANALYSIS_LIMIT` | 10, 15, 20. Дивитись на recall, час відповіді (має бути менше 22 с) і розмір prompt. |
| D (опційно) | Відносний поріг | Лишати кандидатів не нижче top-1 − Δ |

Embedding-модель і chunking у цій задачі не змінюються, бо для цього треба переіндексувати базу. Якщо A–C не досягнуть критеріїв, це наступний крок.

### 3.5. Метрики

- **Precision**: частка релевантних серед E.
- **Recall**: частка розмічених релевантних багів, які потрапили в E.
- **False evidence rate**: частка запитів без зв'язку, для яких E не порожній.
- **Розподіл similarity**: min, median і max окремо для релевантних і нерелевантних пар.

## 4. Критерії приймання

- Precision ≥ 0.8 і recall ≥ 0.8 на всьому наборі.
- Для запитів без зв'язку E порожній щонайменше у 90% випадків, тобто панель показує `insufficient_data`.
- SCRUM-18 отримує `insufficient_data` або не більше 2 багів в evidence.
- Для кожного запиту час відповіді менше 22 с з обраним `RISK_ANALYSIS_LIMIT`.
- Обрані значення оновлені в `lib/risk-assistant-stack.ts`, а таблиця метрик для кожного варіанту додана в розділ «Результати» цього файлу.
- Fixture і `npm run eval:search` лишаються в репозиторії для регресійної перевірки після зміни embedding-моделі, chunking чи тексту запиту.

## 5. Поза обсягом

- **Зміна формул.** Risk використовує similarity лише як відносну вагу, тому низька абсолютна similarity не знижує Risk: SCRUM-18 і SCRUM-24 обидва отримали 71.2%. Поріг пошуку — єдиний захист від цього. Якщо його не вистачить, окремо розглянути абсолютний фактор similarity в Risk.
- **Re-ranking моделлю.** Він суперечить story 2.
- **Нова embedding-модель або інший chunking.** Потребують переіндексації.

## 6. Для дисертації

Поріг similarity і ліміти — це параметри методу, так само як α, β, τ і τc (розділ 4 методології). У цій задачі їх підбирають на розміченій вибірці Jira tickets, як методологія і радить.

## Результати

Прогін 3 жовтня 2026, dev Jira `qa-automation-dev`.

### Дані

- 34 завершені баги (Done):
  - 13 auth / OAuth: SCRUM-19–21 (Google), SCRUM-25–34 (GitHub, шаблон «Confidence demo»);
  - 21 новий у 6 доменах (SCRUM-35–55): payments, notifications, reporting, password reset, login, import. Priority від Low до Highest, Time Spent від 1 год до 2 днів.
- 6 груп дублікатів, описаних різними словами: SCRUM-35/36, 37/38, 42/43, 46/47, 48/49, 51/52.
- 21 запит у `test/fixtures/search-relevance.json`:
  - 10 `strong`: SCRUM-22, 24, 56–63;
  - 7 `weak`: SCRUM-18, 64–69;
  - 4 `none`: SCRUM-2, 70–72.
- Тексти запитів збігаються з тим, що production будує з Jira (`adfToPlainText` + `normalizeWhitespace`), звірено по sha256.
- Розмітку зробив автор тестових даних за задуманою root cause кожного бага. Її варто переглянути людині, особливо SCRUM-64 (див. нижче).

### Обрані значення

`RISK_QUERY_TEXT = summary-description`, `RISK_MIN_SIMILARITY = 0.525`, `RISK_ANALYSIS_LIMIT = 15` (`lib/risk-assistant-stack.ts`).

| Критерій | Результат |
|---|---|
| Precision ≥ 0.8, recall ≥ 0.8 | 0.81 / 0.84 ✓ (було 0.72 / 0.69 з `full`, 0.55, 10) |
| E порожній для ≥ 90% запитів без зв'язку | 4 / 4 ✓ |
| SCRUM-18: `insufficient_data` або ≤ 2 баги | `insufficient_data` ✓ (максимум 0.479) |
| Час відповіді < 22 с | максимум 15.3 с (SCRUM-24, 11 багів); SCRUM-22 з 13 багами 9.5–13.8 с ✓ |

### Метрики (`npm run eval:search`)

#### Similarity distribution

| Text | Relevant pairs: n, min / median / max | Not relevant pairs: n, min / median / max | Relevant not in top 50 | Summary chunk wins: relevant / not relevant |
|---|---|---|---|---|
| full | 45, 0.417 / 0.607 / 0.748 | 669, 0.042 / 0.270 / 0.676 | 0 | 0.04 / 0.11 |
| summary-description | 45, 0.443 / 0.623 / 0.764 | 669, 0.020 / 0.252 / 0.681 | 0 | 0.07 / 0.16 |

#### A, B. RISK_MIN_SIMILARITY and query text, RISK_ANALYSIS_LIMIT = 10

| Text | Threshold | Precision | Recall | False evidence rate | Avg evidence | Pass |
|---|---|---|---|---|---|---|
| full | 0.4 | 0.37 | 0.82 | 0.00 | 4.7 |  |
| full | 0.425 | 0.42 | 0.82 | 0.00 | 4.2 |  |
| full | 0.45 | 0.51 | 0.80 | 0.00 | 3.4 |  |
| full | 0.475 | 0.59 | 0.78 | 0.00 | 2.8 |  |
| full | 0.5 | 0.66 | 0.78 | 0.00 | 2.5 |  |
| full | 0.525 | 0.65 | 0.76 | 0.00 | 2.5 |  |
| full | 0.55 | 0.72 | 0.69 | 0.00 | 2.0 |  |
| full | 0.575 | 0.81 | 0.56 | 0.00 | 1.5 |  |
| full | 0.6 | 0.83 | 0.56 | 0.00 | 1.4 |  |
| full | 0.625 | 0.85 | 0.49 | 0.00 | 1.2 |  |
| full | 0.65 | 0.88 | 0.47 | 0.00 | 1.1 |  |
| full | 0.675 | 0.94 | 0.33 | 0.00 | 0.8 |  |
| full | 0.7 | 1.00 | 0.24 | 0.00 | 0.5 |  |
| summary-description | 0.4 | 0.46 | 0.84 | 0.00 | 3.9 |  |
| summary-description | 0.425 | 0.55 | 0.84 | 0.00 | 3.3 |  |
| summary-description | 0.45 | 0.62 | 0.84 | 0.00 | 2.9 |  |
| summary-description | 0.475 | 0.67 | 0.80 | 0.00 | 2.6 |  |
| summary-description | 0.5 | 0.69 | 0.80 | 0.00 | 2.5 |  |
| summary-description | 0.525 | 0.79 | 0.76 | 0.00 | 2.0 |  |
| summary-description | 0.55 | 0.86 | 0.69 | 0.00 | 1.7 |  |
| summary-description | 0.575 | 0.83 | 0.56 | 0.00 | 1.4 |  |
| summary-description | 0.6 | 0.82 | 0.51 | 0.00 | 1.3 |  |
| summary-description | 0.625 | 0.84 | 0.47 | 0.00 | 1.2 |  |
| summary-description | 0.65 | 0.84 | 0.47 | 0.00 | 1.2 |  |
| summary-description | 0.675 | 0.94 | 0.38 | 0.00 | 0.9 |  |
| summary-description | 0.7 | 1.00 | 0.27 | 0.00 | 0.6 |  |

#### C. RISK_ANALYSIS_LIMIT at the best threshold of each text variant

| Text | Threshold | Limit | Precision | Recall | False evidence rate | Avg evidence | Pass | Max prompt chars of bugs |
|---|---|---|---|---|---|---|---|---|
| full | 0.5 | 10 | 0.66 | 0.78 | 0.00 | 2.5 |  | 14662 |
| full | 0.5 | 15 | 0.66 | 0.87 | 0.00 | 2.8 |  | 16254 |
| full | 0.5 | 20 | 0.66 | 0.87 | 0.00 | 2.8 |  | 16254 |
| summary-description | 0.525 | 10 | 0.79 | 0.76 | 0.00 | 2.0 |  | 14662 |
| summary-description | 0.525 | 15 | 0.81 | 0.84 | 0.00 | 2.2 | ✓ | 16897 |
| summary-description | 0.525 | 20 | 0.81 | 0.84 | 0.00 | 2.2 | ✓ | 16897 |

#### D. Relative threshold (top-1 − Δ) at the best setting of each text variant

| Text | Threshold | Limit | Δ | Precision | Recall | False evidence rate | Avg evidence | Pass |
|---|---|---|---|---|---|---|---|---|
| full | 0.5 | 15 | 0.025 | 0.83 | 0.56 | 0.00 | 1.4 |  |
| full | 0.5 | 15 | 0.05 | 0.74 | 0.71 | 0.00 | 2.0 |  |
| full | 0.5 | 15 | 0.075 | 0.67 | 0.78 | 0.00 | 2.5 |  |
| full | 0.5 | 15 | 0.1 | 0.65 | 0.78 | 0.00 | 2.6 |  |
| full | 0.5 | 15 | 0.15 | 0.65 | 0.82 | 0.00 | 2.7 |  |
| summary-description | 0.525 | 15 | 0.025 | 0.92 | 0.51 | 0.00 | 1.2 |  |
| summary-description | 0.525 | 15 | 0.05 | 0.82 | 0.69 | 0.00 | 1.8 |  |
| summary-description | 0.525 | 15 | 0.075 | 0.79 | 0.76 | 0.00 | 2.0 |  |
| summary-description | 0.525 | 15 | 0.1 | 0.80 | 0.78 | 0.00 | 2.1 |  |
| summary-description | 0.525 | 15 | 0.15 | 0.80 | 0.78 | 0.00 | 2.1 |  |

#### Best setting: RISK_QUERY_TEXT = summary-description, RISK_MIN_SIMILARITY = 0.525, RISK_ANALYSIS_LIMIT = 15, acceptance passed

| Query | Relation | Evidence | Relevant in evidence | Evidence keys (✓ relevant) |
|---|---|---|---|---|
| SCRUM-24 | strong | 11 | 11 / 13 | SCRUM-34 ✓, SCRUM-32 ✓, SCRUM-26 ✓, SCRUM-31 ✓, SCRUM-28 ✓, SCRUM-29 ✓, SCRUM-27 ✓, SCRUM-25 ✓, SCRUM-30 ✓, SCRUM-33 ✓, SCRUM-20 ✓ |
| SCRUM-22 | strong | 13 | 10 / 10 | SCRUM-27 ✓, SCRUM-29 ✓, SCRUM-26 ✓, SCRUM-34, SCRUM-28 ✓, SCRUM-25 ✓, SCRUM-31 ✓, SCRUM-32, SCRUM-33, SCRUM-30 ✓, SCRUM-20 ✓, SCRUM-21 ✓, SCRUM-19 ✓ |
| SCRUM-56 | strong | 8 | 6 / 7 | SCRUM-20 ✓, SCRUM-27 ✓, SCRUM-25 ✓, SCRUM-28 ✓, SCRUM-29, SCRUM-26 ✓, SCRUM-21 ✓, SCRUM-34 |
| SCRUM-57 | strong | 4 | 2 / 2 | SCRUM-30 ✓, SCRUM-29 ✓, SCRUM-34, SCRUM-28 |
| SCRUM-58 | strong | 0 | 0 / 2 | — |
| SCRUM-59 | strong | 2 | 2 / 2 | SCRUM-35 ✓, SCRUM-36 ✓ |
| SCRUM-60 | strong | 2 | 2 / 2 | SCRUM-46 ✓, SCRUM-47 ✓ |
| SCRUM-61 | strong | 2 | 2 / 2 | SCRUM-52 ✓, SCRUM-51 ✓ |
| SCRUM-62 | strong | 2 | 2 / 2 | SCRUM-38 ✓, SCRUM-37 ✓ |
| SCRUM-63 | strong | 1 | 1 / 3 | SCRUM-41 ✓ |
| SCRUM-18 | weak | 0 | 0 / 0 | — |
| SCRUM-64 | weak | 2 | 0 / 0 | SCRUM-51, SCRUM-52 |
| SCRUM-65 | weak | 0 | 0 / 0 | — |
| SCRUM-66 | weak | 0 | 0 / 0 | — |
| SCRUM-67 | weak | 0 | 0 / 0 | — |
| SCRUM-68 | weak | 0 | 0 / 0 | — |
| SCRUM-69 | weak | 0 | 0 / 0 | — |
| SCRUM-2 | none | 0 | 0 / 0 | — |
| SCRUM-70 | none | 0 | 0 / 0 | — |
| SCRUM-71 | none | 0 | 0 / 0 | — |
| SCRUM-72 | none | 0 | 0 / 0 | — |

### Живі запуски після деплою

| Тікет | Evidence | m | Risk / Confidence | Час Lambda |
|---|---|---|---|---|
| SCRUM-22 (3 запуски) | 13: SCRUM-25–34 і Google SCRUM-19–21, однаково в усіх трьох | 10 | 66.2% / 63.5% у всіх трьох | 13.8, 10.8, 9.5 с |
| SCRUM-24 | 11: SCRUM-25–34 і SCRUM-20 | 10 | 69.9% / 72.7% | 15.3 с |
| SCRUM-59 | SCRUM-35, 36 (дублікати, один кластер) | 1 | 32.4% / 26.3% | 4.2 с |
| SCRUM-63 | SCRUM-41 | 1 | 28.2% / 26.8% | 3.4 с |
| SCRUM-64 | SCRUM-51, 52 | 2 | 46.4% / 40.7% | 4.4 с |
| SCRUM-18, 58, 70 | `insufficient_data` | — | — | 0.3–0.5 с |

Evidence у живих запусках і similarity до третього знака збігаються з `npm run eval:search`. Отже, інструмент оцінки відтворює production-пошук.

### Висновки

- **Вікно порогу вузьке.** Критерії проходить лише 0.525; 0.5 і 0.55 уже не проходять (таблиця A, B). Після помітних змін у базі прогін треба повторити.
- **Хибне evidence (9 з 47).**
  - 7 — шаблонні баги SCRUM-28, 29, 32, 33, 34 у запитах про OAuth. Вони майже однаково описані, тому схожі на будь-яку OAuth-задачу.
  - 2 — SCRUM-51, 52 для SCRUM-64 («expire reset links»). Це той самий код reset-токенів з іншою root cause. Embedding-пошук такі випадки не розрізняє. Якщо людина вирішить, що для regression risk вони релевантні, precision зросте до 0.85.
- **Пропущені релевантні (7 з 45).**
  - SCRUM-58: 32 і 33 на 0.517 і 0.502.
  - SCRUM-63: дублікати push SCRUM-42 і 43 на 0.467 і 0.451, бо описані через device registration, а не через push alerts.
  - Google-баги SCRUM-19 і 21 для GitHub-запитів.
- **Гіпотезу про summary chunk не підтверджено.** Максимум similarity дає summary chunk лише в 7% релевантних і 16% нерелевантних пар. Тема домінує через схожі описи, а не через теги в summary. Chunking не змінюємо, переіндексація не потрібна.
- **`summary-description` краще за `full`.** Метадані в тексті запиту піднімають similarity нерелевантних багів: медіана 0.270 проти 0.252. Крім того, з ними результат залежить від Status і Priority тікета.
- **Поза обсягом (§5).** Для одного патерну Risk низький навіть при сильному збігу: SCRUM-59 отримав 32.4% при S = 0.76 і Highest priority через множник 1 − e^(−m/2). Це питання формули, не пошуку.
