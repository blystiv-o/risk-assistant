# Story 2. Модель лише класифікує evidence

Набір історичних багів, які йдуть у Risk і Confidence, визначає тільки пошук у базі. Модель не може додати, пропустити чи відкинути баг. Вона лише групує передані баги в defect clusters і пояснює risk areas.

Пов'язана задача: [story3-search-relevance.md](story3-search-relevance.md). Після цієї зміни поріг similarity стає єдиним фільтром релевантності.

## 1. Проблема

Зараз LLM фактично вирішує, які баги стають evidence. Живі запуски в dev Jira 1 жовтня 2026 показали, що це ненадійно:

| Тікет | Що сталося |
|---|---|
| SCRUM-24 | До змін модель використала 6 з 10 переданих багів. SCRUM-29, 30, 33 і 34 випали, хоча acceptance criteria прямо згадують account enumeration і rate limiting. |
| SCRUM-22 | Перший запуск: 10 з 10 багів, m = 10, Risk 71.2%. Наступний: 5 з 10, модель мовчки пропустила 5, серед них SCRUM-30 і SCRUM-31 зі scope тікета. m = 5, Risk 65.8%. |
| SCRUM-18 | Тікет про одну SQL-помилку (`SELECT id1`), а модель включила всі 10 OAuth-багів. Це повторилось з трьома варіантами prompt і з `reasoning: low`. Risk 71.2% High. |
| Будь-який | Вимога «кожен баг або в кластер, або в `irrelevantIssueKeys`» обривала запит з `INTERNAL_ERROR`, коли модель пропускала баги (3 падіння о 14:53–14:54). |

Модель як фільтр релевантності не стабільна між запусками. Це суперечить ключовій ідеї методології: Risk Score має бути відтворюваним.

## 2. Принцип

| Питання | Хто відповідає |
|---|---|
| Які баги є evidence | Пошук у базі: pgvector, фільтр статусу, поріг similarity, permission filter, ліміт. Детерміновано. |
| Як evidence згруповано і пояснено | Модель: defect clusters, risk areas, рекомендації, regression scenarios. |
| Скільки ризику | Формули backend, без змін. |

## 3. Evidence set

- Evidence set E — це всі кандидати з `searchCandidates` після permission filter, обрізані до `RISK_ANALYSIS_LIMIT`. Сам пошук у цій story не змінюється, його налаштовує story 3.
- Кожен баг з E входить у ΣSᵢ·Hᵢ / ΣSᵢ, average(Sᵢ) і average(Qᵢ), незалежно від того, що відповіла модель.
- Якщо E порожній, повертається `insufficient_data`, модель не викликається. Це як зараз.

## 4. Відповідь моделі

Strict JSON Schema:

```json
{
  "defectClusters": [
    { "id": "state-replay", "pattern": "OAuth state accepted more than once", "relatedIssueKeys": ["SCRUM-25"] }
  ],
  "risks": [
    {
      "id": "callback-hardening",
      "title": "...",
      "summary": "...",
      "relevance": "...",
      "clusterIds": ["state-replay"],
      "recommendations": ["..."],
      "regressionScenarios": ["..."]
    }
  ]
}
```

- `defectClusters` — це класифікація. Кожен баг з E має бути рівно в одному кластері. Один кластер відповідає одній незалежній root cause або defect pattern, і дублікати потрапляють в один кластер. Кількість кластерів обмежена лише кількістю багів (`maxItems: 20`).
- `risks` — це пояснення. Від 0 до 5 областей, кожна посилається щонайменше на один кластер, і кластер належить не більше ніж одній області. Кластер може не належати жодній області: тоді evidence є, але окремої зони ризику модель для нього не бачить.
- `irrelevantIssueKeys` прибирається зі схеми, типів, відповіді API та UI.

Зміни в prompt:

- Прибрати всі інструкції про релевантність і `irrelevantIssueKeys`.
- Додати: `Every supplied bug was selected by search and is evidence. Do not judge relevance and do not omit bugs. Group all supplied bugs into defect clusters by root cause, then explain the risk areas.`
- Решту правил кластеризації лишити: дублікати в один кластер, окремі кластери лише для незалежних патернів.

## 5. Обробка відхилень

Будь-яке відхилення у валідній JSON-відповіді обробляється детерміновано і не перериває оцінку.

