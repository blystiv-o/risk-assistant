У першому функціоналі точкою входу є production error: error-analyzer забирає помилку, нормалізує її, формує fingerprint, аналізує через AI та створює/оновлює Jira ticket. Новий модуль працює у протилежному напрямку: користувач планує зміну → система аналізує історичні дефекти → попереджає, що потенційно може зламатися.
Historical Bug Risk Analyzer
1. Загальний опис
   Historical Bug Risk Analyzer — компонент системи, який аналізує нові Jira tickets та історичну базу дефектів з метою виявлення:
   пов'язаних історичних bugs;
   областей системи з підвищеним ризиком regression;
   типових причин попередніх проблем;
   сценаріїв, які доцільно дослідити або протестувати перед завершенням нової функціональності.
   Основна ідея полягає не лише у пошуку схожих Jira issues.
   Система повинна відповісти на питання:
   Які проблеми вже виникали у суміжній функціональності та що варто перевірити, враховуючи майбутню зміну?
   Наприклад, створюється ticket:
   Title:
   Support appointment synchronization from Xtime and DMS
   Description:
   Appointments should be pulled from two external systems and merged in EvenFlow.
   Система може визначити такі області:
   Appointment Synchronization;
   DMS Integration;
   Xtime;
   Appointment Matching;
   Deduplication.
   Після цього вона знаходить історичні defects, пов'язані з цими областями, аналізує їх root cause та формує потенційні regression risks.

2. Високорівнева схема
   Приблизно так:
   ┌────────────────────────────┐
   │ 1. Jira Ticket Draft       │
   │                            │
   │ Title                      │
   │ Description                │
   │ Components / Labels        │
   └─────────────┬──────────────┘
   │
   ▼
   ┌────────────────────────────┐
   │ 2. Ticket Context Analyzer │
   │                            │
   │ Extracts:                  │
   │ - functionality            │
   │ - entities                 │
   │ - integrations             │
   │ - components               │
   │ - expected changes         │
   └─────────────┬──────────────┘
   │
   ▼
   ┌────────────────────────────┐
   │ 3. Historical Bug Search   │
   │                            │
   │ Jira Bug Knowledge Base    │
   │ + Semantic Search          │
   │ + Metadata Search          │
   └─────────────┬──────────────┘
   │
   ▼
   ┌────────────────────────────┐
   │ 4. Related Bug Ranking     │
   │                            │
   │ Calculates relevance       │
   │ score for each bug         │
   └─────────────┬──────────────┘
   │
   ▼
   ┌────────────────────────────┐
   │ 5. AI Risk Analyzer        │
   │                            │
   │ - studies previous bugs    │
   │ - groups risk areas        │
   │ - explains relationship    │
   │ - generates test ideas     │
   └─────────────┬──────────────┘
   │
   ▼
   ┌────────────────────────────┐
   │ 6. Jira Recommendation UI │
   │                            │
   │ Related Bugs               │
   │ Risk Areas                 │
   │ Suggested Investigations   │
   └────────────────────────────┘
   Важлива відмінність від твого існуючого flow: там fingerprint використовується для того, щоб повторне виникнення тієї ж production error оновлювало існуючий Jira issue, а не створювало новий. Тут же шукаються не обов'язково однакові, а функціонально або причинно пов'язані historical defects.

3. Jira Ticket Draft
   Аналіз запускається не одразу після відкриття Create Ticket.
   Для початку система повинна мати достатньо контексту.
   Мінімально:
   Title: required
   Description: required
   Додатково можна використовувати:
   Issue Type
   Component
   Labels
   Affected Service
   Integration
   Epic
   Linked Issues
   Наприклад:
   Title:
   Support dual appointment synchronization

Description:
Appointments should be pulled from Xtime and DMS.
The system should identify the same appointment and prevent duplicates.

Component:
Appointment Sync

Labels:
xtime
dms
Після введення достатнього опису може з'явитися:
✨ Historical risks found
або:
Analyze Related Bugs
Для першої версії я б залишив кнопку — так легше контролювати поведінку системи і демонструвати її в дисертації.

