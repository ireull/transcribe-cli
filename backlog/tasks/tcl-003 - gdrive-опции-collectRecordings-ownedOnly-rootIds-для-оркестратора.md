---
id: TCL-003
title: "gdrive: опции collectRecordings ownedOnly/rootIds для оркестратора"
status: Done
assignee:
  - '@claude-fable'
created_date: '2026-09-18'
updated_date: '2026-09-18'
labels:
  - 'meet'
  - 'gdrive'
  - 'api'
dependencies: []
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Оркестратор (orkestrator-gg, OAuth под thegrowglobal.pro) опрашивал одну папку по ID и с 11.09 не видел записей из
«Google Meet/<встреча>/»; к тому же импортировал удалённый в 1.19.0 `listRecordings`. Нужен общий поиск по всем
Meet-папкам аккаунта, но только своим (OAuth видит и чужие расшаренные), плюс явный корень из конфига.
<!-- SECTION:DESCRIPTION:END -->

## Final Summary

<!-- SECTION:FINAL_SUMMARY:BEGIN -->
- `collectRecordings(drive, limit, { ownedOnly, rootIds })`: `'me' in owners` в запросах корней и медиа, ярлыки при
  ownedOnly не берутся; явные корни по ID добавляются к найденным по имени, недоступный ID — ошибка.
- `getMeetRecordings` прокидывает опции; тесты; CLAUDE.md про публичный API gdrive.js; bump 1.21.0.
<!-- SECTION:FINAL_SUMMARY:END -->
