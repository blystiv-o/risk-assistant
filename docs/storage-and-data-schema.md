# Сховище та схема даних

## Статус рішення

Прийнято 20 вересня 2026 року.

## Платформа та розміщення

- Плагін реалізується на платформі **Atlassian Forge для Jira**. У контурі синхронізації він лише налаштовує Jira events і маршрутизує їх через Forge Remote без бізнес-логіки обробки даних.
- Окремий backend розміщується в **AWS** і приймає події через HTTPS API / Forge Remote.
- Дані зберігаються поза Forge в **Amazon RDS for PostgreSQL 16** з `pgvector` у регіоні `eu-central-1`.
- Для dev/MVP використовується Single-AZ deployment із публічним endpoint бази та примусовим TLS. Це тимчасове рішення для відмови від NAT Gateway; production-дані в цій конфігурації не зберігаються.

## Вибір сховища

Для зберігання та пошуку історичних Jira-багів використовується **PostgreSQL із розширенням pgvector**.

PostgreSQL є єдиним сховищем даних:

- звичайні колонки та масиви зберігають структуровані поля тікета;
- `pgvector` зберігає embeddings текстових фрагментів;
- окрема векторна база даних не використовується.

Цей вибір дозволяє виконувати структуровану фільтрацію та векторний пошук одним запитом і не підтримувати синхронізацію між двома сховищами.

## Embedding-модель

Для першої версії використовується OpenAI `text-embedding-3-small`:

- endpoint: `v1/embeddings`;
- розмірність: `1536`;
- тип колонки PostgreSQL: `vector(1536)`;
- метрика пошуку: cosine similarity;
- операторний клас `pgvector`: `vector_cosine_ops`.

Під час виклику API значення `dimensions: 1536` передається явно. Єдина конфігурація індексу MVP фіксується як `openai:text-embedding-3-small:d1536:chunker-v1`. Для документа й пошукового запиту завжди використовується однакова модель та розмірність.

MVP не зберігає кілька версій chunks або векторних індексів одночасно. Зміна моделі, розмірності або chunking-алгоритму потребує окремої schema migration, maintenance window і destructive full reindex. Blue/green reindex та rollback без повторної побудови не підтримуються.

## Межі моделі

У єдиній PostgreSQL базі використовуються дві таблиці:

- `tickets` — актуальні канонічні дані Jira-тікетів;
- `ticket_chunks` — похідні текстові фрагменти та їхні embeddings.

Імена й ідентифікатори автора, репортера та виконавця не зберігаються. Вони не описують ризик самого бага, можуть спричинити небажане оцінювання людей і створюють додаткові ризики для приватності.

Коментарі, історія змін, зв'язки між тікетами, результати виправлення та довільний Jira payload у першій версії не зберігаються.

## Таблиця `tickets`

