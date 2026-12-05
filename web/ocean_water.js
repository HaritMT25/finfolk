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
  // The current (src/core/current.hpp, src/ocean/ocean_transport.hpp wallCurrent) has three scales of its own:
  // - Eddies (currentMode 0): Gaussian vortices of radius c = max(currentCore, 1), peak speed at r = c. PER_CORE 2:
  //   bilinear interpolation of one vortex at spacing c/2 loses at most 9.7% of its peak speed, wherever it sits in a
  //   cell (c/2.5: 6.3%; c/1.5: 17%; c/1: 35%, where a node can fall on either side of the eye and turn the flow).
  // - The gyre (currentMode 1): sin(pi f(x)) across, f' <= 1 + 2|eps| (current.hpp gyreVel), so its shortest wave is
  //   W/(1 + 2|eps|) across and 2H along: PER_WAVE samples per wave, as for the waves.
  // - Glass walls taper the current over b = min(c, W/4, H/4) (ocean_transport.hpp wallBc, the gyre's too); the taper
  //   adds psi.grad(chi), a bump across b whose slope has a corner at b. Spacing b/9 bounds its error by 10% of
  //   the bump's peak; b/4 can lose 20%. PER_BAND 6 is a measured display policy, not that analytic guarantee:
  //   the shipped wall recipes (both page orientations, 61 frames over 3000 steps, 3 seeds; fix3b/REPORT.md)
  //   draw the same 8 of 25 bands at 5 and 6. At 6 the worst displayed error is 7.53% of the case's peak
  //   (5: 8.76%), with no frames over 8%, leaving margin for intermediate Surprise recipes. PER_BAND 4
  //   fails TOL 12%: Standard 12.97%, Currents 12.49%, Surprise 16.35%. Standard and Big tank stay inset.
  // (The eddy / wave bounds above: worst over where the feature sits in a cell, computed numerically.)
  // When the budget cannot hold a scale the water degrades as the waves do: eddies or a gyre it cannot resolve
  // draw nothing (null); a glass band it cannot resolve while the rest is resolved draws the inside only:
  // the view's inset (b plus one cell), which the particles never enter (createParticles). Both Big tank
  // (53 x 30, b/2) and Standard with E1 water (53 x 30, b/4) still hide their glass bands.
  var PER_CORE = 2, PER_BAND = 6, SPACING = 60;
  /** a cfg value at the engine's default when the page's cfg leaves it out (runCfg holds the keys that differ)
   * @param {any} v @param {number} d */
  function num(v, d) { return v === undefined || v === null ? d : +v; }
  /** The current's scales for the grid (the current's keys and walls are restart-only, so the page's cfg is the
   * engine's): core, the spacing the eddies need (Infinity without eddies); band, the glass taper's width (0
   * without walls); cols / rows, the gyre's least counts.
   * @param {Record<string, any>} cfg @param {number} width @param {number} height */
  function currentScales(cfg, width, height) {
    var s = { core: Infinity, band: 0, cols: 2, rows: 2 };
    if (!(num(cfg.currentStrength, 0) > 0)) return s;
    var core = Math.max(num(cfg.currentCore, 150), 1);
    if (num(cfg.currentMode, 0) === 1) {
      s.cols = Math.ceil(PER_WAVE * (1 + 2 * Math.abs(num(cfg.currentGyreEps, 0.25)))) + 1;
      s.rows = PER_WAVE / 2 + 1;
    } else if (num(cfg.currentEddies, 5) > 0) s.core = core / PER_CORE;
    else return s;   // eddies mode without eddies: no current at all, nor a band
    if (num(cfg.walls, 0)) s.band = Math.min(core, width / 4, height / 4);
    return s;
  }
  /** The page's grid for a module of `layers` depth knots: [cols, rows, inset]. The spacing is the finest the
   * current's scales ask for (never coarser than 60 units), with the waves' least counts; past the budget, the
   * finest grid the budget holds (the same spacing along both axes as far as it can: a round eddy). Then what that
   * grid resolves decides: the eddies or the gyre unresolved, or the waves (the budget could not hold their counts:
   * it can at 15 layers, 1537 <= 1638; more than 15 could not), draw nothing: null. A glass band unresolved: inset
   * > 0, the band plus one cell along the glass is not drawn. inset 0: the whole tank.
   * @param {Record<string, any>} cfg @param {number} width @param {number} height @param {number} layers
   * @returns {[number, number, number] | null} */
  function gridFor(cfg, width, height, layers) {
    if (!(Number.isInteger(layers) && layers >= 2)) return null;
    var perLayer = Math.floor(BUDGET / layers), waves = cfg.waveSpeed > 0, cur = currentScales(cfg, width, height);
    var minCols = Math.max(waves ? WAVE_COLS : 2, cur.cols), minRows = Math.max(waves ? WAVE_ROWS : 2, cur.rows);
    if (minCols > MAX_AXIS || minRows > MAX_AXIS || minCols * minRows > perLayer) return null;
    var h = Math.min(SPACING, cur.core, cur.band ? cur.band / PER_BAND : Infinity);
    var cols = Math.max(minCols, Math.ceil(width / h) + 1), rows = Math.max(minRows, Math.ceil(height / h) + 1);
    if (cols > MAX_AXIS || rows > MAX_AXIS || cols * rows > perLayer) {
      var best = Infinity;
      for (var c = minCols; c <= MAX_AXIS && c * minRows <= perLayer; c++) {
        var r = Math.min(MAX_AXIS, Math.floor(perLayer / c)), e = Math.max(width / (c - 1), height / (r - 1));
        if (e < best) { best = e; cols = c; rows = r; }
      }
      // no more nodes along an axis than that spacing needs
      cols = Math.max(minCols, Math.min(cols, Math.ceil(width / best - 1e-9) + 1));
      rows = Math.max(minRows, Math.min(rows, Math.ceil(height / best - 1e-9) + 1));
    }
    var spacing = Math.max(width / (cols - 1), height / (rows - 1));
    if (spacing > cur.core) return null;
    var inset = cur.band && spacing > cur.band / PER_BAND ? cur.band + spacing : 0;
    // Require at least one grid cell of drawable interior on each axis. A thinner sliver has no resolved
    // interior feature to show; rejecting it also avoids empty/inverted spawn intervals at extreme aspect ratios.
    if (inset && Math.min(width, height) - 2 * inset < spacing) return null;
    return [cols, rows, inset];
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
      var next = [epoch, frame, cfg.currentStrength, cfg.waveSpeed, cfg.waveBand, cfg.waveGravity, cfg.deepCurrent, cfg.currentMode, cfg.currentCore, cfg.currentEddies, cfg.currentGyreEps, cfg.currentDrift, cfg.walls].join("/");
      // The key includes the page's display-only console overlay; the grid is the engine's. A direct
      // oc_set_param can also clear the module's sampler (wasm/ocean_wasm.cpp oc_set_param: g_water.clear() frees the vectors
      // the view was cut from). So the view is kept only while the module still holds the very grid it was cut
      // from (its flags, size, frame and both pointers, read back through the exports); otherwise it is dropped and
      // the grid sampled again (an engine with no water: null). A view is never rebound to memory the module freed.
      if (owner === m && key === next && (!cached ||
          (m._oc_water_flags() === cached.flags && m._oc_water_cols() === cached.cols && m._oc_water_rows() === cached.rows &&
           m._oc_water_frame() === cached.frame && m._oc_water_float_count() === floatCount &&
           m._oc_water_depths() === depthsPtr && m._oc_water_velocity() === velocityPtr))) {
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
      var cols = grid[0], rows = grid[1], inset = grid[2];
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
                 generation: generation, width: width, height: height, depth: depth, inset: inset, depths: depths, velocity: velocity };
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
  /** Persistent XYZ + midpoint integration; randomness belongs to the renderer. inset: the particles' own distance
   * from the sides; a view's inset (gridFor: a glass band its grid cannot resolve) widens it while that view is
   * drawn, so no particle is drawn, or moved, where the grid is wrong. */
  function createParticles(count, random, inset) {
    var own = inset || 0;
    var xyz = new Float32Array(count * 3), velocity = [0, 0, 0], mid = [0, 0, 0];
    var epoch = -1, generation = -1, tick = -1, active = false;
    inset = own;
    // Round bounds inward: Float32 particle storage must not round a boundary spawn into the excluded band.
    var bitsF = new Float32Array(1), bitsU = new Uint32Array(bitsF.buffer), xmin = 0, xmax = 0, ymin = 0, ymax = 0;
    function bound(v, lower) { bitsF[0] = v; if (lower ? bitsF[0] < v : bitsF[0] > v) bitsU[0] += lower ? 1 : -1; return bitsF[0]; }
    function seed(i, w) { xyz[i] = xmin + random() * (xmax - xmin); xyz[i + 1] = ymin + random() * (ymax - ymin); xyz[i + 2] = (0.02 + random() * 0.96) * w.depth; }
    function reset() { active = false; tick = -1; }
    /** @param {OceanWaterView} w */
    /* n: integrate only the first n particles (the drawn ones; default all). A restart seeds all, so
     * particles past n are always valid, at worst older positions, when n grows. */
    function update(w, worldEpoch, dt, walls, settling, reduced, n) {
      // Reset on missing history, new/open/Restart/Turbo epoch or generation,
      // rewind, or unseen simulation steps (dashboard gap). A contiguous
      // rendered interval has frame - tick == round(dt / EvoOceanHandoff.DT), even at 64x.
      var lo = Math.max(own, w.inset || 0);   // (a new inset: every particle again, inside it)
      var restart = !active || epoch !== worldEpoch || generation !== w.generation || w.frame < tick ||
                    w.frame - tick > Math.max(1, Math.round(dt / root.EvoOceanHandoff.DT)) || lo !== inset;
      inset = lo;
      xmin = ymin = bound(inset, true); xmax = bound(w.width - inset, false); ymax = bound(w.height - inset, false);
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
            (walls && (xyz[i] < xmin || xyz[i] > xmax || xyz[i + 1] < ymin || xyz[i + 1] > ymax))) seed(i, w);
        else if (!walls) { xyz[i] = xmin + wrap(nx - xmin, xmax - xmin); xyz[i + 1] = ymin + wrap(ny - ymin, ymax - ymin); }
      }
    }
    return { xyz: xyz, update: update, reset: reset };
  }
  root.EvoOceanWater = { createReader: createReader, sample: sample, createParticles: createParticles, gridFor: gridFor };
})(typeof window !== "undefined" ? window : globalThis);
