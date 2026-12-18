# План імплементації зберігання та індексації багів

## Мета

Побудувати надійний конвеєр, який:

- отримує Jira-тікети типу Bug, створені або змінені після встановлення плагіна;
- ідемпотентно зберігає їх у PostgreSQL;
- створює текстові chunks та embeddings у `pgvector`;
- оновлює або видаляє індекс після змін у Jira;
- дозволяє шукати схожі баги разом зі структурованими фільтрами;
- зберігає всі індексовані Bug-тікети в одній PostgreSQL базі без tenant-логіки.

План спирається на рішення з документа [Сховище та схема даних](storage-and-data-schema.md): Atlassian Forge, зовнішній PostgreSQL в AWS, `pgvector`, таблиці `tickets` і `ticket_chunks`.

## Межі першої версії

До першої версії входять:

- обробка створення, оновлення та видалення багів;
- нормалізація Jira-полів;
- chunking назви й опису;
- генерація embeddings;
- структуровані та векторні індекси;
- сервісний API для пошуку схожих багів;
- повторні спроби, DLQ та операційні інструменти переіндексації.

Не входять:

- коментарі, changelog, attachments і зв'язки між тікетами;
- індексація інших типів Jira issues;
- імпорт історичних багів, які не змінювалися після встановлення плагіна;
- періодична звірка з Jira та автоматичне відновлення подій, які не були доставлені;
- оцінювання ризику та UI результату — вони використовуватимуть готовий пошуковий API;
- окрема векторна база даних.

## Зафіксований вибір embedding-моделі

Для першої версії використовується:

- provider: OpenAI;
- model: `text-embedding-3-small`;
- endpoint: `v1/embeddings`;
- dimensions: `1536`, значення передається в API явно;
- PostgreSQL column: `vector(1536)`;
- similarity: cosine;
- index configuration: `openai:text-embedding-3-small:d1536:chunker-v1`.

Однакова model/dimensions конфігурація використовується для chunks і пошукових запитів. MVP підтримує лише одну активну конфігурацію індексу і не зберігає кілька версій chunks одночасно. Зміна моделі, dimensions або chunker version виконується окремою schema migration та deployment із destructive full reindex; blue/green reindex не входить до MVP.

Для MVP створюється окремий OpenAI project `risk-assistant-mvp`. API key зберігається в AWS Secrets Manager. Використовується стандартний глобальний OpenAI API endpoint зі стандартною політикою retention; окрема EU data residency не входить до MVP. Місячний ліміт витрат проєкту — 100 USD, максимальна concurrency для embeddings — 5 запитів.

## Зафіксований AWS runtime для MVP

- Мова backend та Forge app: TypeScript.
- Runtime: Node.js 22.
- Infrastructure as Code: AWS CDK на TypeScript.
- Регіон AWS: `eu-central-1`.
- HTTPS API: AWS Lambda Function URL; Forge викликає його через Forge Remote.
- Фонові команди: Amazon SQS Standard Queue з окремою DLQ.
- Indexing worker: AWS Lambda із SQS event source.
- База: Amazon RDS for PostgreSQL 16 з `pgvector`, Single-AZ для MVP.
- Підключення до БД: напряму з Lambda; reserved concurrency обмежує кількість одночасних connections. RDS Proxy не використовується.
- Secrets: AWS Secrets Manager.
- Мережа: одна VPC у двох Availability Zones без NAT Gateway. Subnets, у яких розміщено RDS, мають маршрут через Internet Gateway.
- Для спрощення й здешевлення MVP RDS має публічний endpoint. Indexing worker, migration та ingress Lambda не підключаються до VPC, тому напряму викликають Jira API, OpenAI та AWS APIs. Доступ до PostgreSQL відкритий на `5432/tcp` для IPv4 через security group; це свідоме тимчасове MVP-обмеження, яке не переноситься в production.
- Function URL має `AuthType: NONE`, оскільки Forge не підписує запит AWS SigV4; Lambda обов'язково перевіряє Forge Invocation Token до обробки body.
- URL Lambda Function URL передається Forge-плагіну через manifest variable `BACKEND_URL`, яку Forge CLI підставляє під час deployment.
- Для Jira product events Forge endpoint має `auth.appSystemToken.enabled: true`; manifest оголошує scopes `read:app-system-token` і `read:jira-work`.
- Forge передає system token до AWS backend у заголовку `x-forge-oauth-system`. Цей token використовується лише для викликів Jira REST API від імені app bot user; він не замінює перевірку FIT.
- Актуальний system token та `app.apiBaseUrl` із перевіреного FIT зберігаються в короткоживучому зашифрованому token cache з TTL не довшим за `exp` token-а. Для MVP cache реалізується окремою DynamoDB таблицею з TTL та encryption at rest.
- OAuth/FIT tokens не передаються через SQS, не потрапляють до DLQ і не логуються.