4. Ticket Context Analyzer
   Перший AI-компонент не шукає bugs.
   Спочатку він перетворює текст Jira ticket у структурований context.
   Наприклад:
   {
   "functionalAreas": [
   "Appointment Synchronization",
   "Appointment Deduplication"
   ],
   "entities": [
   "Appointment"
   ],
   "integrations": [
   "Xtime",
   "DMS"
   ],
   "operations": [
   "Pull",
   "Match",
   "Merge"
   ],
   "potentiallyAffectedComponents": [
   "Appointment Pull",
   "External ID Matching"
   ]
   }
   Тобто з тексту:
   Pull appointments from Xtime and DMS.
   агент має зрозуміти не лише слова Xtime та DMS, але й те, що змінюється:
   multi-source appointment synchronization
   Саме цей context використовується для подальшого пошуку.

5. Historical Bug Knowledge Base
   Для кожного історичного Jira bug система бажано зберігає структуроване представлення.
   Наприклад:
   issue:
   key: EF-1521

title:
Duplicate appointment created during DMS pull

description:
...

component:
Appointment Sync

integrations:
- Dealertrack

entities:
- Appointment

operations:
- Pull
- Matching

root_cause:
Different external identifiers were used
for the same appointment.

resolution:
Added additional appointment matching logic.

affected_files:
- appointment-pull.service.ts
- appointment-matcher.ts

severity:
high

recurrence_count:
7
Не всі поля обов'язково мають існувати в Jira.
Частину можна отримувати безпосередньо з ticket, а частину — один раз згенерувати AI під час індексації історичної bug database.

6. Пошук кандидатів
   Я б не відправляв агенту всю Jira bug database.
   Спочатку окремий retrieval-компонент знаходить, наприклад:
   Top 20 potentially related bugs
   Для пошуку можна комбінувати:
   Semantic similarity — наскільки зміст нового ticket схожий на bug.
   Component similarity — чи зачіпають вони однакові компоненти.
   Integration similarity — чи використовують ті самі DMS/API/integrations.
   Entity similarity — Appointment, Customer, Vehicle, RO тощо.
   Root-cause similarity — чи схожі технічні причини bugs.

7. Relevance Score
   Для визначення того, наскільки історичний bug BB пов'язаний із новим ticket TT, можна використати:
   R(B,T)=wsS+wcC+wiI+weE+wrRCR(B,T)= w_sS+ w_cC+ w_iI+ w_eE+ w_rRC
   де всі значення знаходяться в діапазоні:
   0≤x≤10 \leq x \leq 1
   Що означає кожна частина
   SS — Semantic Similarity
   Наскільки Title + Description двох tickets схожі за змістом.
   Наприклад:
   New:
   Prevent duplicate appointments during Xtime/DMS synchronization

Old:
Duplicate appointment created during Dealertrack pull
Текст різний, але сенс досить близький.
Може бути:
S=0.83S=0.83
CC — Component Similarity
Чи працюють tickets з однаковою частиною системи.
Наприклад:
New: Appointment Sync
Old: Appointment Sync
тоді:
C=1C=1
Якщо компоненти частково пов'язані:
C=0.5C=0.5
II — Integration Similarity
Наскільки збігаються зовнішні системи.
Наприклад:
New:
Xtime + Dealertrack

Old:
Dealertrack
Тоді може бути:
I=0.5I=0.5
EE — Entity / Flow Similarity
Чи працюють tickets із однаковими business entities або flows.
Наприклад:
Entity:
Appointment

Operations:
Pull
Match
Create
Якщо збіг значний:
E=0.8E=0.8
RCRC — Root Cause Context Similarity
Чи може root cause історичного бага мати значення для нової зміни.
Наприклад старий bug:
Appointment duplicate was caused by different external IDs.
А новий ticket додає ще одне джерело appointment IDs.
Тоді:
RC=0.9RC=0.9
8. Ваги
   Коефіцієнти ww визначають важливість кожного сигналу.
   Наприклад:
   ws=0.30w_s=0.30 wc=0.20w_c=0.20 wi=0.15w_i=0.15 we=0.20w_e=0.20 wr=0.15w_r=0.15
   При цьому:
   ws+wc+wi+we+wr=1w_s+w_c+w_i+w_e+w_r=1
   Тобто semantic similarity дає 30% фінального score, component — 20% і т.д.
   Наприклад:
   S=0.8S=0.8 C=1C=1 I=0.5I=0.5 E=0.9E=0.9 RC=0.7RC=0.7
   Отримаємо:
   R=0.3(0.8)+0.2(1)+0.15(0.5)+0.2(0.9)+0.15(0.7)R= 0.3(0.8)+ 0.2(1)+ 0.15(0.5)+ 0.2(0.9)+ 0.15(0.7) R=0.80R=0.80
   Тобто:
   80% relevance
   Ці ваги не обов'язково мають бути саме такими. Навпаки, для дисертації цікаво експериментально визначити, яка комбінація дає найкращий результат.

