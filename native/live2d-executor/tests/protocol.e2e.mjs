/**
 * End-to-end adversarial protocol test for the compiled elysia-live2d-executor binary.
 *
 * Verifies:
 *   1. Missing/wrong Bearer token rejected with HTTP 401.
 *   2. system.hello (protocolVersion=1, role='live2d-executor', backend='stub-headless') & ping.
 *   3. Untrusted model security: NTFS Junction / symlink escape on manifest, texture, and missing
 *      optional expression -> -32001; forged PNG -> -32002; >8192px & >64M pixels -> -32004.
 *   4. Two-tier diagnostics: missing optional expression/motion loads cleanly with diagnostics[].
 *   5. Full §3.1 RPC surface: live2d.list, setEnv, load, loadExtra, expression, resetExpression,
 *      motion (name & group/index), high-frequency one-way live2d.lipSync notifications,
 *      transform, setStage (with bgDir confinement), window.apply, lock, display.show, status.
 *   6. system.shutdown graceful exit with status code 0.
 *
 * Usage:
 *   node native/live2d-executor/tests/protocol.e2e.mjs [path-to-elysia-live2d-executor]
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { attemptWsUpgrade, JsonRpcWsClient } from '../../audio-executor/tests/ws-client.mjs'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const NATIVE_DIR = path.resolve(SCRIPT_DIR, '..', '..')
const EXECUTABLE_NAME =
  process.platform === 'win32' ? 'elysia-live2d-executor.exe' : 'elysia-live2d-executor'

const HTTP_UNAUTHORIZED = 401
const HTTP_SWITCHING_PROTOCOLS = 101
const JSONRPC_PATH_FORBIDDEN = -32001
const JSONRPC_DECODE_ERROR = -32002
const JSONRPC_RESOURCE_LIMIT = -32004
const READY_TIMEOUT_MS = 5000
const EXIT_TIMEOUT_MS = 5000
const CONDITION_TIMEOUT_MS = 3000
const CONDITION_POLL_MS = 15
const TOKEN_RANDOM_BYTES = 16
const VALID_PNG_EDGE = 512
const OVERSIZED_PNG_EDGE = 9000
const PIXEL_BOMB_EDGE = 6000
const PNG_SIGNATURE_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const FORGED_JPEG_GARBAGE_BYTES = [
  0xff, 0xd8, 0x47, 0x41, 0x52, 0x42, 0x41, 0x47, 0x45, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x01, 0x00,
  0x01, 0x00, 0x03, 0x01, 0x11, 0x00, 0xff, 0xd9,
]
const PNG_IHDR_BYTES = 29
const PNG_IHDR_LENGTH = 13
const PNG_BIT_DEPTH = 8
const PNG_COLOR_RGBA = 6
const PNG_OFFSET_IHDR_LEN = 8
const PNG_OFFSET_IHDR_TAG = 12
const PNG_OFFSET_WIDTH = 16
const PNG_OFFSET_HEIGHT = 20
const PNG_OFFSET_DEPTH = 24
const PNG_OFFSET_COLOR = 25
const WS_FIN_TEXT_BYTE = 0x81
const WS_MASK_BIT = 0x80
const WS_MASK_KEY_BYTES = 4
const WS_LEN_7BIT_MAX = 125
const WS_LEN_16BIT_MARKER = 126
const WS_BASE_HEADER_BYTES = 2
const WS_EXT_LEN16_BYTES = 2
const EXPECTED_DIAGNOSTICS_COUNT = 2
const LIPSYNC_BURST_COUNT = 30
const FINAL_LIPSYNC_VALUE = 0.75
const LIPSYNC_TOLERANCE = 0.01
const TEST_SCALE = 1.25
const TEST_OFFSET_X = 12
const TEST_OFFSET_Y = -8
const TEST_PHYSICS_SPEED = 1.5
const TEST_WINDOW_WIDTH = 800
const TEST_WINDOW_HEIGHT = 1000
const TEST_SUBTITLE_MS = 2500
const READY_PORT_PATTERN = /listening on 127\.0\.0\.1:(\d+)\s/

/**
 * Synthesizes a minimal valid PNG header with the specified dimensions.
 *
 * @param {number} width Image width in pixels.
 * @param {number} height Image height in pixels.
 * @returns {Buffer} Minimal PNG header bytes.
 */
