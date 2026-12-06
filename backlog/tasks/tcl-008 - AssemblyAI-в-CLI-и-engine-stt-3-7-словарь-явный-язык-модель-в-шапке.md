---
id: TCL-008
title: 'AssemblyAI в CLI и engine: stt-3-7, словарь, явный язык, модель в шапке'
status: Done
assignee:
  - '@claude'
created_date: '2026-12-06T13:26:00Z'
updated_date: '2026-12-06T14:18:00Z'
labels:
  - assembly
dependencies: []
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Базу знаний (5 расшифровок 04.12) transcribe-cli сделал на старой universal-2: CLI не передаёт speech_models и keyterms_prompt, AssemblyAI берёт дефолт аккаунта, русский уходит на universal-2 (ошибок примерно вдвое больше, чем у assemblyai-stt-3-7). При autoLang language_detection выбирает один язык на файл, и universal-2 пересказывает английскую речь по-русски (два интервью). Разбор: stt-bench/rec/artifacts-2026-12-04.md.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 CLI (transcribe.js) и engine.js (transcribeToUtterances, transcribeFile) шлют speech_models [assemblyai-stt-3-7, universal-2] и keyterms_prompt (копия прод-словаря); оба переопределяются конфигом
- [x] #2 Язык AssemblyAI по умолчанию выбран замером stt-3-7 (language_code ru против language_detection) на интервью Екатерины; явный язык пользователя работает
- [x] #3 В шапке Markdown строка > Модель: <speech_model_used>; предупреждение, если русскую запись распознала universal-2
- [x] #4 Правило обрывков 1–3 слов для AssemblyAI оценено по согласию спикеров со stt-3-7; включено только при росте согласия
- [x] #5 Тесты на всё перечисленное, npm test зелёный; версия, CLAUDE.md, README обновлены
- [x] #6 Замены после распознавания (ASSEMBLY_REPLACEMENTS) и перенос обрывков в ядре за опциями: в transcribeAssembly по умолчанию выкл (прод без изменений), в CLI и engine вкл; конфиг расширяет и выключает; тесты с отрицательными случаями
<!-- AC:END -->

## Implementation Plan

<!-- SECTION:PLAN:BEGIN -->
1. Замер языка stt-3-7 на клипе Екатерины (ru против language_detection), ≤ $0.20. 2. Оценка правила обрывков по runs aai_u2/aai37_kt. 3. Код: модели и словарь в engine.js по умолчанию, конфиг-переопределения, язык, модель в шапке, предупреждение. 4. Тесты, версия 1.26.0, CLAUDE.md, README. 5. Без коммита.
<!-- SECTION:PLAN:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Сделано в рабочем дереве, версия 1.26.0 (коммит и пуш — координатор; закрыть после публикации CI). npm test 171/171.
- vocabulary.js: модели [assemblyai-stt-3-7, universal-2], копия прод-словаря (98 терминов, лимиты 200 фраз / 6 слов), замены: Offer Studio (оф/офф, дефис или пробел), Хормози, LinkedIn (линкедын, линкдин), Q&A, Claude Code (раньше Claude), Claude (с «в клоде»). Только целые слова; «Клодина», «оферта», «офер», «линкедынщик», «Куала-Лумпур», «кодекс» не трогаются; «Клод Моне» → «Claude Моне» — известное ограничение. Шаблон, совпадающий с пустой строкой, отклоняется; ошибка правила называет его from.
- engine.js: встроенные модели, словарь и замены уходят только для ru или при автоопределении; null — встроенные, массив — ровно он при любом языке, [] — не слать; extraReplacements поверх. Правила проверяются до конвертации и загрузки. Модель в шапке «> Модель: …» после длительности; assembleMarkdown({ title, duration }) байт-в-байт как раньше. Предупреждение, если русскую запись распознала universal-2.
- transcribeAssembly (assembly.js): mergeFragments и replacements по умолчанию выключены — прод на ^1.25.0 без изменений.
- Язык: language_detection только при autoLang и assemblyAutoLang. Авто в UI без assemblyAutoLang — ru (меню и быстрый режим без -l), устаревший cfg.lang не используется; подсказка в сводке опций и на экране «Окружение». Замер (stt-3-7, клип Екатерины 08:00–14:40): ru и автоопределение дали 519/522 английских слов латиницей, автоопределение выбрало ru с уверенностью 0,62.
- Конфиг: assemblySpeechModels / assemblyKeyterms / assemblyReplacements = null (встроенные), assemblyExtraReplacements, assemblyAutoLang. Неверное правило — ошибка один раз при сборке опций (isConfigError), до любой конвертации.
- Обрывки: до 3 слов без знака на конце (знак перед кавычкой или скобкой тоже конец), следующий спикер начинается со строчной буквы (цифра — не строчная), его реплика длиннее 3 слов (без каскадов). Согласие спикеров u2 со stt-3-7: 98,28→98,63 % (Phoenix, 86 переносов) и 98,44→98,90 % (интервью 06.12, 24); на stt-3-7 срабатывает 0–6 раз на запись. Включено.
- Пять замен расшифровок базы перерендерены финальным кодом: stt-bench/rec/kb-replacements (manifest.json, manifest.md).
<!-- SECTION:NOTES:END -->

## Final Summary

<!-- SECTION:FINAL_SUMMARY:BEGIN -->
- 1.26.0 вышла в npm через CI.
- CLI и сервис по умолчанию распознают русскую речь моделью stt-3-7 со словарем терминов; английская речь остается английской.
- Обрывки из 1–3 слов переносятся к следующей реплике, термины нормализуются таблицей замен.
- В шапке расшифровки видна модель, при откате на universal-2 выводится предупреждение.
<!-- SECTION:FINAL_SUMMARY:END -->
