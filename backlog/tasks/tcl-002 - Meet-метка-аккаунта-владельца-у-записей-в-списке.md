---
id: TCL-002
title: "Meet: метка аккаунта-владельца у записей в списке"
status: Done
assignee:
  - '@claude-fable'
created_date: '2026-09-16'
updated_date: '2026-09-16'
labels:
  - 'meet'
  - 'ui'
dependencies: []
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Записи с нескольких Google-аккаунтов (расшарены на один SA) в списке неотличимы. Показать цветную метку
аккаунта перед именем, сводку «Аккаунты: …» над списком, включить аккаунт в строку поиска.
<!-- SECTION:DESCRIPTION:END -->

## Final Summary

<!-- SECTION:FINAL_SUMMARY:BEGIN -->
- `collectRecordings` проставляет `account` из `owners` (у ярлыка — владельца цели); `accountLabel` режет gmail до имени ящика.
- Список Meet: цветная выровненная метка `[account]` и строка «Аккаунты: a ×N, b ×M» — только если аккаунтов больше одного.
- Поиск в списке находит и по аккаунту (`londeren 09`).
- Тесты на account/accountLabel/describeCounts; README/CLAUDE.md; bump 1.20.0.
<!-- SECTION:FINAL_SUMMARY:END -->