function buildPngHeader(width, height) {
  const buf = Buffer.alloc(PNG_IHDR_BYTES)
  Buffer.from(PNG_SIGNATURE_BYTES).copy(buf, 0)
  buf.writeUInt32BE(PNG_IHDR_LENGTH, PNG_OFFSET_IHDR_LEN)
  buf.write('IHDR', PNG_OFFSET_IHDR_TAG, 'ascii')
  buf.writeUInt32BE(width, PNG_OFFSET_WIDTH)
  buf.writeUInt32BE(height, PNG_OFFSET_HEIGHT)
  buf[PNG_OFFSET_DEPTH] = PNG_BIT_DEPTH
  buf[PNG_OFFSET_COLOR] = PNG_COLOR_RGBA
  return buf
}

/**
 * Encodes a client-masked RFC 6455 text frame for fire-and-forget JSON-RPC notifications.
 *
 * @param {string} text UTF-8 text payload.
 * @returns {Buffer} Masked WebSocket frame bytes.
 */
function encodeMaskedTextFrame(text) {
  const payload = Buffer.from(text, 'utf8')
  const maskKey = crypto.randomBytes(WS_MASK_KEY_BYTES)
  let header
  if (payload.length <= WS_LEN_7BIT_MAX) {
    header = Buffer.from([WS_FIN_TEXT_BYTE, WS_MASK_BIT | payload.length])
  } else {
    header = Buffer.alloc(WS_BASE_HEADER_BYTES + WS_EXT_LEN16_BYTES)
    header[0] = WS_FIN_TEXT_BYTE
    header[1] = WS_MASK_BIT | WS_LEN_16BIT_MARKER
    header.writeUInt16BE(payload.length, WS_BASE_HEADER_BYTES)
  }
  const masked = Buffer.alloc(payload.length)
  for (let idx = 0; idx < payload.length; idx += 1) {
    masked[idx] = payload[idx] ^ maskKey[idx % WS_MASK_KEY_BYTES]
  }
  return Buffer.concat([header, maskKey, masked])
}

/**
 * Polls an async predicate until it returns truthy or exceeds timeoutMs.
 *
 * @param {() => Promise<boolean>} checkCondition Async condition returning true when satisfied.
 * @param {number} [timeoutMs] Timeout budget in milliseconds.
 */
async function waitUntil(checkCondition, timeoutMs = CONDITION_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await checkCondition()) return
    await new Promise((resolve) => setTimeout(resolve, CONDITION_POLL_MS))
  }
  throw new Error('Timed out waiting for async Live2D condition')
}

/**
 * Resolves the compiled elysia-live2d-executor binary path.
 *
 * @returns {string} Absolute path to compiled binary.
 */
function resolveExecutablePath() {
  const explicitArg = process.argv[2]
  if (explicitArg) {
    const resolved = path.resolve(explicitArg)
    assert.ok(fs.existsSync(resolved), `Explicit executable does not exist: ${resolved}`)
    return resolved
  }

  const candidates = [
    path.join(NATIVE_DIR, 'build', 'live2d-executor', 'Release', EXECUTABLE_NAME),
    path.join(NATIVE_DIR, 'build', 'live2d-executor', 'Debug', EXECUTABLE_NAME),
    path.join(NATIVE_DIR, 'build', 'live2d-executor', EXECUTABLE_NAME),
    path.join(NATIVE_DIR, 'build-mingw', 'live2d-executor', EXECUTABLE_NAME),
  ]
  const found = candidates.find((candidate) => fs.existsSync(candidate))
  assert.ok(found, `Could not locate ${EXECUTABLE_NAME}. Build native/ first or pass its path.`)
  return found
}

/**
 * Writes binary/JSON asset files for the test Live2D fixture model.
 *
 * @param {string} haruDir Model directory path.
 * @param {string} bgDir Stage background directory path.
 * @param {string} outsideDir External secret directory outside --models-dir.
 */
