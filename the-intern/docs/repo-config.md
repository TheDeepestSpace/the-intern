# Per-repo config: `.the-intern/config.yaml`

One file per repo configures what the-intern does for it. It is read **only
from the repo's default branch**, so a PR cannot change it until it is merged.
Each key belongs to one feature and is validated by that feature; unknown
top-level keys are errors (fail closed).

```yaml
version: 1

# Cross-repo scheduled jobs (docs/repo-schedules.md). The repo must also be in
# agentic.yaml `repo_schedules.repos`.
schedules:
  - name: urban-generator
    cron: '0 3 * * *'
    prompt_file: .the-intern/prompts/urban-generator.md
    timeout: 120m
    access: read/write

# Fly.io access for dispatched agents (docs/fly-broker.md). The org must also
# be registered for this repo in agentic.yaml `fly.orgs`. No `fly:` key = no
# Fly access at all.
fly:
  org: my-fly-org          # Fly org slug
  app_prefix: tbgwaf       # optional; default: the repo name. PR apps are <prefix>-pr-<N>[-suffix]
```

| Key | Reader | Notes |
| --- | --- | --- |
| `version` | all | must be `1` |
| `schedules` | `scripts/repo-schedules.js` (hourly collector) | list of jobs, same fields as the old `jobs:` list |
| `fly` | worker `/fly/register` (`worker/src/fly.js`) | `org` (required), `app_prefix` (optional); other keys are errors |

## Migrating from `.the-intern/schedules.yaml`

Move the `jobs:` list under `schedules:` and delete the old file:

```yaml
# before: .the-intern/schedules.yaml      # after: .the-intern/config.yaml
version: 1                                 version: 1
jobs:                                      schedules:
  - name: daily                              - name: daily
    ...                                        ...
```

The collector still reads `schedules.yaml` when `config.yaml` is absent, with
a deprecation warning in its log. Once `config.yaml` exists, `schedules.yaml`
is ignored.
