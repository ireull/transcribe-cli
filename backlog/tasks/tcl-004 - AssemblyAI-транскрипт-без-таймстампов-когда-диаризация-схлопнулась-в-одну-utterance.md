---
id: TCL-004
title: "AssemblyAI: транскрипт без таймстампов, когда диаризация схлопнулась в одну utterance"
status: Done
assignee:
  - '@claude'
created_date: '2026-09-19'
updated_date: '2026-09-19'
labels:
  - 'assembly'
  - 'bug'
dependencies: []
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
На записи 3ч (Live. Прожарка LinkedIn, ru) AssemblyAI вернул `speaker_labels: true`, но ровно ОДНУ utterance на весь
файл и одного спикера. `assembleMarkdown` с `merge:true` склеил её в один блок — весь транскрипт вышел стеной текста
с единственным таймстампом `[00:20]`. Разрезание исходника пополам не помогает: каждая половина даёт тот же дефект.
Сделать: при схлопнувшейся диаризации падать на `GET /v2/transcript/{id}/paragraphs` (тот же job, без повторной
оплаты) и рендерить блок на абзац; при одном спикере не склеивать и не печатать метку `**Speaker A**`.
<!-- SECTION:DESCRIPTION:END -->

## Final Summary

<!-- SECTION:FINAL_SUMMARY:BEGIN -->
- `isDiarizationCollapsed` (assembly.js): один спикер И реплики реже одной в минуту на записи от 2 минут; оба порога
  binding, закрыты граничными тестами.
- Фоллбэк берёт абзацы того же уже оплаченного job'а (`calls.submit === 1` в тесте); подмена только если абзацев
  строго больше И они покрывают ≥90% текста — частичный ответ не срезает оплаченный транскрипт.
- Склейка в `assembleMarkdown` ограничена окном `MERGE_MAX_SPAN_S = 60` вместо выключения при одном спикере: чинит и
  схлопнувшийся AssemblyAI, и пофразовый Deepgram, не раздувая вход саммаризатора.
- Метка `**Speaker A**` не печатается, если спикер один и имени нет (breaking для внешних парсеров markdown — отмечено
  в CLAUDE.md); `diarizationFallback` проброшен до `transcribeFile`, CLI предупреждает.
- Проверено на настоящем ответе того job'а: 1 utterance → 249 абзацев → 74 блока с таймстампами (было 1).
<!-- SECTION:FINAL_SUMMARY:END -->