function writeFixtureAssets(haruDir, bgDir, outsideDir) {
  fs.mkdirSync(path.join(haruDir, 'textures'), { recursive: true })
  fs.mkdirSync(path.join(haruDir, 'expressions'), { recursive: true })
  fs.mkdirSync(path.join(haruDir, 'motions'), { recursive: true })
  fs.mkdirSync(bgDir, { recursive: true })
  fs.mkdirSync(outsideDir, { recursive: true })

  fs.writeFileSync(path.join(haruDir, 'haru.moc3'), 'MOC3_VALID_STUB')
  const validPng = buildPngHeader(VALID_PNG_EDGE, VALID_PNG_EDGE)
  const pixelBombPng = buildPngHeader(PIXEL_BOMB_EDGE, PIXEL_BOMB_EDGE)
  fs.writeFileSync(path.join(haruDir, 'textures', 'body.png'), validPng)
  fs.writeFileSync(
    path.join(haruDir, 'textures', 'forged_jpg.jpg'),
    Buffer.from(FORGED_JPEG_GARBAGE_BYTES),
  )
  fs.writeFileSync(path.join(haruDir, 'textures', 'forged.png'), 'NOT_A_PNG_FILE_PAYLOAD')
  fs.writeFileSync(
    path.join(haruDir, 'textures', 'huge.png'),
    buildPngHeader(OVERSIZED_PNG_EDGE, VALID_PNG_EDGE),
  )
  fs.writeFileSync(path.join(haruDir, 'textures', 'px1.png'), pixelBombPng)
  fs.writeFileSync(path.join(haruDir, 'textures', 'px2.png'), pixelBombPng)
  fs.writeFileSync(
    path.join(haruDir, 'expressions', 'happy.exp3.json'),
    '{"Type":"Live2D Expression"}',
  )
  fs.writeFileSync(
    path.join(haruDir, 'expressions', 'extra_blush.exp3.json'),
    '{"Type":"Live2D Expression"}',
  )
  fs.writeFileSync(path.join(haruDir, 'motions', 'wave.motion3.json'), '{"Version":3}')
  fs.writeFileSync(path.join(haruDir, 'motions', 'extra_nod.motion3.json'), '{"Version":3}')
  fs.writeFileSync(path.join(bgDir, 'stage.png'), validPng)
  fs.writeFileSync(path.join(outsideDir, 'secret.png'), validPng)
  fs.writeFileSync(path.join(outsideDir, 'evil.moc3'), 'MOC3_OUTSIDE')
  fs.writeFileSync(
    path.join(outsideDir, 'evil.model3.json'),
    JSON.stringify({ FileReferences: { Moc: 'evil.moc3', Textures: ['secret.png'] } }),
  )
}

/**
 * Writes valid, diagnostic, forged, oversized, and junction-escape .model3.json manifests.
 *
 * @param {string} haruDir Model directory path.
 */
function writeFixtureManifests(haruDir) {
  const writeManifest = (name, fileRefs) => {
    fs.writeFileSync(
      path.join(haruDir, name),
      JSON.stringify({ Version: 3, FileReferences: fileRefs }),
    )
  }

  writeManifest('haru.model3.json', {
    Moc: 'haru.moc3',
    Textures: ['textures/body.png'],
    Expressions: [
      { Name: 'happy', File: 'expressions/happy.exp3.json' },
      { Name: 'missing_expr', File: 'expressions/absent.exp3.json' },
    ],
    Motions: {
      Tap: [
        { Name: 'wave', File: 'motions/wave.motion3.json' },
        { File: 'motions/absent.motion3.json' },
      ],
    },
  })
  writeManifest('forged.model3.json', { Moc: 'haru.moc3', Textures: ['textures/forged.png'] })
  writeManifest('forged_jpg.model3.json', {
    Moc: 'haru.moc3',
    Textures: ['textures/forged_jpg.jpg'],
  })
  writeManifest('huge.model3.json', { Moc: 'haru.moc3', Textures: ['textures/huge.png'] })
  writeManifest('pixelbomb.model3.json', {
    Moc: 'haru.moc3',
    Textures: ['textures/px1.png', 'textures/px2.png'],
  })
  writeManifest('junction_tex.model3.json', {
    Moc: 'haru.moc3',
    Textures: ['tex-escape/secret.png'],
  })
  writeManifest('junction_opt_expr.model3.json', {
    Moc: 'haru.moc3',
    Textures: ['textures/body.png'],
    Expressions: [{ Name: 'probe', File: 'tex-escape/nonexistent.exp3.json' }],
  })
  writeManifest('dangling_junction_expr.model3.json', {
    Moc: 'haru.moc3',
    Textures: ['textures/body.png'],
    Expressions: [{ Name: 'oracle', File: 'dangling-escape/nope.exp3.json' }],
  })
}

