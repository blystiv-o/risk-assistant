# Risk Assistant

MVP Forge Remote застосунку для індексації Jira Bug у AWS та синхронної
оцінки regression risks на сторінці Jira issue.

## Поточний development environment

- Forge app зареєстрований у Developer Space `jira-qa-automatios`.
- App встановлений у Jira на `qa-automation-dev.atlassian.net`.
- AWS stack: `RiskAssistantDev`, регіон `eu-central-1`.
- Forge ingress перевіряє FIT, кешує system token у DynamoDB і кладе
  санітизовані Jira events у SQS без OAuth/FIT токенів.

## Forge

Маніфест надсилає в AWS backend:

- створення, оновлення та видалення Jira issue;
- створення, зміну та видалення worklog (Time Spent впливає на Historical Impact);
- встановлення й major upgrade застосунку;
- погодинний виклик для оновлення короткоживучого system token.

Модуль `jira:issuePanel` додає дію **Risk assessment**. Панель викликає окрему
Lambda через Forge `invokeRemote` з user token; Lambda перевіряє доступ
користувача, шукає схожі баги в pgvector і формує структурований результат.

Для повторного deploy:

```sh
nvm use
export BACKEND_URL="$(aws cloudformation describe-stacks \
  --region eu-central-1 \
  --stack-name RiskAssistantDev \
  --query 'Stacks[0].Outputs[?OutputKey==`BackendUrl`].OutputValue' \
  --output text)"
export BACKEND_URL="${BACKEND_URL%/}"
export RISK_API_URL="$(aws cloudformation describe-stacks \
  --region eu-central-1 \
  --stack-name RiskAssistantDev \
  --query 'Stacks[0].Outputs[?OutputKey==`RiskAssessmentUrl`].OutputValue' \
  --output text)"
export RISK_API_URL="${RISK_API_URL%/}"
forge lint
forge deploy --environment development
```

## AWS

```sh
nvm use
npm install
npm run build
AWS_REGION=eu-central-1 npm run cdk:deploy
```

## Оцінка релевантності пошуку

Dev-only Lambda `risk-assistant-dev-search-evaluation` повертає сирі результати
pgvector-пошуку для розмічених запитів з `test/fixtures/search-relevance.json`,
без порогу similarity і без LLM. Деталі та формат fixture описані в
`docs/add-calculations/story3-search-relevance.md`.

```sh
npm run eval:search -- --candidates  # топ-20 багів по кожному запиту для розмітки
npm run eval:search                  # таблиці precision / recall для всіх варіантів
```
