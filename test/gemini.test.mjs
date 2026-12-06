// The free (Gemini) engine, against a pretend Google: it must stream text,
// run the tool Gemini asks for, send the result back with the same id and the
// thought signature intact, and turn Google's errors into plain words.
//
//   node --test test/

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

let server
const requests = []
let script = []

before(async () => {
  server = http.createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    requests.push({ url: req.url, key: req.headers['x-goog-api-key'], body: body ? JSON.parse(body) : null })
    const next = script.shift() ?? { status: 500, error: 'no more script' }
    if (next.json) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify(next.json))
    }
    if (next.status !== 200) {
      res.writeHead(next.status, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ error: { code: next.status, message: next.error } }))
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const chunk of next.chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`)
    res.end()
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  process.env.VESPER_GEMINI_API = `http://127.0.0.1:${server.address().port}/v1beta`
})
after(() => {
  // Idle keep-alive connections would otherwise hold the test run open.
  server.closeAllConnections()
  server.close()
})

const { geminiQuery, collectTools, explainFailure } = await import('../bridge/gemini.mjs')
const { createSdkMcpServer, tool } = await import('@anthropic-ai/claude-agent-sdk')
const { z } = await import('zod')

const said = []
const pc = createSdkMcpServer({
  name: 'vesper_pc',
  version: '1',
  tools: [
    tool('open_app', 'Open an app', { name: z.string() }, async (a) => {
      said.push(a.name)
      return { content: [{ type: 'text', text: `Opened ${a.name}.` }] }
    }),
  ],
})

/** One question in, every message out. */
async function ask(question) {
  let deliver
  async function* prompt() {
    yield { type: 'user', message: { role: 'user', content: question } }
    await new Promise((r) => (deliver = r)) // keep the session open
  }
  const session = geminiQuery({
    prompt: prompt(),
    options: { systemPrompt: 'Be brief.', mcpServers: { vesper_pc: pc }, cwd: process.cwd(), maxTurns: 5 },
    apiKey: 'test-key',
    model: 'gemini-test',
    allowWrites: false,
    roots: [process.cwd()],
  })
  const out = []
  for await (const m of session) {
    out.push(m)
    if (m.type === 'result') break
  }
  session.close()
  deliver?.()
  return out
}

test('a tool call runs, its result goes back with the same id, then the answer streams', async () => {
  requests.length = 0
  script = [
    {
      status: 200,
      chunks: [
        { candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'open_app', args: { name: 'Spotify' } }, thoughtSignature: 'SIG' }] } }] },
      ],
    },
    {
      status: 200,
      chunks: [
        { candidates: [{ content: { role: 'model', parts: [{ text: 'Spotify is ' }] } }] },
        { candidates: [{ content: { role: 'model', parts: [{ text: 'open.' }] }, finishReason: 'STOP' }] },
      ],
    },
  ]
  const out = await ask('Open Spotify')

  assert.deepEqual(said, ['Spotify'])
  assert.equal(out[0].type, 'system')
  const start = out.find((m) => m.event?.type === 'content_block_start')
  assert.equal(start.event.content_block.name, 'mcp__vesper_pc__open_app')
  const deltas = out.filter((m) => m.event?.delta?.type === 'text_delta').map((m) => m.event.delta.text)
  assert.deepEqual(deltas, ['Spotify is ', 'open.'])
  const result = out.at(-1)
  assert.equal(result.subtype, 'success')
  assert.equal(result.result, 'Spotify is open.')

  // The key travels in the header, never the address.
  assert.equal(requests[0].key, 'test-key')
  assert.ok(!requests[0].url.includes('test-key'))
  // The tool was declared, with a JSON Schema for its arguments.
  const decl = requests[0].body.tools[0].functionDeclarations.find((d) => d.name === 'open_app')
  assert.equal(decl.parametersJsonSchema.properties.name.type, 'string')
  // The second request carries Gemini's own call back, signature intact, and the answer with the same id.
  const history = requests[1].body.contents
  assert.equal(history[1].parts[0].thoughtSignature, 'SIG')
  const answer = history[2].parts[0].functionResponse
  assert.equal(answer.id, 'c1')
  assert.equal(answer.response.output, 'Opened Spotify.')
})

