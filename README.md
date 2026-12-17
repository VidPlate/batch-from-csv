# Batch renders from a CSV with the VidPlate API

One CSV row in, one render out. `batch-from-csv.mjs` reads a CSV, turns each row into an item of `POST /renders/batch` for one of **your own** templates (VidMotion video or VidCanvas static), sends them in requests under the API's limits, and writes `results.csv` with each row's render ID or the reason it was rejected. Add `--wait` to poll each render and put its download links in the results.

- `allow_partial: true`: valid rows are created, invalid rows come back as `rejected` with the field at fault, and one bad row never blocks the others.
- Chunked at the API maximum: 500 items and 2,000 outputs per request (so 250 rows per request with 8 outputs each).
- An `Idempotency-Key` per request made from the row IDs in it: run the same CSV again within 24 hours (after a timeout, say) and you get the first responses back, not a second set of renders.
- Each row's `id` becomes the render's `external_id`, so you can find it later (`GET /renders?external_id=...`).

Node 18 or newer, no dependencies.

## Prerequisites

- A VidPlate API account and a **test key** (`vpk_test_...`). Server side only: the API refuses browser requests.
- A **Browser Node** online: a Windows or Mac computer with a graphics card, signed in at `https://vidplate.app/render-node` in Chrome or Edge with a node login from the console, tab left open. Renders run there and wait as `waiting_for_node` while none is online. More nodes render more at once. See [Set up a Browser Node](https://vidplate.app/developers/docs/browser-nodes).
- A template of your own. VidPlate does not supply templates: you design them and choose which fields the API fills.
- Enough allowance. Each created render uses one from your daily render limit (Starter 250, Growth 1,000, Scale 2,500 a day). The free [Sandbox](https://vidplate.app/developers/docs/sandbox) has 50 watermarked renders and 10 video minutes **in total**, so try a CSV of a few rows there.

## The CSV

The first row is the header. One column is the row ID (`id` by default, `--id-column` to change it); every other column is one of your template's field names (see `GET /templates/{template_id}/versions/{version}/schema`). A suffix says how to send the value:

| Header | Sent as |
| --- | --- |
| `HEADLINE` | text, as written |
| `PRICE:number` | a number |
| `SHOW_TERMS:boolean` | `true` for true, yes or 1; otherwise false |
| `PRODUCT_SHOT:upload` | `{ "upload_id": "upl_..." }`, a ready upload from `POST /uploads` |
| `PRODUCT_SHOT:asset` | `{ "asset_id": "ast_..." }`, an Asset Library file (key needs `assets:read`) |

Empty cells are left out, so the template's default applies. Keep personal data out of IDs: they are stored as `external_id`.

```csv
id,HEADLINE,SUBLINE,PRODUCT_SHOT:upload
sku-1001,"Now £19","Replace these columns with your template's field names",upl_...
```

## Run

```sh
export VIDPLATE_API_KEY=vpk_test_...      # or: node --env-file=.env ... (Node 20.6+)
cp products.example.csv rows.csv          # then edit it

# A static template, one PNG per row
node batch-from-csv.mjs rows.csv --template tpl_... --format feed_4x5

# A video template: add one of the version's durations, and wait for the links
node batch-from-csv.mjs rows.csv --template tpl_... --format story_9x16 --duration 10 --wait

# Several outputs per row
node batch-from-csv.mjs rows.csv --template tpl_... --outputs '[{"format":"feed_4x5"},{"format":"story_9x16"}]'
```

| Flag | Environment | Notes |
| --- | --- | --- |
| | `VIDPLATE_API_KEY` | Required |
| | `VIDPLATE_API_BASE_URL` | Optional. Default `https://api.vidplate.app/v1` |
| `--template` | `VIDPLATE_TEMPLATE_ID` | Required |
| `--format` | `VIDPLATE_FORMAT` | A format key of the template version |
| `--duration` | `VIDPLATE_DURATION_SECONDS` | Video only |
| `--outputs` | `VIDPLATE_OUTPUTS` | JSON array, instead of `--format`/`--duration` (up to 8) |
| `--id-column` | | Default `id` |
| `--out` | | Default `results.csv` |
| `--key-prefix` | | Default `csv`. Change it to send the same rows again as new renders |
| `--wait` | | Poll each accepted render and add `download_urls` (links last 24 hours) |

Expected output (IDs will differ):

```
3 row(s) in 1 request(s) of up to 500.
Batch 1/1 bat_6729c0a1b2c3d4e5f6a7b8d1: 2 accepted, 1 rejected.
Wrote results.csv: 2 accepted, 1 rejected.
```

`results.csv` columns: `row_id, status, render_id, render_status, batch_id, error_code, error_message, error_param, download_urls`.

Re-running with the **same rows but changed values** inside 24 hours reuses the key with a different body, which the API refuses with `409 idempotency_key_reused`. Use a new `--key-prefix` (for example the date) when you mean to render again. Rate limits (`429 too_many_requests`) and server errors are retried with the same key; a used-up quota (`quota_exceeded`, `video_minutes_exceeded`) stops the run. For big runs, prefer a `render.completed` webhook to `--wait`.

## Test (offline)

```sh
npm test
```

The tests run the script against a local mock of the API (`test/mock-vidplate.mjs`, response shapes from the OpenAPI document), including a 1,203-row CSV split into 500, 500 and 203. They never call the real API.

## Links

- Batches: https://vidplate.app/developers/docs/renders#batch
- Catalogue video guide: https://vidplate.app/developers/docs/catalogue-video-api
- API reference: https://vidplate.app/developers/docs/reference
- OpenAPI: https://api.vidplate.app/v1/openapi.json

MIT licence. See `LICENSE`.
