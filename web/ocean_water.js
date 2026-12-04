// @ts-check
/* Display-only water: validated borrowed module grids and fixed-size visual
 * particles. Coordinates here are world x,y,depth (depth positive down).
 * Endpoint interpolation clamps; wrapping positions never blends edge nodes. */
(function (root) {
  "use strict";
  function createReader() {
    var owner = null, key = "", generation = 0, depthsPtr = 0, velocityPtr = 0, floatCount = 0;
    /** @type {OceanWaterView | null} */
    var cached = null;
    function reset() { owner = null; key = ""; cached = null; generation++; }
    function read(m, cfg, epoch, width, height, depth) {
      if (!(cfg.currentStrength > 0 || cfg.waveSpeed > 0)) { if (owner) reset(); return null; }
      var required = ["sync", "abi", "flags", "cols", "rows", "layers", "float_count", "frame", "depths", "velocity"];
      if (!required.every(function (k) { return typeof m["_oc_water_" + k] === "function"; })) return null;
      var frame = new Float64Array(m.wasmMemory.buffer, m._oc_stats(), m._oc_stats_len())[1];
      var next = [epoch, frame, cfg.currentStrength, cfg.waveSpeed, cfg.waveBand, cfg.waveGravity, cfg.deepCurrent].join("/");
      var buf = m.wasmMemory.buffer;
      if (owner === m && key === next) {
        if (cached && cached.velocity.buffer !== buf) {
          cached = Object.assign({}, cached, {
            depths: new Float32Array(buf, depthsPtr, cached.layers),
            velocity: new Float32Array(buf, velocityPtr, floatCount)
          });
        }
        return cached;
      }
      owner = m; key = next; cached = null;
      var cols = Math.ceil(width / 60) + 1, rows = Math.ceil(height / 60) + 1;
      cols = Math.max(2, Math.min(257, cols)); rows = Math.max(2, Math.min(257, rows));
      // ABI 1 permits at most 24,576 sampled nodes over all seven layers.
      while (cols * rows * 7 > 24576) { if (cols >= rows) cols--; else rows--; }
      if (m._oc_water_abi() !== 1 || m._oc_water_sync(cols, rows) !== 1) return null;
      var flags = m._oc_water_flags(), layers = m._oc_water_layers(), count = m._oc_water_float_count();
      if (!Number.isInteger(flags) || flags < 1 || flags > 3 || m._oc_water_cols() !== cols || m._oc_water_rows() !== rows ||
          layers !== 7 || count !== cols * rows * layers * 3 || m._oc_water_frame() !== frame) return null;
      var dp = m._oc_water_depths(), vp = m._oc_water_velocity();
      buf = m.wasmMemory.buffer; // sync can allocate and replace every heap view
      function inside(p, n) { return Number.isSafeInteger(p) && p > 0 && p % 4 === 0 && p + n * 4 <= buf.byteLength; }
      if (!inside(dp, layers) || !inside(vp, count)) return null;
      var depths = new Float32Array(buf, dp, layers), velocity = new Float32Array(buf, vp, count);
      if (depths[0] !== 0 || depths[layers - 1] !== depth || !depths.every(function (d, i) {
        return Number.isFinite(d) && d >= 0 && d <= depth && (!i || d > depths[i - 1]);
      }) || !velocity.every(Number.isFinite)) return null;
      depthsPtr = dp; velocityPtr = vp; floatCount = count;
      cached = { abi: 1, flags: flags, cols: cols, rows: rows, layers: layers, frame: frame,
                 generation: generation, width: width, height: height, depth: depth, depths: depths, velocity: velocity };
      return cached;
    }
    return { read: read, reset: reset };
  }
  /** @param {OceanWaterView} w @param {number[]} out */
  function sample(w, x, y, d, out) {
    var gx = Math.max(0, Math.min(w.cols - 1, x / w.width * (w.cols - 1)));
    var gy = Math.max(0, Math.min(w.rows - 1, y / w.height * (w.rows - 1)));
    var ix = Math.min(w.cols - 2, Math.floor(gx)), iy = Math.min(w.rows - 2, Math.floor(gy));
    var fx = gx - ix, fy = gy - iy, iz = 0;
    d = Math.max(0, Math.min(w.depth, d));
    while (iz < w.layers - 2 && d > w.depths[iz + 1]) iz++;
    var fz = (d - w.depths[iz]) / (w.depths[iz + 1] - w.depths[iz]);
    for (var c = 0; c < 3; c++) {
      var value = 0;
      for (var z = 0; z < 2; z++) for (var j = 0; j < 2; j++) for (var i = 0; i < 2; i++) {
        var k = (((iz + z) * w.rows + iy + j) * w.cols + ix + i) * 3 + c;
        value += w.velocity[k] * (i ? fx : 1 - fx) * (j ? fy : 1 - fy) * (z ? fz : 1 - fz);
      }
      out[c] = value;
    }
  }
  function wrap(v, span) { return ((v % span) + span) % span; }
  /** Persistent XYZ + midpoint integration; randomness belongs to the renderer. */
  function createParticles(count, random, inset) {
    inset = inset || 0;
    var xyz = new Float32Array(count * 3), velocity = [0, 0, 0], mid = [0, 0, 0];
    var epoch = -1, generation = -1, tick = -1, active = false;
    function seed(i, w) { xyz[i] = inset + random() * (w.width - 2 * inset); xyz[i + 1] = inset + random() * (w.height - 2 * inset); xyz[i + 2] = (0.02 + random() * 0.96) * w.depth; }
    function reset() { active = false; tick = -1; }
    /** @param {OceanWaterView} w */
    function update(w, worldEpoch, dt, walls, settling, reduced) {
      // Reset on missing history, new/open/Restart/Turbo epoch or generation,
      // rewind, or unseen simulation steps (dashboard gap). A contiguous
      // rendered interval has frame - tick == round(dt / 0.016), even at 64x.
      var restart = !active || epoch !== worldEpoch || generation !== w.generation || w.frame < tick ||
                    w.frame - tick > Math.max(1, Math.round(dt / 0.016));
      if (restart) { for (var i = 0; i < xyz.length; i += 3) seed(i, w); }
      var integrate = !restart && !reduced && w.frame !== tick && Number.isFinite(dt) && dt > 0;
      epoch = worldEpoch; generation = w.generation; tick = w.frame; active = true;
      if (!integrate) return;
      var substeps = Math.ceil(dt / 0.256), h = dt / substeps;
      for (var i = 0; i < xyz.length; i += 3) for (var step = 0; step < substeps; step++) {
        if (!Number.isFinite(xyz[i]) || !Number.isFinite(xyz[i + 1]) || !Number.isFinite(xyz[i + 2])) seed(i, w);
        sample(w, xyz[i], xyz[i + 1], xyz[i + 2], velocity);
        if (!velocity.every(Number.isFinite)) break; // a stale/bad sample cannot poison history
        sample(w, xyz[i] + velocity[0] * h / 2, xyz[i + 1] + velocity[1] * h / 2,
               xyz[i + 2] + (velocity[2] + settling) * h / 2, mid);
        if (!mid.every(Number.isFinite)) break;
        var nx = xyz[i] + mid[0] * h, ny = xyz[i + 1] + mid[1] * h, nd = xyz[i + 2] + (mid[2] + settling) * h;
        if (!Number.isFinite(nx) || !Number.isFinite(ny) || !Number.isFinite(nd)) break;
        xyz[i] = nx; xyz[i + 1] = ny; xyz[i + 2] = nd;
        if (nd <= 0 || nd >= w.depth ||
            (walls && (nx < inset || nx > w.width - inset || ny < inset || ny > w.height - inset))) seed(i, w);
        else if (!walls) { xyz[i] = inset + wrap(nx - inset, w.width - 2 * inset); xyz[i + 1] = inset + wrap(ny - inset, w.height - 2 * inset); }
      }
    }
    return { xyz: xyz, update: update, reset: reset };
  }
  root.EvoOceanWater = { createReader: createReader, sample: sample, createParticles: createParticles };
})(window);
