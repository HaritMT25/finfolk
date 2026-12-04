// @ts-check
/* Display-only water: validated borrowed module grids and fixed-size visual
 * particles. Coordinates here are world x,y,depth (depth positive down).
 * Endpoint interpolation clamps; wrapping positions never blends edge nodes. */
(function (root) {
  "use strict";
  // ABI 1: the module's grid has oc_water_layers() depth knots (src/ocean/water_sampler.hpp places them by the
  // waves' attenuation; the count is the module's, read from it, never assumed here) and at most BUDGET nodes in
  // all; so at most BUDGET / layers a layer (1638 at the module's 15).
  var ABI = 1, BUDGET = 24576, MAX_AXIS = 257;
  // The waves: three trains of FIXED mode numbers over the tank, (6,0) (2,3) (4,-2) (src/ocean/ocean_flow.hpp
  // kWaveModes), so their wavelengths scale with the tank; with glass walls each is a standing pair of up to
  // 13 half-waves across x and 7 across y (wallModeB). The shortest wave is therefore 2W/13 along x and 2H/7
  // along y in every tank, and PER_WAVE samples per such wave need 6.5 x PER_WAVE + 1 columns and
  // 3.5 x PER_WAVE + 1 rows. PER_WAVE 8: linear interpolation at a spacing of lambda/8 loses at most
  // 1 - cos(pi/8) = 7.6% of a train's amplitude (mid-cell, at a crest; bilinear: at most that per axis)
  // and never turns it; at ~2 samples per wave or fewer the nodes alias (a 100-wide tank's old 3 x 3 grid
  // drew its waves the wrong way). 53 x 29 = 1537 nodes, inside the per-layer 1638 at 15 layers; walls off
  // would need fewer (49 x 25), the walls' count is used for both.
  var PER_WAVE = 8, WAVE_COLS = Math.ceil(6.5 * PER_WAVE) + 1, WAVE_ROWS = Math.ceil(3.5 * PER_WAVE) + 1;
  /** The page's grid for a module of `layers` depth knots: the current's 60-unit spacing (its eddies), at least
   * the waves' resolution when they run, then shrunk to the budget, never below the waves'. If the budget could
   * not hold the waves' resolution (it can at 15 layers: 1537 <= 1638; more than 15 could not) the water is not
   * drawn at all rather than drawn aliased: null.
   * @param {Record<string, any>} cfg @param {number} width @param {number} height @param {number} layers
   * @returns {[number, number] | null} */
  function gridFor(cfg, width, height, layers) {
    if (!(Number.isInteger(layers) && layers >= 2)) return null;
    var perLayer = Math.floor(BUDGET / layers), waves = cfg.waveSpeed > 0;
    var minCols = waves ? WAVE_COLS : 2, minRows = waves ? WAVE_ROWS : 2;
    if (minCols * minRows > perLayer) return null;
    var cols = Math.max(minCols, Math.ceil(width / 60) + 1), rows = Math.max(minRows, Math.ceil(height / 60) + 1);
    cols = Math.min(MAX_AXIS, cols); rows = Math.min(MAX_AXIS, rows);
    while (cols * rows > perLayer) {
      if ((cols >= rows || rows <= minRows) && cols > minCols) cols--; else rows--;
    }
    return [cols, rows];
  }
  /** the module's heap, through the page's one helper (EvoOceanHandoff.buffer); null without it */
  function heapOf(m) { var H = root.EvoOceanHandoff; return H ? H.buffer(m) : null; }
  function createReader() {
    var owner = null, key = "", generation = 0, depthsPtr = 0, velocityPtr = 0, floatCount = 0;
    // The module's depth-knot count (oc_water_layers()), learnt once per module from a 2 x 2 sync (inside the
    // budget for any count up to 6144); it is a constant of the module build. 0: not known yet.
    var layersOf = null, moduleLayers = 0;
    /** @type {OceanWaterView | null} */
    var cached = null;
    function reset() { owner = null; key = ""; cached = null; generation++; }
    function read(m, cfg, epoch, width, height, depth) {
      if (!(cfg.currentStrength > 0 || cfg.waveSpeed > 0)) { if (owner) reset(); return null; }
      var required = ["sync", "abi", "flags", "cols", "rows", "layers", "float_count", "frame", "depths", "velocity"];
      if (!required.every(function (k) { return typeof m["_oc_water_" + k] === "function"; })) return null;
      var buf = heapOf(m);
      if (!buf) return null;
      var frame = new Float64Array(buf, m._oc_stats(), m._oc_stats_len())[1];
      var next = [epoch, frame, cfg.currentStrength, cfg.waveSpeed, cfg.waveBand, cfg.waveGravity, cfg.deepCurrent].join("/");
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
      if (m._oc_water_abi() !== ABI) return null;
      if (layersOf !== m) {
        // Frame zero or water off: flags 0, no layers yet; ask again next time.
        if (m._oc_water_sync(2, 2) !== 1) return null;
        var learnt = m._oc_water_layers();
        if (!(Number.isInteger(learnt) && learnt >= 2)) return null;
        layersOf = m; moduleLayers = learnt;
      }
      var grid = gridFor(cfg, width, height, moduleLayers);
      if (!grid) return null;
      var cols = grid[0], rows = grid[1];
      if (m._oc_water_sync(cols, rows) !== 1) return null;
      var flags = m._oc_water_flags(), layers = m._oc_water_layers(), count = m._oc_water_float_count();
      if (!Number.isInteger(flags) || flags < 1 || flags > 3 || m._oc_water_cols() !== cols || m._oc_water_rows() !== rows ||
          layers !== moduleLayers || count !== cols * rows * layers * 3 || m._oc_water_frame() !== frame) return null;
      // Waves on in the module but not resolved by this grid (a cfg out of step): draw nothing, never aliased.
      if ((flags & 2) && (cols < WAVE_COLS || rows < WAVE_ROWS)) return null;
      var dp = m._oc_water_depths(), vp = m._oc_water_velocity();
      var live = heapOf(m); // sync can allocate and replace every heap view
      if (!live) return null;
      var heap = live;
      function inside(p, n) { return Number.isSafeInteger(p) && p > 0 && p % 4 === 0 && p + n * 4 <= heap.byteLength; }
      if (!inside(dp, layers) || !inside(vp, count)) return null;
      var depths = new Float32Array(heap, dp, layers), velocity = new Float32Array(heap, vp, count);
      if (depths[0] !== 0 || depths[layers - 1] !== depth || !depths.every(function (d, i) {
        return Number.isFinite(d) && d >= 0 && d <= depth && (!i || d > depths[i - 1]);
      }) || !velocity.every(Number.isFinite)) return null;
      depthsPtr = dp; velocityPtr = vp; floatCount = count;
      cached = { abi: ABI, flags: flags, cols: cols, rows: rows, layers: layers, frame: frame,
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
    /* n: integrate only the first n particles (the drawn ones; default all). A restart seeds all, so
     * particles past n are always valid, at worst older positions, when n grows. */
    function update(w, worldEpoch, dt, walls, settling, reduced, n) {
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
      var end = n === undefined ? xyz.length : Math.max(0, Math.min(count, n | 0)) * 3;
      for (var i = 0; i < end; i += 3) for (var step = 0; step < substeps; step++) {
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
  root.EvoOceanWater = { createReader: createReader, sample: sample, createParticles: createParticles, gridFor: gridFor };
})(window);