/**
 * Creates the temporary Live2D fixture workspace including NTFS junctions / POSIX symlinks.
 *
 * @returns {{ tempRoot: string, modelsDir: string, bgDir: string, outsideDir: string }}
 */
function createLive2dFixtureWorkspace() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'elysia-live2d-e2e-'))
  const modelsDir = path.join(tempRoot, 'models')
  const bgDir = path.join(tempRoot, 'live2d_bg')
  const outsideDir = path.join(tempRoot, 'outside-secret')
  const haruDir = path.join(modelsDir, 'haru')

  writeFixtureAssets(haruDir, bgDir, outsideDir)
  const linkKind = process.platform === 'win32' ? 'junction' : 'dir'
  fs.symlinkSync(outsideDir, path.join(modelsDir, 'escape-link'), linkKind)
  fs.symlinkSync(outsideDir, path.join(haruDir, 'tex-escape'), linkKind)
  fs.symlinkSync(
    path.join(outsideDir, 'nonexistent-target-dir'),
    path.join(haruDir, 'dangling-escape'),
    linkKind,
  )
  writeFixtureManifests(haruDir)
  return { tempRoot, modelsDir, bgDir, outsideDir }
}

/**
 * Spawns elysia-live2d-executor on an ephemeral port and resolves once listening.
 *
 * @param {string} executablePath Compiled binary path.
 * @param {string} token Shared Bearer token.
 * @param {string} modelsDir Whitelisted models directory.
 * @param {string} bgDir Whitelisted stage background directory.
 * @returns {Promise<{ child: import('node:child_process').ChildProcess, port: number }>}
 */
function launchExecutor(executablePath, token, modelsDir, bgDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      executablePath,
      ['--port', '0', '--models-dir', modelsDir, '--bg-dir', bgDir, '--headless'],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ELYSIA_LIVE2D_TOKEN: token },
      },
    )

    let stderrLog = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`Live2D executor startup timeout. stderr:\n${stderrLog}`))
    }, READY_TIMEOUT_MS)

    child.stderr.on('data', (chunk) => {
      stderrLog += chunk.toString('utf8')
      const match = READY_PORT_PATTERN.exec(stderrLog)
      if (match) {
        clearTimeout(timer)
        resolve({ child, port: Number(match[1]) })
      }
    })

    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`Live2D executor exited early (${code}). stderr:\n${stderrLog}`))
    })
  })
}

/**
 * Waits for the spawned process to terminate and returns its numeric exit code.
 *
 * @param {import('node:child_process').ChildProcess} child Running child process.
 * @returns {Promise<number | null>}
 */
function waitForProcessExit(child) {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('Live2D executor did not exit within shutdown timeout'))
    }, EXIT_TIMEOUT_MS)

    child.once('exit', (code) => {
      clearTimeout(timer)
      resolve(code)
    })
  })
}

/**
 * Verifies authentication rejection (401), system.hello contract, and system.ping.
 *
 * @param {number} port Listening loopback port.
 * @param {string} token Expected Bearer secret.
 * @returns {Promise<JsonRpcWsClient>}
 */
