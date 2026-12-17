// A tiny local stand-in for the VidPlate API, for offline tests only. It mimics the response shapes in the
// OpenAPI document (https://api.vidplate.app/v1/openapi.json): it is not the real API and renders nothing.
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'

const hex = (n) => randomBytes(n).toString('hex')
const error = (type, code, message, extra = {}) => ({ error: { type, code, message, request_id: `req_${hex(12)}`, ...extra } })

export async function startMockVidPlate({ apiKey = 'vpk_test_mock', pollsUntilDone = 2, maxHeadline = 40 } = {}) {
    const renders = new Map()
    const requests = []
    const idempotency = new Map()
    let origin = ''

    function makeRender(body, batchId = null) {
        const id = `rnd_${hex(12)}`
        const outputs = (body.outputs ?? []).map((o) => ({
            id: `out_${hex(12)}`, format: o.format, variant_index: 0,
            duration_seconds: o.duration_seconds ?? null, status: 'queued', completed_at: null,
            mime_type: o.duration_seconds ? 'video/mp4' : 'image/png', width: 1080, height: 1920,
        }))
        const render = {
            object: 'render', id, status: 'queued', kind: outputs.some((o) => o.duration_seconds) ? 'video' : 'static',
            template_id: body.template_id, template_version: typeof body.template_version === 'number' ? body.template_version : 1,
            batch_id: batchId, external_id: body.external_id ?? null, metadata: body.metadata ?? {},
            output_count: outputs.length, progress: { completed: 0, failed: 0, total: outputs.length, percent: 0 },
            outputs, created_at: new Date().toISOString(), completed_at: null, cancelled_at: null, deadline_at: null,
            app_url: `https://vidplate.app/view-order/${id.slice(4)}`, routing: { renderer: 'render_node', nodes_online: 1 },
        }
        renders.set(id, { render, polls: 0 })
        return render
    }

    function validate(fields = {}) {
        const headline = fields.HEADLINE
        if (typeof headline === 'string' && headline.length > maxHeadline) {
            return { type: 'invalid_request', code: 'schema_validation_failed', message: `HEADLINE: must be at most ${maxHeadline} characters.`, param: 'fields.HEADLINE' }
        }
        return null
    }

    const server = createServer(async (req, res) => {
        const chunks = []
        for await (const c of req) chunks.push(c)
        const raw = Buffer.concat(chunks).toString('utf8')
        const url = new URL(req.url, origin)
        const send = (status, json, extraHeaders = {}) => {
            res.writeHead(status, { 'content-type': 'application/json', 'x-request-id': `req_${hex(12)}`, ...extraHeaders })
            res.end(JSON.stringify(json))
        }
        requests.push({ method: req.method, path: url.pathname, headers: req.headers, body: raw ? JSON.parse(raw) : null })

        // Signed download links need no Authorization header.
        if (url.pathname.startsWith('/files/')) { res.writeHead(200, { 'content-type': 'application/octet-stream' }); return res.end('mock-file') }
        if (req.headers.origin) return send(403, error('permission_denied', 'browser_requests_not_allowed', 'Call the API from your server.'))
        if (req.headers.authorization !== `Bearer ${apiKey}`) return send(401, error('authentication_failed', 'invalid_api_key', 'Invalid API key.'))

        const path = url.pathname.replace(/^\/v1/, '')
        const body = raw ? JSON.parse(raw) : {}
        const key = req.headers['idempotency-key']
        if (req.method === 'POST' && (path === '/renders' || path === '/renders/batch')) {
            if (!key) return send(400, error('invalid_request', 'idempotency_key_required', 'Send an Idempotency-Key header.'))
            const seen = idempotency.get(`${path} ${key}`)
            if (seen) {
                if (seen.raw !== raw) return send(409, error('conflict', 'idempotency_key_reused', 'Same key, different body.'))
                return send(seen.status, seen.json, { 'idempotent-replayed': 'true' })
            }
        }
        const remember = (status, json) => { if (key) idempotency.set(`${path} ${key}`, { raw, status, json }); return send(status, json) }

        if (req.method === 'POST' && path === '/renders/estimate') {
            const problem = validate(body.fields)
            if (problem) return send(400, error(problem.type, problem.code, problem.message, { param: problem.param }))
            const outputs = body.outputs ?? []
            return send(200, {
                object: 'render_estimate', valid: true, template_id: body.template_id, template_version: body.template_version ?? 1,
                kind: outputs.some((o) => o.duration_seconds) ? 'video' : 'static', output_count: outputs.length,
                outputs: outputs.map((o) => ({ format: o.format, duration_seconds: o.duration_seconds ?? null })),
                variants: 1, quota: { renders_remaining_today: 49 }, sandbox_allowance: null,
                routing: { renderer: 'render_node', nodes_online: 1 }, warnings: [],
            })
        }
        if (req.method === 'POST' && path === '/renders') {
            const problem = validate(body.fields)
            if (problem) return send(400, error(problem.type, problem.code, problem.message, { param: problem.param }))
            return remember(202, makeRender(body))
        }
        if (req.method === 'POST' && path === '/renders/batch') {
            const items = body.items ?? []
            if (items.length > 500) return send(400, error('invalid_request', 'batch_too_large', 'Up to 500 items.'))
            const outputsPer = (item) => (item.outputs ?? body.defaults?.outputs ?? []).length
            if (items.reduce((n, item) => n + outputsPer(item), 0) > 2000) return send(400, error('invalid_request', 'batch_too_large', 'Up to 2000 outputs.'))
            const problems = items.map((item) => validate({ ...(body.defaults?.fields ?? {}), ...(item.fields ?? {}) }))
            if (!body.allow_partial && problems.some(Boolean)) return send(400, error('invalid_request', 'batch_validation_failed', 'One or more items are invalid.'))
            const batchId = `bat_${hex(12)}`
            const results = items.map((item, index) => problems[index]
                ? { index, status: 'rejected', error: { ...problems[index], param: `items[${index}].fields.HEADLINE` } }
                : { index, status: 'accepted', render: makeRender({ template_id: body.template_id, template_version: body.template_version, outputs: item.outputs ?? body.defaults?.outputs, external_id: item.external_id, metadata: item.metadata }, batchId) })
            const accepted = results.filter((r) => r.status === 'accepted')
            return remember(202, {
                object: 'render_batch', id: batchId, template_id: body.template_id, item_count: items.length,
                accepted_count: accepted.length, rejected_count: items.length - accepted.length,
                output_count: accepted.reduce((n, r) => n + r.render.output_count, 0), items: results,
            })
        }
        let m = /^\/renders\/(rnd_[0-9a-f]+)$/.exec(path)
        if (req.method === 'GET' && m) {
            const entry = renders.get(m[1])
            if (!entry) return send(404, error('not_found', 'render_not_found', 'No such render.'))
            entry.polls += 1
            const { render } = entry
            if (entry.polls >= pollsUntilDone) {
                render.status = 'completed'
                render.completed_at = new Date().toISOString()
                render.outputs.forEach((o) => { o.status = 'completed'; o.completed_at = render.completed_at })
                render.progress = { completed: render.output_count, failed: 0, total: render.output_count, percent: 100 }
            } else {
                render.status = 'rendering'
            }
            return send(200, render)
        }
        m = /^\/renders\/(rnd_[0-9a-f]+)\/outputs$/.exec(path)
        if (req.method === 'GET' && m) {
            const entry = renders.get(m[1])
            if (!entry) return send(404, error('not_found', 'render_not_found', 'No such render.'))
            const expiresIn = Number(url.searchParams.get('expires_in') ?? 3600)
            const data = entry.render.outputs.filter((o) => o.status === 'completed').map((o) => {
                const ext = o.mime_type === 'video/mp4' ? 'mp4' : 'png'
                const fileName = `${entry.render.external_id ?? entry.render.id}-${o.format}.${ext}`
                return { ...o, download_url: `${origin}/files/${o.id}/${fileName}?X-Amz-Signature=mock`, expires_at: new Date(Date.now() + expiresIn * 1000).toISOString(), file_name: fileName }
            })
            return send(200, { object: 'list', render_id: entry.render.id, url_expires_in_seconds: expiresIn, data, has_more: false, next_cursor: null })
        }
        return send(404, error('not_found', 'route_not_found', `No route ${req.method} ${path}`))
    })

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    origin = `http://127.0.0.1:${server.address().port}`
    return {
        baseUrl: `${origin}/v1`, apiKey, requests, renders,
        close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve) }),
    }
}