## Цільова архітектура

```text
                 Jira issue events
                         |
                         v
              Forge event configuration
          - оголосити Jira events у manifest
          - маршрутизувати події без обробки
                         |
                  Forge Remote / HTTPS
                         |
                         v
                 AWS Lambda Function URL
          - перевірити Forge Invocation Token
          - оновити короткоживучий Jira system-token cache
          - прийняти event та idempotency key
          - поставити команду в Amazon SQS
                         |
                         v
              Indexing worker Lambda
          - отримати appSystemToken з token cache
          - отримати актуальні дані з Jira
          - нормалізувати payload
          - upsert canonical ticket
          - побудувати chunks
          - отримати embeddings
          - атомарно замінити індекс
                         |
                         v
               PostgreSQL + pgvector
                         |
                         v
                 Similarity Search API

```

Forge-плагін не виконує бізнес-логіку синхронізації: він лише конфігурує Jira events і маршрутизує їх до Forge Remote. AWS backend приймає події, працює з Jira API, нормалізує дані та є єдиним компонентом, що має мережевий доступ до PostgreSQL і embedding-провайдера.

## Авторизація AWS backend у Jira API

Forge Invocation Token і Jira OAuth token виконують різні функції:

- `Authorization: Bearer <FIT>` підтверджує, що запит до AWS backend надійшов від Forge і призначений цьому app;
- `x-forge-oauth-system` містить `appSystemToken`, з яким AWS backend викликає Jira REST API як app bot user;
- `app.apiBaseUrl` береться лише з перевіреного FIT; site URL на кшталт `https://example.atlassian.net` не хардкодиться для REST-викликів;
- product events не мають user session, тому для них не використовується `appUserToken`;
- окремий Forge Remote endpoint для user-initiated similarity search має `auth.appUserToken.enabled: true` і scope `read:app-user-token`; його `x-forge-oauth-user` використовується для permission-aware перевірки кандидатів.

System token має обмежений строк дії. Ingress Lambda при кожному валідному Forge invocation оновлює token cache за `installationId`, зберігаючи token, `apiBaseUrl` і `expires_at`. Installation та upgrade lifecycle triggers забезпечують початкове наповнення cache, а hourly scheduled trigger оновлює token під час відсутності Jira issue events. Scheduled trigger не читає Jira issues і не є періодичною звіркою даних.

## Потоки даних

### Налаштування після встановлення

1. Перед deployment вказати URL backend у Forge manifest variable `BACKEND_URL`.
2. Не запускати Jira search для історичних багів і не створювати backfill job.
3. Після встановлення наповнювати сховище лише з Jira issue events.

Історичний баг потрапить до індексу лише тоді, коли його створять або змінять після встановлення плагіна. Це свідоме обмеження першої версії.

### Інкрементальні оновлення