async function verifyAuthAndHello(port, token) {
  const noAuth = await attemptWsUpgrade(port)
  assert.equal(noAuth.statusCode, HTTP_UNAUTHORIZED, 'Missing Bearer token must return 401')

  const badAuth = await attemptWsUpgrade(port, { Authorization: 'Bearer wrong-token' })
  assert.equal(badAuth.statusCode, HTTP_UNAUTHORIZED, 'Wrong Bearer token must return 401')

  const client = await JsonRpcWsClient.connect(port, token)
  const hello = await client.call('system.hello')
  assert.equal(hello.result.protocolVersion, 1)
  assert.equal(hello.result.role, 'live2d-executor')
  assert.equal(hello.result.backend, 'stub-headless')
  assert.deepEqual(
    hello.result.features,
    ['headless-stub'],
    'Headless stub must honestly advertise only ["headless-stub"]',
  )

  const ping = await client.call('system.ping')
  assert.equal(ping.result.pong, true)
  return client
}

/**
 * Verifies untrusted model security guards (junction escapes, forged PNG, dimension/pixel limits).
 *
 * @param {JsonRpcWsClient} client Authenticated RPC client.
 */
async function verifyUntrustedModelSecurity(client) {
  const listReply = await client.call('live2d.list')
  assert.ok(listReply.result.models.includes('haru/haru.model3.json'))
  assert.ok(
    !listReply.result.models.some((entry) => entry.includes('evil.model3.json')),
    'Escaped junction model must never appear in live2d.list',
  )

  const manifestEscape = await client.call('live2d.load', { path: 'escape-link/evil.model3.json' })
  assert.equal(manifestEscape.error?.code, JSONRPC_PATH_FORBIDDEN)

  const texEscape = await client.call('live2d.load', { path: 'haru/junction_tex.model3.json' })
  assert.equal(texEscape.error?.code, JSONRPC_PATH_FORBIDDEN)

  const optExprEscape = await client.call('live2d.load', {
    path: 'haru/junction_opt_expr.model3.json',
  })
  assert.equal(optExprEscape.error?.code, JSONRPC_PATH_FORBIDDEN)

  const danglingEscape = await client.call('live2d.load', {
    path: 'haru/dangling_junction_expr.model3.json',
  })
  assert.equal(
    danglingEscape.error?.code,
    JSONRPC_PATH_FORBIDDEN,
    'Dangling NTFS junction must be rejected with -32001 (no existence oracle)',
  )

  const forgedPng = await client.call('live2d.load', { path: 'haru/forged.model3.json' })
  assert.equal(forgedPng.error?.code, JSONRPC_DECODE_ERROR)

  const forgedJpg = await client.call('live2d.load', { path: 'haru/forged_jpg.model3.json' })
  assert.equal(forgedJpg.error?.code, JSONRPC_DECODE_ERROR)

  const hugeEdge = await client.call('live2d.load', { path: 'haru/huge.model3.json' })
  assert.equal(hugeEdge.error?.code, JSONRPC_RESOURCE_LIMIT)

  const pixelBomb = await client.call('live2d.load', { path: 'haru/pixelbomb.model3.json' })
  assert.equal(pixelBomb.error?.code, JSONRPC_RESOURCE_LIMIT)
}

/**
 * Sends a burst of fire-and-forget one-way JSON-RPC live2d.lipSync notifications (without id).
 *
 * @param {number} port Listening loopback port.
 * @param {string} token Shared Bearer secret.
 */
async function sendOneWayLipSyncBurst(port, token) {
  const upgraded = await attemptWsUpgrade(port, { Authorization: `Bearer ${token}` })
  assert.equal(upgraded.statusCode, HTTP_SWITCHING_PROTOCOLS)
  const socket = upgraded.socket
  try {
    for (let idx = 0; idx < LIPSYNC_BURST_COUNT; idx += 1) {
      const mouthOpenY =
        idx === LIPSYNC_BURST_COUNT - 1 ? FINAL_LIPSYNC_VALUE : idx / LIPSYNC_BURST_COUNT
      const payload = JSON.stringify({
        jsonrpc: '2.0',
        method: 'live2d.lipSync',
        params: { mouthOpenY },
      })
      socket.write(encodeMaskedTextFrame(payload))
    }
    await new Promise((resolve) => socket.end(resolve))
  } finally {
    if (!socket.destroyed) socket.destroy()
  }
}

/**
 * Verifies model loading with tolerable diagnostics, extra resource injection, expressions,
 * and motion dispatch by name and by group/index.
 *
 * @param {JsonRpcWsClient} client Authenticated RPC client.
 * @param {string} outsideDir External directory used to verify pinned CLI whitelist roots.
 */
