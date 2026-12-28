# Разработчик dev-3 · подключение к Планеру через Codex на Windows

Рабочая ветка — [dev-3](https://github.com/Tuma58/planner_pegas/tree/dev-3). Ответственный — `tarasovea1986-ops`. Для подключения агентом используйте [файл для Codex](Codex-Windows-dev-3.md). Целевая ветка для проверки изменений — `main`.

Разработка ведётся в отдельной папке `planner_pegas-dev-3`. Существующую папку `Planner-Agent` с подключением к API оставьте на месте. Для клонирования, тестов и первого знакомства токен Планера и доступ к VPS не нужны.

## 1. Подготовьте компьютер

Установите [Git для Windows](https://git-scm.com/download/win), [GitHub CLI](https://cli.github.com/), [Node.js LTS](https://nodejs.org/en/download) версии 22.13 или новее и [Codex для Windows](https://developers.openai.com/codex/app/windows/). Откройте новое обычное окно PowerShell. Выполняйте блоки по порядку. При ошибке остановитесь и передайте текст ошибки без секретов.

```powershell
git --version
gh --version
node --version
npm.cmd --version
gh auth status
```

Если GitHub ещё не подключён, выполните следующую команду и самостоятельно подтвердите вход на github.com в обычном браузере.

```powershell
gh auth login --hostname github.com --git-protocol https --web
```

Проверьте активную учётную запись и права.

```powershell
$login = gh api user --jq .login
if ($LASTEXITCODE -ne 0 -or $login -ine 'tarasovea1986-ops') { throw 'Проверьте аккаунт GitHub. Ожидается tarasovea1986-ops' }
$push = gh api repos/Tuma58/planner_pegas --jq .permissions.push
if ($LASTEXITCODE -ne 0) { throw 'Не удалось прочитать права репозитория' }
Write-Host "GitHub $login | push = $push"
if ($push -ne 'true') { Write-Warning 'Доступно чтение. До подтверждения Write не отправляйте изменения.' }
```

При `push = false` можно клонировать доступный репозиторий и запускать локальные тесты. Проверьте [запрос на Write №34](https://github.com/Tuma58/planner_pegas/issues/34), примите приглашение GitHub под `tarasovea1986-ops` и повторите проверку. Перед push нужен результат `true`. Если уже подключено несколько аккаунтов, выберите нужный командой `gh auth switch --hostname github.com --user tarasovea1986-ops` и повторите проверку. Не передавайте коды входа агенту.

## 2. Получите рабочую ветку

Для первой установки выполните следующий блок. Используйте один и тот же профиль Windows для PowerShell и Codex.

```powershell
$project = Join-Path $HOME 'planner_pegas-dev-3'
if (Test-Path -LiteralPath $project) { throw 'Папка существует. Используйте вариант для существующей копии.' }
git clone --branch dev-3 https://github.com/Tuma58/planner_pegas.git "$project"
if ($LASTEXITCODE -ne 0) { throw 'Клонирование прервано' }
Set-Location -LiteralPath $project
```

Если в этой папке уже есть репозиторий, выполните вместо клонирования следующий блок. При локальных изменениях сохраните работу и согласуйте дальнейшие действия. Не удаляйте существующую папку.

```powershell
Set-Location -LiteralPath "$HOME\planner_pegas-dev-3" -ErrorAction Stop
$origin = git remote get-url origin
if ($origin -notin @('https://github.com/Tuma58/planner_pegas.git','https://github.com/Tuma58/planner_pegas','git@github.com:Tuma58/planner_pegas.git')) { throw 'Проверьте репозиторий' }
if (git status --porcelain) { throw 'Есть локальные изменения' }
git fetch origin
if ($LASTEXITCODE -ne 0) { throw 'Не удалось прочитать GitHub' }
if ((git branch --show-current) -ne 'dev-3') { throw 'Это другая ветка. Выберите отдельную папку.' }
if ((git rev-list --count origin/dev-3..HEAD) -ne '0') { throw 'Сохраните локальные коммиты и согласуйте обновление.' }
git merge --ff-only origin/dev-3
if ($LASTEXITCODE -ne 0) { throw 'Локальная и удалённая ветки разошлись' }
git branch --set-upstream-to=origin/dev-3 dev-3
```

## 3. Проверьте проект

```powershell
git status -sb
git log -1 --oneline
git config --get user.name
git config --get user.email
Test-Path .\AGENTS.md
Test-Path .\docs\dev-3\knowledge.md
(Get-Location).Path
```

Ожидаются `dev-3...origin/dev-3` и два результата `True`. Перед первым коммитом проверьте имя и email автора. Для публичного репозитория можно взять адрес noreply из настроек GitHub и указать его только в этой копии через `git config --local user.email` с адресом в кавычках.

В корне свежей копии установите зависимости и проверьте тесты. В существующей копии учитывайте, что npm ci пересоздаёт node_modules.

```powershell
npm.cmd ci
if ($LASTEXITCODE -ne 0) { throw 'Проверьте установку зависимостей' }
node --test test/access.test.mjs test/unified-fleet.test.mjs
npm.cmd test
```

## 4. Откройте папку в Codex

1. Войдите в Codex под своей учётной записью. Если приложение предлагает настроить изолированную среду Windows, выполните настройку.
2. В боковой панели проектов нажмите «+» для добавления проекта и выберите локальную папку. Если кнопка скрыта, раскройте боковую панель. В диалоге выбора вставьте путь, выведенный командой `(Get-Location).Path`.
3. Выберите корень `planner_pegas-dev-3`, содержащий AGENTS.md и package.json. Откройте новый локальный чат в этом проекте. Выберите работу в существующей папке, ветка dev-3. Если открылась другая ветка, приостановите задачу.
4. Отправьте первое сообщение.

> Работаем только на чтение. Покажи путь к проекту, репозиторий, текущую ветку и её upstream. Прочитай AGENTS.md и docs/dev-3/knowledge.md. Объясни, откуда график получает прицеп, почему в подборе может отсутствовать номер и какие проверки нужны. Не меняй файлы, не делай push и не подключайся к продакшену.

Убедитесь, что ответ указывает dev-3, origin/dev-3 и конкретные файлы Планера. Если Codex открыл другой проект, начните новый чат в правильной папке. Инструкции загружаются при старте сеанса.

## 5. Каждая следующая задача

Из корня проекта проверьте ветку, состояние файлов, открытые PR и отставание от main.

```powershell
git status -sb
git fetch origin
git rev-list --left-right --count HEAD...origin/dev-3
git rev-list --left-right --count HEAD...origin/main
gh pr list --repo Tuma58/planner_pegas --head dev-3 --state open
```

Левое число показывает собственные коммиты, правое — отсутствующие локально. При чистой dev-3 сначала выполните `git merge --ff-only origin/dev-3`. Если после этого main опережает dev-3, согласуйте с агентом перенос изменений через `git merge origin/main` в dev-3. При конфликте запросите разбор. Не применяйте принудительную отправку.

Перед отправкой повторите проверку логина и прав из раздела 1. До правок согласуйте план. После проверки diff и тестов поручите агенту сделать коммит только файлов задачи и отправить его командой `git push origin dev-3`. Если PR уже открыт, он обновится. Иначе создайте [Pull Request из dev-3 в main](https://github.com/Tuma58/planner_pegas/compare/main...dev-3). Проверьте вкладку Files changed. Передайте руководителю ссылку и результаты тестирования. Оставьте ветку dev-3 после слияния.

[Правила Codex](../../AGENTS.md) · [Карта процессов](knowledge.md) · [Документация GitHub CLI](https://cli.github.com/manual/gh_auth_login) · [Как Codex читает AGENTS.md](https://developers.openai.com/codex/guides/agents-md/)