1. Підписатися на Jira issue created, updated і deleted events.
2. Forge маршрутизує event до AWS backend через Forge Remote без обробки payload.
3. Backend перевіряє FIT, звіряє app ID та installation ID, отримує `app.apiBaseUrl`, оновлює token cache значенням із `x-forge-oauth-system` і лише після цього кладе мінімальну команду в чергу.
4. SQS-команда містить `event_type`, `jira_id`, event timestamp, `installation_id` та idempotency key, але не містить FIT, OAuth token або повний Jira payload.
5. Для created/updated worker не довіряє частковому event payload: отримує актуальний system token із cache і читає issue через `GET {app.apiBaseUrl}/rest/api/3/issue/{jira_id}` з явним списком потрібних fields.
6. Якщо Jira повертає `404`, worker виконує ідемпотентний `delete`, оскільки issue міг бути видалений після доставки події.
7. Відкинути issue, якщо він більше не має тип Bug; якщо він раніше існував у локальному сховищі — видалити його.
8. Нормалізувати issue й виконати команду `upsert`.
9. Для deleted виконати команду `delete`, ідентифіковану `jira_id`, без додаткового Jira API request.

Події можуть приходити повторно або не по порядку. Worker приймає update лише тоді, коли Jira `updated_at` не старший за вже збережений запис.

### Конфігурація Jira-полів для MVP

- Bug визначається лише за стабільним Jira issue type ID із обов'язкової environment variable `JIRA_BUG_ISSUE_TYPE_ID`; порівняння за назвою `Bug` не використовується.
- Story Points custom field для MVP не налаштовується і не запитується з Jira API; `tickets.story_points` завжди записується як `NULL`.
- Інші поля запитуються через Jira REST API за стандартними field keys: `summary`, `description`, `issuetype`, `project`, `priority`, `status`, `components`, `labels`, `versions`, `created`, `updated`.

## Уточнення моделі даних

Перед реалізацією потрібно додати міграцію до схеми з такими змінами:

### `tickets`

- `index_status TEXT NOT NULL DEFAULT 'pending'` зі значеннями `pending`, `ready`, `failed`;
- `text_hash TEXT NOT NULL` — hash лише `summary` і нормалізованого `description`;
- `indexed_text_hash TEXT NULL` — `text_hash`, для якого chunks гарантовано актуальні;
- `index_error_code TEXT NULL` — короткий машинний код останньої помилки без чутливих даних;
- наявні `UNIQUE (jira_id)` і `UNIQUE (ticket_key)` залишаються глобальними в єдиній базі.

### `ticket_chunks`

- `ticket_text_hash TEXT NOT NULL` — версія тексту ticket, з якої створено chunk;
- `chunker_version TEXT NOT NULL`;
- `CHECK` для дозволених `chunk_type`, якщо не використовується enum.

`content_hash` у `ticket_chunks` лишається hash конкретного chunk. `ticket_text_hash` захищає від публікації embeddings, побудованих для вже застарілої версії тексту ticket.

## Нормалізація та hash

Один модуль нормалізації використовується для всіх Jira issue events.

Правила:

- Jira ADF description перетворюється на стабільний plain text зі збереженням заголовків, списків і code blocks;
- `null` та відсутнє поле мають однакове канонічне представлення;
- пробіли й переноси рядків нормалізуються;
- масиви `components`, `labels`, `affected_versions` дедуплікуються та стабільно сортуються;
- timestamps переводяться в UTC ISO-8601;
- у hash входять лише поля, що впливають на пошук або подальшу оцінку ризику;
- алгоритм hash — SHA-256 від versioned canonical JSON.

Окремо обчислюються:

- `content_hash` ticket-а;
- `text_hash` із `summary` і нормалізованого `description`;
- `content_hash` кожного chunk;
- `index_configuration = embedding_model + dimensions + chunker_version` як діагностична metadata та migration guard, а не як механізм одночасного зберігання кількох індексів.

Зміна лише `status`, `priority` чи іншого структурованого поля оновлює `tickets`, але не викликає повторну генерацію embeddings, якщо `text_hash` не змінився.

## Chunking

Алгоритм MVP:

- `summary` — один chunk;
- `description` — chunks по 600 tokens;
- overlap — 75 tokens;
- спочатку ділити за структурними межами ADF/абзацами, за tokens — лише якщо блок завеликий;
- не створювати порожні chunks;
- зберігати порядок через `chunk_index`;
- версіонувати будь-яку зміну алгоритму.

Структуровані поля не потрібно механічно дублювати в кожному chunk: вони доступні через join із `tickets`.

## Алгоритм upsert та переіндексації