9. Фільтрація
   Не варто передавати AI всі знайдені bugs.
   Наприклад:
   related_bug_search:
   max_candidates: 20
   minimum_relevance: 0.45

ai_analysis:
max_bugs: 10

high_relevance: 0.75
medium_relevance: 0.55
Тобто:
0.75–1.00 → High
0.55–0.74 → Medium
0.45–0.54 → Low
<0.45     → ignore

10. AI Risk Analyzer
    Після retrieval AI отримує:
    New Jira Ticket

+

10 найбільш релевантних historical bugs
І вже тут починається головна частина функціоналу.
AI має визначити:
What historical problems are relevant?

Why are they relevant?

What common patterns exist?

Which parts of the new functionality may be risky?

What should developers investigate?

What should QA regression-test?

11. Групування bugs у Risk Areas
    Наприклад знайдено:
    EF-101
    Duplicate appointment after pull

EF-212
Appointment duplicated because external ID changed

EF-351
Same appointment received from two integrations

EF-523
Wrong appointment matched after reschedule
AI може зрозуміти, що EF-101, EF-212 та EF-351 фактично представляють одну область:
Appointment identity and deduplication
А EF-523:
Appointment matching after changes
Тобто user отримує не хаотичні 20 Jira links, а 2 осмислені risk areas.

12. Risk Score
    Для кожної Risk Area можна окремо розраховувати ризик.
    Наприклад:
    Risk(A)=∑i=1nRi×Si×Fi∑i=1nRiRisk(A)= \frac{ \sum_{i=1}^{n} R_i \times S_i \times F_i }{ \sum_{i=1}^{n} R_i }
    де:
    AA — risk area.
    RiR_i — relevance історичного bug до нового ticket.
    SiS_i — severity цього bug.
    FiF_i — frequency / recurrence factor.

Наприклад є три historical bugs:
Bug
Relevance
Severity
Frequency
EF-101
0.9
1.0
0.8
EF-212
0.8
0.8
0.7
EF-351
0.75
1.0
0.9

Якщо багато дуже релевантних, серйозних і повторюваних bugs стосуються однієї області, Risk Score буде високим.
Це означає:
Не те, що нова функція точно міститиме bug.
А:
Історичні дані показують, що ця частина системи вже була джерелом дефектів і новий ticket зачіпає подібну логіку.
Це дуже важливе формулювання.

13. Confidence Score
    Я б ще відділив Risk від Confidence.
    Наприклад система може сказати:
    Risk: High
    Confidence: Low
    Це означає:
    система бачить потенційно серйозний risk, але має мало історичних evidence.
    Confidence можна рахувати як:
    Conf=αRmax+βRavg+γCoverageConf = \alpha R_{max} + \beta R_{avg} + \gamma Coverage
    де:
    RmaxR_{max} — relevance найкращого знайденого bug.
    RavgR_{avg} — середній relevance відібраних bugs.
    Coverage — скільки незалежних evidence підтримують висновок.
    Наприклад:
    1 weakly related bug
    → Low Confidence.
    А:
    5 strongly related historical bugs
    with similar root causes
    → High Confidence.

14. Приклад результату
    UI може показувати:
    Historical Risk Analysis
    HIGH RISK
    Appointment Deduplication
    Three historical defects were identified involving duplicate appointments during synchronization.
    Related issues
    EF-101 — Duplicate appointment after DMS pull
    Relevance: 91%
    EF-212 — External appointment ID mismatch
    Relevance: 84%
    EF-351 — Same appointment received from two integrations
    Relevance: 79%
    Why this may be relevant
    The new ticket introduces multiple appointment sources. Previous defects occurred when the same appointment had different identifiers in different systems.
    Suggested investigation
    Verify how the system identifies that Xtime and DMS appointments represent the same appointment.
    Suggested regression cases
    Same appointment exists in Xtime and DMS.

