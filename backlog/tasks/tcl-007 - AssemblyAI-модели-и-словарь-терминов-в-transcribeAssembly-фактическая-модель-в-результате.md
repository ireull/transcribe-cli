---
id: TCL-007
title: >-
  AssemblyAI: модели и словарь терминов в transcribeAssembly, фактическая модель
  в результате
status: Done
assignee:
  - '@claude'
created_date: '2026-12-05T07:36:00Z'
updated_date: '2026-12-05T09:27:00Z'
labels:
  - assembly
dependencies: []
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Оркестратор отправлял запрос в AssemblyAI без speech_models: дефолт аккаунта (universal-3-5-pro) не знает русского, и русские записи молча распознавала universal-2 — в расшифровках несуществующие слова (Q&A 03.12.2026). transcribeAssembly не умел передать ни список моделей, ни словарь терминов и не сообщал, какой моделью запись распознана. Задача оркестратора — OGG-009.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 Опции speechModels и keyterms уходят в запрос как speech_models и keyterms_prompt; не переданы — в запросе их нет, поведение прежнее
- [x] #2 В результате speechModel — модель из speech_model_used
- [x] #3 Тесты на тело запроса и поле результата; npm test зелёный
- [x] #4 Версия 1.25.0; CLAUDE.md описывает опции
- [x] #5 Ветка влита в master и опубликована в npm — по отдельному ок
<!-- AC:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
- Ветка feat/assembly-speech-models-keyterms (коммит 5cd708c, запушена): опции speechModels и keyterms в transcribeAssembly, speechModel в результате, версия 1.25.0, тесты 132/132. CLI и обёртки engine.js опции не выставляют — поведение прежнее.
- Проверено вживую через оркестратор (OGG-009): запись 76 минут и короткий клип, модель assemblyai-stt-3-7, запрос со словарём принят.
- Ревью code-reviewer (sonnet): критичного нет; учтено — null вместо списка не роняет запрос после загрузки аудио, опции проверены порознь.
- Ждёт решения: влить ветку в master — CI сразу опубликует 1.25.0 в npm.

- Влито в master и опубликовано 05.12.2026: CI-run 47503719475, коммит 5cd708c, версия 1.25.0 в npm. Оркестратор поднял зависимость и задеплоен (OGG-009).
<!-- SECTION:NOTES:END -->

## Final Summary

<!-- SECTION:FINAL_SUMMARY:BEGIN -->
- transcribeAssembly принимает speechModels и keyterms и возвращает speechModel — модель, которая распознала запись на самом деле.
- Поведение CLI и вызовов без новых опций прежнее.
- Версия 1.25.0 опубликована в npm; оркестратор на ней работает.
<!-- SECTION:FINAL_SUMMARY:END -->
