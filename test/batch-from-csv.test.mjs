// Offline tests against a local mock of the API (test/mock-vidplate.mjs). No real API calls.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startMockVidPlate } from './mock-vidplate.mjs'
import { MAX_ITEMS, chunk, chunkIdempotencyKey, parseCsv, rowToItem, run } from '../batch-from-csv.mjs'

const FIXTURE = fileURLToPath(new URL('./fixtures/three-rows.csv', import.meta.url))
const tmp = () => mkdtemp(join(tmpdir(), 'apix-kit-csv-'))

test('parses quoted CSV and maps typed columns to field values', async () => {
    const rows = parseCsv(await readFile(FIXTURE, 'utf8'))
    assert.equal(rows.length, 3)
    const item = rowToItem(rows[0])
    assert.deepEqual(item, {
        external_id: 'sku-1',
        fields: { HEADLINE: 'Now £19, today only', PRICE: 19, SHOW_TERMS: true, PRODUCT_SHOT: { upload_id: 'upl_aaa' }, NOTE: 'He said "hi"' },
    })
    assert.deepEqual(rowToItem(rows[2]).fields, { HEADLINE: 'Back in stock', SHOW_TERMS: true }, 'empty cells are left out')
})

test('chunks at 500 items, and fewer when outputs per item would pass 2,000', () => {
    const items = Array.from({ length: 1201 }, (_, i) => ({ external_id: `r${i}` }))
    assert.deepEqual(chunk(items, 1).map((c) => c.length), [MAX_ITEMS, MAX_ITEMS, 201])
    assert.deepEqual(chunk(items.slice(0, 1000), 8).map((c) => c.length), [250, 250, 250, 250])
})

test('idempotency keys come from the row IDs, so a re-run replays instead of rendering twice', () => {
    const a = chunkIdempotencyKey('csv', 'tpl_x', ['sku-1', 'sku-2'])
    assert.equal(a, chunkIdempotencyKey('csv', 'tpl_x', ['sku-1', 'sku-2']))
    assert.notEqual(a, chunkIdempotencyKey('csv', 'tpl_x', ['sku-1', 'sku-3']))
    assert.ok(a.length <= 255)
})

test('sends the batch with allow_partial, writes a results CSV with accepted and rejected rows', async () => {
    const mock = await startMockVidPlate({ pollsUntilDone: 1 })
    try {
        const dir = await tmp()
        const out = join(dir, 'results.csv')
        const env = { VIDPLATE_API_KEY: mock.apiKey, VIDPLATE_API_BASE_URL: mock.baseUrl }
        const { results } = await run([FIXTURE, '--template', 'tpl_example', '--format', 'feed_4x5', '--out', out, '--wait'], env, { log: () => {}, sleep: async () => {} })

        const batch = mock.requests.find((r) => r.path === '/v1/renders/batch')
        assert.equal(batch.body.allow_partial, true)
        assert.deepEqual(batch.body.defaults, { outputs: [{ format: 'feed_4x5' }] })
        assert.equal(batch.headers['idempotency-key'], chunkIdempotencyKey('csv', 'tpl_example', ['sku-1', 'sku-2', 'sku-3']))
        assert.deepEqual(batch.body.items.map((i) => i.external_id), ['sku-1', 'sku-2', 'sku-3'])

        assert.deepEqual(results.map((r) => [r.row_id, r.status]), [['sku-1', 'accepted'], ['sku-2', 'rejected'], ['sku-3', 'accepted']])
        assert.equal(results[1].error_code, 'schema_validation_failed')

        const written = parseCsv(await readFile(out, 'utf8'))
        assert.equal(written.length, 3)
        assert.equal(written[0].render_status, 'completed')
        assert.match(written[0].download_urls, /^http:\/\/127\.0\.0\.1:\d+\/files\//)
        assert.equal(written[1].render_id, '')
        assert.match(written[1].error_message, /at most 40 characters/)
    } finally {
        await mock.close()
    }
})

test('a large CSV is split into several batch requests under the API maximum', async () => {
    const mock = await startMockVidPlate()
    try {
        const dir = await tmp()
        const csv = join(dir, 'rows.csv')
        const lines = ['id,HEADLINE', ...Array.from({ length: 1203 }, (_, i) => `row-${i},Headline ${i}`)]
        await writeFile(csv, lines.join('\r\n'))
        const env = { VIDPLATE_API_KEY: mock.apiKey, VIDPLATE_API_BASE_URL: mock.baseUrl, VIDPLATE_TEMPLATE_ID: 'tpl_example', VIDPLATE_FORMAT: 'story_9x16', VIDPLATE_DURATION_SECONDS: '10' }
        const { results, chunks } = await run([csv, '--out', join(dir, 'results.csv')], env, { log: () => {} })
        assert.equal(chunks, 3)
        const sizes = mock.requests.filter((r) => r.path === '/v1/renders/batch').map((r) => r.body.items.length)
        assert.deepEqual(sizes, [500, 500, 203])
        assert.equal(results.filter((r) => r.status === 'accepted').length, 1203)
        assert.equal(mock.requests.find((r) => r.path === '/v1/renders/batch').body.defaults.outputs[0].duration_seconds, 10)
    } finally {
        await mock.close()
    }
})

test('re-running the same CSV replays the same batches (no new renders)', async () => {
    const mock = await startMockVidPlate()
    try {
        const dir = await tmp()
        const env = { VIDPLATE_API_KEY: mock.apiKey, VIDPLATE_API_BASE_URL: mock.baseUrl }
        const args = [FIXTURE, '--template', 'tpl_example', '--format', 'feed_4x5', '--out', join(dir, 'results.csv')]
        const first = await run(args, env, { log: () => {} })
        const second = await run(args, env, { log: () => {} })
        assert.deepEqual(second.results.map((r) => r.render_id), first.results.map((r) => r.render_id))
        assert.equal(mock.renders.size, 2)
    } finally {
        await mock.close()
    }
})

test('refuses duplicate or missing row IDs before calling the API', async () => {
    const dir = await tmp()
    const csv = join(dir, 'dupes.csv')
    await writeFile(csv, 'id,HEADLINE\na,One\na,Two\n')
    const env = { VIDPLATE_API_KEY: 'vpk_test_mock', VIDPLATE_API_BASE_URL: 'http://127.0.0.1:9/v1' }
    await assert.rejects(run([csv, '--template', 'tpl_x', '--format', 'f'], env, { log: () => {} }), /appears twice/)
    await writeFile(csv, 'id,HEADLINE\n,One\n')
    await assert.rejects(run([csv, '--template', 'tpl_x', '--format', 'f'], env, { log: () => {} }), /no "id" value/)
})
