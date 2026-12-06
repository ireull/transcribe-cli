---
id: TCL-006
title: "Автопубликация в npm из GitHub Actions (Trusted Publishing)"
status: Done
assignee:
  - '@claude-opus'
created_date: '2026-10-19'
updated_date: '2026-10-19'
labels:
  - 'release'
  - 'ci'
dependencies: []
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Публиковать может только владелец пакета (ireull) со своей машины, поэтому 1.22.0 месяц лежит невыпущенной
(в npm последняя 1.21.0 от 18.09). Сделать: workflow на push в master — тесты, затем `npm publish`, если версии
из package.json ещё нет в npm; вход через Trusted Publishing (OIDC), без токенов; CLAUDE.md про новый порядок.
Первым выйдет 1.23.0 — вместе с ней и невыпущенная 1.22.0.
<!-- SECTION:DESCRIPTION:END -->

## Final Summary

<!-- SECTION:FINAL_SUMMARY:BEGIN -->
- `.github/workflows/publish.yml`: push в master → `npm ci` + `npm test` → `npm publish`, если версии ещё нет в npm;
  публикация — в отдельном job без `npm ci`, только у него `id-token: write`, и только из master.
- Проверено локально: тесты из чистого клона, обе ветки проверки версии, `npm publish --dry-run` без node_modules
  даёт те же 14 файлов, что опубликованная 1.21.0.
- CLAUDE.md: публикация автоматическая, неопубликованная версия в master = релиз, workflow привязан к настройке npm.
- На npmjs.com заведён Trusted Publisher (`ireull/transcribe-cli`, `publish.yml`, разрешён `npm publish`), статус
  Valid. Первый релиз через CI — 1.23.0 (вместе с 1.22.0), с provenance; без настройки job падал с E404.
<!-- SECTION:FINAL_SUMMARY:END -->
