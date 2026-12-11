/**
 * Self-contained browser/OBS WebGL2 Live2D client HTML & ES-module script assets
 * served by {@link Live2dWebglHub} under `/public/plugin-live2d` (and embeddable
 * inside `plugin-live-studio`'s `/overlay/live2d` OBS Browser Source).
 *
 * Strictly zero inline `<script>` tags so hardened CSP (`script-src 'self' 'wasm-unsafe-eval'`)
 * works across modern Chromium/OBS/Firefox/Safari browsers.
 *
 * Rendering honesty contract:
 * - When `state.sdkAvailable === true`, loads same-origin `./sdk/live2dcubismcore.min.js`,
 *   instantiates `Live2DCubismCore.Moc` + `Live2DCubismCore.Model`, binds model textures,
 *   drives `ParamMouthOpenY` + `.exp3.json` expression parameters + breathing/wind physics,
 *   and draws sorted Cubism drawables via WebGL2 shaders (`backend: 'webgl-cubism'`).
 * - When `state.sdkAvailable === false`, renders the validated model texture on a real
 *   WebGL2 quad (with breathing/wind sway & transform), animated 30Hz mouth-open meter,
 *   active expression/motion pill, and live subtitle overlay (`backend: 'webgl-preview'`).
 */

/** Hardened Content-Security-Policy header for the WebGL Live2D browser/OBS document. */
export const LIVE2D_WEBGL_CSP_HEADER =
  "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; connect-src 'self' ws: wss:; img-src 'self' data: blob:; frame-ancestors 'self' obs:; base-uri 'none'; form-action 'none'"

/**
 * Render the zero-inline-script HTML document for the WebGL Live2D stage.
 *
 * @param scriptPath - Same-origin script URL (defaults to `'./renderer.js'`).
 * @param basePath - Asset/API base path attached to `<body data-base-path="...">`.
 * @returns Escaped HTML5 document string.
 */
export function buildLive2dWebglHtml(scriptPath = './renderer.js', basePath = '.'): string {
  const safeScript = scriptPath.replace(/["<>]/g, '')
  const safeBase = basePath.replace(/["<>]/g, '')
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Elysia Live2D · WebGL Stage</title>
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: transparent;
      font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      color: #f8fafc;
      user-select: none;
    }
    #stage {
      position: relative;
      width: 100vw;
      height: 100vh;
      overflow: hidden;
      background-size: cover;
      background-position: center;
    }
    #live2d-canvas {
      display: block;
      width: 100%;
      height: 100%;
    }
    #hud {
      position: absolute;
      top: 10px;
      left: 10px;
      display: flex;
      gap: 6px;
      align-items: center;
      flex-wrap: wrap;
      pointer-events: none;
      font-size: 12px;
    }
    .badge {
      padding: 3px 8px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.72);
      border: 1px solid rgba(148, 163, 184, 0.35);
      backdrop-filter: blur(6px);
      white-space: nowrap;
    }
    #mouth-meter-wrap {
      position: absolute;
      right: 12px;
      bottom: 12px;
      width: 110px;
      padding: 6px 8px;
      border-radius: 8px;
      background: rgba(15, 23, 42, 0.72);
      border: 1px solid rgba(148, 163, 184, 0.3);
      pointer-events: none;
      font-size: 11px;
    }
    #mouth-bar-track {
      margin-top: 4px;
      width: 100%;
      height: 6px;
      border-radius: 999px;
      background: rgba(148, 163, 184, 0.25);
      overflow: hidden;
    }
    #mouth-bar-fill {
      width: 0%;
      height: 100%;
      background: linear-gradient(90deg, #38bdf8, #a78bfa);
      transition: width 30ms linear;
    }
    #subtitle {
      position: absolute;
      left: 50%;
      bottom: 48px;
      transform: translateX(-50%);
      max-width: 82vw;
      padding: 8px 16px;
      border-radius: 12px;
      background: rgba(15, 23, 42, 0.84);
      border: 1px solid rgba(196, 181, 253, 0.45);
      font-size: 18px;
      font-weight: 600;
      line-height: 1.4;
      text-align: center;
      text-shadow: 0 1px 2px rgba(0, 0, 0, 0.75);
      pointer-events: none;
      opacity: 0;
      transition: opacity 160ms ease;
    }
    #subtitle.visible { opacity: 1; }
  </style>
