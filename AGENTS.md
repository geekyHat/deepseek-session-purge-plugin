# Session Purge maintenance

- Preserve existing user changes.
- Every plugin update is a new release. Run `npm run version:bump` once per
  update (1.1.0 → 1.2.0 → 1.3.0), keep the client and package versions in sync,
  and record the changes in CHANGELOG.md. Do not increment on application startup.
- Run `npm test` before handing off changes. Purge tests must use temporary
  fixtures only, never real DSH session directories.
