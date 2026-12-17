#!/usr/bin/env node
// CSV rows in, one render per row out, through POST /renders/batch. Writes a results CSV with each row's render ID
// or the reason it was rejected.
//
//   node batch-from-csv.mjs products.csv --template tpl_... --format feed_4x5 [--duration 10] [--wait]
//
// Node 18+, no dependencies. Key from VIDPLATE_API_KEY. See README.md for the CSV columns.
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'

export const DEFAULT_BASE_URL = 'https://api.vidplate.app/v1'
/** POST /renders/batch limits from the OpenAPI document: up to 500 items and 2,000 outputs per request. */
export const MAX_ITEMS = 500
export const MAX_OUTPUTS = 2000
const FINAL = new Set(['completed', 'failed', 'cancelled', 'expired'])

// ---------- CSV ----------

export function parseCsv(text) {
    const rows = []
    let row = [], field = '', quoted = false
    text = text.replace(/^﻿/, '')
    for (let i = 0; i < text.length; i++) {
        const c = text[i]
        if (quoted) {
            if (c === '"' && text[i + 1] === '"') { field += '"'; i++ }
            else if (c === '"') quoted = false
            else field += c
        } else if (c === '"') quoted = true
        else if (c === ',') { row.push(field); field = '' }
        else if (c === '\n' || c === '\r') {
            if (c === '\r' && text[i + 1] === '\n') i++
            row.push(field); rows.push(row); row = []; field = ''
        } else field += c
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row) }
    const [header = [], ...body] = rows.filter((r) => r.some((v) => v.trim() !== ''))
    return body.map((r) => Object.fromEntries(header.map((h, i) => [h.trim(), r[i] ?? ''])))
}

const csvCell = (v) => { const s = v === null || v === undefined ? '' : String(v); return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s }
export const toCsv = (columns, rows) => [columns.join(','), ...rows.map((r) => columns.map((c) => csvCell(r[c])).join(','))].join('\n') + '\n'

// ---------- rows to batch items ----------

/**
 * Column headers are your template's field names. A suffix says how to send the value:
 *   HEADLINE            text (sent as-is)
 *   PRICE:number        a number
 *   SHOW_TERMS:boolean  true/false, yes/no, 1/0
 *   PRODUCT_SHOT:upload { "upload_id": "upl_..." } (from POST /uploads)
 *   PRODUCT_SHOT:asset  { "asset_id": "ast_..." } (Asset Library, needs the assets:read scope)
 * Empty cells are left out, so the template's own default applies. The id column becomes external_id.
 */
export function rowToItem(row, idColumn = 'id') {
    const fields = {}
    for (const [header, raw] of Object.entries(row)) {
        if (header === idColumn) continue
        const value = raw.trim()
        if (value === '') continue
        const [name, kind = 'text'] = header.split(':')
        if (kind === 'number') fields[name] = Number(value)
        else if (kind === 'boolean') fields[name] = /^(true|yes|1)$/i.test(value)
        else if (kind === 'upload') fields[name] = { upload_id: value }
        else if (kind === 'asset') fields[name] = { asset_id: value }
        else if (kind === 'text') fields[name] = raw
        else throw new Error(`Unknown column type "${kind}" in "${header}". Use text, number, boolean, upload or asset.`)
    }
    return { external_id: row[idColumn], fields }
}

/** Splits items into requests under both API limits (items and outputs). */
export function chunk(items, outputsPerItem) {
    const size = Math.max(1, Math.min(MAX_ITEMS, Math.floor(MAX_OUTPUTS / Math.max(1, outputsPerItem))))
    const chunks = []
    for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size))
    return chunks
}

/** Same rows, same key: re-running after a timeout replays the first response for 24 hours instead of rendering twice. */
export const chunkIdempotencyKey = (prefix, templateId, rowIds) =>
    `${prefix}-${createHash('sha256').update(`${templateId}\n${rowIds.join('\n')}`).digest('hex').slice(0, 40)}`

// ---------- HTTP ----------