1. Worker бере команду з черги та відкриває коротку транзакцію.
2. Блокує або upsert-ить ticket за `jira_id` у єдиній базі.
3. Ігнорує застарілу команду за `updated_at`.
4. Якщо канонічний hash не змінився, оновлює `synced_at` і завершує роботу.
5. Якщо змінився лише структурований hash, оновлює ticket без embeddings.
6. Якщо змінився текст, записує ticket зі станом `pending`, commit і генерує chunks/embeddings поза транзакцією, передаючи `text_hash` у job.
7. Після генерації відкриває нову транзакцію, блокує ticket і ще раз перевіряє, що його `text_hash` дорівнює hash job-а.
8. Якщо ticket уже новіший, результат job-а відкидається.
9. Якщо hash актуальний, worker атомарно замінює всі chunks цього ticket, встановлює `indexed_text_hash` і `index_status = 'ready'`.
10. Після вичерпання retry записує `failed` та відправляє команду в DLQ.

Такий optimistic check прибирає race condition, коли повільна embedding-відповідь для старої версії приходить після нового Jira update.

### Full reindex у MVP

Full reindex є destructive operation і виконується в maintenance mode:

1. Призупинити indexing worker; нові Jira events залишаються в SQS.
2. В одній транзакції видалити всі `ticket_chunks`, очистити `indexed_text_hash` і перевести всі tickets у `pending`.
3. Перебудувати chunks та embeddings для зафіксованої конфігурації індексу.
4. Публікувати кожен ticket у пошуку лише після встановлення `indexed_text_hash = text_hash` та `index_status = 'ready'`.
5. Після завершення відновити worker і обробити накопичені events.

Під час full reindex search API повертає `503 index_rebuild_in_progress`; частково перебудований індекс користувачам не показується. Одночасне зберігання старої й нової версій, безперервний rollout індексу та rollback без повторної побудови не входять до MVP.

## Видалення

- Команда `delete` видаляє ticket за `jira_id`; chunks видаляються через `ON DELETE CASCADE`.
- Повторне видалення успішно завершується, навіть якщо запису вже немає.
- Логи та DLQ не повинні містити description або повний Jira payload.

## Пошукові індекси та запит

### Структуровані індекси

- B-tree: `(project_key, status)`;
- B-tree: `(updated_at DESC)`;
- GIN: `components`, `labels`, `affected_versions` — після перевірки query plan;
- B-tree: `(index_status)` для операційного backlog/retry.

### Векторний індекс

- один HNSW з `vector_cosine_ops` для зафіксованої embedding-моделі;
- створювати індекс у початковій міграції; зміну моделі виконувати лише окремою migration та destructive full reindex;
- контролювати autovacuum/autoanalyze і виконувати `ANALYZE` після масової локальної переіндексації;
- параметри MVP: `m = 16`, `ef_construction = 64`, `hnsw.ef_search = 40`.

Приблизний HNSW-пошук може застосувати filter після сканування ANN-кандидатів і повернути замало результатів. Початковий варіант — підтримувана версія `pgvector` з iterative index scans та контрольованим overfetch.

### Правила similarity search

1. Backend виконує пошук у єдиній PostgreSQL базі.
2. Використовуються лише tickets з `index_status = 'ready'` та `indexed_text_hash = text_hash`.
3. Усі chunks відповідають єдиній зафіксованій `embedding_model/dimensions/chunker_version` конфігурації.
4. До ANN search застосовуються потрібні project/status/component/version filters.
5. Backend отримує 30 кандидатів, відкидає результати з cosine similarity нижче `0.70` і агрегує chunks до ticket за максимальною similarity.
6. Перед поверненням результатів backend перевіряє доступ до кандидатів через Jira API від імені поточного користувача та повертає не більше 10 доступних tickets.
7. API повертає ticket key, summary, score, matched excerpt і структуровані поля, але не сам embedding.

## API backend

Мінімальні endpoints:

- `POST /v1/ingestion/tickets:batch-upsert`;
- `POST /v1/ingestion/tickets:batch-delete`;
- `POST /v1/search/similar-bugs`.

