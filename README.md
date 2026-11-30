# actual-curator

Hands-off categorization and tagging for [Actual Budget](https://actualbudget.org).

Bank imports land in Actual with a payee, a memo and no category. actual-curator keeps every new
transaction categorized and tagged within one run (15 minutes by default), and asks you only about
the rows it is unsure of. Each answer becomes an Actual rule, so it never asks about that payee again.

```
new row in Actual
   │
   ├─ an Actual rule matches ───────────────► category (from the rule) + tags + #auto
   │
   ├─ classifier ≥ threshold (0.95) ────────► category + tags + #auto
   │
   └─ classifier unsure ────────────────────► tags + #auto #review   (no category)
                                                   │
                         you answer (in Actual or through the API)
                                                   │
                                                   ▼
                                  category set, #review removed, rule created
```

- **Tags on every row** (`#kids`, `#recurring`, `#essential`, …) in the notes, after the bank memo,
  never replacing it. Slice spend across categories; filter in Actual's UI.
- **Rules from answers, not from guesses.** Your answers become rules at once. A machine answer
  becomes a rule only after three identical confident answers for the payee, and is deleted if you
  later correct one of its rows.
- **Auditable.** Every decision, with the classifier's probabilities and the row's previous
  category and notes, goes to a monthly JSONL log before anything is written.
- **An HTTP API for assistants** (n8n, Node-RED, an LLM agent): search, net spend and income
  reports, the review queue with top-3 candidates, set a category, manage rules.
  See [`openapi.yaml`](openapi.yaml).

## Quick start

### Docker Compose

```bash
curl -O https://raw.githubusercontent.com/shaiu/actual-curator/main/docker-compose.example.yml
curl -o .env https://raw.githubusercontent.com/shaiu/actual-curator/main/.env.example
mv docker-compose.example.yml docker-compose.yml
# edit .env: ACTUAL_SERVER_URL, ACTUAL_PASSWORD, ACTUAL_SYNC_ID, CURATOR_TOKEN, one model key
docker compose up -d
curl localhost:5007/v1/health
```

Set `DRY_RUN=true` first: every decision is logged (`GET /v1/decisions`) and nothing is written.

### Home Assistant

Actual Curator is also a Home Assistant app (formerly called an add-on).

[![Open your Home Assistant instance and show the add app repository dialog with this repository URL pre-filled.](https://my.home-assistant.io/badges/supervisor_add_addon_repository.svg)](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https%3A%2F%2Fgithub.com%2Fshaiu%2Factual-curator)

Or add `https://github.com/shaiu/actual-curator` by hand (**Settings → Apps → Install app → ⋮ →
Repositories**) and install **Actual Curator**. The app is a thin wrapper over the same image; see
[`actual_curator/DOCS.md`](actual_curator/DOCS.md).

### From source

```bash
npm ci
node --env-file=.env src/main.ts      # Node 24+
npm run check                         # typecheck + tests
```

## Classifiers

| `CLASSIFIER_PROVIDER` | Confidence | Notes |
|---|---|---|
| `openrouter-jev` (default) | Calibrated probabilities from a typed decision model ([Jev](https://openrouter.ai/docs/guides/community/jev)) | Cheapest and fastest in our test |
| `anthropic` | The model's own estimate | Claude Haiku by default |
| `openai-compatible` | The model's own estimate | OpenAI, Groq, OpenRouter, or a local Ollama |

Self-reported confidence is less reliable than calibrated probabilities; with those providers,
watch the dry-run log before trusting the threshold. The default threshold (0.95) comes from a test
on 300 real, already-categorized rows; see
[`docs/notes/jev-spike.md`](docs/notes/jev-spike.md).

## Monthly budget

Besides categorizing, the curator runs a monthly envelope budget in Actual. You save a plan
(fixed bills, variable categories, set-asides, income sources); then `/v1/budget` can propose how to
fund the month, apply it after approval, move money between categories, and report pace and alerts
(income landed, a transfer that did not arrive, a category going off track, rows to review). Every
number is computed in code, so an assistant only quotes and applies it. Requests take shekels;
responses give agorot with a formatted string. See [`openapi.yaml`](openapi.yaml) for the routes.

The plan can also look ahead. A plan line can change by calendar month (`byMonth`) or run only between two months
(`from`, `until`); an income source can be expected only in some months; and the plan can name a `floor`, an amount to
keep in reserve (there is no default floor). From that, `GET /v1/budget/forecast` shows the plan month by month for a
year, `GET /v1/budget/year` shows what each line plans, has budgeted and has spent so far, and `GET /v1/budget/afford`
answers whether a cost fits: first from the line's own envelope, then from other lines' slack, then from the year without
going below the floor. `POST /v1/budget/earmarks` sets the money aside for a yes, after checking it again, so two people
cannot be promised the same money; `POST /v1/budget/earmarks/:id/close` frees it. The curator returns every figure the
answer needs (what is left, the room, the uncovered amount); the assistant does no arithmetic.

## Configuration

Everything is environment variables (listed in [`.env.example`](.env.example)) plus one YAML
vocabulary file (`$DATA_DIR/curator.yaml`, created from
[`config/curator.example.yaml`](config/curator.example.yaml) on first start): tags and their
meanings, category hints, payees whose name says nothing (payment apps, standing orders) and the
memo patterns that identify them instead.

To start from a YNAB history, `scripts/bootstrap-rules.ts` proposes payee → category rules from a
YNAB export (payees with at least 2 rows and 90% agreement) and creates them through the API.

## Privacy

The payee, memo, amount, account name and date of each row are sent to the classifier provider
you configure. Nothing else leaves the host. To keep everything local, point `openai-compatible` at
a local model. The API is protected by a bearer token and is meant for a LAN or tailnet, not the
internet.

## Prior art

[sakowicz/actual-ai](https://github.com/sakowicz/actual-ai) categorizes uncategorized Actual rows
with an LLM on a schedule and marks its guesses in notes; actual-curator borrows that convention.
It differs in using calibrated confidence, tagging every row, learning rules from answers, exposing
an API an assistant can review through, and shipping as a Home Assistant app.

## License

MIT