async function verifyModelLoadAndExpressions(client, outsideDir) {
  // Attempt to override CLI-pinned --models-dir and --bg-dir via live2d.setEnv: must stay pinned.
  const envReply = await client.call('live2d.setEnv', {
    webuiUrl: 'http://127.0.0.1:18790',
    bgDir: outsideDir,
    modelsDir: outsideDir,
  })
  assert.equal(envReply.result.ok, true)

  const loadReply = await client.call('live2d.load', { path: 'haru/haru.model3.json' })
  assert.equal(loadReply.result.ok, true)
  assert.equal(loadReply.result.diagnostics.length, EXPECTED_DIAGNOSTICS_COUNT)

  const badExtra = await client.call('live2d.loadExtra', {
    type: 'expression',
    name: 'bad',
    file: '../outside-secret/evil.model3.json',
  })
  assert.equal(badExtra.error?.code, JSONRPC_PATH_FORBIDDEN)

  const extraExpr = await client.call('live2d.loadExtra', {
    type: 'expression',
    name: 'blush',
    file: 'expressions/extra_blush.exp3.json',
  })
  assert.ok(extraExpr.result.expressions.includes('blush'))

  const extraMotion = await client.call('live2d.loadExtra', {
    type: 'motion',
    group: 'Greet',
    name: 'nod',
    file: 'motions/extra_nod.motion3.json',
  })
  assert.ok(extraMotion.result.motions.includes('nod'))

  const setExpr = await client.call('live2d.expression', { name: 'blush' })
  assert.equal(setExpr.result.currentExpression, 'blush')
  const resetExpr = await client.call('live2d.resetExpression')
  assert.equal(resetExpr.result.currentExpression, null)

  const playByName = await client.call('live2d.motion', { name: 'wave' })
  assert.equal(playByName.result.motion, 'wave')
  const playFallback = await client.call('live2d.motion', {
    name: 'missing_motion_name',
    group: 'Greet',
    index: 0,
  })
  assert.equal(playFallback.result.motion, 'nod')
}

/**
 * Verifies stage confinement (including pinned --bg-dir and switching away after bgImage removal).
 *
 * @param {JsonRpcWsClient} client Authenticated RPC client.
 * @param {string} bgDir Whitelisted stage background directory.
 */
async function verifyStageAndBgConfinement(client, bgDir) {
  const pinnedBgCheck = await client.call('live2d.setStage', {
    bgMode: 'image',
    bgImage: 'secret.png',
  })
  assert.equal(pinnedBgCheck.error?.code, JSONRPC_DECODE_ERROR)

  const badBgStage = await client.call('live2d.setStage', {
    bgMode: 'image',
    bgImage: '../outside-secret/secret.png',
  })
  assert.equal(badBgStage.error?.code, JSONRPC_PATH_FORBIDDEN)

  const okStageNotifPromise = client.waitForNotification(
    (msg) =>
      msg.method === 'live2d.stageChanged' &&
      msg.params?.stage?.bgImage === 'stage.png' &&
      msg.params?.stage?.physicsSpeed === TEST_PHYSICS_SPEED,
  )
  const okStage = await client.call('live2d.setStage', {
    bgMode: 'image',
    bgImage: 'stage.png',
    physicsSpeed: TEST_PHYSICS_SPEED,
  })
  assert.equal(okStage.result.stage.bgImage, 'stage.png')
  const okStageNotif = await okStageNotifPromise
  assert.equal(okStageNotif.params.stage.bgMode, 'image')

  fs.unlinkSync(path.join(bgDir, 'stage.png'))
  const resetStageNotifPromise = client.waitForNotification(
    (msg) => msg.method === 'live2d.stageChanged' && msg.params?.stage?.bgMode === 'transparent',
  )
  const resetStage = await client.call('live2d.setStage', { bgMode: 'transparent' })
  assert.equal(resetStage.result.stage.bgMode, 'transparent')
  await resetStageNotifPromise
}

