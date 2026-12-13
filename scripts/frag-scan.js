/**
 * frag-scan.js — Frag Bench: client-side WebGL renderer for live .frag shaders.
 *
 * Served at http://localhost:8899/frag by serve.mjs. The UI renders the
 * PRESENT-SET: it reconciles the grid against the authoritative /api/shaders
 * list (name + mtime) — one node per shader, replaced (never duplicated) when
 * the file's mtime changes on disk, removed when the file disappears. SSE
 * {shaders:1} events just trigger a reconcile pass.
 *
 * Drag-out is native: the swatch is a real <img> backed by a blob URL, so
 * Chromium honours the DownloadURL hint and Firefox serializes the image on
 * drop — no JS drag-and-drop overrides. A per-swatch "Save As" anchor exists
 * as a fallback (serializes the render as .png), plus server-assisted "→
 * fragments".
 *
 * GL context policy: alpha:false (opaque fills — shader textures composite
 * predictably in the layout pipeline) unless the shader opts out with a
 * `//! alpha` directive, which renders on a transparent context (straight
 * alpha) so the exported PNG keeps the alpha the shader writes.
 *
 * Shader directives (comment lines, anywhere in the .frag):
 *   //! texture <sampler-name> <url-path>   bind an image to uniform sampler2D
 *                                          <sampler-name> (texture unit = order)
 *   //! canvas image                        render at the first texture's size
 *   //! canvas <width> <height>             render at a fixed size
 *   //! alpha                               transparent context (see above)
 */
export class FragBench {
  constructor(width = 1024, height = 1024) {
    this.width = width;
    this.height = height;
    this.lost = false;
    this.gls = new Map(); // "opaque" | "alpha" -> { gl, canvas, vShader }
  }