```sql
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE tickets (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    -- Стабільна ідентифікація в Jira
    jira_id             TEXT NOT NULL UNIQUE,
    ticket_key          TEXT NOT NULL UNIQUE,
    project_key         TEXT NOT NULL,

    -- Канонічний текст тікета
    summary             TEXT NOT NULL,
    description         TEXT,

    -- Структуровані сигнали ризику
    priority            TEXT,
    status              TEXT NOT NULL,
    components          TEXT[] NOT NULL DEFAULT '{}',
    labels              TEXT[] NOT NULL DEFAULT '{}',
    affected_versions   TEXT[] NOT NULL DEFAULT '{}',
    story_points        NUMERIC CHECK (story_points IS NULL OR story_points >= 0),
    time_spent_seconds  BIGINT CHECK (time_spent_seconds IS NULL OR time_spent_seconds >= 0),
    historical_impact   DOUBLE PRECISION CHECK (historical_impact IS NULL OR historical_impact BETWEEN 0 AND 1),
    historical_impact_calculated_at TIMESTAMPTZ,

    -- Часові сигнали
    created_at          TIMESTAMPTZ NOT NULL,
    updated_at          TIMESTAMPTZ NOT NULL,

    -- Синхронізація та переіндексація
    content_hash        TEXT NOT NULL,
    text_hash           TEXT NOT NULL,
    index_status        TEXT NOT NULL DEFAULT 'pending'
                        CHECK (index_status IN ('pending', 'ready', 'failed')),
    indexed_text_hash   TEXT,
    index_error_code    TEXT,
    synced_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

### Призначення полів

| Поле | Призначення |
|---|---|
| `jira_id` | Незмінний ідентифікатор Jira. Застосовується для idempotent upsert. |
| `ticket_key` | Ключ, який відображається користувачу, наприклад `RISK-123`. |
| `project_key` | Фільтрація та врахування контексту проєкту. |
| `summary`, `description` | Основний матеріал для побудови chunks і змістового аналізу. |
| `priority` | Наявна в Jira людська оцінка важливості. Не є готовою оцінкою ризику. |
| `status` | Фільтрація історичних багів та переоцінювання ризику протягом життєвого циклу. |
| `components` | Зони системи, яких стосується баг. |
| `labels` | Додаткові ознаки бага, зокрема `security`, `production`, `regression` або `customer-impact`. |
| `affected_versions` | Версії, у яких проявляється баг. |
| `story_points` | Зарезервоване nullable поле. Для MVP інтеграція Story Points не налаштовується, тому значення завжди `NULL`. |
| `time_spent_seconds` | Фактичний effort із Jira Time tracking (`Time Spent`) у секундах. |
| `historical_impact` | Детермінована оцінка завершеного бага в діапазоні `0..1`. Розраховується для статусів `In QA` і `Done`. |
| `historical_impact_calculated_at` | Час останнього розрахунку Historical Bug Impact. |
| `created_at`, `updated_at` | Розрахунок віку й активності тікета. |
| `content_hash` | Визначення, чи змінився вміст, який потрібно переіндексувати. |
| `text_hash` | Визначення, чи змінилися `summary` або нормалізований `description` і чи потрібно перебудувати embeddings. |
| `index_status` | Поточний стан індексації: `pending`, `ready` або `failed`. |
| `indexed_text_hash` | `text_hash`, для якого поточні chunks гарантовано актуальні. |
| `index_error_code` | Короткий машинний код останньої помилки без вмісту тікета. |
| `synced_at` | Контроль актуальності локальної копії. Не використовується як ознака ризику. |

`environment`, `due_at` та `original_estimate_s` не зберігаються. Середовище за потреби входить до опису; дедлайн описує терміновість, а не ризик бага; початкова оцінка не входить до MVP. Колонка `story_points` залишається зарезервованою для можливої наступної версії, але mapper MVP завжди записує `NULL`.

Historical Bug Impact розраховується при обробці Jira update, якщо поточний статус бага — `In QA` або `Done`. Для поточної локалізації Jira значення `已完成` розпізнається як `Done`. Fix effort береться тільки з фактичного `Time Spent`; `Resolution`, Story Points та initial estimate для цього розрахунку не використовуються.

## Таблиця `ticket_chunks`

```sql
CREATE TABLE ticket_chunks (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ticket_id           UUID NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,

    chunk_type          TEXT NOT NULL,
    chunk_index         INTEGER NOT NULL CHECK (chunk_index >= 0),
    content             TEXT NOT NULL,
    content_hash        TEXT NOT NULL,
    ticket_text_hash    TEXT NOT NULL,
    chunker_version     TEXT NOT NULL CHECK (chunker_version = 'chunker-v1'),

    embedding_model     TEXT NOT NULL CHECK (embedding_model = 'text-embedding-3-small'),
    embedding           vector(1536) NOT NULL,
    embedded_at         TIMESTAMPTZ NOT NULL DEFAULT now(),

    UNIQUE (ticket_id, chunk_type, chunk_index)
);
```

`chunk_type` описує походження фрагмента. Для першої версії достатньо значень `summary` і `description`.

Розмірність `vector(1536)` відповідає зафіксованій моделі `text-embedding-3-small`. Поля `embedding_model` і `chunker_version` є діагностичною metadata та migration guard, а не підтримкою паралельних версій. Якщо буде обрана інша модель або chunker, CHECK constraints і за потреби тип vector змінюються міграцією перед destructive full reindex.

`ticket_chunks` є похідним індексом. Його можна повністю перебудувати з `tickets`, тому він не є джерелом істини.

## Індекси

```sql
CREATE INDEX tickets_project_status_idx
    ON tickets (project_key, status);

CREATE INDEX tickets_updated_at_idx
    ON tickets (updated_at DESC);

CREATE INDEX tickets_components_idx
    ON tickets USING gin (components);

CREATE INDEX tickets_labels_idx
    ON tickets USING gin (labels);

CREATE INDEX tickets_affected_versions_idx
    ON tickets USING gin (affected_versions);

CREATE INDEX ticket_chunks_ticket_id_idx
    ON ticket_chunks (ticket_id);

CREATE INDEX ticket_chunks_embedding_idx
    ON ticket_chunks
    USING hnsw (embedding vector_cosine_ops)
    WITH (m = 16, ef_construction = 64);
```

## Синхронізація

1. Тікет оновлюється через upsert за `jira_id`.
2. Після отримання даних обчислюються `content_hash` усіх канонічних полів і `text_hash` із `summary` та нормалізованого `description`.
3. Якщо `text_hash` не змінився, embeddings не перебудовуються.
4. Якщо `text_hash` змінився, усі chunks цього тікета атомарно замінюються.

Full reindex у MVP виконується в maintenance mode: усі `ticket_chunks` видаляються, tickets переводяться в `pending`, а індекс перебудовується для єдиної зафіксованої конфігурації. Пошук недоступний до завершення перебудови.

## Розміщення даних

Backend використовує одну PostgreSQL базу для всіх індексованих тікетів і не містить tenant-логіки. Один backend deployment обслуговує одну Jira installation. Database connection статично налаштовується в backend. Через обмеження AWS free-tier акаунта automated backups RDS для MVP зберігаються 1 день.