</head>
<body data-base-path="${safeBase}">
  <main id="stage" data-backend="webgl-preview">
    <canvas id="live2d-canvas" aria-label="Elysia Live2D WebGL Canvas"></canvas>
    <div id="hud">
      <span id="backend-badge" class="badge">webgl-preview</span>
      <span id="model-badge" class="badge">model: idle</span>
      <span id="expr-badge" class="badge" hidden></span>
      <span id="fps-badge" class="badge" hidden>0 fps</span>
    </div>
    <div id="mouth-meter-wrap" aria-label="Lip Sync Meter">
      <div>Mouth <span id="mouth-value">0%</span></div>
      <div id="mouth-bar-track"><div id="mouth-bar-fill"></div></div>
    </div>
    <div id="subtitle" role="status" aria-live="polite"></div>
  </main>
  <script type="module" src="${safeScript}"></script>
</body>
</html>
`
}

/**
 * Self-contained ES module WebGL2 Live2D renderer client served at `/public/plugin-live2d/renderer.js`.
 */
export const LIVE2D_WEBGL_RENDERER_SCRIPT = `(() => {
  'use strict';

  const stageEl = document.getElementById('stage');
  const canvas = document.getElementById('live2d-canvas');
  const backendBadge = document.getElementById('backend-badge');
  const modelBadge = document.getElementById('model-badge');
  const exprBadge = document.getElementById('expr-badge');
  const fpsBadge = document.getElementById('fps-badge');
  const mouthValueEl = document.getElementById('mouth-value');
  const mouthBarFillEl = document.getElementById('mouth-bar-fill');
  const subtitleEl = document.getElementById('subtitle');

  const queryParams = new URLSearchParams(window.location.search);
  const authToken = queryParams.get('token') || '';
  const isHudHidden = queryParams.get('hud') === '0';
  const rawBase = document.body.dataset.basePath || '.';
  const basePath = rawBase === '.' ? window.location.pathname.replace(/\\/[^/]*$/, '') : rawBase.replace(/\\/$/, '');

  if (isHudHidden) {
    const hud = document.getElementById('hud');
    const meter = document.getElementById('mouth-meter-wrap');
    if (hud) hud.style.display = 'none';
    if (meter) meter.style.display = 'none';
  }

  let currentState = null;
  let activeBackend = 'webgl-preview';
  let ws = null;
  let reconnectDelayMs = 800;
  let reconnectTimer = null;
  let isRevoked = false;
  let loadedModelKey = '';
  let cubismCorePromise = null;
  let cubismModel = null;
  let cubismTextures = [];
  let previewTexture = null;
  let previewAspect = 1;
  let activeExpressionParams = null;
  let loadedExpressionKey = '';
  let fpsFrameCount = 0;
  let fpsWindowStart = performance.now();
  let lastReportedFps = 0;
  let gl = null;
  let shaderProgram = null;
  let posBuffer = null;
  let uvBuffer = null;
  let idxBuffer = null;
  let aPosLoc = -1;
  let aUvLoc = -1;
  let uScaleLoc = null;
  let uOffsetLoc = null;
  let uOpacityLoc = null;
  let uTexLoc = null;

  function withToken(relativePath) {
    const clean = relativePath.startsWith('/') ? relativePath : '/' + relativePath;
    const url = new URL(basePath + clean, window.location.origin);
    if (authToken) url.searchParams.set('token', authToken);
    return url.toString();
  }

  function encodeAssetRelPath(relPath) {
    return relPath.split('/').map((seg) => encodeURIComponent(seg)).join('/');
  }

  function initWebgl() {
    gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: true })
      || canvas.getContext('webgl', { alpha: true, premultipliedAlpha: true, antialias: true });
    if (!gl) return;

    const vsSrc = [
      'attribute vec2 aPos;',
      'attribute vec2 aUv;',
      'uniform vec2 uScale;',
      'uniform vec2 uOffset;',
      'varying vec2 vUv;',
      'void main() {',
      '  vUv = aUv;',
      '  gl_Position = vec4(aPos * uScale + uOffset, 0.0, 1.0);',
      '}',
    ].join('\\n');

    const fsSrc = [
      'precision mediump float;',
      'varying vec2 vUv;',
      'uniform sampler2D uTex;',
      'uniform float uOpacity;',
      'void main() {',
      '  vec4 c = texture2D(uTex, vUv);',
      '  gl_FragColor = vec4(c.rgb, c.a * uOpacity);',
      '}',
    ].join('\\n');

    const vs = gl.createShader(gl.VERTEX_SHADER);
    gl.shaderSource(vs, vsSrc);
    gl.compileShader(vs);
    const fs = gl.createShader(gl.FRAGMENT_SHADER);
    gl.shaderSource(fs, fsSrc);
    gl.compileShader(fs);
    shaderProgram = gl.createProgram();
    gl.attachShader(shaderProgram, vs);
    gl.attachShader(shaderProgram, fs);
    gl.linkProgram(shaderProgram);

    aPosLoc = gl.getAttribLocation(shaderProgram, 'aPos');
    aUvLoc = gl.getAttribLocation(shaderProgram, 'aUv');
    uScaleLoc = gl.getUniformLocation(shaderProgram, 'uScale');
    uOffsetLoc = gl.getUniformLocation(shaderProgram, 'uOffset');
    uOpacityLoc = gl.getUniformLocation(shaderProgram, 'uOpacity');
    uTexLoc = gl.getUniformLocation(shaderProgram, 'uTex');

    posBuffer = gl.createBuffer();
    uvBuffer = gl.createBuffer();
    idxBuffer = gl.createBuffer();
  }

  function resizeCanvas() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(1, Math.floor(canvas.clientWidth * dpr));
    const height = Math.max(1, Math.floor(canvas.clientHeight * dpr));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
      if (gl) gl.viewport(0, 0, width, height);
    }
  }

  function uploadImageToTexture(img) {
    if (!gl) return null;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 1);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    return tex;
  }

  function loadImageElement(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Failed to load texture image'));
      img.src = url;
    });
  }

  function ensureCubismCoreLoaded() {
    if (window.Live2DCubismCore) return Promise.resolve(window.Live2DCubismCore);
    if (cubismCorePromise) return cubismCorePromise;
    cubismCorePromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = withToken('/sdk/live2dcubismcore.min.js');
      script.async = true;
      script.onload = () => {
        if (window.Live2DCubismCore) resolve(window.Live2DCubismCore);
        else reject(new Error('live2dcubismcore.min.js loaded without Live2DCubismCore global'));
      };
      script.onerror = () => reject(new Error('Failed to load live2dcubismcore.min.js'));
      document.head.appendChild(script);
    });
    return cubismCorePromise;
  }

  function releaseActiveGpuTextures() {
    if (!gl) return;
    for (const tex of cubismTextures) gl.deleteTexture(tex);
    cubismTextures = [];
    if (previewTexture) {
      gl.deleteTexture(previewTexture);
      previewTexture = null;
    }
    if (cubismModel && typeof cubismModel.release === 'function') {
      try { cubismModel.release(); } catch {}
    }
    cubismModel = null;
  }

  async function syncExpressionAsset() {
    if (!currentState || !currentState.assets) {
      activeExpressionParams = null;
      loadedExpressionKey = '';
      return;
    }
    const exprName = currentState.model.currentExpression;
    if (!exprName) {
      activeExpressionParams = null;
      loadedExpressionKey = '';
      return;
    }
    const exprRel = currentState.assets.expressionFiles[exprName];
    const key = currentState.assets.relativeModelPath + '::' + exprName;
    if (!exprRel || key === loadedExpressionKey) return;
    loadedExpressionKey = key;
    try {
      const resp = await fetch(withToken('/assets/model/' + encodeAssetRelPath(exprRel)));
      if (!resp.ok) return;
      const json = await resp.json();
      activeExpressionParams = Array.isArray(json.Parameters) ? json.Parameters : null;
    } catch {
      activeExpressionParams = null;
    }
  }

  async function loadModelAssetsIfChanged() {
    if (!currentState || !currentState.assets || !currentState.model.loaded) {
      if (loadedModelKey) {
        releaseActiveGpuTextures();
        loadedModelKey = '';
      }
      return;
    }
    const nextKey = currentState.assets.relativeModelPath + '|' + String(currentState.sdkAvailable);
    if (nextKey === loadedModelKey) return;
    loadedModelKey = nextKey;
    releaseActiveGpuTextures();

    const texPaths = currentState.assets.textureRelPaths || [];
    if (currentState.sdkAvailable) {
      try {
        const core = await ensureCubismCoreLoaded();
        const mocResp = await fetch(withToken('/assets/model/' + encodeAssetRelPath(currentState.assets.moc3RelPath)));
        if (!mocResp.ok) throw new Error('Failed to fetch moc3');
        const mocBuf = await mocResp.arrayBuffer();
        const moc = core.Moc.fromArrayBuffer(mocBuf);
        if (!moc) throw new Error('Invalid moc3 binary');
        cubismModel = core.Model.fromMoc(moc);
        const imgs = await Promise.all(texPaths.map((p) => loadImageElement(withToken('/assets/model/' + encodeAssetRelPath(p)))));
        cubismTextures = imgs.map((img) => uploadImageToTexture(img)).filter(Boolean);
        activeBackend = 'webgl-cubism';
        updateDomFromState();
        return;
      } catch {
        activeBackend = 'webgl-preview';
      }
    }

    if (texPaths.length > 0) {
      try {
        const firstImg = await loadImageElement(withToken('/assets/model/' + encodeAssetRelPath(texPaths[0])));
        previewAspect = firstImg.naturalWidth > 0 && firstImg.naturalHeight > 0
          ? firstImg.naturalWidth / firstImg.naturalHeight
          : 1;
        previewTexture = uploadImageToTexture(firstImg);
      } catch {
        previewTexture = null;
      }
    }
    activeBackend = 'webgl-preview';
    updateDomFromState();
  }

  function applyStageBackground() {
    if (!currentState || !stageEl) return;
    const stage = currentState.stage;
    if (stage.bgMode === 'color') {
      stageEl.style.backgroundImage = 'none';
      const hex = stage.bgColor || '#000000';
      const r = parseInt(hex.slice(1, 3), 16) || 0;
      const g = parseInt(hex.slice(3, 5), 16) || 0;
      const b = parseInt(hex.slice(5, 7), 16) || 0;
      stageEl.style.backgroundColor = 'rgba(' + r + ',' + g + ',' + b + ',' + String(stage.bgAlpha) + ')';
    } else if (stage.bgMode === 'image' && stage.bgImage) {
      stageEl.style.backgroundColor = 'transparent';
      stageEl.style.backgroundImage = 'url("' + withToken('/assets/bg/' + encodeAssetRelPath(stage.bgImage)) + '")';
    } else {
      stageEl.style.backgroundColor = 'transparent';
      stageEl.style.backgroundImage = 'none';
    }
  }

  function updateDomFromState() {
    if (!currentState) return;
    stageEl.dataset.backend = activeBackend;
    backendBadge.textContent = activeBackend;
    modelBadge.textContent = currentState.model.loaded
      ? 'model: ' + currentState.model.path
      : 'model: idle';

    const exprText = currentState.model.currentExpression || currentState.activeMotion || '';
    if (exprText) {
      exprBadge.hidden = false;
      exprBadge.textContent = exprText;
    } else {
      exprBadge.hidden = true;
    }

    fpsBadge.hidden = !currentState.stage.fpsOverlay;
    const pct = Math.round(Math.max(0, Math.min(1, currentState.mouthOpenY || 0)) * 100);
    mouthValueEl.textContent = String(pct) + '%';
    mouthBarFillEl.style.width = String(pct) + '%';

    const sub = currentState.subtitle;
    const isSubActive = sub && sub.text && (sub.expiresAt === null || Date.now() < sub.expiresAt);
    if (isSubActive) {
      subtitleEl.textContent = sub.text;
      subtitleEl.classList.add('visible');
    } else {
      subtitleEl.classList.remove('visible');
    }
    applyStageBackground();
  }

  function applyCubismParameters(timeSec) {
    if (!cubismModel || !currentState) return;
    const params = cubismModel.parameters;
    const ids = params.ids;
    const values = params.values;
    const defaults = params.defaultValues;
    for (let i = 0; i < ids.length; i += 1) {
      values[i] = defaults[i];
    }
    if (Array.isArray(activeExpressionParams)) {
      for (const item of activeExpressionParams) {
        const idx = ids.indexOf(item.Id);
        if (idx < 0 || typeof item.Value !== 'number') continue;
        if (item.Blend === 'Multiply') values[idx] *= item.Value;
        else if (item.Blend === 'Overwrite') values[idx] = item.Value;
        else values[idx] += item.Value;
      }
    }
    const mouthIdx = ids.indexOf('ParamMouthOpenY');
    if (mouthIdx >= 0) values[mouthIdx] = currentState.mouthOpenY || 0;
    const breathIdx = ids.indexOf('ParamBreath');
    if (breathIdx >= 0) values[breathIdx] = 0.5 + 0.5 * Math.sin(timeSec * 1.8);
    const angleZIdx = ids.indexOf('ParamAngleZ');
    if (angleZIdx >= 0) {
      values[angleZIdx] = (currentState.stage.windX || 0) * 8 + Math.sin(timeSec * 1.1) * 2;
    }
    cubismModel.update();
  }

  function drawCubismFrame(timeSec) {
    applyCubismParameters(timeSec);
    const drawables = cubismModel.drawables;
    const count = drawables.count;
    const order = [];
    for (let i = 0; i < count; i += 1) order.push(i);
    order.sort((a, b) => drawables.renderOrders[a] - drawables.renderOrders[b]);

    const t = currentState.transform;
    const aspect = canvas.width / Math.max(1, canvas.height);
    const sx = (t.scale || 1) / Math.max(aspect, 0.25);
    const sy = t.scale || 1;
    const ox = (t.offsetX || 0) / Math.max(1, canvas.clientWidth);
    const oy = -(t.offsetY || 0) / Math.max(1, canvas.clientHeight);

    gl.useProgram(shaderProgram);
    gl.uniform2f(uScaleLoc, sx, sy);
    gl.uniform2f(uOffsetLoc, ox, oy);
    gl.uniform1i(uTexLoc, 0);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    for (const idx of order) {
      const opacity = drawables.opacities[idx];
      if (opacity <= 0.001) continue;
      const texIdx = drawables.textureIndices[idx];
      const tex = cubismTextures[texIdx];
      if (!tex) continue;

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1f(uOpacityLoc, opacity);

      gl.bindBuffer(gl.ARRAY_BUFFER, posBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, drawables.vertexPositions[idx], gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(aPosLoc);
      gl.vertexAttribPointer(aPosLoc, 2, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, uvBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, drawables.vertexUvs[idx], gl.STATIC_DRAW);
      gl.enableVertexAttribArray(aUvLoc);
      gl.vertexAttribPointer(aUvLoc, 2, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuffer);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, drawables.indices[idx], gl.STATIC_DRAW);
      gl.drawElements(gl.TRIANGLES, drawables.indices[idx].length, gl.UNSIGNED_SHORT, 0);
    }
  }

  function drawPreviewQuadFrame(timeSec) {
    if (!previewTexture || !currentState) return;
    const t = currentState.transform;
    const canvasAspect = canvas.width / Math.max(1, canvas.height);
    const breathScale = 1 + 0.015 * Math.sin(timeSec * 2.2);
    const mouthPulse = 1 + (currentState.mouthOpenY || 0) * 0.04;
    const baseScale = (t.scale || 1) * 0.78 * breathScale * mouthPulse;
    const sx = (previewAspect >= canvasAspect ? baseScale : baseScale * (previewAspect / canvasAspect));
    const sy = (previewAspect >= canvasAspect ? baseScale * (canvasAspect / previewAspect) : baseScale);
    const swayX = Math.sin(timeSec * 1.4) * 0.01 + (currentState.stage.windX || 0) * 0.04;
    const ox = ((t.offsetX || 0) / Math.max(1, canvas.clientWidth)) + swayX;
    const oy = -(t.offsetY || 0) / Math.max(1, canvas.clientHeight);

    const verts = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]);
    const uvs = new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]);
    const indices = new Uint16Array([0, 1, 2, 2, 1, 3]);

    gl.useProgram(shaderProgram);
    gl.uniform2f(uScaleLoc, sx, sy);
    gl.uniform2f(uOffsetLoc, ox, oy);
    gl.uniform1f(uOpacityLoc, 1.0);
    gl.uniform1i(uTexLoc, 0);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, previewTexture);

    gl.bindBuffer(gl.ARRAY_BUFFER, posBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(aPosLoc);
    gl.vertexAttribPointer(aPosLoc, 2, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, uvBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, uvs, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(aUvLoc);
    gl.vertexAttribPointer(aUvLoc, 2, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
  }

  function renderLoop(nowMs) {
    resizeCanvas();
    if (gl) {
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      if (cubismModel && cubismTextures.length > 0) {
        drawCubismFrame(nowMs / 1000);
      } else if (previewTexture) {
        drawPreviewQuadFrame(nowMs / 1000);
      }
    }

    fpsFrameCount += 1;
    const elapsed = nowMs - fpsWindowStart;
    if (elapsed >= 1000) {
      const fps = Math.round((fpsFrameCount * 1000) / elapsed);
      fpsFrameCount = 0;
      fpsWindowStart = nowMs;
      if (fpsBadge) fpsBadge.textContent = String(fps) + ' fps';
      if (ws && ws.readyState === WebSocket.OPEN && Math.abs(fps - lastReportedFps) >= 2) {
        lastReportedFps = fps;
        try {
          ws.send(JSON.stringify({ type: 'client.telemetry', fps, backend: activeBackend }));
        } catch {}
      }
    }

    if (currentState && currentState.subtitle && currentState.subtitle.expiresAt !== null && Date.now() >= currentState.subtitle.expiresAt) {
      subtitleEl.classList.remove('visible');
    }

    requestAnimationFrame(renderLoop);
  }

  function handlePushMessage(frame) {
    if (!frame || typeof frame !== 'object') return;
    if (frame.type === 'snapshot' && frame.state) {
      currentState = frame.state;
      activeBackend = frame.state.backend || 'webgl-preview';
      updateDomFromState();
      void loadModelAssetsIfChanged();
      void syncExpressionAsset();
      return;
    }
    if (!currentState) return;
    if (frame.type === 'lipSync' && typeof frame.mouthOpenY === 'number') {
      currentState = { ...currentState, mouthOpenY: frame.mouthOpenY };
      const pct = Math.round(Math.max(0, Math.min(1, frame.mouthOpenY)) * 100);
      mouthValueEl.textContent = String(pct) + '%';
      mouthBarFillEl.style.width = String(pct) + '%';
      return;
    }
    if (frame.type === 'expression') {
      currentState = {
        ...currentState,
        model: { ...currentState.model, currentExpression: frame.currentExpression },
      };
      updateDomFromState();
      void syncExpressionAsset();
      return;
    }
    if (frame.type === 'motion') {
      currentState = { ...currentState, activeMotion: frame.activeMotion };
      updateDomFromState();
      return;
    }
    if (frame.type === 'subtitle') {
      currentState = { ...currentState, subtitle: frame.subtitle };
      updateDomFromState();
      return;
    }
    if (frame.type === 'stage') {
      currentState = {
        ...currentState,
        stage: frame.stage,
        transform: frame.transform,
        window: frame.window,
      };
      updateDomFromState();
    }
  }

  async function probeAuthOnClose() {
    try {
      const resp = await fetch(withToken('/snapshot'));
      if (resp.status === 401 || resp.status === 403) {
        isRevoked = true;
        backendBadge.textContent = 'auth-revoked';
      }
    } catch {}
  }

  function connectWs() {
    if (isRevoked) return;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = proto + '//' + window.location.host + basePath + '/ws';
    const protocols = authToken ? ['elysia-live2d', 'elysia-live2d.' + authToken] : ['elysia-live2d'];
    ws = new WebSocket(wsUrl, protocols);
    ws.onopen = () => { reconnectDelayMs = 800; };
    ws.onmessage = (event) => {
      try {
        handlePushMessage(JSON.parse(String(event.data)));
      } catch {}
    };
    ws.onclose = async (event) => {
      if (event.code === 4001) {
        isRevoked = true;
        backendBadge.textContent = 'auth-revoked';
        return;
      }
      if (event.code === 1006) await probeAuthOnClose();
      if (isRevoked) return;
      reconnectTimer = setTimeout(() => {
        reconnectDelayMs = Math.min(reconnectDelayMs * 2, 10000);
        connectWs();
      }, reconnectDelayMs);
    };
  }

  initWebgl();
  requestAnimationFrame(renderLoop);
  window.addEventListener('beforeunload', () => {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (ws) ws.close();
  });

  // Expose deterministic test/embed hook for /overlay/live2d integration.
  window.__ELYSIA_LIVE2D_APPLY_FRAME__ = handlePushMessage;
  if (Array.isArray(window.__ELYSIA_LIVE2D_PENDING_FRAMES__)) {
    const queued = window.__ELYSIA_LIVE2D_PENDING_FRAMES__.splice(0);
    for (const pendingFrame of queued) {
      handlePushMessage(pendingFrame);
    }
  }
  const isEmbedded = queryParams.get('embed') === '1' || document.body.dataset.embed === '1';
  if (!isEmbedded) {
    connectWs();
  }
})();
`