  #ctx(alpha) {
    const key = alpha ? "alpha" : "opaque";
    if (this.gls.has(key)) return this.gls.get(key);
    const canvas = document.createElement("canvas");
    canvas.width = this.width;
    canvas.height = this.height;
    canvas.addEventListener("webglcontextlost", (e) => {
      e.preventDefault();
      this.lost = true;
    });
    canvas.addEventListener("webglcontextrestored", () => {
      this.gls.delete(key);
      this.lost = false;
    });
    const gl = canvas.getContext("webgl2", {
      preserveDrawingBuffer: true,
      alpha, // opaque fills by default; see header note
      premultipliedAlpha: false, // straight alpha in the exported PNG
    });
    const ctx = { gl, canvas };
    if (gl) this.#setupQuad(ctx);
    this.gls.set(key, ctx);
    return ctx;
  }

  #setupQuad(ctx) {
    const gl = ctx.gl;
    // Fullscreen triangle (faster and cleaner than two triangles).
    const vs = `#version 300 es
      in vec2 pos;
      void main() { gl_Position = vec4(pos, 0.0, 1.0); }`;
    ctx.vShader = this.compile(gl, gl.VERTEX_SHADER, vs);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  }

  // `//! name args` comment lines -> { textures: [{sampler, url}], canvas, alpha }
  static directives(src) {
    const d = { textures: [], canvas: null, alpha: false };
    for (const line of src.split("\n")) {
      const m = line.match(/^\s*\/\/!\s*(\w+)\s*(.*)$/);
      if (!m) continue;
      const args = m[2].trim().split(/\s+/);
      if (m[1] === "texture" && args.length >= 2) d.textures.push({ sampler: args[0], url: args[1] });
      else if (m[1] === "canvas") d.canvas = args[0] === "image" ? { image: true } : { width: +args[0], height: +args[1] };
      else if (m[1] === "alpha") d.alpha = true;
    }
    return d;
  }

  // Loads a directive's image and uploads it as a texture on unit `unit`.
  static #uploadTexture(gl, unit, url) {
    return new Promise((res, rej) => {
      const img = new Image();
      img.onload = () => {
        const tex = gl.createTexture();
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        res({ tex, width: img.naturalWidth, height: img.naturalHeight });
      };
      img.onerror = () => rej(new Error(`failed to load texture ${url}`));
      img.src = url;
    });
  }

  compile(gl, type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      const err = gl.getShaderInfoLog(s);
      gl.deleteShader(s);
      throw new Error(err);
    }
    return s;
  }

  // Deterministic seed: the same shader name always previews as the same
  // texture (no gallery flicker on re-render); explicit seed overrides.
  seedFrom(name) {
    let h = 0x811c9dc5; // FNV-1a
    for (let i = 0; i < name.length; i++) {
      h ^= name.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return (h % 10000) / 100;
  }

  // Turns .frag code into a draggable PNG swatch, or an error card with the
  // compile/link log if the agent wrote broken GLSL.
  // Returns { name, img, dataUrl } on success or { name, error } on failure.
  async renderToImage(name, fragSource, opts = {}) {
    const { time = 0.0, seed, width, height } = opts;
    if (this.lost) return { name, error: "WebGL context lost — waiting for restore" };

    const d = FragBench.directives(fragSource);
    const { gl, canvas } = this.#ctx(d.alpha);
    if (!gl) return { name, error: "no webgl2 context" };

    // `//! texture` images, uploaded in directive order (texture unit = index).
    const texs = [];
    try {
      for (let i = 0; i < d.textures.length; i++) {
        const t = await FragBench.#uploadTexture(gl, i, d.textures[i].url);
        texs.push(t);
      }
    } catch (err) {
      return { name, error: err.message };
    }

    // Render size: explicit opt > `//! canvas` directive > bench default.
    const size = d.canvas?.image
      ? [texs[0]?.width ?? this.width, texs[0]?.height ?? this.height]
      : d.canvas
        ? [d.canvas.width, d.canvas.height]
        : [this.width, this.height];
    canvas.width = width ?? size[0];   // per-render size override
    canvas.height = height ?? size[1];

    const prog = gl.createProgram();
    let fShader = null;
    gl.attachShader(prog, this.gls.get(d.alpha ? "alpha" : "opaque").vShader);

    try {
      fShader = this.compile(gl, gl.FRAGMENT_SHADER, fragSource);
      gl.attachShader(prog, fShader);
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        const err = gl.getProgramInfoLog(prog);
        throw new Error(`link error:\n${err}`);
      }
      gl.useProgram(prog);

      const loc = gl.getAttribLocation(prog, "pos");
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

      // Base uniforms (null locations are silently ignored by GL).
      gl.uniform2f(gl.getUniformLocation(prog, "u_resolution"), canvas.width, canvas.height);
      gl.uniform1f(gl.getUniformLocation(prog, "u_time"), time);
      gl.uniform1f(gl.getUniformLocation(prog, "u_seed"), seed ?? this.seedFrom(name));
      // `//! texture` samplers -> their texture unit.
      d.textures.forEach((t, i) => gl.uniform1i(gl.getUniformLocation(prog, t.sampler), i));

      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      const blob = await new Promise((res) => canvas.toBlob(res, "image/png"));
      if (!blob) throw new Error("canvas.toBlob returned null");
      const url = URL.createObjectURL(blob);

      const img = document.createElement("img");
      img.src = url;
      img.alt = name;
      img.draggable = true;

      // Native drag-out hint for Chromium (Firefox drags <img> natively).
      const cleanName = name.replace(/\.frag$/, "") + ".png";
      img.addEventListener("dragstart", (e) => {
        e.dataTransfer.setData("DownloadURL", `image/png:${cleanName}:${url}`);
      });

      // The blob URL outlives this render (the <img> needs it); hand the
      // caller a dataURL too for server-assisted saving.
      return { name, img, dataUrl: canvas.toDataURL("image/png") };
    } catch (err) {
      return { name, error: err.message };
    } finally {
      for (const t of texs) gl.deleteTexture(t.tex);
      if (fShader) {
        gl.detachShader(prog, fShader);
        gl.deleteShader(fShader); // no shader leak across re-renders
      }
      gl.deleteProgram(prog);
    }
  }
}