Same appointment has different external IDs.

Appointment date changes only in Xtime.

Appointment is removed from one system but remains in another.

One integration temporarily becomes unavailable.

MEDIUM RISK
Appointment Status Synchronization
Previous defects show that appointment status may become inconsistent when one integration does not provide the expected status.
Suggested investigation
Verify precedence rules when different systems return different appointment statuses.

15. Suggested System Prompt
    Приблизно в стилі prompt з твого першого функціоналу:
    You are a historical software defect analysis agent.

Analyze a proposed software change using only the supplied
Jira ticket and historical defect evidence.

Your objective is not to identify duplicate tickets.

Identify historical defects that may reveal regression risks
for the proposed functionality.

For each identified risk:

1. Explain which historical bugs support the conclusion.
2. Explain why they are relevant to the new change.
3. Identify the potentially affected functionality.
4. Suggest investigation steps.
5. Suggest regression scenarios.

Never claim that a regression will occur.

Distinguish:
- observed historical evidence;
- inferred potential risks;
- suggested investigations.

Do not invent Jira issues, root causes or system behavior.

If historical evidence is insufficient, explicitly state that
no reliable risk conclusion can be made.

Return:
- related issues;
- risk areas;
- risk level;
- confidence;
- evidence;
- suggested investigation;
- suggested regression scenarios.
  Це добре корелює з підходом твого існуючого AI, де агент теж має відрізняти observed facts від hypotheses і знижувати confidence, якщо evidence недостатньо.

16. Загальний lifecycle
    Повний flow я б описав так:
1. User starts creating a Jira ticket.

2. User enters Title and Description.

3. Historical Bug Risk Analyzer receives the draft.

4. Ticket Context Analyzer extracts:
    - functionality;
    - integrations;
    - entities;
    - affected components;
    - operations.

5. Retrieval Engine searches the historical Jira bug database.

6. Relevance Score is calculated for candidate bugs.

7. Low-relevance bugs are removed.

8. Top-K bugs are provided to the AI Risk Analyzer.

9. AI groups historical bugs into common Risk Areas.

10. For each Risk Area the system generates:
    - explanation;
    - evidence;
    - risk level;
    - confidence;
    - investigation recommendations;
    - regression scenarios.

11. User reviews the result.

12. User can open or link relevant historical Jira issues.

13. Jira ticket creation continues normally.

17. Приклад конфігурації
    Можна навіть мати окрему конфігурацію:
    historical_bug_analysis:

enabled: true

trigger:
require_title: true
require_description: true
min_description_length: 50

retrieval:
candidate_limit: 30
analysis_limit: 10
minimum_relevance: 0.45

relevance_weights:
semantic_similarity: 0.30
component_similarity: 0.20
integration_similarity: 0.15
entity_similarity: 0.20
root_cause_similarity: 0.15

relevance_levels:
high: 0.75
medium: 0.55
low: 0.45

output:
related_bugs: true
relationship_explanation: true
risk_areas: true
regression_scenarios: true
investigation_steps: true
confidence: true

18. Що тут можна використати саме для дисертації
    Тут я бачу три окремі частини методу, які вже можна нормально описувати академічно:
    New Change→Context Extraction→Historical Bug Retrieval→Risk Analysis→Regression Recommendations\boxed{ New\ Change \rightarrow Context\ Extraction \rightarrow Historical\ Bug\ Retrieval \rightarrow Risk\ Analysis \rightarrow Regression\ Recommendations }
    Тобто результатом алгоритму є не просто:
    "EF-123 схожий на новий ticket на 83%"
    а:
    Historical evidence
    ↓
    Potential risk area
    ↓
    Explanation
    ↓
    Suggested investigation
    ↓
    Regression test scenarios
    І це, на мою думку, є найважливішим моментом для твоєї роботи: similarity search є лише проміжним механізмом, а сам функціонал — це аналіз ризику майбутньої зміни на основі накопиченої історії дефектів.
    Для дипломного/дисертаційного опису назву я б дав щось на кшталт «Метод контекстного аналізу історичних дефектів для прогнозування областей регресійного ризику програмних змін». Це значно краще передає суть, ніж Related Bugs Agent.

