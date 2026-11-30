import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { fetchModelCatalog, modelApiEndpoint, normalizeModelBaseUrl } from '../server/model-endpoint.ts'
import { normalizeModelKeyInput } from '../shared/model-address.ts'

assert.equal(normalizeModelBaseUrl('https://models.example.org/api/v1/models'), 'https://models.example.org/api/v1')
assert.equal(normalizeModelBaseUrl(' https://api.deepseek.com/ '), 'https://api.deepseek.com')
assert.equal(normalizeModelBaseUrl('https://apihub.agnes-ai.com/agnesapi'), 'https://apihub.agnes-ai.com/v1')
assert.equal(normalizeModelBaseUrl('https://api.agnes-ai.cn/v1/chat/completions'), 'https://api.agnes-ai.cn/v1')
assert.equal(normalizeModelBaseUrl('https://apihub.agnes-ai.cn/'), 'https://apihub.agnes-ai.cn/v1')
assert.equal(normalizeModelBaseUrl('http://models.example.org/v1'), undefined)
assert.equal(normalizeModelBaseUrl('https://name@models.example.org/v1'), undefined)
assert.equal(normalizeModelBaseUrl('https://models.example.org/v1?key=personal'), undefined)
assert.throws(() => modelApiEndpoint('https://models.example.org/v1', '../private'))
assert.equal(normalizeModelKeyInput('  Bearer catalog-fixture-key  '), 'catalog-fixture-key')

const observations = []
const modelKey = 'catalog-fixture-key'
const body = JSON.stringify({ data: [
  { id: 'my-chat', name: 'Text model', output_modalities: ['text'] },
  { id: 'odd-id', name: 'Image model', output_modalities: ['image'] },
  { id: 'motion-video', architecture: { output_modalities: ['video'] } },
  { model_id: 'paint', type: 'text-to-image' },
  { id: 'text-embedding-test' },
  { id: 'my-chat', name: 'Duplicate' },
] })
const server = createServer((req, res) => {
  observations.push({ address: req.url, auth: req.headers.authorization, method: req.method })
  if (req.url === '/redirect/models') {
    res.writeHead(302, { Location: '/redirect-target' }).end()
  } else if (req.url === '/unsupported/models') {
    res.writeHead(404).end()
  } else if (req.headers.authorization !== `Bearer ${modelKey}`) {
    res.writeHead(403).end('A provider error body that should stay private')
  } else if (req.url === '/models') {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>Provider Console</title>')
  } else if (req.url === '/api/models') {
    res.writeHead(404).end()
  } else {
    res.setHeader('Content-Type', 'application/json')
    res.end(body)
  }
})

for (let attempt = 0; attempt < 10 && !server.listening; attempt++) {
  server.listen(randomInt(49152, 65536), '127.0.0.1')
  try { await once(server, 'listening') }
  catch (error) {
    if (error?.code !== 'EADDRINUSE' && error?.code !== 'EACCES') throw error
  }
}
assert(server.listening, 'A loopback port is required')
const origin = `http://127.0.0.1:${server.address().port}`
try {
  const baseUrl = `${origin}/api/v1`
  assert.deepEqual(await fetchModelCatalog(baseUrl, modelKey, 'text'), { baseUrl, models: [{ id: 'my-chat', label: 'Text model' }] })
  assert.deepEqual(await fetchModelCatalog(baseUrl, modelKey, 'image'), {
    baseUrl, models: [{ id: 'odd-id', label: 'Image model' }, { id: 'paint', label: 'paint' }],
  })
  assert.deepEqual(await fetchModelCatalog(baseUrl, modelKey, 'video'), { baseUrl, models: [{ id: 'motion-video', label: 'motion-video' }] })
  assert.deepEqual(observations.slice(0, 3), Array.from({ length: 3 }, () => ({
    address: '/api/v1/models', auth: `Bearer ${modelKey}`, method: 'GET',
  })))
  assert.equal((await fetchModelCatalog(origin, modelKey, 'text')).baseUrl, `${origin}/v1`)
  assert.deepEqual(observations.slice(-2).map(item => item.address), ['/models', '/v1/models'])
  assert.equal((await fetchModelCatalog(`${origin}/api`, modelKey, 'image')).baseUrl, baseUrl)
  assert.deepEqual(observations.slice(-2).map(item => item.address), ['/api/models', '/api/v1/models'])
  const beforeInvalidKey = observations.length
  await assert.rejects(fetchModelCatalog(origin, 'wrong-fixture-key', 'text'), { status: 422 })
  assert.deepEqual(observations.slice(beforeInvalidKey).map(item => item.address), ['/models'])
  await assert.rejects(fetchModelCatalog(`${origin}/api/v1`, 'wrong-fixture-key', 'text'), { status: 422 })
  await assert.rejects(fetchModelCatalog(`${origin}/unsupported`, modelKey, 'image'), { status: 404 })
  await assert.rejects(fetchModelCatalog(`${origin}/redirect`, modelKey, 'video'), { status: 422 })
  assert(!observations.some(item => item.address === '/redirect-target'))
} finally {
  await new Promise(resolve => server.close(resolve))
}
console.log('Model catalog: typed choices, same-origin /v1 resolution, authentication failures and refused redirects passed.')