| Відхилення | Поведінка | Лог `WARN` |
|---|---|---|
| Баг з E не потрапив у жоден кластер | Додається в один технічний кластер `unclassified` з pattern `Not classified by the model` | `unclassifiedCount` |
| Баг у кількох кластерах | Лишається в першому кластері, з інших прибирається | `duplicateAssignmentCount` |
| Ключа немає в E | Відкидається, як зараз | — |
| Кластер без жодного валідного ключа | Відкидається | — |
| `clusterId` в області не існує | Ігнорується. Область без валідних кластерів відкидається. | — |
| Кластер у кількох областях | Лишається в першій області | — |
| Невалідний JSON, refusal, порушення схеми | `INTERNAL_ERROR`, як зараз | — |

Чому `unclassified` — це один кластер: так консервативніше. Пропущені моделлю баги вважаються одним патерном, тому вони не можуть штучно збільшити m.

## 6. Розрахунок

- Формули не змінюються: Hᵢ, Risk, Confidence, Q з трьох полів.
- Evidence = E.
- m = кількість непорожніх кластерів після обробки з п. 5, включно з `unclassified`.
- Risk і Confidence рахуються, коли E не порожній, навіть якщо `risks` порожній. Зараз у цьому випадку повертається 0 і `low`.

m досі залежить від того, як модель згрупує баги. Це очікувано, бо кластеризація і є класифікацією. Стабільність m перевіряється в п. 10.

## 7. API

Зміни в `RiskAssessmentResult` (`src/risk-types.ts`):

- Прибрати `irrelevantIssueKeys`.
- Додати `unclassifiedIssueKeys: string[]` — баги з кластера `unclassified`.
- Додати `otherRelatedIssues: RelatedIssue[]` — баги з E, яких немає в жодній risk area, включно з `unclassified`.

## 8. UI

`src/frontend/risk-assessment.jsx`:

- Debug-розділ «1. Evidence used in the calculation» показує всі баги з E. Це вже працює через `calculationDebug.evidence`.
- Рядок «Not used (marked as not relevant by the model)» замінити на «Not classified by the model (counted as one pattern): …». Показувати його лише тоді, коли `unclassifiedIssueKeys` не порожній.
- Після risk areas додати блок «Other historical evidence» з `otherRelatedIssues`: key, summary, S, H. Показувати лише тоді, коли список не порожній.
- Якщо `risks` порожній, а E ні, показувати бали, debug і «Other historical evidence» замість «No potential risks found».

## 9. Логування

У `Risk assessment completed` додати `evidenceCount`, `clusterCount`, `unclassifiedCount`, `duplicateAssignmentCount` і `unattachedClusterCount`.

## 10. Тести

Unit, у `test/risk-generation.test.ts`:

1. Усі баги з E потрапляють у `calculationDebug.evidence`, навіть ті, чий кластер не належить жодній області.
2. Пропущені баги утворюють один кластер `unclassified`, і m збільшується лише на 1.
3. Баг у двох кластерах лишається в першому.
4. Невідомий ключ і невідомий `clusterId` ігноруються.
5. Коли `risks` порожній, а E ні, бали рахуються.
6. Схема і результат не містять `irrelevantIssueKeys`.

Живі запуски в dev Jira:

| Тікет | Скільки запусків | Очікування |
|---|---|---|
| SCRUM-24 | 3 | Набір ключів у debug однаковий у всіх запусках. Помилок немає. Записати m, Risk і Confidence кожного запуску. |
| SCRUM-22 | 3 | Те саме, що для SCRUM-24. |
| SCRUM-18 | 1 | До story 3 очікувано всі 10 OAuth-багів в evidence. Це підтверджує, що релевантність тепер вирішує тільки пошук. |
| SCRUM-2 | 1 | `insufficient_data`. |

Для всіх запусків час відповіді має бути менше 22 с.

## 11. Документація

- `docs/ui-risk-assessment-spec.md` §10.3: замінити опис схеми й правил `irrelevantIssueKeys` на п. 4–5 цієї story.
- `docs/ui-risk-assessment-spec.md` §10.4: Q рахується з трьох полів (Description, Priority, Time Spent), бо Component у Jira не використовується.
- Для дисертації: evidence визначає детермінований пошук, LLM лише кластеризує і пояснює.

## 12. Залежність і порядок деплою

Після цієї story модель більше не може відсіяти слабко пов'язані баги. Тому SCRUM-18 отримає в Risk усі 10 OAuth-багів. Деплоїти разом зі story 3 або щонайменше з тимчасовим `RISK_MIN_SIMILARITY = 0.55` (`lib/risk-assistant-stack.ts:225`). Обґрунтування — у story 3, розділ 2.