// ---- Bench UI --------------------------------------------------------------
// (auto-runs when the page hosts #bench, i.e. the /frag page; the /cloud page
// imports the class only and builds its own right-hand pane)
if (document.getElementById("bench")) {
const bench = new FragBench(1024, 1024);
const grid = document.getElementById("bench");
const status = document.getElementById("bench-status");
const cache = new Map(); // name -> { mtime, node }

// Build a keyed card synchronously (placeholder first), then fill it in
// asynchronously — so rapid successive SSE events never duplicate entries:
// the cache already knows the new mtime by the time the next reconcile runs.
function buildCard(name, mtime) {
  const wrap = document.createElement("div");
  wrap.className = "swatch-wrap";
  const label = document.createElement("div");
  label.className = "swatch-label";
  label.textContent = name + " · seed=" + bench.seedFrom(name).toFixed(2);
  const cardEl = document.createElement("div");
  cardEl.className = "swatch";
  cardEl.textContent = "rendering…";
  wrap.append(label, cardEl);
  cache.set(name, { mtime, node: wrap });

  (async () => {
    try {
      const src = await (await fetch("/resources/shaders/" + name)).text();
      const r = await bench.renderToImage(name, src);
      if (!wrap.isConnected) return; // superseded by a newer change
      if (r.error) {
        const errBox = document.createElement("pre");
        errBox.className = "frag-error";
        errBox.textContent = `[${r.name}]\n${r.error}`;
        cardEl.replaceWith(errBox);
      } else {
        cardEl.textContent = "";
        const save = document.createElement("a");
        save.href = r.dataUrl;
        save.download = r.name.replace(/\.frag$/, "") + ".png";
        save.className = "swatch-save";
        save.textContent = "Save As";
        const post = document.createElement("a");
        post.className = "swatch-save";
        post.textContent = "→ fragments";
        post.onclick = async () => {
          const res = await fetch("/api/fragments", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: r.name.replace(/\.frag$/, ""), dataUrl: r.dataUrl }),
          });
          post.textContent = res.ok ? "✓ dropped" : "✗ failed";
          setTimeout(() => (post.textContent = "→ fragments"), 1500);
        };
        cardEl.append(r.img, save, post);
      }
    } catch {
      if (wrap.isConnected) {
        cardEl.className = "swatch frag-error";
        cardEl.textContent = "fetch failed";
      }
    }
  })();
  return wrap;
}

async function refreshShaders() {
  let shaders = [];
  try {
    shaders = await (await fetch("/api/shaders")).json();
  } catch {
    status.textContent = "server unreachable";
    return;
  }
  // Reconcile against the authoritative present-set.
  const seen = new Set();
  for (const { name, mtime } of shaders) {
    seen.add(name);
    const prev = cache.get(name);
    if (prev && prev.mtime === mtime && prev.node.isConnected) continue; // unchanged
    if (prev) prev.node.remove();
    grid.appendChild(buildCard(name, mtime));
  }
  for (const [name, prev] of cache)
    if (!seen.has(name)) {
      prev.node.remove();
      cache.delete(name);
    }
  status.textContent = `${shaders.length} shader(s) — drag a swatch to your file manager, or "→ fragments"`;
}

// Live updates: the server watches resources/shaders/ and pushes {shaders:1}.
const es = new EventSource("/cloud/events");
es.onmessage = (e) => {
  if (!e.data) return;
  const d = JSON.parse(e.data);
  if (d.shaders) refreshShaders();
};
es.onopen = () => refreshShaders();
es.onerror = () => (status.textContent = "event stream down — retrying");
} // end #bench auto-run guard