test('a used-up free allowance is said in plain words, not as an error code', async () => {
  script = [{ status: 429, error: 'Resource has been exhausted (e.g. check quota).' }]
  const out = await ask('Hello')
  const result = out.at(-1)
  assert.equal(result.subtype, 'error_engine')
  assert.match(result.message, /free Gemini allowance is used up/)
  assert.match(result.message, /paid plan in Settings/)
})

test('when the chosen model is swamped, the quick fallback model answers instead', async () => {
  requests.length = 0
  script = [
    { status: 503, error: 'This model is currently experiencing high demand.' },
    { status: 503, error: 'This model is currently experiencing high demand.' },
    { status: 200, chunks: [{ candidates: [{ content: { role: 'model', parts: [{ text: 'Tokyo.' }] }, finishReason: 'STOP' }] }] },
  ]
  const out = await ask('Capital of Japan?')
  assert.equal(out.at(-1).subtype, 'success')
  assert.equal(out.at(-1).result, 'Tokyo.')
  assert.match(requests[0].url, /gemini-test/)
  assert.match(requests[2].url, /gemini-3\.5-flash-lite/)
})

test('a retired model is replaced by the newest stable Flash-Lite the key can use', async () => {
  requests.length = 0
  const gen = ['generateContent']
  script = [
    { status: 404, error: 'models/gemini-test is not found for API version v1beta.' },
    {
      json: {
        models: [
          { name: 'models/gemini-4.0-flash', supportedGenerationMethods: gen },
          { name: 'models/gemini-4.0-flash-lite', supportedGenerationMethods: gen },
          { name: 'models/gemini-4.5-flash-lite-preview-09-2027', supportedGenerationMethods: gen },
          { name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: gen },
          { name: 'models/text-embedding-9', supportedGenerationMethods: ['embedContent'] },
        ],
      },
    },
    { status: 200, chunks: [{ candidates: [{ content: { role: 'model', parts: [{ text: 'Paris.' }] }, finishReason: 'STOP' }] }] },
  ]
  const out = await ask('Capital of France?')
  assert.equal(out.at(-1).result, 'Paris.')
  assert.match(requests[1].url, /\/models\?/)
  assert.match(requests[2].url, /gemini-4\.0-flash-lite:/)

  // The next question goes straight to the replacement.
  requests.length = 0
  script = [{ status: 200, chunks: [{ candidates: [{ content: { role: 'model', parts: [{ text: 'Rome.' }] }, finishReason: 'STOP' }] }] }]
  assert.equal((await ask('Capital of Italy?')).at(-1).result, 'Rome.')
  assert.match(requests[0].url, /gemini-4\.0-flash-lite:/)
})

test('a bad key, and other failures, each get their own explanation', () => {
  assert.match(explainFailure(400, 'API key not valid. Please pass a valid API key.'), /Gemini API key was not accepted/)
  assert.match(explainFailure(503, 'overloaded'), /busy/)
  assert.match(explainFailure(0), /could not reach Google/i)
})

test('file tools that change things are not offered unless writes are on', async () => {
  const { geminiBuiltins } = await import('../bridge/gemini-tools.mjs')
  const reading = geminiBuiltins({ allowWrites: false }).map((t) => t.name)
  assert.ok(reading.includes('read_file'))
  assert.ok(!reading.includes('run_command'))
  assert.ok(!reading.includes('write_file'))
  const all = geminiBuiltins({ allowWrites: true }).map((t) => t.name)
  assert.ok(all.includes('run_command'))
  const tools = collectTools({ vesper_pc: pc }, geminiBuiltins({ allowWrites: false }))
  assert.equal(tools.get('read_file').badge, 'Read')
})

test('the file tools obey the same folder rules as Claude', async () => {
  const { geminiBuiltins, runBuiltin } = await import('../bridge/gemini-tools.mjs')
  const read = geminiBuiltins({ allowWrites: false }).find((t) => t.name === 'read_file')
  const outside = await runBuiltin(read, { path: 'C:\\Windows\\win.ini' }, { allowWrites: false, cwd: process.cwd(), roots: [process.cwd()] })
  assert.equal(outside.isError, true)
  assert.match(outside.text, /outside the folders/)
  const inside = await runBuiltin(read, { path: 'package.json' }, { allowWrites: false, cwd: process.cwd(), roots: [process.cwd()] })
  assert.equal(inside.isError, false)
})