/**
 * Verifies one-way lipSync burst convergence, transform, atomic window/lock updates,
 * display overlay, and final status snapshot.
 *
 * @param {JsonRpcWsClient} client Authenticated RPC client.
 * @param {number} port Listening loopback port.
 * @param {string} token Shared Bearer secret.
 * @param {string} bgDir Whitelisted stage background directory.
 */
async function verifyStageWindowAndLipSync(client, port, token, bgDir) {
  await sendOneWayLipSyncBurst(port, token)
  await waitUntil(async () => {
    const status = await client.call('live2d.status')
    return status.result.lipSyncUpdates >= LIPSYNC_BURST_COUNT
  })

  const transformNotifPromise = client.waitForNotification(
    (msg) =>
      msg.method === 'live2d.stageChanged' &&
      msg.params?.transform?.scale === TEST_SCALE &&
      msg.params?.transform?.offsetX === TEST_OFFSET_X,
  )
  const transformReply = await client.call('live2d.transform', {
    scale: TEST_SCALE,
    offsetX: TEST_OFFSET_X,
    offsetY: TEST_OFFSET_Y,
  })
  assert.equal(transformReply.result.transform.scale, TEST_SCALE)
  await transformNotifPromise

  await verifyStageAndBgConfinement(client, bgDir)

  const lockReply = await client.call('live2d.lock', { locked: true })
  assert.equal(lockReply.result.locked, true)

  const winMovedNotifPromise = client.waitForNotification(
    (msg) =>
      msg.method === 'window.moved' &&
      msg.params?.width === TEST_WINDOW_WIDTH &&
      msg.params?.height === TEST_WINDOW_HEIGHT,
  )
  const winReply = await client.call('window.apply', {
    width: TEST_WINDOW_WIDTH,
    height: TEST_WINDOW_HEIGHT,
    clickThrough: true,
  })
  assert.equal(winReply.result.window.width, TEST_WINDOW_WIDTH)
  assert.equal(winReply.result.window.clickThrough, true)
  assert.equal(winReply.result.window.locked, true)
  const winMovedNotif = await winMovedNotifPromise
  assert.equal(winMovedNotif.params.width, TEST_WINDOW_WIDTH)
  assert.equal(winMovedNotif.params.height, TEST_WINDOW_HEIGHT)

  const displayReply = await client.call('display.show', {
    text: 'Hello Vtuber!',
    emotion: 'happy',
    durationMs: TEST_SUBTITLE_MS,
  })
  assert.equal(displayReply.result.display.text, 'Hello Vtuber!')

  const status = await client.call('live2d.status')
  assert.equal(status.result.loaded, true)
  assert.equal(status.result.locked, true)
  assert.equal(status.result.fps, 0, 'Headless stub must honestly report fps === 0 after load')
  assert.deepEqual(status.result.features, ['headless-stub'])
  assert.ok(Math.abs(status.result.mouthOpenY - FINAL_LIPSYNC_VALUE) < LIPSYNC_TOLERANCE)
}

async function main() {
  const executablePath = resolveExecutablePath()
  const token = crypto.randomBytes(TOKEN_RANDOM_BYTES).toString('hex')
  const fixture = createLive2dFixtureWorkspace()

  let child = null
  let client = null
  try {
    const launched = await launchExecutor(executablePath, token, fixture.modelsDir, fixture.bgDir)
    child = launched.child
    client = await verifyAuthAndHello(launched.port, token)
    await verifyUntrustedModelSecurity(client)
    await verifyModelLoadAndExpressions(client, fixture.outsideDir)
    await verifyStageWindowAndLipSync(client, launched.port, token, fixture.bgDir)

    const shutdownReply = await client.call('system.shutdown')
    assert.equal(shutdownReply.result.ok, true)
    const exitCode = await waitForProcessExit(child)
    assert.equal(exitCode, 0, 'Live2D executor must exit with status code 0 on system.shutdown')
    console.log(
      `[live2d.protocol.e2e] ALL PASSED (binary=${path.basename(executablePath)}, port=${launched.port})`,
    )
  } finally {
    if (client) client.close()
    if (child && child.exitCode === null) child.kill('SIGKILL')
    fs.rmSync(fixture.tempRoot, { recursive: true, force: true })
  }
}

await main()