export function api({ apiKey, baseUrl = DEFAULT_BASE_URL, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), maxRetries = 3 }) {
    if (!apiKey) throw new Error('Set VIDPLATE_API_KEY to a vpk_test_... or vpk_live_... key.')
    return async function call(method, path, { body, idempotencyKey } = {}) {
        for (let attempt = 0; ; attempt++) {
            const headers = { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' }
            if (body !== undefined) headers['Content-Type'] = 'application/json'
            if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey
            const res = await fetchImpl(`${baseUrl.replace(/\/$/, '')}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
            const json = await res.json().catch(() => ({}))
            if (res.ok) return json
            const code = json.error?.code
            // Retry rate limits and server errors (safe: the Idempotency-Key is the same). Never retry a used-up quota.
            const retryable = (res.status === 429 && code === 'too_many_requests') || res.status >= 500
            if (retryable && attempt < maxRetries) {
                await sleep(Math.min(60, Number(res.headers.get('retry-after')) || 2 ** attempt) * 1000)
                continue
            }
            const err = new Error(`${res.status} ${code ?? ''}: ${json.error?.message ?? 'request failed'} (request ${json.error?.request_id ?? 'unknown'})`)
            err.status = res.status
            err.code = code
            throw err
        }
    }
}

// ---------- main ----------

export async function run(argv = process.argv.slice(2), env = process.env, { log = console.log, fetchImpl = fetch, sleep, pollIntervalMs = 5000 } = {}) {
    const { values, positionals } = parseArgs({
        args: argv, allowPositionals: true,
        options: {
            template: { type: 'string' }, format: { type: 'string' }, duration: { type: 'string' }, outputs: { type: 'string' },
            'id-column': { type: 'string', default: 'id' }, out: { type: 'string', default: 'results.csv' },
            'key-prefix': { type: 'string', default: 'csv' }, wait: { type: 'boolean', default: false },
        },
    })
    const csvFile = positionals[0]
    if (!csvFile) throw new Error('Usage: node batch-from-csv.mjs rows.csv --template tpl_... --format <format key> [--duration <seconds>]')
    const templateId = values.template || env.VIDPLATE_TEMPLATE_ID
    if (!templateId) throw new Error('Pass --template tpl_... or set VIDPLATE_TEMPLATE_ID (GET /templates lists yours).')

    let outputs
    if (values.outputs || env.VIDPLATE_OUTPUTS) outputs = JSON.parse(values.outputs || env.VIDPLATE_OUTPUTS)
    else {
        const format = values.format || env.VIDPLATE_FORMAT
        if (!format) throw new Error("Pass --format (one of the template version's format keys) or --outputs '[...]'.")
        const duration = values.duration || env.VIDPLATE_DURATION_SECONDS
        outputs = [{ format, ...(duration ? { duration_seconds: Number(duration) } : {}) }]
    }

    const idColumn = values['id-column']
    const rows = parseCsv(await readFile(csvFile, 'utf8'))
    if (rows.length === 0) throw new Error(`${csvFile} has no rows.`)
    const seen = new Set()
    for (const [i, row] of rows.entries()) {
        const id = (row[idColumn] ?? '').trim()
        if (!id) throw new Error(`Row ${i + 2} has no "${idColumn}" value. Every row needs a unique ID.`)
        if (seen.has(id)) throw new Error(`Row ID "${id}" appears twice. IDs must be unique: they become external_id and the idempotency keys.`)
        seen.add(id)
    }

    const call = api({ apiKey: env.VIDPLATE_API_KEY, baseUrl: env.VIDPLATE_API_BASE_URL || DEFAULT_BASE_URL, fetchImpl, ...(sleep ? { sleep } : {}) })
    const items = rows.map((row) => rowToItem(row, idColumn))
    const chunks = chunk(items, outputs.length)
    log(`${items.length} row(s) in ${chunks.length} request(s) of up to ${chunks[0].length}.`)

    const results = []
    for (const [n, part] of chunks.entries()) {
        const key = chunkIdempotencyKey(values['key-prefix'], templateId, part.map((item) => item.external_id))
        const batch = await call('POST', '/renders/batch', {
            body: { template_id: templateId, template_version: 'latest', defaults: { outputs }, items: part, allow_partial: true },
            idempotencyKey: key,
        })
        log(`Batch ${n + 1}/${chunks.length} ${batch.id}: ${batch.accepted_count} accepted, ${batch.rejected_count} rejected.`)
        for (const result of batch.items ?? []) {
            const item = part[result.index]
            results.push({
                row_id: item.external_id, batch_id: batch.id, status: result.status,
                render_id: result.render?.id ?? '', render_status: result.render?.status ?? '',
                error_code: result.error?.code ?? '', error_message: result.error?.message ?? '', error_param: result.error?.param ?? '',
                download_urls: '',
            })
        }
    }

    if (values.wait) {
        // Polls each accepted render in turn. For large runs, prefer a render.completed webhook.
        for (const result of results.filter((r) => r.status === 'accepted')) {
            let render = { status: result.render_status }
            while (!FINAL.has(render.status)) {
                render = await call('GET', `/renders/${result.render_id}`)
                if (!FINAL.has(render.status)) await (sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(pollIntervalMs)
            }
            result.render_status = render.status
            if (render.status === 'completed') {
                const files = await call('GET', `/renders/${result.render_id}/outputs?expires_in=86400`)
                result.download_urls = (files.data ?? []).map((o) => o.download_url).join(' ')
            }
            log(`  ${result.row_id}: ${render.status}`)
        }
    }

    const columns = ['row_id', 'status', 'render_id', 'render_status', 'batch_id', 'error_code', 'error_message', 'error_param', 'download_urls']
    await writeFile(values.out, toCsv(columns, results))
    const accepted = results.filter((r) => r.status === 'accepted').length
    log(`Wrote ${values.out}: ${accepted} accepted, ${results.length - accepted} rejected.`)
    return { results, chunks: chunks.length }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    run().catch((err) => {
        console.error(`Error: ${err.message}`)
        process.exitCode = 1
    })
}