Admin reindex не має HTTP endpoint і не доступний через Forge Remote або Function URL. Він запускається оператором через AWS CLI як IAM-захищений direct invoke окремої admin Lambda. Admin Lambda переводить систему в maintenance mode та ставить команди переіндексації в SQS.

Для ingestion:

- перевіряти підпис, audience, app ID, expiry та installation ID у Forge Invocation Token;
- вимагати `x-forge-oauth-system` для product/lifecycle/scheduled trigger endpoints і ніколи не використовувати його для автентифікації самого AWS endpoint;
- брати Jira API base URL лише з `app.apiBaseUrl` перевіреного FIT;
- обмежити body size і batch size;
- використовувати idempotency key як SHA-256 від `installation_id + event_type + jira_id + event_timestamp`;
- повертати `202 Accepted` після надійного запису в чергу;
- не приймати database identifier або connection string від caller.

## Retry та backpressure

- Jira `429`/`5xx`: exponential backoff із jitter і підтримкою `Retry-After`;
- embedding API `429`/`5xx`: retry на рівні job, batch size зменшується за потреби;
- PostgreSQL transient errors: обмежений retry;
- invalid payload або стабільна `4xx`: без нескінченних повторів, DLQ із кодом причини;
- окремі concurrency limits для Jira, embeddings і PostgreSQL;
- максимальна кількість спроб та retention DLQ задаються конфігурацією;
- replay DLQ має залишатися ідемпотентним.

Параметри SQS/Lambda для MVP:

- SQS batch size: `1`;
- indexing worker timeout: `120` секунд;
- SQS visibility timeout: `720` секунд;
- source queue `maxReceiveCount`: `5`;
- DLQ retention: `14` днів;
- indexing worker SQS maximum concurrency: `5`. Reserved concurrency не задається через Lambda quota акаунта; обмеження застосовується на event source mapping.

## Безпека та приватність

- PostgreSQL має публічний endpoint і відкритий `5432/tcp` для IPv4, оскільки Lambda поза VPC не має стабільної egress IP. Це прийнятне лише для dev/MVP без production-даних.
- TLS для всіх з'єднань, шифрування storage і backups.
- Згенерований 30-символьний password зберігається в AWS Secrets Manager і не потрапляє в код або Lambda environment variables. Автоматична ротація для MVP не налаштована.
- Короткоживучі Jira system tokens зберігаються окремо від application secrets у DynamoDB token cache з encryption at rest і TTL за `exp`; таблиця не містить Jira issue data.
- Forge Remote перевіряє FIT на кожному запиті.
- Backend використовує один статично налаштований database connection; caller не керує назвою бази чи credentials.
- Мінімальні Jira scopes і manifest egress permissions.
- Не логувати summary/description, embeddings, OAuth/FIT tokens та повні payloads.
- Не включати OAuth/FIT tokens у SQS message attributes/body або DLQ; у черзі зберігаються лише ідентифікатори та метадані події.
- Усі AWS-дані MVP розміщуються в `eu-central-1`; перенесення бази між регіонами не підтримується.
- Через обмеження AWS free-tier акаунта automated backups RDS для MVP зберігаються 1 день.
- Запити від користувача на пошук мають поважати його Jira permissions; системний індекс не повинен розкривати issue, яке користувач не може бачити.

Для MVP backend отримує більше ANN-кандидатів, перевіряє їх через Jira API від імені поточного користувача та повертає лише доступні issues.

## Етапи реалізації

### Етап 0. Підготувати зафіксовану архітектуру

Результат:

- створені AWS resources відповідно до зафіксованого MVP runtime;
- створений OpenAI project і secret;
- підготовлена одна PostgreSQL база та migrations;
- оновлений документ схеми даних.

### Етап 1. Інфраструктура і schema migrations

Результат:

- dev/staging PostgreSQL з `pgcrypto` і `vector`;
- repeatable migrations;
- DynamoDB token cache з encryption at rest і TTL;
- CDK stack із VPC у двох AZ без NAT Gateway, public RDS для dev/MVP, Lambda поза VPC, secrets і connection pooling.

### Етап 2. Backend ingestion

Результат:

- Forge Remote endpoint із FIT validation;
- приймання `appSystemToken`, оновлення token cache та отримання актуального issue через Jira API;
- batch API, queue і DLQ;
- idempotent canonical ticket upsert/delete.

### Етап 3. Нормалізація, chunking та embeddings

Результат:

- versioned normalizer/chunker;
- embedding client із batching, retry та rate limits;
- race-safe atomic index replacement;
- стани `pending/ready/failed`;
- IAM-захищена admin Lambda для запуску reindex через AWS CLI.

### Етап 4. Forge event routing і backend event processing

Результат:

- Forge manifest із маршрутизацією created/updated/deleted events до Remote без бізнес-логіки;
- manifest variable `BACKEND_URL` без історичного імпорту;
- обов'язкова конфігурація `JIRA_BUG_ISSUE_TYPE_ID`; Story Points лишається `NULL`;
- коректна обробка Bug → non-Bug.

### Етап 5. Similarity Search API

Результат:

- генерація query embedding;
- ANN search зі структурованими filters;
- chunk-to-ticket aggregation;
- permission-aware filtering;
- стабільний response contract для майбутнього risk-analysis модуля.

### Етап 6. Rollout

Результат:

- runbooks для provider outage, DLQ replay і локального full reindex;
- staged rollout: internal deployment → pilot → production.

## Рекомендована послідовність pull requests

1. ADR: одна база без tenant-логіки, зафіксована embedding-конфігурація та permission filtering.
2. PostgreSQL migrations та repository layer.
3. Canonical Jira mapper, hash і chunker.
4. Ingestion API, FIT validation, queue/DLQ.
5. Indexing worker та embedding client.
6. Forge event configuration та маршрутизація до Remote.
7. Backend issue event processing і delete flow.
8. Similarity Search API.
9. IAM-захищена admin Lambda, reindex через AWS CLI і production runbooks.

Кожен PR має містити міграції/контракти й оновлення документації, що відповідають його зміні.

## Критерії готовності

- Після встановлення не запускається імпорт історичних Jira-багів.
- Повторна доставка однієї події не створює дублікатів.
- Після created/updated event баг стає доступним у пошуку.
- Видалений баг або issue, що перестав бути Bug, зникає з індексу.
- Старі або повторні події не можуть повернути застарілу версію даних.
- Помилка embeddings не публікує частково оновлений індекс і може бути безпечно повторена.
- Усі SQL-запити виконуються в єдиній налаштованій базі, а пошук не показує issue без Jira-доступу користувача.

## Обмеження MVP

- Підтримується до 50 000 збережених багів у backend.
- Нормалізований description обрізається до 50 000 символів перед chunking.
- Підтримується лише одна активна конфігурація індексу; зміна embedding-моделі, dimensions або chunker потребує maintenance window, schema migration і destructive full reindex.
- Індексується лише issue type, заданий через `JIRA_BUG_ISSUE_TYPE_ID`; адміністративне налаштування кількох issue types не підтримується.
- Story Points не інтегрується та зберігається як `NULL`.
- Регіональна міграція даних не підтримується.
- OpenAI EU data residency і Zero Data Retention не є вимогами MVP.
- Один backend deployment обслуговує одну Jira installation; підключення кількох installations до одного backend не підтримується.

## Офіційні технічні посилання

- [Forge Remote essentials](https://developer.atlassian.com/platform/forge/remote/essentials/)
- [Calling Atlassian app APIs from a remote](https://developer.atlassian.com/platform/forge/remote/calling-product-apis/)
- [Forge endpoint authentication](https://developer.atlassian.com/platform/forge/manifest-reference/endpoint/)
- [Forge permissions and external egress](https://developer.atlassian.com/platform/forge/manifest-reference/permissions/)
- [Jira events for Forge](https://developer.atlassian.com/platform/forge/events-reference/jira/)
- [Jira issue search REST API](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-search/)
- [OpenAI `text-embedding-3-small`](https://developers.openai.com/api/docs/models/text-embedding-3-small)
- [OpenAI embeddings guide](https://developers.openai.com/api/docs/guides/embeddings)
