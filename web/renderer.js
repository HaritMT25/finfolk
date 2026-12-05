"use strict";
/* evo_boids page controller: the simulation loop, the world canvas, and every control.
 * World: 1 unit = 1 px, origin top-left, +y down (canvas-native).
 * No interpolation, no trails, no wrap ghosts. Typed-array views are re-created
 * after every _evo_sync/_evo_inspect (memory growth invalidates buffers).
 *
 * The world canvas (scene, selection ring) is drawn the way the native SFML
 * window draws its scene. The selected fish is the fish card and the live
 * numbers are the readout, both DOM laid out in CSS px, in every view and on
 * every screen (the UI parity plan's U19: the web page has one inspector; the
 * native window keeps its own panel and HUD). Everything around the world (top
 * bar, dock, settings, Turbo, toasts) is DOM too.
 *
 * The tank view (the default; the Run tab's switch, or ?view=flat / ?view=3d)
 * draws the same world as a 3D picture instead (web/scene3d.js, three.js,
 * loaded when first needed) on its own canvas. The flat view is the native
 * window's picture. */
(function () {
  var DEFAULT_W = 1920, DEFAULT_H = 1080, TAU = Math.PI * 2;
  var WORLD_W = DEFAULT_W, WORLD_H = DEFAULT_H; /* may change on checkpoint load */
  var RADII = [5, 3.5, 3, 2.5, 2, 1.5];
  var SEG_ALPHA = [255, 225, 195, 165, 135, 105].map(function (a) { return a / 255; });
  /* Drawn radius = RADII[seg] * bodyScale(bodySize), floored at MIN_RADIUS so a
   * small body still has a visible tail. bodySize is core-clamped to [0.5, 2],
   * but its realised standing spread is narrow (sd ~0.08 about 1.0), so a plain
   * multiply would separate two typical neighbours by a couple of tenths of a
   * pixel. tanh gives slope BODY_SPAN*BODY_GAIN = 2 where the population
   * actually sits and saturates at +/-BODY_SPAN, so the rails stay sane — a 2.0
   * body draws 1.4x, not 2x. tanh(0) is exactly 0, so a default 1.0 body
   * multiplies by exactly 1.0 and draws the pixels it always did. */
  var BODY_GAIN = 5, BODY_SPAN = 0.4, MIN_RADIUS = 1;
  /* Same formula as SfmlRenderer::drawCreatures — the two frontends must match. */
  function bodyScale(b) {
    if (!(b > 0)) return 1;  /* absent buffer (older wasm blob) or NaN */
    return 1 + BODY_SPAN * Math.tanh(BODY_GAIN * (b - 1));
  }
  /* evo_inspect_info(): id, speed, foodReserves, age, bodySize, bodyElong, generation, lineageId. */
  var INSPECT_INFO_LEN = 8;
  var CUR_TAIL = "rgba(110,170,215," + (60 / 255).toFixed(4) + ")";
  var CUR_HEAD = "rgba(150,205,235," + (130 / 255).toFixed(4) + ")";
  var RING_STYLE = "rgba(255,235,120," + (230 / 255).toFixed(4) + ")";
  var ACTION_NAMES = ["steerX", "steerY", "moveFwd", "moveRnd", "speed", "signal",
                      "oscPer", "resp", "share", "repro", "fight", "ignore"];
  /* the fish card's names for the same actions */
  var ACTION_LABELS = ["steer x", "steer y", "swim forward", "wander", "speed", "signal",
                       "oscillator period", "respond", "share food", "reproduce", "fight", "ignore"];
  var ACTION_SHORT = ["steer x", "steer y", "forward", "wander", "speed", "signal",
                      "osc", "respond", "share", "breed", "fight", "ignore"];

  /* Advanced config, grouped: [sectionName, [[key, default, {step,min,options}], ...]] */
  var ADV_SECTIONS = [
    ["food", [
      ["targetFood", 600], ["foodSpawnBase", 3], ["foodSpawnAmp", 2], ["foodEnergy", 5],
      ["foodPatchRadius", 120], ["foodDrift", false]
    ]],
    ["energy & life", [
      ["metabolicRate", 1.5], ["moveCost", 0, { step: 0.00001 }],
      ["geneCost", 0, { step: 0.001 }], ["maxAge", 120],
      ["reproEnergy", 20], ["newbornEnergy", 25]
    ]],
    ["population", [
      ["maxPopulation", 0, { step: 1, min: 0 }],
      ["minPopulation", 50, { step: 1, min: 0 }]
    ]],
    ["motion", [
      ["minSpeed", 30], ["maxSpeed", 150], ["maxTurnRate", 4], ["triangularMotion", false]
    ]],
    ["perception & social", [
      ["perceptionRadius", 80], ["interactRadius", 20],
      ["maxNeighbors", 0, { step: 1 }]
    ]],
    ["genome", [
      ["mutationMultiplier", 1, { step: 0.1 }], ["genomeInitMin", 24], ["genomeInitMax", 48],
      ["genomeMinLength", 16], ["genomeMaxLength", 80],
      ["reproMaxDistance", -1, { step: 0.5 }],
      ["reproSoftWidth", 0, { step: 0.5, min: 0 }],
      ["reproGracePeriod", 0, { step: 10, min: 0 }],
      ["bodyMutation", 0.1, { step: 0.01, min: 0 }]
    ]],
    ["predators", [
      ["predatorSpeed", 110], ["predatorPerception", 150], ["predatorCaptureRadius", 14],
      ["predatorCooldown", 3, { step: 0.5, min: 0 }],
      ["predatorMeal", -1, { step: 0.5 }],
      ["predatorMetabolism", 2], ["predatorReproEnergy", 60], ["predatorMaxAge", 0],
      ["predatorMinPopulation", 0, { step: 1, min: 0 }], ["predatorMaxPopulation", 0, { step: 1, min: 0 }],
      ["predatorInheritance", false], ["predatorTraitMutation", 0.1, { step: 0.01, min: 0 }]
    ]],
    ["currents", [
      ["currentMode", 0, { options: ["Eddies", "Gyre"] }],
      ["currentEddies", 5], ["currentCore", 150], ["currentDrift", 1]
    ]],
    ["numerics", [
      ["fastTanh", false]
    ]]
  ];
  /* Flat view: readAdvanced/resetAdvanced iterate every key regardless of section. */
  var ADV = ADV_SECTIONS.reduce(function (acc, sec) { return acc.concat(sec[1]); }, []);
  var ADV_BY_KEY = {};
  ADV.forEach(function (a) { ADV_BY_KEY[a[0]] = a; });
  /* The basic settings: ids without the adv_ prefix (readForm, the randomizer
   * and the guide use them by id). */
  var BASIC = {
    seed: [42, { step: 1, min: 0 }], population: [300, { step: 1, min: 1 }],
    toroidal: [false], bodyModel: [false],
    predators: [0, { step: 1, min: 0 }], predatorEconomy: [false],
    foodPatches: [0, { step: 1, min: 0 }], currentStrength: [0, { step: 1, min: 0 }]
  };
  /* Keys the running world accepts mid-run (evo_set_param's whitelist in
   * wasm/evo_wasm.cpp). Editing one applies immediately; every other key
   * applies on Restart. */
  var LIVE = { maxPopulation: 1, minPopulation: 1, targetFood: 1, foodSpawnBase: 1,
               foodSpawnAmp: 1, foodEnergy: 1, metabolicRate: 1, moveCost: 1, geneCost: 1,
               maxAge: 1, reproEnergy: 1, newbornEnergy: 1, mutationMultiplier: 1,
               minSpeed: 1, maxSpeed: 1,
               predatorMinPopulation: 1, predatorMaxPopulation: 1, predatorTraitMutation: 1 };
  /* The keys the engine reads as whole numbers (src/core/checkpoint_io.hpp readConfig: intOr, an (int) cast), so a
   * fractional value would run truncated: 0.5 fish as a reseed floor of 0. A live edit refuses one (applyLive); what a
   * start or a file took is read as the engine reads it (runFloor). */
  var INT_KEYS = { reproWindow: 1, reproMinCluster: 1, minPopulation: 1, maxPopulation: 1, targetFood: 1, maxNeighbors: 1,
                   genomeMinLength: 1, genomeMaxLength: 1, genomeInitMin: 1, genomeInitMax: 1, currentMode: 1, currentEddies: 1,
                   foodPatches: 1, predatorCount: 1, predatorMinPopulation: 1, predatorMaxPopulation: 1, sensorSet: 1,
                   neuronsPerPredator: 1, neuronsPerCreature: 1 };

  /* The settings: tabs, then groups of keys ("b:" = a basic setting). */
  var SETTINGS_TABS = [
    { id: "run", title: "Run" },
    { id: "world", title: "World", groups: [
      ["The world", ["b:seed", "b:population", "b:toroidal", "b:bodyModel"]],
      ["Population limits", ["maxPopulation", "minPopulation"]],
      ["Movement", ["minSpeed", "maxSpeed", "triangularMotion", "maxTurnRate"]],
      ["Senses", ["perceptionRadius", "interactRadius", "maxNeighbors"]],
      ["Numerics", ["fastTanh"]]] },
    { id: "food", title: "Food", groups: [
      ["Food", ["b:foodPatches", "foodPatchRadius", "targetFood", "foodSpawnBase", "foodSpawnAmp", "foodEnergy", "foodDrift"]]] },
    { id: "life", title: "Life", groups: [
      ["Energy and age", ["metabolicRate", "moveCost", "geneCost", "maxAge", "reproEnergy", "newbornEnergy"]],
      ["Genes", ["mutationMultiplier", "genomeInitMin", "genomeInitMax", "genomeMinLength", "genomeMaxLength"]],
      ["Who can breed", ["reproMaxDistance", "reproSoftWidth", "reproGracePeriod"]],
      ["Bodies", ["bodyMutation"]]] },
    { id: "predators", title: "Predators", groups: [
      ["Predators", ["b:predators", "b:predatorEconomy"]],
      ["Hunting", ["predatorSpeed", "predatorPerception", "predatorCaptureRadius", "predatorCooldown"]],
      ["Their economy", ["predatorMeal", "predatorMetabolism", "predatorReproEnergy", "predatorMaxAge"]],
      ["Limits and inheritance", ["predatorMinPopulation", "predatorMaxPopulation", "predatorInheritance", "predatorTraitMutation"]]] },
    { id: "ocean", title: "Ocean", groups: [
      ["Currents", ["b:currentStrength", "currentMode", "currentEddies", "currentCore", "currentDrift"]]] }
  ];
  /* Display names; the config key is shown under each one. */
  var LABELS = {
    seed: "Seed", population: "Starting fish", toroidal: "Senses wrap around the edges", bodyModel: "Evolving bodies",
    predators: "Predators", predatorEconomy: "Predators eat, breed and starve",
    foodPatches: "Food patches", currentStrength: "Current strength",
    targetFood: "Food target", foodSpawnBase: "Food per step", foodSpawnAmp: "Food swing",
    foodEnergy: "Energy per food", foodPatchRadius: "Patch radius", foodDrift: "Food drifts with the current",
    metabolicRate: "Energy burned per second", moveCost: "Swimming cost", geneCost: "Cost per gene",
    maxAge: "Lifespan (s)", reproEnergy: "Energy needed to breed", newbornEnergy: "Newborn energy",
    maxPopulation: "Population cap", minPopulation: "Reseed floor",
    minSpeed: "Slowest speed", maxSpeed: "Fastest speed", maxTurnRate: "Turn rate",
    triangularMotion: "Fast swims straight, slow turns",
    perceptionRadius: "Sight radius", interactRadius: "Touch radius", maxNeighbors: "Neighbours watched",
    mutationMultiplier: "Mutation rate ×", genomeInitMin: "Starting genes, fewest",
    genomeInitMax: "Starting genes, most", genomeMinLength: "Genes, minimum", genomeMaxLength: "Genes, maximum",
    reproMaxDistance: "Breeding distance limit", reproSoftWidth: "Soft limit width",
    reproGracePeriod: "Founder grace (s)", bodyMutation: "Body mutation",
    predatorSpeed: "Predator speed", predatorPerception: "Predator sight", predatorCaptureRadius: "Catch distance",
    predatorCooldown: "Digesting time (s)", predatorMeal: "Energy per catch",
    predatorMetabolism: "Predator energy burn", predatorReproEnergy: "Energy to bud a child",
    predatorMaxAge: "Predator lifespan", predatorMinPopulation: "Predator floor",
    predatorMaxPopulation: "Predator cap", predatorInheritance: "Hunters inherit traits",
    predatorTraitMutation: "Trait mutation", currentMode: "Current shape", currentEddies: "Eddies",
    currentCore: "Eddy radius", currentDrift: "How fast the flow changes", fastTanh: "Fast tanh"
  };
  var HINTS = {
    maxPopulation: "0 = none", minPopulation: "founders added below this",
    maxNeighbors: "0 = everyone in range", reproMaxDistance: "-1 = off",
    reproSoftWidth: "0 = a hard limit", reproGracePeriod: "0 = off", predatorMeal: "-1 = the prey's whole store",
    predatorMaxAge: "0 = until it starves", predatorMinPopulation: "0 = off; put back below this",
    predatorMaxPopulation: "0 = none", currentDrift: "0 = a still pattern", fastTanh: "changes the numbers"
  };
  /* what one press of − / + changes */
  var BTN_STEP = {
    seed: 1, population: 50, predators: 1, foodPatches: 1, currentStrength: 10,
    targetFood: 50, foodSpawnBase: 1, foodSpawnAmp: 0.5, foodEnergy: 0.5, foodPatchRadius: 10,
    metabolicRate: 0.1, moveCost: 0.00001, geneCost: 0.001, maxAge: 10, reproEnergy: 1, newbornEnergy: 1,
    maxPopulation: 50, minPopulation: 10, minSpeed: 5, maxSpeed: 5, maxTurnRate: 0.5,
    perceptionRadius: 5, interactRadius: 1, maxNeighbors: 1, mutationMultiplier: 0.1,
    genomeInitMin: 1, genomeInitMax: 1, genomeMinLength: 1, genomeMaxLength: 1,
    reproMaxDistance: 0.5, reproSoftWidth: 0.5, reproGracePeriod: 10, bodyMutation: 0.01,
    predatorSpeed: 5, predatorPerception: 5, predatorCaptureRadius: 1, predatorCooldown: 0.5,
    predatorMeal: 0.5, predatorMetabolism: 0.1, predatorReproEnergy: 5, predatorMaxAge: 10,
    predatorMinPopulation: 1, predatorMaxPopulation: 5, predatorTraitMutation: 0.01,
    currentEddies: 1, currentCore: 10, currentDrift: 0.1
  };

  /* Hover info per parameter: d = what it is, t = suggested values (docs/evo_boids_flags.md). */
  var TIPS = {
    seed: { get d() {
      return "RNG seed — on the single-threaded module the same seed and the same settings replay a run step for step, as long as no " +
        "live setting changes during it and Hold 60 fps removes no fish. " + (threaded
          ? "This page runs the threaded module: fast, but its runs do not replay from the seed."
          : "This page runs the single-threaded module" + (threadWhy ? " (" + threadWhy + ")" : "") + ".");
    }, t: "try: any uint32; keep it to reproduce a run" },
    population: { get d() {
      /* the floor the running world took (runCfg: a start's, a loaded world's, an applied live edit's), not the form's */
      var floor = runFloor(), form = intVal("adv_minPopulation", floor);
      return "Starting creature count. " + (floor > 0
        ? "Whenever fewer than the reseed floor (" + floor + " in this run, under World → Population limits) are alive, random founders are added."
        : "This run's reseed floor is 0 (World → Population limits): no founders are added, so the population can die out.") +
        (form !== floor ? " The form's " + form + " is not in this run: Restart starts a world with it." : "");
    }, t: "try: 200-800; >2000 gets slow in-browser" },
    predators: { d: "Number of scripted hunters chasing prey (0 = none).", t: "try: 3-4 with predator economy on" },
    foodPatches: { d: "Cluster food into N spatial patches (0 = uniform scatter).", t: "try: 5-6; patchy food makes currents matter" },
    currentStrength: { d: "Peak ocean-flow speed in world units/sec (0 = still water).", t: "try: 80 with eddies = a lively ocean" },
    predatorEconomy: { d: "Predators eat, breed and starve (Stage B) instead of being immortal.", t: "try: on with 4 predators, energy per catch 9 and a predator cap of 15 (held both sides in 12 of 12 measured runs at 9-11)" },
    toroidal: { d: "Senses wrap across the world seam — no walls, no sensory dead zone at edges.", t: "try: on; cures the wall-hugger phenotype" },
    reproMaxDistance: { d: "Reproductive isolation: parents farther apart than this in wiring space cannot breed (-1 = off).", t: "try: 18 bites gently, 14 hard; below 12 breeding stops" },
    reproSoftWidth: { d: "Softens the isolation gate into a ramp: past the gate distance breeding fades out over this width instead of stopping dead (0 = hard cliff).", t: "try: 4-5 with the gate at 14-16; needs the gate on" },
    reproGracePeriod: { d: "Founders — the first generation and every reseeded refill — ignore the gate while younger than this, so a fresh genome can breed once (0 = off).", t: "try: 60; 5 or below does nothing (breeding already needs age > 5)" },
    bodyModel: { d: "Heritable body size + elongation: bigger = slower and costlier, longer = turns worse.", t: "try: on; founders start at 1.0 and bodies drift from births" },
    bodyMutation: { d: "Body-model only: uniform jitter half-width added to each inherited body parameter.", t: "try: 0.1 default; 0 freezes drift, 0.3 explores fast" },
    targetFood: { d: "Baseline food count the world regrows toward (hard cap 2x).", t: "try: 300 scarcity, 1200 abundance" },
    foodSpawnBase: { d: "Mean food items spawned per step.", t: "try: 2-12; higher = richer world" },
    foodSpawnAmp: { d: "Sinusoidal swing of food abundance around the base rate.", t: "try: 0 for a steady food supply" },
    foodEnergy: { d: "Energy gained per food item eaten.", t: "try: 3-8 around the default 5" },
    foodPatchRadius: { d: "Spread of food around each patch centre.", t: "try: 60 tight, 240 loose" },
    foodDrift: { d: "Food is advected with the current into drifting filaments.", t: "try: on — pairs well with currents" },
    metabolicRate: { d: "Fixed energy burned per second by every creature.", t: "try: toward 3 for harsher starvation" },
    moveCost: { d: "Kinetic cost: energy/sec = F x speed^2 — makes thrust expensive.", t: "try: 0.00007 -> cruise ~82; 0 = free" },
    geneCost: { d: "Extra energy/sec per gene — parsimony pressure against bloat.", t: "try: 0.005 makes big genomes costly" },
    maxAge: { d: "Age in seconds at which a creature dies of old age.", t: "try: 60-240 around the default 120" },
    reproEnergy: { d: "Energy a parent needs before it can reproduce.", t: "try: 15-40; higher = slower breeding" },
    newbornEnergy: { d: "Starting energy of a newborn child.", t: "try: 15-35 around the default 25" },
    minSpeed: { d: "Minimum swim speed.", t: "try: 0 when moveCost > 0 (drifting allowed)" },
    maxSpeed: { d: "Maximum swim speed — the sprint ceiling.", t: "try: 150; sprinting escapes predators at 110" },
    maxTurnRate: { d: "Turn ceiling (rad/s) at zero drive — triangular motion only.", t: "try: 2-6 around the default 4" },
    triangularMotion: { d: "Couple drive and turn: fast = straight, slow = agile.", t: "try: on for strike-vs-reorient bouts" },
    perceptionRadius: { d: "Sensing radius for neighbours, food and predators.", t: "try: 160 = high-density schooling regime" },
    interactRadius: { d: "Range for social interactions (share / fight).", t: "try: 10-40 around the default 20" },
    maxNeighbors: { d: "Attend to only the N nearest neighbours; 0 = everyone in range.", t: "try: 7 — starlings track ~6-7" },
    mutationMultiplier: { d: "Multiplier on the per-birth mutation rate.", t: "try: 0.5 conservative, 2 fast drift" },
    genomeInitMin: { d: "Low end of the initial gene-count range.", t: "try: init 24-48 inside bounds 16-80" },
    genomeInitMax: { d: "High end of the initial gene-count range.", t: "try: init 24-48 inside bounds 16-80" },
    genomeMinLength: { d: "Hard lower bound on gene count.", t: "try: 16 (the default)" },
    genomeMaxLength: { d: "Hard upper bound on gene count.", t: "try: 80 (the default)" },
    predatorSpeed: { d: "Predator cruise speed.", t: "try: 110 vs prey max 150 = escapable" },
    predatorPerception: { d: "Predator's prey-detection radius; above prey's 80 = ambush edge.", t: "try: 80 for symmetric sight" },
    predatorCaptureRadius: { d: "Contact distance at which a prey is caught.", t: "try: 10-20 around the default 14" },
    predatorCooldown: { d: "Seconds a predator digests after a catch before it can catch again — caps its kill rate.", t: "try: 3-5; 5 eases the chase" },
    predatorMeal: { d: "Energy a predator gains per catch (economy on). -1 = it absorbs the prey's whole reserve, which lets predators explode.", t: "try: 1.2 × break-even, which is cooldown × (metabolism + thrust cost × 110²) = 6 at the defaults, so 7; at 1.0 hunters never bud, and richer than ~1.3 they over-eat the fish unless a predator cap holds them" },
    predatorMetabolism: { d: "Predator energy burn per second (economy on); prey burn 1.5.", t: "try: 2-3; higher = must hunt more" },
    predatorReproEnergy: { d: "Energy a predator needs to bud a child (economy on).", t: "try: 40-80; higher = slower breeding" },
    predatorMaxAge: { d: "Predator death age; 0 = immortal until starved.", t: "try: 0, or 120 to age them out" },
    predatorMinPopulation: { d: "Predator floor: fresh hunters are put back whenever fewer than this are alive, so they can't die out (economy on; 0 = off). The Predators chart counts how many it put back. Applies live.", t: "try: 2; it stops extinction but not a crash (the fish stay low while it feeds hunters), so pair it with a cap" },
    predatorMaxPopulation: { d: "Predator cap: a well-fed hunter doesn't bud while this many are alive; it keeps the energy and buds once there is room (economy on; 0 = none). Applies live.", t: "try: 15 with the default 3 s digesting time. Each capped hunter catches about once per digesting time, so keep cap ÷ digesting time below the fish births per second (Dashboards → Population)" },
    predatorInheritance: { d: "Each bud inherits its parent's speed and budding threshold (×0.5 to ×2), each with a small mutation, so hunters evolve. Speed only costs energy when the swimming cost (moveCost) is above 0.", t: "try: on with a swimming cost (0.00007), a predator lifespan (120) and a cap; measured that way, hunters evolved slower (×0.83) and quicker to bud (×0.85). With free swimming, speed climbs toward ×2 and they over-eat" },
    predatorTraitMutation: { d: "How far a bud's traits can stray from its parent's, per trait per bud. Applies live.", t: "try: 0.1 (the default); 0 copies exactly" },
    currentMode: { d: "eddies = moving vortices; gyre = two counter-rotating basins.", t: "try: eddies with strength 80" },
    currentEddies: { d: "Number of vortices in eddies mode.", t: "try: 3-8 around the default 5" },
    currentCore: { d: "Eddy radius — the distance of peak flow speed.", t: "try: 100-250 around the default 150" },
    currentDrift: { d: "How fast the flow field evolves (0 = static).", t: "try: 0.5-2 around the default 1" },
    fastTanh: { d: "~1.25x faster tanh approximation — changes the numbers.", t: "try: off to reproduce native runs" },
    maxPopulation: { d: "Birth cap: no births while the population is at or above it (0 = none). Applies live.", t: "try: 0; the frame-budget governor may set a lower one" },
    minPopulation: { d: "Reseed floor: random founders are added when the population falls below it. Applies live.", t: "try: 50 (the default)" },
    governor: { d: "When frames take too long: first lower the speed (in the tank view, first draw the tank with less detail), then remove creatures at random (no trait favoured) and cap births at what this machine can run at 60 fps. Each step is reported; a governed run no longer replays from its seed.", t: "try: on; off to see the uncapped run (it may stutter)" },
    fishShape: { d: "Draws each fish as one smooth body over the six spine points the simulation keeps, instead of a circle at each point. Its half-width at each point is that point's circle radius and its length is the spine itself, so body size and elongation show as they do with circles; the tail fin is an addition that grows with body size. Needs WebGL2 (the canvas-2D fallback keeps the circles); the native app draws circles.", t: "try: on for a fish look; off to match the native window" },
    colourBrain: { d: "Off: each family line (every fish descended from the same starting fish) has its own colour, the one it has in the dashboards, so you can watch families spread and take over. On: the colour comes from the genome's wiring, so similar brains look alike. Long runs tend to turn blue there, because evolution keeps finding the same rules for using a fish's own energy, and those happen to point at blue (README).", t: "try: off to follow families, on to see what their brains converged on" },
    view3d: { d: "Draws the same world as a 3D tank seen at an angle: fish bent along their spine in their genome colour, lit and shaded, plus motion the simulation does not have (tail beats, swim heights, drifting specks, caustic light). Distances look shorter far away, and the world still wraps at its edges. The simulation and every setting are unchanged.", t: "try: on for looks; off to see the world as the simulation sees it" }
  };

  var ASSETS = window.EVO_ASSETS;
  var Module = null;
  var threaded = false;      /* which module EvoLoader picked */
  var threadWhy = "";
  var moduleUrls = null;     /* {js, wasm} of the loaded module, for the Turbo worker */
  var STATS_LEN = 9;         /* replaced by _evo_stats_len() once loaded */
  var paused = false;
  var simSpeed = 1;
  var selectedId = null;
  /* the running world's config (non-default keys), for the dashboards and the fish card */
  var runCfg = {};
  /* the dashboards (web/dashboard.js), when the page has them */
  function dash() { return window.EvoDash || null; }
  function cfgVal(key, def) { return Object.prototype.hasOwnProperty.call(runCfg, key) ? runCfg[key] : def; }

  var canvas = document.getElementById("canvas");
  var ctx = canvas.getContext("2d", { alpha: false });
  /* the tank view: off by default; scene3d.js and three.js load on first use */
  var PARAMS = new URLSearchParams(location.search);
  var VIEW_KEY = "evo_boids.view";
  var view3d = false, scene = null, sceneLoad = null, sceneW = 0, sceneH = 0;
  var sceneCanvas = document.getElementById("scene3d");
  var animT = 0;   /* the tank's animation clock: runs with the world, stops when it stops */
  var reducedMQ = window.matchMedia("(prefers-reduced-motion: reduce)");
  var bgImage = new Image();  /* background texture — shared with the native app (img/rocks.jpg) */
  if (ASSETS) bgImage.src = ASSETS.background;   /* (without EVO_ASSETS the page says so: its failure screen, below) */
  function el(id) { return document.getElementById(id); }
  var errEl = el("err");

  /* Compact screens (phones, touch devices, narrow windows): the world fills
   * the screen and the controls float over it; the selection ring keeps its
   * size on screen there. (The fish card and the readout are the same on every
   * screen.) Short windows too: an embed (the portfolio's is 890x453) would
   * otherwise spend a third of its height on the bars around the world */
  var compactMQ = window.matchMedia("(max-width: 700px), (max-height: 560px), (pointer: coarse)");
  var coarseMQ = window.matchMedia("(pointer: coarse)");
  /* the settings sit beside the world from here up, and are a bottom sheet below */
  var wideMQ = window.matchMedia("(min-width: 960px)");
  /* Kind of the last pointer seen. Hover tooltips are for the mouse; a touch
   * tap on a parameter name toggles its tooltip instead (attachTip), and a
   * touch tap selects a fish from farther away (the canvas click handler). */
  var lastPointer = "mouse";
  ["pointerover", "pointerdown"].forEach(function (type) {
    window.addEventListener(type, function (e) { lastPointer = e.pointerType || "mouse"; }, true);
  });
  /* CSS px per world unit at the canvas's current on-screen size. */
  function cssPerWorld() {
    var r = canvas.getBoundingClientRect();
    return r.width > 0 ? r.width / canvas.width : 1;
  }

  /* The wasm heap. In the threaded module it is a growable SharedArrayBuffer,
   * and a growth triggered on another thread leaves Module.HEAP* pointing at
   * the old, shorter buffer — so views are always cut from wasmMemory.buffer,
   * which reflects the current length. Re-created per frame, never cached. */
  function heap() {
    return Module.wasmMemory ? Module.wasmMemory.buffer : Module.HEAPU8.buffer;
  }

  /* ---- messages: the settings footer line, plus a toast seen from anywhere ---- */
  var toastsEl = el("toasts");
  function toast(msg, kind) {
    var t = document.createElement("div");
    t.className = "toast" + (kind ? " " + kind : "");
    t.textContent = msg;
    toastsEl.appendChild(t);
    while (toastsEl.children.length > 3) toastsEl.removeChild(toastsEl.firstChild);
    setTimeout(function () {
      t.classList.add("out");
      setTimeout(function () { if (t.parentNode) t.parentNode.removeChild(t); }, 220);
    }, kind === "error" ? 6000 : 3200);
  }
  function showError(msg) { errEl.textContent = msg; errEl.className = "error"; toast(msg, "error"); }
  function showNote(msg) { errEl.textContent = msg; errEl.className = ""; toast(msg); }
  function clearError() { errEl.textContent = ""; errEl.className = ""; }

  function intVal(id, def) {
    var v = parseInt(el(id).value, 10);
    return Number.isFinite(v) ? v : def;
  }
  function floatVal(id, def) {
    var v = parseFloat(el(id).value);
    return Number.isFinite(v) ? v : def;
  }

  /* ---- settings (built from SETTINGS_TABS) ---- */
  function decimals(x) { var s = String(x); var i = s.indexOf("."); return i < 0 ? (s.indexOf("e-") > 0 ? +s.split("e-")[1] : 0) : s.length - i - 1; }
  function makeStepper(input, key, min) {
    var wrap = document.createElement("span");
    wrap.className = "stepper";
    function button(sign, icon, label) {
      var b = document.createElement("button");
      b.type = "button";
      b.tabIndex = -1;   /* the input itself takes arrow keys */
      b.setAttribute("aria-label", label);
      b.innerHTML = "<svg class='i'><use href='#i-" + icon + "'/></svg>";
      b.addEventListener("click", function () {
        var st = BTN_STEP[key] || 1, v = parseFloat(input.value);
        if (!Number.isFinite(v)) v = 0;
        v = +(v + sign * st).toFixed(Math.max(decimals(st), 0) + 2);
        v = +v.toFixed(Math.max(decimals(st), decimals(v) > 6 ? 6 : decimals(v)));
        if (min !== undefined && v < min) v = min;
        if (String(v) === input.value) return;   /* (clamped at its bound: the field unchanged, so no edit: a live one would be a tweak) */
        input.value = String(v);
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      });
      return b;
    }
    wrap.appendChild(button(-1, "minus", "less"));
    wrap.appendChild(input);
    wrap.appendChild(button(1, "plus", "more"));
    return wrap;
  }
  function makeField(key, def, opt, basic) {
    opt = opt || {};
    var id = basic ? key : "adv_" + key;
    var row = document.createElement("div");
    row.className = "field";
    row.id = "f_" + key;
    var left = document.createElement("span");
    var name = document.createElement("label");
    name.className = "name";
    name.htmlFor = id;
    var lt = document.createElement("span");
    lt.className = "lt";
    lt.textContent = LABELS[key] || key;
    name.appendChild(lt);
    if (LIVE[key]) {
      var tag = document.createElement("span");
      tag.className = "livetag";
      tag.textContent = "live";
      tag.title = "applies to the running world at once";
      name.appendChild(tag);
    }
    var keyEl = document.createElement("span");
    keyEl.className = "key";
    keyEl.textContent = key + (HINTS[key] ? " · " + HINTS[key] : "");
    left.appendChild(name);
    left.appendChild(keyEl);
    var ctl = document.createElement("span");
    ctl.className = "ctl";
    var input;
    if (typeof def === "boolean") {
      input = document.createElement("input");
      input.type = "checkbox";
      input.className = "switch";
      input.setAttribute("role", "switch");
      input.checked = def;
      ctl.appendChild(input);
    } else if (opt.options) {
      input = document.createElement("select");
      opt.options.forEach(function (label, i) {
        var o = document.createElement("option");
        o.value = String(i);
        o.textContent = label;
        input.appendChild(o);
      });
      input.value = String(def);
      ctl.appendChild(input);
    } else {
      input = document.createElement("input");
      input.type = "number";
      input.inputMode = "decimal";
      input.step = opt.step !== undefined ? String(opt.step) : "any";
      /* A lower bound the spinner has no reason to go below: either evo_init
         refuses the value rather than clamping it (bodyMutation), or everything
         under the bound is a synonym for it (a <=0 knob that means "off"). */
      if (opt.min !== undefined) input.min = String(opt.min);
      input.value = String(def);
      ctl.appendChild(makeStepper(input, key, opt.min));
    }
    input.id = id;
    if (LIVE[key]) input.addEventListener("change", fenced(function () { applyLive(key, def, input); }));
    row.appendChild(left);
    row.appendChild(ctl);
    attachTip(row, key);
    return row;
  }
  /* Push one live-capable knob into the running world. maxPopulation goes
   * through the governor so a user cap and the frame-budget cap combine.
   * While Turbo owns the world the value goes to its worker (sendLive), after
   * the same checks, and is confirmed when the worker has applied it. */
  function applyLive(key, def, input) {
    if (!engineOk()) return;
    var v = parseFloat(input.value);
    if (!Number.isFinite(v)) v = def;
    /* refused before it reaches the engine, as it would run as something else (a fraction cut, a long whole number cut
     * or capped, a float past float32 as infinity, a predator floor past 2000 capped) or not at all (a cap below 0) */
    var why = liveProblem(key, v);
    if (why) { refuseTyped(key, input, (LABELS[key] || key) + " " + why); return; }
    if (key === "maxPopulation") {
      var prevCap = userCap;
      userCap = v;
      applyCap(turboState === "live", true, prevCap);   /* (Turbo's answer says so: no note here) */
      updateModeline();
      return;
    }
    if (!Module._evo_set_param) return;
    sendLive(key, v, false, true);
  }
  /* A typed value the page refused before it reached the world (liveProblem):
   * its field goes back to the newest value of the key on its way (held or
   * sent, not yet answered: the field showed it until this was typed), or to
   * the user's cap, which the cap's field always shows; with nothing on its
   * way, to what runs (revertField). A refused value never stays in a field. */
  function refuseTyped(key, input, why) {
    if (!onTheWay(key)) { revertField(key, why); return; }
    var q = key === "maxPopulation" ? userCap : newestOnTheWay(key);
    input.value = shown(q);
    showError(why + " (" + shown(q) + " is on its way to the world).");
  }
  /* the newest value of key on its way: held entries are newer than sent ones (held while Turbo starts, before
   * anything is sent, or while it hands back, after) */
  function newestOnTheWay(key) {
    for (var lists = [heldLive, sentLive], i = 0; i < 2; i++)
      for (var j = lists[i].length - 1; j >= 0; j--) if (lists[i][j].key === key) return lists[i][j].value;
    return liveNow(key);
  }
  /* One live value into the world that runs: this page's module, or while
   * Turbo owns the world its worker's (worker.js "set": the module's own
   * evo_set_param; its answer comes back as a "set" message, onTurboMessage),
   * or while Turbo starts or hands back, held and sent once it has (heldLive:
   * a value typed then was dropped before, while its field showed it). An
   * entry: {key, value, quiet: no note (the governor's cap, a replay), user:
   * the visitor's edit (the run's history), prevCap: the user's cap before}. */
  var heldLive = [];     /* entries waiting for Turbo to start or hand back, in the order typed */
  var sentLive = [];     /* the same, sent to Turbo's worker and not yet answered, in the order sent (it answers in that order) */
  var turboAcked = [];   /* the values this Turbo session's worker applied: if its world is lost, the page's copy takes them */
  var turboEntryCfg = null, turboEntryStale = true;   /* the record when Turbo took the world (enterTurbo) */
  /* The run's live tweaks: a flag and the keys. Any accepted edit of a live
   * setting since the world started (or was loaded) sets liveEdited, whatever
   * its value, a value set back to the start's or the same value again
   * included (the setter puts the whole config through clampConfig, which can
   * move another setting: no value can say nothing changed). The flag alone
   * decides: the run's history (it no longer replays), the replace
   * question's live-tweak reason; liveEdits only names them, with the values
   * the engine runs (a key the engine moved with an edit too: the speeds'
   * swap). Cleared only by a new start or a load. */
  var liveEdits = [];
  function markEdited(k) { if (liveEdits.indexOf(k) < 0) liveEdits.push(k); }
  /* The engine record (runCfg), for what the page shows: read after a start or a load, once more at the first accepted
   * edit after it (recordStale: an edit's setter puts the whole config through clampConfig, a loaded file's values too;
   * staleAsked: that read asked of Turbo's worker once, not by every edit of a burst), then kept edit by edit (applyRule),
   * with a read whenever the clamps move a value (moves). What a refusal puts back is read from the engine (revertField).
   * Only an accepted setter's read clears recordStale: a read without one (a refusal's, the question's, the worker's
   * config) is what runs now, but the next accepted setter still clamps the whole config, so it still reads. */
  var recordStale = true, staleAsked = false;
  function markStale() { recordStale = true; staleAsked = false; }
  function sendLive(key, v, quiet, user, prevCap) {
    if (!engineOk()) return;
    var e = { key: key, value: v, quiet: !!quiet, user: !!user, prevCap: prevCap };
    if (turboState === "turbo") {
      e.staleAsk = recordStale && !staleAsked;   /* (this one asks the read the first accepted setter owes) */
      var rb = moves(key, v) || e.staleAsk;
      if (recordStale) staleAsked = true;
      sentLive.push(e);
      turboWorker.postMessage({ cmd: "set", key: key, value: v, quiet: e.quiet, readback: rb });
      return;
    }
    if (turboState !== "live") {
      heldLive.push(e);
      if (!quiet) showNote((LABELS[key] || key) + " " + shown(v) + (turboState === "entering" ? " applies as soon as Turbo has started." : " applies as soon as Turbo hands the world back."));
      return;
    }
    var ok = withCString(key, function (ptr) { return Module._evo_set_param(ptr, v); });
    if (!ok) { liveRefused(e, Module.UTF8ToString(Module._evo_last_error())); return; }
    var read = recordStale || moves(key, v), cfg = read ? readEngineConfig() : null;
    if (read) recordStale = false;   /* (read; or unreadable, and then not read at every edit again) */
    liveApplied(e, cfg || applyRule(runCfg, key, v));
    if (read && !cfg) sayUnread("The engine", LABELS[key] || key);
  }
  /* a newer value of key on its way: held for Turbo's start or hand-back, or sent to its worker and not yet answered */
  function onTheWay(key) {
    var k = function (e) { return e.key === key; };
    return heldLive.some(k) || sentLive.some(k);
  }
  /* The world refused e's value (the engine's reason, here or in the worker;
   * cfg: the worker's own config, read with its refusal): the field goes back
   * to the value that runs (revertField), the user's cap to the cap it had.
   * The governor's cap and a replay (quiet, not the visitor's): nothing. */
  function liveRefused(e, why, cfg, answered) {
    if (e.staleAsk) staleAsked = false;   /* (no setter ran: the next accepted one asks for the read again) */
    if (e.quiet && !e.user) return;
    if (e.key === "maxPopulation" && e.user) { userCap = e.prevCap; updateModeline(); }
    revertField(e.key, why, cfg, answered);
  }
  /* A refused value's field goes back to the value that runs, and the error
   * says it. That value is the engine's own, not the page's record (which
   * keeps a value by the page's rule, and that can round a decimal tie the
   * other way): one read of the world, as refusals are rare (cfg: the worker
   * brought it), or, while Turbo's worker owns the world, asked of it
   * (pendingReverts: the field put right when it answers, the record standing
   * in until then; answered: the worker's refusal came without a config, as
   * its world can't be read, so the record stands). Not while a newer value
   * of the key is on its way: the field shows that one. The cap's field shows
   * the user's cap (userCap). */
  var pendingReverts = {};
  function revertField(key, why, cfg, answered) {
    if (onTheWay(key)) { showError(why); return; }
    if (!cfg && !answered && key !== "maxPopulation") cfg = authoritativeConfig(key, why);
    if (cfg) runCfg = cfg;   /* (recordStale stays: no setter ran) */
    var back = liveNow(key), input = el("adv_" + key);
    if (input) input.value = shown(back);
    showError(why + " (the running world keeps " + shown(back) + ").");
  }
  /* the engine's config now, from the engine that owns the world: this page's (live, or while Turbo only starts: the
   * worker has the same world), or null while Turbo's worker owns it (asked: its answer settles the field) or hands it
   * back (the hand-back's read settles it) */
  function authoritativeConfig(key, why) {
    if (turboState === "live" || turboState === "entering") return readEngineConfig();
    pendingReverts[key] = why;
    if (turboState === "turbo") turboWorker.postMessage({ cmd: "config" });
    return null;
  }
  /* the engine's own config arrived (the worker's answer, a hand-back's read): the record, and each field a refusal put
   * back meanwhile, said again if what runs is not what it said */
  function settleReverts(cfg) {
    runCfg = cfg;   /* (recordStale stays: a read is no setter) */
    Object.keys(pendingReverts).forEach(function (key) {
      var why = pendingReverts[key];
      delete pendingReverts[key];
      if (onTheWay(key)) return;
      var input = el("adv_" + key), back = liveNow(key);
      if (input && !sameShown(input.value, back)) { input.value = shown(back); showError(why + " (the running world keeps " + shown(back) + ")."); }
    });
  }
  /* The world took e's value. The visitor's edit is a live tweak (liveEdited,
   * liveEdits: the key, and any other the engine moved with it). cfg: the
   * engine's record now (its own config, here or in the worker's answer, or
   * the rule's), for what the page shows: the fields of what it moved follow
   * it, unless a newer value is on its way (or, for another field, the
   * visitor is in it). */
  function liveApplied(e, cfg) {
    var key = e.key;
    if (e.user) { liveEdited = true; markEdited(key); setupChanged(); }   /* (a tweak the question didn't name: it goes) */
    var prev = runCfg;
    runCfg = cfg;
    var moved = Object.keys(LIVE).filter(function (k) { return k !== "maxPopulation" && !sameRun(k, cfgOr(prev, k), cfgOr(runCfg, k)); });
    if (e.user) moved.forEach(markEdited);
    if (key !== "maxPopulation" && moved.indexOf(key) < 0) moved.push(key);
    if (key === "maxPopulation" && e.user && !onTheWay(key)) moved.push(key);   /* (its field shows the user's cap) */
    moved.forEach(function (k) {
      var input = el("adv_" + k);
      if (!input || onTheWay(k) || (k !== key && document.activeElement === input)) return;
      if (!sameShown(input.value, liveNow(k))) input.value = shown(liveNow(k));
    });
    updateModeline();
    if (!e.quiet) showNote((LABELS[key] || key) + " is now " + shown(liveNow(key)) + " (live)");
  }
  /* what was held for Turbo's start or hand-back, now to wherever the world is, in the order typed: one at a time,
   * so a refusal sees the newer values of its key still waiting behind it (and leaves their field alone) */
  function flushHeld() {
    while (heldLive.length && engineOk()) {
      var h = heldLive.shift();
      sendLive(h.key, h.value, h.quiet, h.user, h.prevCap);
    }
  }
  /* The engine's own config, from its checkpoint (the module has no other
   * way to say it: a read of the whole world, ~9 ms at 300 fish, ~100 ms at
   * 6000), after a start and a load. A live value needs none (applyRule) but
   * when the engine's clamps move it (moves). A world whose state
   * overflowed (a food energy near float32's top fills a stomach past it)
   * writes "inf", which is not JSON: then the read fails (readEngineConfig
   * gives null), the page goes by its own record, and says so once, after
   * what it says of the change itself (sayUnread), until a read works again. */
  function engineConfig() { return JSON.parse(Module.UTF8ToString(Module._evo_checkpoint())).config || {}; }
  var unread = null, unreadSaid = false;   /* the last failed read's reason */
  function readEngineConfig() {
    try { var c = engineConfig(); unread = null; unreadSaid = false; return c; }
    catch (e) { if (isTrap(e)) throw e; unread = String(e && e.message || e); return null; }
  }
  function sayUnread(who, what) {
    if (!unread || unreadSaid) return;
    unreadSaid = true;
    showError(who + " took " + what + ", but its state can't be read back (" + unread + "; a number in the world overflowed): the page goes by what it gave it.");
  }
  /* What evo_set_param keeps of v for live key k (wasm/evo_wasm.cpp): it prints
   * v with %.9g and reads it back as the field's type, a float32 or a whole
   * number (a cast); then clampConfig orders the speeds (moves: such values
   * read the engine instead) and caps the predator floor (refused past 2000
   * first: liveProblem). A float past
   * float32's range would run as infinity, and a whole number of ten digits
   * or more would be cut by the print (or capped by the cast): both refused
   * first (tooBig). tests/classic_safety_tests.cjs holds this to the engine. */
  /* the value v for key is one the rule may not keep as the engine does: the engine's clamps move it (clampConfig:
   * Slowest speed above Fastest, or Fastest below Slowest, swapped), or a decimal tie at the ninth digit, which the
   * engine's %.9g rounds to even and JavaScript's toPrecision up (100000004.5: the engine runs 100000000, the rule
   * would say 100000008). The page reads the engine's config after it (a read of the whole world: rare) rather than
   * go by the rule */
  function moves(key, v) {
    var x = engineVal(key, v);
    if (key === "minSpeed" && x > cfgOr(runCfg, "maxSpeed")) return true;
    if (key === "maxSpeed" && x < cfgOr(runCfg, "minSpeed")) return true;
    return !INT_KEYS[key] && nearTie(v);   /* (a predator floor past 2000, the other clamp, is refused first: liveProblem) */
  }
  /* v's tenth to seventeenth significant digits are 5 then zeros: (near) a tie at the ninth (a whole number of nine
   * digits or fewer never is; a value only near one reads the engine for nothing, which is harmless) */
  function nearTie(v) {
    var d = Math.abs(v).toPrecision(17).replace(/e.*$/, "").replace(".", "").replace(/^0+/, "");
    return /^50*$/.test(d.slice(9, 17)) && d.length >= 17;
  }
  /* Classic resource ceilings, mirrored by wasm/evo_wasm.cpp and worker.js.
   * population / minPopulation: 20000; predatorCount: 10000 (loaded floor: shim only)
   * targetFood / foodSpawnBase / foodSpawnAmp: 100000 (food cap: 200000)
   * genomeMinLength / genomeMaxLength / genomeInitMin / genomeInitMax: 1024
   * foodPatchRadius: magnitude <= 10000 (UI hint <= 240, randomizer <= 200).
   * foodPatches / currentEddies: 10000; reproWindow: 1000000
   * Shim-only geometry: width / height 4096; spatial grid 16785409 cells.
   * These bound individual allocation and loop counts, with room for the
   * MT module's buffers and growth. Existing UI/preset/benchmark ranges fit inside.
   * Birth ceilings (maxPopulation, predatorMaxPopulation) allocate nothing:
   * their existing 0 = unlimited contract and numeric range stay unchanged.
   * The live predator floor still has its existing stricter 2000 refusal.
   * Negative spawn rates use the same magnitude limit (float-to-int loop).
   * Genome lengths whose integer conversion is negative cannot be reserved.
   */
  var RESOURCE_LIMITS = {
    population: 20000, minPopulation: 20000, predatorCount: 10000,
    targetFood: 100000, foodSpawnBase: 100000, foodSpawnAmp: 100000,
    genomeMinLength: 1024, genomeMaxLength: 1024, genomeInitMin: 1024, genomeInitMax: 1024,
    foodPatches: 10000, foodPatchRadius: 10000, currentEddies: 10000, reproWindow: 1000000
  };
  function resourceProblem(k, v, setup) {
    var integer = INT_KEYS[k] || k === "population";
    if (integer && (!Number.isFinite(v) || v < -2147483648 || v > 2147483647)) return "must be finite and in int range";
    if (k === "foodPatchRadius" && !Number.isFinite(v)) return "must be finite";
    var converted = integer ? Math.trunc(v) : v;
    if (RESOURCE_LIMITS[k] && ((/^foodSpawn/.test(k) || k === "foodPatchRadius") ? Math.abs(converted) : converted) > RESOURCE_LIMITS[k]) return "has a safe limit of " + RESOURCE_LIMITS[k];
    if ((/^genome/.test(k) || k === "population") && RESOURCE_LIMITS[k] && !/^foodSpawn/.test(k) && k !== "foodPatchRadius" && converted < 0) return "must be 0 or more";
    return "";
  }
  // All JS calls to the integer Wasm init ABI pass here before it can wrap.
  var classicInitError = "";
  function classicInit(module, seed, width, height, population, ptr) {
    classicInitError = "";
    var args = [width, height, population], upper = [4096, 4096, 20000];
    for (var i = 0; i < args.length; i++) {
      if (!Number.isFinite(args[i]) || args[i] < -2147483648 || args[i] > 2147483647 ||
          Math.trunc(args[i]) < (i < 2 ? 100 : 0) || Math.trunc(args[i]) > upper[i]) {
        classicInitError = ["width", "height", "population"][i] + " must be finite, in int range, and between " + (i < 2 ? 100 : 0) + " and " + upper[i];
        return 0;
      }
    }
    return module._evo_init(seed, width, height, population, ptr);
  }
  var MAX_WHOLE = 999999999;
  function engineVal(k, v) {
    var x = +(+v).toPrecision(9);
    if (INT_KEYS[k]) return Math.max(-2147483648, Math.min(2147483647, Math.trunc(x)));
    return Math.fround(x);
  }
  function tooBig(k, v) {
    if (INT_KEYS[k]) return Math.abs(v) > MAX_WHOLE ? "is too large for the engine (it keeps whole numbers of up to nine digits)" : "";
    return Number.isFinite(engineVal(k, v)) ? "" : "is too large for the engine (it keeps 32-bit numbers, at most about 3.4e38)";
  }
  /* Why the engine can't take v for live key k as it is ("": it can): a
   * fraction for a whole-number setting (its cast would cut it), a value
   * past the engine's range (tooBig), a predator floor past 2000 (its clamp
   * would cap it there), a population cap below 0 (0 is no cap; the page
   * clamped it there before). Every other refusal is the engine's (a
   * negative value), and none of these is clamped silently any more. The
   * worker checks the same (worker.js). */
  function liveProblem(k, v) {
    if (INT_KEYS[k] && !Number.isInteger(v)) return "must be a whole number";
    if (k === "maxPopulation" && v < 0) return "must be 0 or more (0: no cap)";
    var big = tooBig(k, v);
    if (big) return big;
    var resource = resourceProblem(k, v);
    if (resource) return resource;
    if (k === "predatorMinPopulation" && v > 2000) return "is at most 2000 (the engine caps the predator floor there)";
    return "";
  }
  /* the record after the engine took v for key: the record with it, as the engine keeps it (and, as a fallback when a
   * read after a value the clamps move fails, clampConfig's two rules mirrored) */
  function applyRule(cfg, key, v) {
    var c = Object.assign({}, cfg);
    c[key] = engineVal(key, v);
    if (cfgOr(c, "minSpeed") > cfgOr(c, "maxSpeed")) { var lo = cfgOr(c, "maxSpeed"); c.maxSpeed = cfgOr(c, "minSpeed"); c.minSpeed = lo; }
    return c;
  }
  function cfgOr(c, k) { return Object.prototype.hasOwnProperty.call(c, k) ? c[k] : ADV_BY_KEY[k] ? ADV_BY_KEY[k][1] : undefined; }
  /* a config as the engine keeps its live keys (a fallback record when its own can't be read) */
  function asEngineKeeps(cfg) {
    var c = Object.assign({}, cfg);
    Object.keys(LIVE).forEach(function (k) { if (typeof c[k] === "number" && Number.isFinite(c[k])) c[k] = engineVal(k, c[k]); });
    return c;
  }
  /* Two values of live key k the engine's rule keeps as the same number: for
   * what the page shows only (which fields follow the engine's record); no
   * decision rests on a value (liveEdited). */
  function sameRun(k, a, b) {
    var x = typeof a === "number" ? a : parseFloat(a), y = typeof b === "number" ? b : parseFloat(b);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return String(a) === String(b);
    return LIVE[k] ? engineVal(k, x) === engineVal(k, y) : x === y;
  }
  /* A value as the page says it (display only): the fewest digits, from seven,
   * that name the same float32 (1.7 runs as 1.70000005 and is said 1.7;
   * 1.50000012 is said 1.5000001); whole numbers as they are. */
  function shown(v) {
    if (typeof v !== "number" || !Number.isFinite(v) || Number.isInteger(v)) return String(v);
    var f = Math.fround(v);
    for (var p = 7; p <= 9; p++) { var t = +v.toPrecision(p); if (Math.fround(t) === f) return String(t); }
    return String(v);
  }
  /* (a field's text and a value that say the same: the field is left as typed) */
  function sameShown(a, b) {
    var x = typeof a === "number" ? a : parseFloat(a), y = typeof b === "number" ? b : parseFloat(b);
    return Number.isFinite(x) && Number.isFinite(y) ? shown(x) === shown(y) : String(a) === String(b);
  }
  /* the engine is there and running: every call into the module checks it (a trap stops it: engineStopped) */
  function engineOk() { return !!Module && !engineDown; }
  /* An engine trap: a WebAssembly.RuntimeError (the module's abort, an out-of-bounds access, out of memory) */
  function isTrap(err) { return typeof WebAssembly !== "undefined" && err instanceof WebAssembly.RuntimeError; }
  /* An entry into the page from outside it (a control, a key, a worker's
   * message, a file read that arrived, the tour's hooks): a trap anywhere in
   * it, at any depth, ends it and stops the engine (engineStopped), as the
   * frame's does, never escaping with the engine unfenced (the Ocean's
   * fenced). Any other error goes on as it was. */
  var fenceDepth = 0;   /* how deep the fences are now (the frame, an entry, an entry inside it: the dashboards' hooks) */
  function fenced(fn) {
    return function () {
      fenceDepth++;
      try { return fn.apply(this, arguments); }
      catch (err) {
        if (!isTrap(err)) throw err;
        engineStopped(err);
        if (fenceDepth > 1) throw err;   /* (a fence inside another: the trap goes on to the outermost, which ends the whole operation) */
        return undefined;
      } finally { fenceDepth--; }
    };
  }
  /* The module as the dashboards get it (web/dashboard.js reads it from its
   * own controls and timer): each of its exports fenced, a trap stopping the
   * engine; stopped, an export reads as 0 (an empty answer: the dashboards
   * close with the engine) rather than run in a trapped module. */
  function fencedModule() {
    var wrapped = {};
    return new Proxy(Module, { get: function (m, k) {
      var f = m[k];
      if (typeof f !== "function" || typeof k !== "string" || k.indexOf("_evo_") !== 0) return f;
      if (!wrapped[k]) wrapped[k] = function () {
        if (!engineOk()) return 0;
        try { return m[k].apply(m, arguments); }
        catch (err) {
          if (!isTrap(err)) throw err;
          engineStopped(err);
          if (fenceDepth > 0) throw err;   /* (inside an operation: it ends there, nothing after it reaches the module) */
          return 0;                        /* (the dashboards' own timer or control: an empty answer, as they close) */
        }
      };
      return wrapped[k];
    } });
  }
  function threadCount() { return engineOk() && Module._evo_threads ? Module._evo_threads() : "?"; }
  var tabsEl = el("tabs"), panelsEl = el("panels"), currentTab = "run";
  /* the settings' tabs (web/ui_common.js tabs, as the Ocean's): Left / Right
   * round the ends, Home / End, the focus going with the selection; a
   * pointer's press lets the focus go, the keyboard's keeps it */
  var sheetTabs = EvoUI.tabs(tabsEl, {
    ids: function () { return SETTINGS_TABS.map(function (t) { return t.id; }); },
    current: function () { return currentTab; },
    button: function (id) { return el("tab-" + id); },
    select: setSheetTab
  });
  function buildSettings() {
    SETTINGS_TABS.forEach(function (tab) {
      var b = document.createElement("button");
      b.type = "button";
      b.id = "tab-" + tab.id;
      b.setAttribute("role", "tab");
      b.setAttribute("aria-controls", "panel-" + tab.id);
      b.textContent = tab.title;
      sheetTabs.bind(b, tab.id);
      tabsEl.appendChild(b);
      if (!tab.groups) return;   /* "run" is static HTML */
      var panel = document.createElement("section");
      panel.className = "panel";
      panel.id = "panel-" + tab.id;
      panel.dataset.tab = tab.id;
      panel.setAttribute("role", "tabpanel");
      tab.groups.forEach(function (g) {
        var h = document.createElement("h3");
        h.textContent = g[0];
        panel.appendChild(h);
        g[1].forEach(function (k) {
          if (k.indexOf("b:") === 0) {
            var key = k.slice(2), d = BASIC[key];
            panel.appendChild(makeField(key, d[0], d[1], true));
          } else {
            var a = ADV_BY_KEY[k];
            panel.appendChild(makeField(a[0], a[1], a[2], false));
          }
        });
      });
      panelsEl.appendChild(panel);
    });
    el("panel-run").setAttribute("role", "tabpanel");
    attachTip(el("f_governor"), "governor");
    attachTip(el("f_view3d"), "view3d");
    attachTip(el("f_fishShape"), "fishShape");
    attachTip(el("f_colourBrain"), "colourBrain");
    var saved = null;
    try { saved = localStorage.getItem("evo_boids.tab"); } catch (e) { /* private mode */ }
    setSheetTab(saved && el("panel-" + saved) ? saved : "run");
  }
  function setSheetTab(id) {
    currentTab = id;
    sheetTabs.mark(id);
    SETTINGS_TABS.forEach(function (tab) { el("panel-" + tab.id).hidden = tab.id !== id; });
    panelsEl.scrollTop = 0;
    hideTip();
    try { localStorage.setItem("evo_boids.tab", id); } catch (e) { /* private mode */ }
  }
  /* a dot on each tab that holds a setting changed from its default */
  function updateTabDots() {
    SETTINGS_TABS.forEach(function (tab) {
      if (!tab.groups) return;
      var changed = tab.groups.some(function (g) {
        return g[1].some(function (k) {
          var basic = k.indexOf("b:") === 0, key = basic ? k.slice(2) : k;
          if (key === "seed" || key === "population") return false;
          var def = basic ? BASIC[key][0] : ADV_BY_KEY[key][1];
          var input = el(basic ? key : "adv_" + key);
          if (typeof def === "boolean") return input.checked !== def;
          var v = parseFloat(input.value);
          return Number.isFinite(v) && v !== def;
        });
      });
      var b = el("tab-" + tab.id), dot = b.querySelector(".dot");
      if (changed && !dot) { dot = document.createElement("span"); dot.className = "dot"; dot.title = "changed from the default"; b.appendChild(dot); }
      else if (!changed && dot) b.removeChild(dot);
    });
  }
  function resetAdvanced() {
    ADV.forEach(function (a) {
      var input = el("adv_" + a[0]);
      if (typeof a[1] === "boolean") input.checked = a[1];
      else input.value = String(a[1]);
    });
  }
  function readAdvanced(cfg) {
    ADV.forEach(function (a) {
      var key = a[0], def = a[1], input = el("adv_" + key);
      if (typeof def === "boolean") {
        if (input.checked !== def) cfg[key] = input.checked;
      } else {
        var v = parseFloat(input.value);
        if (!Number.isFinite(v)) v = def;
        if (v !== def) cfg[key] = v;
      }
    });
  }

  /* Build config JSON with only the non-default keys. */
  function readForm() {
    var cfg = {};
    var predators = intVal("predators", 0);
    var foodPatches = intVal("foodPatches", 0);
    var currentStrength = floatVal("currentStrength", 0);
    if (el("toroidal").checked) cfg.toroidal = true;
    if (el("bodyModel").checked) cfg.bodyModel = true;
    if (predators !== 0) cfg.predatorCount = predators;
    if (el("predatorEconomy").checked) cfg.predatorEconomy = true;
    if (currentStrength !== 0) cfg.currentStrength = currentStrength;
    if (foodPatches !== 0) cfg.foodPatches = foodPatches;
    readAdvanced(cfg);
    return { seed: intVal("seed", 42) >>> 0, population: intVal("population", 300), cfg: cfg };
  }

  function withCString(str, fn) {
    var size = Module.lengthBytesUTF8(str) + 1;
    var ptr = Module._malloc(size);
    Module.stringToUTF8(str, ptr, size);
    var r = fn(ptr);
    Module._free(ptr);
    return r;
  }

  /* World size for a (re)start. A landscape screen with a mouse keeps the
   * native 1920x1080. A portrait screen, or any touch screen, gets a world of
   * the same area (so food density and crowding stay the same) shaped like
   * the stage, so the world fills a phone instead of a 16:9 strip across it.
   * A loaded checkpoint carries its own size. */
  function fittedWorld() {
    var r = el("stage").getBoundingClientRect();
    /* the stage's width with the settings closed (on wide screens the open
     * settings narrow it): 6 px a side, none on compact screens */
    var aspect = (document.documentElement.clientWidth - (compactMQ.matches ? 0 : 12)) / r.height;
    if (!(aspect > 0) || (aspect >= 1 && !coarseMQ.matches)) return [DEFAULT_W, DEFAULT_H];
    aspect = Math.max(0.4, Math.min(2.5, aspect));
    var w = Math.round(Math.sqrt(DEFAULT_W * DEFAULT_H * aspect));
    return [w, Math.round(DEFAULT_W * DEFAULT_H / w)];
  }
  /* After a rotation or resize the running world keeps its shape
   * (letterboxed). A button offers to restart with a fitted one on compact
   * screens, and wherever the world was, or would now be, fitted; a
   * landscape desktop window running the native 1920x1080 never shows it. */
  var worldFitted = false;  /* the running world came from fittedWorld(), not the default */
  function updateFitButton() {
    var f = fittedWorld(), a = f[0] / f[1], b = WORLD_W / WORLD_H;
    var fits = compactMQ.matches || worldFitted || f[0] !== DEFAULT_W || f[1] !== DEFAULT_H;
    el("fitbtn").hidden = !!bench || !fits || Math.max(a, b) / Math.min(a, b) < 1.15;
  }

  function restart() {
    if (!engineOk()) return false;
    if (guardTurbo()) return false;
    clearError();
    var f = readForm();
    var size = fittedWorld();
    var ok = initWorld(f.seed, f.population, f.cfg, size);
    if (ok) {
      WORLD_W = size[0]; WORLD_H = size[1];
      worldFitted = WORLD_W !== DEFAULT_W || WORLD_H !== DEFAULT_H;
      if (canvas.width !== WORLD_W) canvas.width = WORLD_W;
      if (canvas.height !== WORLD_H) canvas.height = WORLD_H;
    }
    updateFitButton();
    if (ok) {   /* (refused: the run and what waits for the next start stay as they were) */
      formAtStart = formSnapshot();
      setPending(false);
      el("randnote").textContent = "";  /* randomize() fills it in after a pick */
    }
    return ok;
  }

  /* ---- before a start replaces the run: ask when it has something to lose ----
   * The Ocean's rule (ocean.js loseReasons / askStart) and its question, in
   * the settings' start bar: five simulated minutes or more, Turbo used,
   * live tweaks since the world started (liveTweaks), or edits waiting for
   * the next start (pendingDiff). A fresh run starts at once, as it always
   * did. Restart (and Restart to apply), Fit, R, the dice and Randomize the
   * world, and Load world come through here; Keep it (or Esc) keeps the run. */
  var DT = 0.016;            /* simulated seconds per step (wasm/evo_wasm.cpp: the step's fixed dt) */
  var usedTurbo = false;     /* Turbo ran this world (a reason to ask before replacing it) */
  var formAtStart = null;    /* the sheet's restart fields when the running world started from it (edits waiting: the difference) */
  var asking = null;         /* {go, opener}: the question is showing */
  /* the fields a Restart applies (every setting but the live ones, which apply by themselves) */
  var RESTART_FIELDS = Object.keys(BASIC).concat(ADV.filter(function (a) { return !LIVE[a[0]]; }).map(function (a) { return "adv_" + a[0]; }));
  function fieldNow(id) {
    var i = el(id);
    if (i.type === "checkbox") return i.checked;
    var v = parseFloat(i.value);
    return Number.isFinite(v) ? v : i.value;
  }
  function formSnapshot() {
    var o = {};
    RESTART_FIELDS.forEach(function (id) { o[id] = fieldNow(id); });
    return o;
  }
  /* the restart fields changed since the running world started from the sheet */
  function pendingDiff() {
    if (!formAtStart) return [];
    return RESTART_FIELDS.filter(function (id) { return fieldNow(id) !== formAtStart[id]; });
  }
  function fieldText(id) {
    var key = id.indexOf("adv_") === 0 ? id.slice(4) : id, v = fieldNow(id), a = ADV_BY_KEY[key];
    var opt = (a ? a[2] : BASIC[key] && BASIC[key][1]) || {};
    var shown = typeof v === "boolean" ? (v ? "on" : "off") : opt.options && opt.options[v] !== undefined ? opt.options[v] : String(v) || "(empty)";
    return (LABELS[key] || key) + " " + shown;
  }
  /* a live key's value in the running world (maxPopulation: the user's cap, userCap) */
  function liveNow(k) { return k === "maxPopulation" ? userCap : cfgOr(runCfg, k); }
  /* the live settings edited since this world started (the question names them; liveEdited decides) */
  function liveTweaks() { return liveEdits.slice(); }
  function runAge() {
    if (!engineOk()) return 0;
    return new Float64Array(heap(), Module._evo_stats(), 4)[3] * DT;   /* (the world's frame, as the last sync left it) */
  }
  function fmtTime(s) { s = Math.max(0, Math.round(s)); var m = Math.floor(s / 60); return m ? m + " min " + (s % 60) + " s" : s + " s"; }
  /* what a start would lose (the approved rule) */
  function loseReasons() {
    var r = [], age = runAge(), tw = liveTweaks();
    if (age >= 300) r.push(fmtTime(age) + " of evolution");
    if (usedTurbo || turboState !== "live") r.push("Turbo's progress");
    if (liveEdited) r.push(tw.length === 1 ? "a live tweak (" + (LABELS[tw[0]] || tw[0]) + ")" : tw.length ? tw.length + " live tweaks" : "live tweaks");
    if (pendingDiff().length) r.push("edits waiting");
    return r;
  }
  /* go now, or ask first: "started" or "asked". kind: "restart", "random" (x.what) or "load" (x.world) */
  function replaceRun(kind, go, x) {
    if (!loseReasons().length) { go(); return "started"; }
    askStart(kind, go, x);
    return "asked";
  }
  /* the question: what goes with the run, what the new world starts with, and
   * what becomes of the live tweaks (the Ocean's words) */
  function askStart(kind, go, x) {
    var age = runAge(), lose = [], tw = liveTweaks(), diff = pendingDiff();
    if (age >= 300) lose.push(fmtTime(age) + " of evolution");
    if (usedTurbo) lose.push("what Turbo ran");
    var s = function (n) { return n === 1 ? "" : "s"; };
    /* (the tweaks named with what the engine runs now: read from it, a question being rare) */
    if (tw.length) { var now = readEngineConfig(); if (now) runCfg = now; }   /* (recordStale stays: a read is no setter) */
    var mine = function (ks) { return ks.map(function (k) { return (LABELS[k] || k) + " " + shown(liveNow(k)); }).join(", "); };
    var msg = "This replaces your run" + (lose.length ? ", and " + lose.join(" and ") + " with it" : "") + ".", yes = "Replace it";
    if (kind === "load") {
      msg += " It opens " + x.world + "." + (diff.length ? " What waits for the next start stays waiting." : "") +
        (tw.length ? " Your live tweak" + s(tw.length) + " (" + mine(tw) + ") " + (tw.length === 1 ? "goes" : "go") + ": the saved world has its own settings." : "");
      yes = "Open it";
    } else {
      var list = diff.slice(0, 3).map(fieldText).join(", ") + (diff.length > 3 ? " and " + (diff.length - 3) + " more" : "");
      /* (a Restart starts from the sheet: a tweak it shows carries over, one it sets otherwise (Reset every setting) is
       * said so, with what it sets, the Ocean's words; the dice's world has its own settings) */
      var kept = [], other = [];
      if (kind !== "random") {
        var sheet = proposedConfig(readForm().cfg);
        tw.forEach(function (k) { var next = startValue(sheet, k); (sameRun(k, next, liveNow(k)) ? kept : other).push([k, next]); });
      }
      var keys = function (l) { return l.map(function (e) { return e[0]; }); };
      msg += (kind === "random" ? " It starts " + x.what + "." + (diff.length ? " What waits for the next start is dropped." : "")
                                : diff.length ? " It starts with what waits: " + list + "." : "") +
        (!tw.length ? "" : kind === "random"
          ? " Your live tweak" + s(tw.length) + " (" + mine(tw) + ") " + (tw.length === 1 ? "goes" : "go") + ": the random world has its own settings."
          : (kept.length ? " Your live tweak" + s(kept.length) + " (" + mine(keys(kept)) + ") " + (kept.length === 1 ? "carries" : "carry") +
                           " over to the new world, as the sheet shows " + (kept.length === 1 ? "it." : "them.") : "") +
            (other.length ? " The new world's setup sets " + other.map(function (e) { return (LABELS[e[0]] || e[0]) + " " + shown(e[1]); }).join(", ") +
                            " instead of your live tweak" + s(other.length) + " (" + mine(keys(other)) + ")." : ""));
    }
    showAsk(msg, yes, "Keep it");
    asking = { go: go, opener: null };
  }
  function showAsk(msg, yes, no) {
    if (errEl.className !== "error") clearError();   /* a note under the question would only repeat it */
    el("startaskmsg").textContent = msg;
    el("startconfirm").textContent = yes;
    el("startcancel").textContent = no;
    el("startask").hidden = false;
    el("applybar").classList.add("asking");
    if (!drawerEl.classList.contains("open")) setDrawer(true);
  }
  /* What a start would do changed (a field, Reset every setting): an open
   * question asked about another start, so it goes (never a start other than
   * the one asked about), and says so; quiet: the caller says it. A start's
   * own fills (the dice's pick, R's seed, a load's cap) come after the answer,
   * and a new question replaces the old one; the view switches and Hold 60 fps
   * are not part of a start. */
  function setupChanged(quiet) {
    if (!asking) return;
    hideAsk();
    if (!quiet) showNote("The setup changed: start again to review it.");
  }
  function hideAsk() {
    asking = null;
    var f = document.activeElement;
    if (f && (f === el("startconfirm") || f === el("startcancel"))) f.blur();   /* (its answer had the focus: the page's keys work again) */
    el("startask").hidden = true;
    el("applybar").classList.remove("asking");
  }
  function confirmAsk() {
    var a = asking;
    hideAsk();
    if (a) a.go();
  }
  function cancelAsk() {
    var a = asking;
    hideAsk();
    showNote("Kept your run.");
    if (a && a.opener) a.opener.focus();   /* a question the keyboard opened: the focus back where it was */
  }
  /* the entry points: each checks Turbo first (as before), then goes or asks */
  /* the value a start from the sheet's cfg gives live key k (initWorld: the user's cap is cfg's maxPopulation) */
  function startValue(cfg, k) { return cfg[k]; }
  /* init reads JSON directly (no setter's %.9g round trip), fills defaults,
   * then clampConfig orders coupled pairs. Only the question uses this mirror. */
  function proposedConfig(cfg) {
    var c = JSON.parse(Module.UTF8ToString(Module._evo_default_config())).config;
    Object.keys(cfg).forEach(function (k) {
      var v = cfg[k];
      c[k] = typeof v !== "number" ? v : INT_KEYS[k]
        ? Math.max(-2147483648, Math.min(2147483647, Math.trunc(v))) : Math.fround(v);
    });
    [["minSpeed", "maxSpeed"], ["genomeMinLength", "genomeMaxLength"], ["genomeInitMin", "genomeInitMax"]].forEach(function (pair) {
      var a = pair[0], b = pair[1];
      if (c[a] > c[b]) { var v = c[a]; c[a] = c[b]; c[b] = v; }
    });
    c.perceptionRadius = Math.max(1, c.perceptionRadius);
    c.maxNeighbors = Math.max(0, Math.min(64, c.maxNeighbors));
    c.predatorMinPopulation = Math.max(0, Math.min(2000, c.predatorMinPopulation));
    c.predatorMaxPopulation = Math.max(0, c.predatorMaxPopulation);
    return c;
  }
  function requestRestart() {
    if (!engineOk() || guardTurbo()) return "refused";
    return replaceRun("restart", restart, {});
  }
  /* R: a new seed, the rest as the sheet says (a start the engine refuses keeps the seed the sheet had) */
  function requestNewSeed() {
    if (!engineOk() || guardTurbo()) return "refused";
    var seed = (Math.random() * 0x100000000) >>> 0;
    return replaceRun("restart", function () { var was = el("seed").value; el("seed").value = String(seed); if (!restart()) el("seed").value = was; }, {});
  }

  /* ---- Randomize: a whole setup drawn from tested ranges ----
   * The ranges, and the rules that keep coupled knobs together, live in
   * web/randomizer.js. This fills the form with the draw (everything else
   * back to its default), restarts, and lists what it picked. */
  var BASIC_DEFAULTS = { toroidal: false, bodyModel: false, predators: 0,
                         predatorEconomy: false, foodPatches: 0, currentStrength: 0 };
  var basePop = 0;   /* this device's default population; set at boot */
  function setField(input, v) {
    if (input.type === "checkbox") input.checked = !!v;
    else input.value = String(v);
  }
  /* the draw first, so the question (replaceRun) can say what it sets; the form only on the start */
  function randomize() {
    if (!engineOk() || !window.EvoRandom || guardTurbo()) return "refused";
    var pick = EvoRandom.draw(Math.random, basePop);
    var seed = (Math.random() * 0x100000000) >>> 0;
    var what = pick.population + " fish" + (pick.labels.length ? " · " + pick.labels.join(" · ") : " · the default world");
    return replaceRun("random", function () { startPick(pick, seed, what); }, { what: "a new random world (" + what + ")" });
  }
  function startPick(pick, seed, what) {
    resetAdvanced();
    Object.keys(BASIC_DEFAULTS).forEach(function (id) {
      setField(el(id), id in pick.form ? pick.form[id] : BASIC_DEFAULTS[id]);
    });
    Object.keys(pick.adv).forEach(function (key) {
      var input = el("adv_" + key);
      if (input) setField(input, pick.adv[key]);
    });
    el("population").value = String(pick.population);
    el("seed").value = String(seed);
    updateNeeds();
    updateTabDots();
    if (restart()) {
      el("randnote").textContent = "Picked: " + what + ". Every setting is in the tabs above.";
      toast("New world: " + what);
    }
  }
  function initWorld(seed, population, cfg, size) {
    if (!engineOk()) return false;
    cfg = EvoUI.freshGenomeConfig(cfg);
    var problem = resourceProblem("population", population, true), badKey = "population";
    Object.keys(cfg).some(function (k) { var why = resourceProblem(k, cfg[k], true); if (why) { problem = why; badKey = k; return true; } return false; });
    if (problem) { showError((badKey === "population" && population < 0 ? "evo_init failed: " : "") + (LABELS[badKey] || badKey) + " " + problem + "."); return false; }
    size = size || [WORLD_W, WORLD_H];
    var ok;
    if (Object.keys(cfg).length > 0) {
      ok = withCString(JSON.stringify(cfg), function (ptr) {
        return classicInit(Module, seed, size[0], size[1], population, ptr);
      });
    } else {
      ok = classicInit(Module, seed, size[0], size[1], population, 0);
    }
    selectedId = null;
    if (glScene && glScene.forgetFish) glScene.forgetFish();
    userCap = cfg.maxPopulation || 0;
    autoCap = 0;
    resetGovernor();
    if (!ok) showError("evo_init failed: " + (classicInitError || Module.UTF8ToString(Module._evo_last_error())));
    else {
      worldGen++;
      runCfg = readEngineConfig() || asEngineKeeps(cfg); governed = false; liveEdited = false; loadedRun = false; updateModeline(); if (dash()) dash().reset();   /* a new run: new charts */
      usedTurbo = false; liveEdits = []; pendingReverts = {}; markStale();   /* (a new run: no live tweak; its record read again at the first edit) */
      brainClock.reset(worldTick(), true);   /* (tick 0: no fish has run its brain yet) */
      sayUnread("The engine", "the new world's settings");
    }
    return !!ok;
  }
  /* The fish card's live brain is the last step's (evo_wasm.cpp captures every step's senses and actions, from evo_init
   * and from a load, but a checkpoint carries none): a new or loaded world's waits for its first step (EvoUI.activationClock) */
  var brainClock = EvoUI.activationClock();
  /* the world's frame counter as the shim reads it (evo_sync repacks the same state: no step, no draw) */
  function worldTick() {
    Module._evo_sync();
    return new Float64Array(heap(), Module._evo_stats(), 4)[3];
  }

  /* ---- per-frame data: resolve selection + _evo_inspect BEFORE creating views ---- */
  function resolveSelection() {
    if (selectedId === null) return -1;
    var n = Module._evo_creature_count();
    var ids = new Float64Array(heap(), Module._evo_creature_ids(), n);
    var idx = -1;
    for (var i = 0; i < n; i++) if (ids[i] === selectedId) { idx = i; break; }
    if (idx >= 0 && !Module._evo_inspect(idx)) idx = -1;
    if (idx < 0) selectedId = null;
    return idx;
  }

  function snapshot(selIdx) {
    var n = Module._evo_creature_count();
    var fc = Module._evo_food_count();
    var pc = Module._evo_predator_count();
    var s = {
      n: n, fc: fc, pc: pc, selIdx: selIdx,
      segs: new Float32Array(heap(), Module._evo_creature_segments(), n * 12),
      /* the tank keys each fish's swim height, tail phase and trail to its id */
      ids: new Float64Array(heap(), Module._evo_creature_ids(), n),
      /* N*2 alongside segs, same creature order; absent from pre-0.24 blobs */
      body: Module._evo_body_params
              ? new Float32Array(heap(), Module._evo_body_params(), n * 2)
              : null,
      colors: new Uint8Array(heap(), Module._evo_creature_colors(), n * 3),
      food: new Float32Array(heap(), Module._evo_food_xy(), fc * 2),
      preds: new Float32Array(heap(), Module._evo_predator_data(), pc * 3),
      stats: new Float64Array(heap(), Module._evo_stats(), STATS_LEN),
      curActive: Module._evo_current_active() !== 0,
      curGrid: null, curCols: 0, curRows: 0
    };
    if (s.curActive) {
      s.curCols = Module._evo_current_cols();
      s.curRows = Module._evo_current_rows();
      s.curGrid = new Float32Array(heap(), Module._evo_current_grid(),
                                   s.curCols * s.curRows * 2);
    }
    if (selIdx >= 0) {
      s.info = new Float64Array(heap(), Module._evo_inspect_info(), INSPECT_INFO_LEN);
      s.sensors = new Float32Array(heap(), Module._evo_inspect_sensors(), 41);
      s.hidden = new Float32Array(heap(), Module._evo_inspect_hidden(), 12);
      s.actions = new Float32Array(heap(), Module._evo_inspect_actions(), 12);
      s.connCount = Module._evo_inspect_conn_count();
      s.conns = new Float32Array(heap(), Module._evo_inspect_conns(), s.connCount * 5);
    }
    return s;
  }

  /* ---- the selected fish: the fish card, in every view ----
   * Its numbers, with bars against the run's settings, and its live brain,
   * drawn in CSS px at devicePixelRatio so the text stays readable however
   * small the world is on screen. Tapping (or pointing at) a node names it.
   * Both pages' card (web/ui_common.js: the colour key, the common fields in
   * their order, the brain and whether it is this tick's). The flat view
   * drew a world-pixel panel and HUD on the canvas instead, as the native
   * window does; the web page now has this one inspector everywhere (the UI
   * parity plan's U19). */
  var cardEl = el("fishcard"), inetCanvas = el("inetc"), inetCtx = inetCanvas.getContext("2d");
  var portrait = el("iportrait");
  var cardExpanded = window.innerWidth >= 600, cardCache = {}, cardFor = null;
  el("iexpand").setAttribute("aria-expanded", cardExpanded ? "true" : "false");   /* the tour reads it */
  var sensorNames = null, netNodes = [], netHover = -1, uiFont = "", cardFresh = false;
  function prettyName(n) {
    return String(n).replace(/_/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  }
  function senseName(i) {
    if (!sensorNames && Module && Module._evo_sensor_names) {
      sensorNames = Module.UTF8ToString(Module._evo_sensor_names()).split(",").map(prettyName);
    }
    return sensorNames && sensorNames[i] ? sensorNames[i] : "sense " + (i + 1);
  }
  function setText(id, v) { if (cardCache[id] !== v) { cardCache[id] = v; el(id).textContent = v; } }
  function setBar(id, f, tick) {
    f = Math.max(0, Math.min(1, f));
    var key = id + "|" + f.toFixed(3) + "|" + (tick === undefined ? "" : tick.toFixed(3));
    if (cardCache[id + "bar"] === key) return;
    cardCache[id + "bar"] = key;
    var bar = el(id);
    bar.firstElementChild.style.transform = "scaleX(" + f.toFixed(3) + ")";
    var t = bar.querySelector(".tick");
    if (t) t.style.left = "calc(" + ((tick || 0) * 100).toFixed(1) + "% - 1px)";
  }
  function showCard() {
    cardEl.hidden = false;
    document.body.classList.add("card-open");   /* hides the fit button under it */
    cardEl.classList.toggle("expanded", cardExpanded);
    el("iexpand").setAttribute("aria-expanded", cardExpanded ? "true" : "false");
    cardCache = {};
  }
  /* Hiding the card is presentation only: the fish stays selected, and
   * followed. Letting go of the fish (endCard) is what stops the follow. */
  function hideCard() {
    if (cardEl.hidden) return;
    cardEl.hidden = true;
    cardFor = null;
    netHover = -1;
    cardFlip = false;
    cardEl.classList.remove("flip");
    document.body.classList.remove("card-open");
  }
  /* no fish selected any more (closed, let go, gone, a new world): the tank
   * stops following it and its card goes */
  function endCard() {
    if (scene && scene.following()) scene.setFollow(false);
    hideCard();
  }
  /* The card's home is the bottom of a narrow screen (the right of a wider
   * one); .flip puts it at the top (the left). Like a docked panel it moves
   * only when the selected fish swims under it, to the side away from it. */
  var cardFlip = false;
  function placeCard(fx, fy) {   /* the selected fish, in CSS px */
    var r = cardEl.getBoundingClientRect(), m = 24;
    if (fx < r.left - m || fx > r.right + m || fy < r.top - m || fy > r.bottom + m) return;
    var narrow = window.innerWidth < 600;
    var flip = narrow ? fy > window.innerHeight / 2 : fx > window.innerWidth / 2;
    if (flip === cardFlip) return;
    cardFlip = flip;
    cardEl.classList.toggle("flip", flip);
  }
  function updateCard(s) {
    if (s.selIdx < 0 || !s.info) { endCard(); return; }
    if (cardEl.hidden) showCard();
    /* layout reads first, DOM writes last, so a frame never forces a
     * synchronous reflow (except right after a rare side change) */
    if (view3d) {
      var p = scene.project(s, s.selIdx);   /* null: behind the camera */
      if (p) placeCard(p.x, p.y);
    } else {
      var cr = canvas.getBoundingClientRect(), c = cr.width / canvas.width;
      placeCard(cr.left + s.segs[12 * s.selIdx] * c, cr.top + s.segs[12 * s.selIdx + 1] * c);
    }
    var info = s.info, id = Math.round(info[0]);
    var rgb = [s.colors[3 * s.selIdx], s.colors[3 * s.selIdx + 1], s.colors[3 * s.selIdx + 2]];
    var pkey = id + "|" + rgb.join() + "|" + info[4].toFixed(2) + "|" + info[5].toFixed(2) + "|" + colourBrain;
    if (cardFor !== pkey) {
      cardFor = pkey;
      EvoUI.drawPortrait(portrait, rgb, info[4], info[5], window.devicePixelRatio || 1);
      el("ikey").title = "A colour key, not a likeness: " + (colourBrain ? "the colour of its brain (similar wiring, similar colour)"
                                                                         : "the colour of its family line, as the charts show it") + ".";
    }
    setText("ititle", "Fish #" + id);
    /* the common fields, in their order (both pages); its genes are its brain's links, one per gene (evo_inspect's) */
    setText("isub", EvoUI.cardSubtitle({ generation: info[6], family: info[7], genes: s.connCount,
                                         body: cfgVal("bodyModel", false) ? [info[4], info[5]] : null }));
    var reproE = cfgVal("reproEnergy", 20), maxAge = cfgVal("maxAge", 120), maxSpd = cfgVal("maxSpeed", 150);
    setText("ienergyv", info[2].toFixed(1));
    setBar("ienergy", info[2] / (reproE * 2), 0.5);
    el("ienergy").title = info[2] >= reproE ? "enough energy to breed" : "needs " + reproE + " to breed";
    setText("iagev", Math.round(info[3]) + " s");
    setBar("iage", info[3] / maxAge);
    setText("ispeedv", String(Math.round(info[1])));
    setBar("ispeed", info[1] / maxSpd);
    /* its live brain: the last step's, or (a new or loaded world, a fish born in the last step) waiting for a step;
     * data-activations-at: the tick of the activations it shows, empty while it waits (EvoUI.activationClock's stamp) */
    var tick = s.stats[3], state = brainClock.state(tick, info[3]), at = brainClock.stamp(tick, info[3]);
    cardFresh = state === "current";
    if (cardCache.acts !== state + "|" + at) {
      cardCache.acts = state + "|" + at;
      cardEl.dataset.activations = state;
      cardEl.dataset.activationsAt = at === null ? "" : String(at);
    }
    if (cardExpanded) drawBrain(s);
  }

  /* The card's network (EvoUI.drawBrain: senses -> hidden -> actions, the
   * links under the nodes); the nodes keep their places for the tap-to-name line. */
  function drawBrain(s) {
    var box = inetCanvas.parentNode, w = box.clientWidth, h = box.clientHeight;
    if (w < 60 || h < 60) return;
    var dpr = window.devicePixelRatio || 1, bw = Math.round(w * dpr), bh = Math.round(h * dpr);
    if (inetCanvas.width !== bw) inetCanvas.width = bw;
    if (inetCanvas.height !== bh) inetCanvas.height = bh;
    if (!uiFont) uiFont = getComputedStyle(document.body).fontFamily;
    netNodes = EvoUI.drawBrain(inetCtx, w, h, s, { nS: 41, nH: 12, nA: 12, gutter: 92, actShort: ACTION_SHORT, actLabels: ACTION_LABELS,
                                                   font: uiFont, dpr: dpr, fresh: cardFresh, prev: netNodes, hover: netHover });
    updateSenseLine();
  }
  function updateSenseLine() {
    if (netHover >= 0 && netNodes[netHover]) {
      var n = netNodes[netHover];
      var label = n.kind === "Bias" ? "Bias (+1)" : n.kind === "Sense" ? senseName(n.i) : n.kind === "Action" ? ACTION_LABELS[n.i] : "neuron " + (n.i + 1);
      var html = EvoUI.senseHtml(n, cardFresh);
      if (cardCache.sense !== html + label) {
        cardCache.sense = html + label;
        el("isense").innerHTML = html;
        el("isense").querySelector("b").textContent = label;
      }
    } else {
      var t = EvoUI.senseIdle(cardFresh, coarseMQ.matches, paused, "Space runs it");
      if (cardCache.sense !== t) { cardCache.sense = t; el("isense").textContent = t; }
    }
  }
  function nearestNode(e) {
    var r = inetCanvas.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    var best = -1, bd = e.pointerType === "mouse" ? 100 : 400;
    netNodes.forEach(function (n, i) { var d = (n.x - x) * (n.x - x) + (n.y - y) * (n.y - y); if (d < bd) { bd = d; best = i; } });
    return best;
  }
  inetCanvas.addEventListener("pointermove", function (e) { if (e.pointerType === "mouse") netHover = nearestNode(e); });
  inetCanvas.addEventListener("pointerdown", function (e) { if (e.pointerType !== "mouse") netHover = nearestNode(e); });
  inetCanvas.addEventListener("pointerleave", function (e) { if (e.pointerType === "mouse") netHover = -1; });

  /* Scene layer (background, currents, food, creatures, predators): WebGL2
   * when available (web/gl_renderer.js; one instanced draw per kind), else the
   * 2D path below. Both read the same constants, so they draw the same scene;
   * ?gl=0 forces 2D. The selection ring is always 2D, on top. */
  var LOOK = {
    radii: RADII, segAlpha: SEG_ALPHA, minRadius: MIN_RADIUS, bodyScale: bodyScale,
    /* fish shapes (opt-in): one body over the six spine points; the fin's
     * length and spread are world px at body scale 1 */
    fishShape: false, fin: { len: 6, spread: 4.5, alpha: 0.55 },
    clear: [0x0F / 255, 0x1E / 255, 0x19 / 255],
    food: [0x97 / 255, 0xC6 / 255, 0x32 / 255],
    predDigesting: [150 / 255, 60 / 255, 60 / 255],
    predHunting: [220 / 255, 50 / 255, 50 / 255],
    curTail: [110 / 255, 170 / 255, 215 / 255, 60 / 255],
    curHead: [150 / 255, 205 / 255, 235 / 255, 130 / 255]
  };
  var glScene = null;
  if (window.EvoGL && new URLSearchParams(location.search).get("gl") !== "0") {
    glScene = EvoGL.create(WORLD_W, WORLD_H, bgImage, LOOK);
  }

  function draw(s, stepped) {
    if (view3d) {   /* the tank view: no canvas overlays (its ring is the scene's), the card */
      if (sceneW !== WORLD_W || sceneH !== WORLD_H) { sceneW = WORLD_W; sceneH = WORLD_H; scene.setWorld(WORLD_W, WORLD_H); }
      scene.render(s, { animT: animT, dtSim: stepped / 60, selIdx: s.selIdx });
      updateCard(s);
      return;
    }
    if (glScene) glScene.resize(WORLD_W, WORLD_H);  /* world size changes on checkpoint load */
    var layer = glScene ? glScene.draw(s, WORLD_W, WORLD_H) : null;
    if (layer) ctx.drawImage(layer, 0, 0);
    else drawScene2D(s);
    drawOverlays(s);
  }

  function drawScene2D(s) {
    ctx.fillStyle = "#0F1E19";
    ctx.fillRect(0, 0, WORLD_W, WORLD_H);
    /* Background texture under everything, cover-scaled to the world (works at
     * any image resolution and after a checkpoint changes the world size); the
     * flat clear colour stays as the fallback while it loads or if missing. */
    if (bgImage.complete && bgImage.naturalWidth > 0) {
      var bs = Math.max(WORLD_W / bgImage.naturalWidth, WORLD_H / bgImage.naturalHeight);
      var bw = bgImage.naturalWidth * bs, bh = bgImage.naturalHeight * bs;
      ctx.drawImage(bgImage, (WORLD_W - bw) / 2, (WORLD_H - bh) / 2, bw, bh);
    }

    if (s.curActive) {
      ctx.lineWidth = 1;
      for (var j = 0; j < s.curRows; j++) {
        for (var i = 0; i < s.curCols; i++) {
          var k = (j * s.curCols + i) * 2;
          var vx = s.curGrid[k], vy = s.curGrid[k + 1];
          if (vx * vx + vy * vy < 1) continue;
          var x0 = 32 + 64 * i, y0 = 32 + 64 * j;
          var x1 = x0 + vx * 0.45, y1 = y0 + vy * 0.45;
          var grad = ctx.createLinearGradient(x0, y0, x1, y1);
          grad.addColorStop(0, CUR_TAIL);
          grad.addColorStop(1, CUR_HEAD);
          ctx.strokeStyle = grad;
          ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke();
        }
      }
    }

    ctx.fillStyle = "#97C632";
    ctx.beginPath();
    for (var fi = 0; fi < s.fc; fi++) {
      var fx = s.food[2 * fi], fy = s.food[2 * fi + 1];
      ctx.moveTo(fx + 2.5, fy);
      ctx.arc(fx, fy, 2.5, 0, TAU);
    }
    ctx.fill();

    for (var c = 0; c < s.n; c++) {
      var rgb = s.colors[3 * c] + "," + s.colors[3 * c + 1] + "," + s.colors[3 * c + 2];
      var bs = bodyScale(s.body ? s.body[2 * c] : 1);
      for (var seg = 0; seg < 6; seg++) {
        ctx.fillStyle = "rgba(" + rgb + "," + SEG_ALPHA[seg] + ")";
        ctx.beginPath();
        ctx.arc(s.segs[12 * c + 2 * seg], s.segs[12 * c + 2 * seg + 1],
                Math.max(MIN_RADIUS, RADII[seg] * bs), 0, TAU);
        ctx.fill();
      }
    }

    for (var p = 0; p < s.pc; p++) {
      ctx.fillStyle = s.preds[3 * p + 2] > 0 ? "rgb(150,60,60)" : "rgb(220,50,50)";
      ctx.beginPath();
      ctx.arc(s.preds[3 * p], s.preds[3 * p + 1], 6.5, 0, TAU);
      ctx.fill();
    }
  }

  function drawOverlays(s) {
    var compact = compactMQ.matches;
    if (s.selIdx >= 0) {
      /* on compact screens the ring keeps a ~14 CSS px radius on screen */
      var k = compact ? Math.max(1, 0.9 / cssPerWorld()) : 1;
      ctx.strokeStyle = RING_STYLE;
      ctx.lineWidth = 2 * k;
      ctx.beginPath();
      ctx.arc(s.segs[12 * s.selIdx], s.segs[12 * s.selIdx + 1], 16 * k, 0, TAU);
      ctx.stroke();
    }
    /* No HUD or inspector panel on the canvas, on any screen: the readout (the
     * HUD's live numbers, and more) and the fish card are the page's */
    updateCard(s);
  }

  /* ---- frame budget: degrade agent count rather than stutter ----
   * workMs = step + sync + draw for one frame. When its moving average stays
   * over BUDGET_MS (of a 16.7 ms frame), first the speed steps back toward 1x;
   * at 1x a target count is sized from the measured cost per creature, the
   * surplus is removed uniformly at random (_evo_cull_to: favours no trait),
   * and a birth cap (maxPopulation) holds it there. A birth cap alone is too
   * slow — it only bites as creatures die, which takes up to maxAge (120 sim
   * seconds). With sustained headroom and the population pressing on the cap,
   * the cap is raised again. A governed run no longer replays from its seed;
   * the readout marks it, and the governor can be switched off. */
  var BUDGET_MS = 12;
  var MIN_CAP = 60;
  /* Starting population per module (README.md, "Benchmarks"). Touch devices
   * (phones, tablets) start lighter, on at most TOUCH_THREADS threads, to go
   * easier on battery and heat; the governor still fits the run to the
   * device, and the settings can raise the population. */
  var DEFAULT_POP_SINGLE = 300, DEFAULT_POP_THREADED = 600;
  var TOUCH_POP_SINGLE = 200, TOUCH_POP_THREADED = 400, TOUCH_THREADS = 4;
  var workEma = 0, overFrames = 0, underFrames = 0;
  var userCap = 0, autoCap = 0;
  var governorOn = true;
  var govNote = "";
  /* This run's history, for what its seed replays. Set as it happens; cleared only when a new world is
   * accepted (initWorld's evo_init, a loaded file): a refused Restart or file leaves the run, and them, as they were. */
  var governed = false;   /* the governor has changed this run (its cap and cull) */
  var liveEdited = false;  /* a live setting was edited during this run, whatever its value (liveApplied) */
  var loadedRun = false;   /* this run carries on from a loaded checkpoint */
  /* the reasons this single-threaded run does not replay from its seed: [key, words] */
  function replayReasons() {
    var not = [];
    if (governed) not.push(["governed", "the frame budget removed fish from it"]);
    if (liveEdited) not.push(["live", "a live setting was edited during it"]);
    if (loadedRun) not.push(["loaded", "it carries on from a loaded world"]);
    return not;
  }
  /* the reseed floor the running world took: runCfg's (a start's non-default keys, a loaded world's config,
   * an applied live edit), else the default; as the engine reads it, a whole number (an (int) cast: 0.5 runs as 0) */
  function runFloor() {
    var v = runCfg ? runCfg.minPopulation : undefined;
    if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
    for (var i = 0; i < ADV.length; i++) if (ADV[i][0] === "minPopulation") return ADV[i][1];
    return 50;
  }
  function replayClaim() {
    var not = replayReasons();
    return "the same seed and settings replay a run step for step" +
      (not.length ? ", but not this one: " + not.map(function (r) { return r[1]; }).join("; ") : "");
  }
  function replayNote() {
    return threaded ? "Threaded runs are fast but do not replay from the seed." : "Single-threaded (" + threadWhy + "): " + replayClaim() + ".";
  }
  /* Time ignored after a (re)start: JIT warm-up and buffer growth would
   * otherwise read as "this machine is too slow". Measured in time, not
   * frames — an overloaded page draws few frames, and waiting for N of them
   * is exactly the stutter this exists to avoid. */
  var WARMUP_MS = 1500, warmupUntil = 0;
  /* Step cost grows faster than the creature count (more creatures = denser
   * water = more neighbours each): fitting wasm/bench.sh's single-threaded
   * column, cost ~ N^1.4. Sizing the cut with that exponent instead of a
   * linear one avoids cutting far deeper than needed. */
  var COST_EXPONENT = 1.4;
  /* Frames must actually be late, not just busy: work over budget can still
   * fit in a frame (seen in headless Firefox, whose software WebGL makes the
   * per-frame JS ~14 ms while it holds 60 fps). intervalEma tracks the time
   * between frames; displayMs is the display's interval, taken as the
   * shortest one seen and never above 60 Hz's, so a page that is overloaded
   * from its first frame is still recognised as late. */
  var intervalEma = 0, lastFrameAt = 0, displayMs = 1000 / 60;
  function trackInterval(now) {
    if (lastFrameAt) {
      var iv = now - lastFrameAt;
      intervalEma = intervalEma ? intervalEma * 0.9 + iv * 0.1 : iv;
      if (intervalEma < displayMs) displayMs = Math.max(4, intervalEma);
    }
    lastFrameAt = now;
  }
  function framesLate() { return intervalEma > displayMs * 1.2; }
  /* the governor's timing and note start over (`governed`, the run's history, stays: an accepted new world clears it) */
  function resetGovernor() {
    workEma = 0; overFrames = 0; underFrames = 0; govNote = "";
    intervalEma = 0;
    warmupUntil = performance.now() + WARMUP_MS;
    restoreDetail();
  }
  /* the tank's full detail again (a restart, a load, the governor off) */
  function restoreDetail() {
    if (scene && scene.setQuality(coarseMQ.matches ? 2 : 3) && Module) updateModeline();
  }
  /* After any action: forget the moving averages (they still remember the
   * frames before the action and would trigger a second, too-deep cut) and
   * let the page run half a second before judging again. */
  function settle() {
    workEma = 0;
    intervalEma = 0;
    warmupUntil = performance.now() + 500;
  }
  /* the effective cap into the world (sendLive: Turbo's worker while it owns the world); quiet unless false */
  function applyCap(quiet, user, prevCap) {
    if (!engineOk() || !Module._evo_set_param) return;
    var eff = userCap > 0 && autoCap > 0 ? Math.min(userCap, autoCap) : (userCap || autoCap);
    sendLive("maxPopulation", eff, quiet !== false, !!user, prevCap);   /* (user: the visitor's cap, a live tweak; else the governor's) */
  }
  function govern(workMs, pop) {
    if (performance.now() < warmupUntil) return;
    workEma = workEma ? workEma * 0.9 + workMs * 0.1 : workMs;
    if (!governorOn || paused || turboState !== "live" || bench) return;
    if (workEma > BUDGET_MS && framesLate()) { overFrames++; underFrames = 0; }
    else if (workEma < BUDGET_MS * 0.5) { underFrames++; overFrames = 0; }
    else { overFrames = 0; underFrames = 0; }
    /* ~0.5 s of evidence normally; far over budget, a handful of frames */
    if (overFrames >= (workEma > 2 * BUDGET_MS ? 8 : 30)) {
      overFrames = 0;
      var ema = workEma;  /* settle() clears it; size the cut first */
      settle();
      if (view3d && scene.degrade()) {
        /* the tank first: fewer pixels, then no shadows; the run is untouched */
        setGovNote("drew the tank with less detail to hold 60 fps");
        updateModeline();
      } else if (simSpeed > 1) {
        /* work per frame is proportional to steps per frame, so the speed
         * that fits can be computed rather than found one notch at a time */
        setSpeed(Math.min(simSpeed - 1, Math.floor(simSpeed * (BUDGET_MS * 0.8) / ema)));
        setGovNote("speed lowered to " + simSpeed + "× to hold 60 fps");
      } else if (!autoCap || pop <= autoCap * 1.02) {
        /* only tighten once the population has come down to the last cap */
        var target = Math.max(MIN_CAP, Math.floor(
          pop * Math.pow((BUDGET_MS * 0.8) / ema, 1 / COST_EXPONENT)));
        if (Number.isFinite(target) && target < pop && (!autoCap || target < autoCap)) {
          autoCap = target;
          applyCap();
          var removed = Module._evo_cull_to ? Module._evo_cull_to(autoCap) : 0;
          selectedId = null;  /* the inspected creature may be gone */
          governed = true;
          updateModeline();
          setGovNote((removed ? "removed " + removed + " fish at random, " : "") +
                     "capped at " + autoCap + " to hold 60 fps; this run no longer replays from its seed");
        }
      }
    } else if (underFrames >= 180 && autoCap && pop >= autoCap * 0.95) {
      underFrames = 0;
      settle();
      autoCap = Math.round(autoCap * 1.15);
      applyCap();
      setGovNote("population cap raised to " + autoCap);
    }
  }
  function setGovNote(msg) {
    govNote = msg;
    if (msg) toast(msg.charAt(0).toUpperCase() + msg.slice(1) + ".");
  }

  /* ---- live numbers: the readout chip, and its detail panel ---- */
  var fpsFrames = 0, fpsT0 = 0, fps = 0;
  var stepEma = 0;   /* ms per sim step */
  var everSelected = false;  /* a one-time hint until a fish has been picked */
  var statOpen = false, lastStats = null;
  function fmtNum(v) { return Number.isFinite(v) ? Math.round(v).toLocaleString() : "–"; }
  function updateStatus(st) {
    lastStats = st;
    el("ro-fish").textContent = fmtNum(st[0]);
    el("ro-gen").textContent = STATS_LEN > 10 ? fmtNum(st[10]) : "–";
    el("ro-fps").textContent = String(fps);
    el("ro-fps").classList.toggle("warn", fps > 0 && fps < 40);
    el("ro-gov").hidden = !governed;
    if (statOpen) renderStatPanel();
  }
  function renderStatPanel() {
    var st = lastStats, p = el("statbody");   /* (the panel's numbers; a phone's world switch, #worlds-alt, stays under them) */
    if (!p) return;
    if (!st || !Module) { p.textContent = "Starting…"; return; }
    var mode = threaded ? "threaded × " + threadCount() : "single-threaded";
    var cap = userCap > 0 && autoCap > 0 ? Math.min(userCap, autoCap) : (userCap || autoCap);
    var rows = [
      ["Fish", fmtNum(st[0])], ["Food", fmtNum(st[1])], ["Predators", fmtNum(st[2])],
      ["Births (total)", fmtNum(st[6])], ["Deaths (total)", fmtNum(st[7])],
      ["Generation", STATS_LEN > 10 ? fmtNum(st[10]) + " (avg " + st[9].toFixed(1) + ")" : "–"],
      ["Genes per fish", st[8].toFixed(1)],
      ["Frame", fmtNum(st[3])],
      ["Speed", (paused ? "paused" : simSpeed + "×")],
      ["Step time", stepEma ? stepEma.toFixed(2) + " ms" : "–"],
      ["Frames per second", String(fps)],
      ["Module", mode],
      ["Drawing", drawingName()]
    ];
    if (cap) rows.push(["Population cap", cap + (autoCap && cap === autoCap ? " (auto)" : "")]);
    var html = "<dl>" + rows.map(function (r) { return "<dt>" + r[0] + "</dt><dd>" + r[1] + "</dd>"; }).join("") + "</dl>";
    var notes = [];
    if (govNote) notes.push(govNote.charAt(0).toUpperCase() + govNote.slice(1) + ".");
    notes.push(replayNote());
    html += "<div class='notes'>" + notes.map(function () { return "<p></p>"; }).join("") + "</div>";
    p.innerHTML = html;
    p.querySelectorAll(".notes p").forEach(function (node, i) { node.textContent = notes[i]; });
  }
  function setStatPanel(open) {
    statOpen = open;
    el("statpanel").hidden = !open;
    el("readout").setAttribute("aria-expanded", open ? "true" : "false");
    if (open) renderStatPanel();
  }
  el("readout").addEventListener("click", fenced(function () { setStatPanel(!statOpen); this.blur(); }));
  document.addEventListener("pointerdown", function (e) {
    if (statOpen && !e.target.closest("#statpanel, #readout")) setStatPanel(false);
  });

  function drawingName() {
    return (view3d ? "3D tank, detail " + scene.quality() + " of 3"
                   : (glScene ? "WebGL2" : "canvas 2D") + (LOOK.fishShape ? ", fish shapes" : "")) +
           (colourBrain ? ", coloured by brain" : ", coloured by family");
  }

  var splashDone = false, turboPaint = 0, lastNow = 0;
  /* The frame loop. The next frame is asked for first, so a frame that throws
   * never stops the loop; an engine trap (a WebAssembly.RuntimeError: the
   * module's abort, an out-of-bounds access) stops the engine instead of
   * freezing the page silently (engineStopped), as the Ocean's frame does.
   * Any other error (the picture's, the page's) is said once (frameFailed):
   * the picture falls back a step (the tank to the flat view, WebGL to canvas
   * 2D) and the next frame tries again; with no step left, the frame is tried
   * once a second until it works again, and then says so. */
  var frameFault = null;   /* {at, retrying}: the frame threw (not the engine) */
  var drawFailed = false;  /* the world was never drawn: its failure screen shows, no frame runs */
  function frame(now) {
    requestAnimationFrame(frame);
    if (!engineOk() || drawFailed) return;   /* (stopped: nothing more is stepped or read) */
    if (frameFault && now - frameFault.at < 1000) return;
    fenceDepth++;   /* (the frame is a fence too: a trap inside it, the dashboards' pump's included, ends the frame) */
    try { frameBody(now); }
    catch (err) {
      if (isTrap(err)) { engineStopped(err); return; }
      /* (the fallback reaches the module too, the modeline's thread count: a trap there stops the engine as well) */
      try { frameFailed(err, now); } catch (e2) { if (isTrap(e2)) { engineStopped(e2); return; } throw e2; }
      return;
    } finally { fenceDepth--; }
    if (frameFault) {
      var retried = frameFault.retrying;
      frameFault = null;
      if (retried) showNote("The picture is back.");   /* (a fallback that drew at once said what it is) */
    }
  }
  function frameFailed(err, now) {
    var why = String(err && err.message || err), prev = frameFault;
    if (!prev || !prev.retrying) console.error("evo_boids: a frame failed (" + why + ")", err);   /* (once a step: each fallback's own) */
    if (view3d) {   /* the next frame, in the flat view */
      frameFault = { at: -Infinity, retrying: false };
      try { setView(false); } catch (e) { if (isTrap(e)) throw e; view3d = false; document.body.classList.remove("view-3d"); }
      showError("The tank view failed (" + why + "), so this is the flat view now.");
    } else if (glScene) {   /* the next frame, in canvas 2D (circles: no fish shapes) */
      frameFault = { at: -Infinity, retrying: false };
      glScene = null;
      LOOK.fishShape = false;
      var fs = el("fishShape"), row = el("f_fishShape"), hint = row.querySelector(".needs");   /* (as at a start without WebGL2) */
      fs.checked = false; fs.disabled = true; row.classList.add("inert");
      if (!hint) { hint = document.createElement("span"); hint.className = "needs"; row.appendChild(hint); }
      hint.textContent = "WebGL drawing failed, so this page draws with canvas 2D now, which keeps the circles";
      updateModeline();
      showError("WebGL drawing failed (" + why + "), so the world is drawn with canvas 2D now.");
    } else if (!splashDone) {   /* never drawn, no step left: the failure screen (the splash would wait forever) */
      drawFailed = true;
      failScreen("The world couldn't be drawn (" + why + ").\nReload the page to try again.", true);
    } else {   /* no step left: once a second, said once */
      frameFault = { at: now, retrying: true };
      if (!prev || !prev.retrying) showError("Drawing the world failed (" + why + "); the page tries again once a second.");
    }
  }
  /* the engine trapped: nothing more is stepped, read or started, and the page says so, with the way on (Reload) */
  var engineDown = false;
  function engineStopped(err) {
    if (engineDown) return;
    engineDown = true;
    var why = String(err && err.message || err);
    console.error("evo_boids: the engine stopped: " + why);
    if (dash()) dash().close();   /* (its timer reads the module) */
    if (asking) hideAsk();
    dropWorker();   /* (Turbo's world has nowhere to come back to) */
    heldLive = []; sentLive = []; turboAcked = [];
    turboState = "live"; updateLocks();   /* (a trap mid hand-back or mid start leaves its controls as they were: unlocked) */
    showError("The engine stopped (" + why + "), so this world can't go on. Reload the page to go on.");
    failScreen("The engine stopped (" + why + "), so this world can't go on.\nReload the page to go on.", true);
  }
  function frameBody(now) {
    var dt = lastNow ? Math.min(0.1, (now - lastNow) / 1000) : 0;
    lastNow = now;
    var t0 = performance.now();
    var stepped = 0;
    if (turboState === "live" && !paused) {
      stepped = bench ? 1 : simSpeed;
      Module._evo_step(stepped);
      animT += dt * Math.min(simSpeed, 2);
    }
    if (dash()) dash().pump();   /* what the recorder saw (also a restart's first sample) */
    if (!engineOk()) return;     /* (it trapped there: the engine stopped) */
    var t1 = performance.now();
    /* while not 'live' the main sim is frozen: re-sync repacks the same
     * state, so this keeps drawing the last frame (never stale-black) */
    Module._evo_sync();
    var s = snapshot(turboState === "live" ? resolveSelection() : -1);
    /* the dashboards cover the whole page: no point drawing the ocean */
    var covered = dash() && dash().isOpen();
    if (!covered) draw(s, stepped);
    if (turboState !== "live" && now - turboPaint > 250) { turboPaint = now; paintTurbo(); }
    var t2 = performance.now();
    if (stepped) {
      var per = (t1 - t0) / stepped;
      stepEma = stepEma ? stepEma * 0.9 + per * 0.1 : per;
    }
    trackInterval(now);
    govern(t2 - t0, s.n);
    if (bench) benchFrame(now, t1 - t0, t2 - t1, s.n);
    fpsFrames++;
    if (!fpsT0) fpsT0 = now;
    if (now - fpsT0 >= 500) {
      fps = Math.round(fpsFrames * 1000 / (now - fpsT0));
      fpsFrames = 0;
      fpsT0 = now;
      updateStatus(s.stats);
    }
    if (!splashDone) { splashDone = true; el("splash").classList.add("done"); }
  }

  /* ---- ?bench: agents at a stable 60 fps, measured in this browser ----
   * Pins the population at N (reseed floor = birth cap = N, so the count holds
   * at N), steps once per frame, warms up, then records frame intervals, step
   * time and draw time; repeats for growing N until the frame rate falls under
   * 30. Results go to an overlay, the console, and window.EVO_BENCH.
   * Keep the tab visible while it runs (hidden tabs throttle rAF).
   * ?bench&threads=0 measures the single-threaded module on an isolated page. */
  var bench = /[?&]bench(=|&|$)/.test(location.search) ? { results: [] } : null;
  var BENCH_NS = [250, 500, 1000, 1500, 2000, 3000, 4000, 6000, 8000, 10000, 12000, 16000];
  var BENCH_WARM = 90, BENCH_MEASURE = 300;
  function benchNext() {
    var b = bench;
    if (b.i >= BENCH_NS.length) { benchDone(); return; }
    b.n = BENCH_NS[b.i];
    initWorld(42, b.n, { minPopulation: b.n, maxPopulation: b.n });
    b.frame = 0; b.prev = 0; b.iv = []; b.step = []; b.draw = []; b.pop = [];
  }
  function quantile(a, q) {
    var s = a.slice().sort(function (x, y) { return x - y; });
    return s[Math.min(s.length - 1, Math.floor(q * s.length))];
  }
  function mean(a) { var t = 0; for (var i = 0; i < a.length; i++) t += a[i]; return t / a.length; }
  function benchFrame(now, stepMs, drawMs, pop) {
    var b = bench;
    if (b.done) return;
    b.frame++;
    if (b.frame > BENCH_WARM) {
      if (b.prev) b.iv.push(now - b.prev);
      b.step.push(stepMs); b.draw.push(drawMs); b.pop.push(pop);
    }
    b.prev = now;
    if (b.iv.length < BENCH_MEASURE) return;
    var r = {
      agents: Math.round(mean(b.pop)),
      fps: +(1000 / mean(b.iv)).toFixed(1),
      p95FrameMs: +quantile(b.iv, 0.95).toFixed(2),
      stepMsMedian: +quantile(b.step, 0.5).toFixed(3),
      drawMsMedian: +quantile(b.draw, 0.5).toFixed(3)
    };
    /* The lightest load (the first N) shows the display's own refresh rate.
     * On a display at or above 60 Hz "stable" means 60 fps; on a slower one
     * (some laptops drop to ~57 Hz on battery or when idle) 60 fps cannot be
     * measured, so it means holding the display rate instead, and the report
     * says which. */
    if (!b.displayFps) b.displayFps = r.fps;
    r.stable60 = b.displayFps >= 58
      ? r.fps >= 58 && r.p95FrameMs <= 20
      : r.fps >= 0.97 * b.displayFps && r.p95FrameMs <= 1.2 * 1000 / b.displayFps;
    b.results.push(r);
    benchShow();
    if (r.fps < 30) { benchDone(); return; }
    b.i++;
    benchNext();
  }
  function benchEnv() {
    return {
      userAgent: navigator.userAgent,
      hardwareConcurrency: navigator.hardwareConcurrency,
      crossOriginIsolated: self.crossOriginIsolated === true,
      module: threaded ? "threaded" : "single-threaded",
      threads: Module._evo_threads ? Module._evo_threads() : 1,
      renderer: view3d ? scene.renderer + ", detail " + scene.quality()
                       : (glScene ? "webgl2" : "canvas2d") + (LOOK.fishShape ? "+fish" : ""),
      canvas: canvas.width + "x" + canvas.height,
      devicePixelRatio: window.devicePixelRatio
    };
  }
  function benchShow() {
    var out = el("benchout");
    if (!out) {
      out = document.createElement("pre");
      out.id = "benchout";
      document.body.appendChild(out);
    }
    var lines = ["Finfolk ?bench   " + JSON.stringify(benchEnv()), "",
                 "agents     fps   p95 frame ms   step ms   draw ms   stable 60"];
    bench.results.forEach(function (r) {
      lines.push(String(r.agents).padStart(6) + String(r.fps).padStart(8) +
                 String(r.p95FrameMs).padStart(15) + String(r.stepMsMedian).padStart(10) +
                 String(r.drawMsMedian).padStart(10) + "   " + (r.stable60 ? "yes" : "no"));
    });
    if (bench.done) {
      var best = bench.results.filter(function (r) { return r.stable60; }).pop();
      var at = bench.displayFps >= 58 ? "a stable 60 fps"
             : "the display's " + bench.displayFps + " Hz (it cannot show 60 fps)";
      lines.push("", "max agents at " + at + ": " + (best ? best.agents : "none measured"));
    } else {
      lines.push("", "measuring " + bench.n + " agents…");
    }
    out.textContent = lines.join("\n");
  }
  function benchDone() {
    bench.done = true;
    window.EVO_BENCH = { env: benchEnv(), displayFps: bench.displayFps, results: bench.results };
    console.log("EVO_BENCH " + JSON.stringify(window.EVO_BENCH));
    benchShow();
  }

  /* ---- control state helpers ---- */
  function setPaused(p) {
    paused = p;
    var b = el("pausebtn");
    b.querySelector("use").setAttribute("href", paused ? "#i-play" : "#i-pause");
    b.setAttribute("aria-label", paused ? "play" : "pause");
    b.title = (paused ? "Play" : "Pause") + " (Space)";
    paintRunState();
  }
  /* The run's state in the readout (#runstate), the Ocean's (web/ocean.js paintRunState): Live or Paused (this page),
   * or Turbo starting, running or stopping (the worker). Display only: setPaused and updateLocks paint it. */
  var RUNSTATE = { live: ["Live", "The world is running"], paused: ["Paused", "Paused: Space or ▶ runs it"],
                   entering: ["Starting Turbo", "Turbo is taking the world"], turbo: ["Turbo", "Turbo is running the world without drawing it"],
                   exiting: ["Stopping Turbo", "Turbo is handing the world back"] };
  function paintRunState() {
    var s = turboState === "live" ? (paused ? "paused" : "live") : turboState, r = el("runstate");
    if (!r || !RUNSTATE[s] || r.dataset.s === s) return;
    r.dataset.s = s;
    r.title = RUNSTATE[s][1];
    var w = r.querySelector(".rs-word");
    if (w) w.textContent = RUNSTATE[s][0];
  }
  function setSpeed(n) {
    simSpeed = Math.max(1, Math.min(50, n));
    el("speedlabel").textContent = simSpeed + "×";
  }

  /* ---- checkpoint save/load ---- */
  function saveCheckpoint() {
    if (!engineOk()) return;
    if (guardTurbo()) return;
    var str = Module.UTF8ToString(Module._evo_checkpoint());
    if (!str) { showError("Couldn't save the world: " + Module.UTF8ToString(Module._evo_last_error()) + ". Nothing was written; your world keeps running here."); return; }
    var frameNo = Math.round(new Float64Array(heap(), Module._evo_stats(), STATS_LEN)[3]);
    var blob = new Blob([str], { type: "application/json" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = "evo_checkpoint_f" + frameNo + ".json";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    toast("Saved the world at frame " + frameNo.toLocaleString() + ".");
  }
  /* fromTurbo: the Turbo worker handing the same run back, so the dashboards
   * carry on; a file is a new run, so they start over. Returns whether the
   * module took it (a refusal leaves the running world, and its history, as they were). */
  function loadCheckpointText(text, fromTurbo) {
    if (!engineOk()) return false;
    var ok = withCString(text, function (ptr) { return Module._evo_load_checkpoint(ptr); });
    if (!ok) {
      showError("Couldn't load that checkpoint: " + Module.UTF8ToString(Module._evo_last_error()));
      return false;
    }
    /* (what the engine took from the file: a floor of 0.5 runs as 0; Turbo's: the worker's world's. Unreadable: the file's
     * settings as the engine keeps them, or Turbo's answers) */
    var fileCfg = null;
    if (!fromTurbo) { try { fileCfg = JSON.parse(text).config || {}; } catch (e) { fileCfg = {}; } }
    var readNow = readEngineConfig();
    runCfg = readNow || (fromTurbo ? runCfg : asEngineKeeps(fileCfg));
    if (readNow && fromTurbo) settleReverts(readNow);   /* (fields a refusal put back while Turbo handed back: the world's own values) */
    markStale();   /* (the first accepted edit reads it again: its setter clamps the whole config, the file's values too) */
    if (!fromTurbo) {
      worldGen++;
      liveEdits = []; pendingReverts = {};
      governed = false; liveEdited = false; loadedRun = true;   /* (updateModeline: the caller's, after the governor's reset) */
      usedTurbo = false;
      if (dash()) dash().reset();
      if (Module._evo_rec_reset) Module._evo_rec_reset(1);   /* the loaded fish, as the tree's roots */
    }
    selectedId = null;
    if (glScene && glScene.forgetFish) glScene.forgetFish();
    brainClock.reset(worldTick(), true);   /* a checkpoint carries no activations: they wait for the loaded world's first step */
    warmupUntil = performance.now() + WARMUP_MS;  /* a load is a restart for frame timing */
    workEma = 0;
    var w = Module._evo_width(), h = Module._evo_height();
    if (w !== WORLD_W || h !== WORLD_H) {
      WORLD_W = w; WORLD_H = h;
      canvas.width = w; canvas.height = h;
    }
    worldFitted = false;
    updateFitButton();
    el("randnote").textContent = "";  /* the Randomize pick no longer describes this world */
    if (!fromTurbo) { showNote("Checkpoint loaded."); sayUnread("The engine", "the saved world"); }
    return true;
  }

  /* ---- TURBO (headless worker) mode ----
   * live -> entering -> turbo -> exiting -> live. Handoff both ways is by
   * checkpoint string (bit-exact through the shim), so the trajectory is
   * preserved. While not 'live' the main module is frozen: the rAF loop stops
   * stepping but keeps re-syncing/drawing the same frame, under the Turbo card. */
  var turboState = "live";
  var turboWorker = null;
  var turboStats = null;

  function guardTurbo() {
    if (turboState === "live") return false;
    showNote("Stop Turbo first.");
    return true;
  }
  function updateLocks() {
    var tb = el("turbobtn"), on = turboState === "turbo" || turboState === "exiting";
    tb.setAttribute("aria-pressed", on ? "true" : "false");
    tb.disabled = turboState === "entering" || turboState === "exiting";
    var locked = turboState !== "live";
    ["restart", "savecp", "loadcp", "pausebtn", "slower", "faster", "randombtn", "randombig"].forEach(function (id) {
      el(id).classList.toggle("locked", locked);
    });
    el("turbo").hidden = turboState === "live";
    el("turboexit").disabled = turboState !== "turbo";
    el("turboexit").textContent = turboState === "exiting" ? "Syncing back…" : turboState === "entering" ? "Starting…" : "Stop Turbo and watch";
    if (turboState !== "live") paintTurbo();
    paintRunState();
  }
  function paintTurbo() {
    var t = turboStats;
    el("ts-rate").textContent = t ? Math.round(t.stepsPerSec).toLocaleString() : "–";
    el("ts-steps").textContent = t ? t.totalSteps.toLocaleString() : "–";
    el("ts-pop").textContent = t ? Math.round(t.pop).toLocaleString() : "–";
    el("ts-food").textContent = t ? Math.round(t.food).toLocaleString() : "–";
  }
  function onTurboMessage(e) {
    var msg = e.data || {};
    if (msg.type === "stats") {
      turboStats = msg;
      if (turboState === "entering") { turboState = "turbo"; usedTurbo = true; updateLocks(); flushHeld(); }
    } else if (msg.type === "set") {
      /* the worker's answer to a live value (sendLive): applied there, so the run's record has it (the hand-back's
       * checkpoint carries the world's config); refused (with its config: the field put back to what runs there); or no
       * world there any more (held, or applied here) */
      var en = answered(msg.key) || { key: msg.key, value: msg.value, quiet: !!msg.quiet, user: false };
      if (msg.ok) {
        turboAcked.push(en);
        /* (a read asked for: the worker's engine's own config, after it applied the value; else, or when that read
         * failed, the value as the engine keeps it) */
        if (msg.config) recordStale = false;
        liveApplied(en, msg.config || applyRule(runCfg, msg.key, msg.value));
        if (msg.configError) { unread = msg.configError; sayUnread("Turbo's engine", LABELS[msg.key] || msg.key); }
      }
      else if (msg.notRunning) {
        if (en.staleAsk) staleAsked = false;   /* (no setter ran there) */
        if (turboState === "turbo") heldLive.push(en); else sendLive(en.key, en.value, en.quiet, en.user, en.prevCap);
      }
      else liveRefused(en, msg.error || "Turbo refused " + msg.key, msg.config || null, true);
    } else if (msg.type === "config") {
      if (msg.config) settleReverts(msg.config);   /* (the worker's engine's own config: a refusal's field put right) */
    } else if (msg.type === "rec") {
      /* what the worker's recorder saw: same run, so straight into the dashboards */
      if (dash()) dash().ingest(new Float64Array(msg.s), new Float64Array(msg.b), new Float64Array(msg.c));
    } else if (msg.type === "checkpoint") {
      if (turboState !== "exiting") return;
      turboState = "live";
      /* (reuses the width/height re-read + selection clear; refused, this page's copy runs on with what the worker applied) */
      var back = false;
      if (msg.error) showError("Turbo could not return its world: " + msg.error + ". Restored the pre-Turbo copy; your world keeps running here.");
      else back = loadCheckpointText(msg.json, true);
      setPaused(false);             /* turbo implies running; come back un-paused */
      updateLocks();
      if (back) { showNote("Turbo ran " + (turboStats ? turboStats.totalSteps.toLocaleString() : 0) + " steps."); sayUnread("The engine", "Turbo's world"); turboAcked = []; }
      recoverLive(!back);           /* (every answer came before the checkpoint: nothing is unanswered; refused, the page's copy takes them) */
      flushHeld();                  /* values typed while it handed back: into the world it handed back */
    } else if (msg.type === "error") {
      showError("Turbo stopped: " + (msg.message || "unknown error"));
      turboLost(); /* main module still holds its last state; Turbo's steps are lost */
    }
  }
  /* Turbo ended without handing the world back: this page's copy, from where
   * Turbo took it, runs on. The worker goes (a failed one may never start
   * again); the next Turbo makes a new one. */
  function turboLost() {
    turboState = "live";
    dropWorker();
    updateLocks();
    recoverLive(true);
    flushHeld();
  }
  function dropWorker() {
    if (turboWorker) { turboWorker.onmessage = turboWorker.onerror = null; turboWorker.terminate(); turboWorker = null; }
  }
  /* lost: the world Turbo had is lost, and this page's copy, as Turbo took it, runs on. The record goes back to that
   * world's (it followed the worker's), then the copy takes the live values the worker applied (quietly: they were
   * said), and the ones it never answered go first in line for it (held: applied here and said, or refused and their
   * field put back), before the ones typed while Turbo started or handed back. Each is kept by the rule against the
   * world it now goes to (a speed swap is the page's copy's). Not lost: every answer came before the checkpoint */
  function recoverLive(lost) {
    if (lost && turboEntryCfg) { runCfg = turboEntryCfg; recordStale = turboEntryStale; staleAsked = false; }
    turboAcked.splice(0).forEach(function (a) { sendLive(a.key, a.value, true); });   /* (they are tweaks already: liveEdited) */
    heldLive = sentLive.splice(0).concat(heldLive);
    if (lost) pendingReverts = {};   /* (this page's copy is the world now: a later refusal reads it) */
  }
  /* the worker answered a value of key: the first one of it sent (it answers in the order sent); that entry */
  function answered(key) {
    for (var i = 0; i < sentLive.length; i++) if (sentLive[i].key === key) return sentLive.splice(i, 1)[0];
    return null;
  }
  function enterTurbo() {
    if (turboState !== "live" || !engineOk()) return;
    var checkpoint = Module.UTF8ToString(Module._evo_checkpoint());
    if (!checkpoint) { showError("Turbo couldn't start: " + Module.UTF8ToString(Module._evo_last_error()) + ". Your world keeps running here."); return; }
    if (asking) hideAsk();   /* (its start would be refused now: Stop Turbo first) */
    turboState = "entering";
    turboStats = null;
    turboAcked = []; sentLive = []; pendingReverts = {};
    turboEntryCfg = runCfg;   /* (the record of this page's copy as Turbo takes it: what a lost Turbo goes back to) */
    turboEntryStale = recordStale;
    selectedId = null; /* ids will be stale by exit */
    updateLocks();
    /* A start that throws here (the Worker refused: a file:// page, a CSP's worker-src; its first message) goes back to
     * live as a worker that fails while starting does: the worker dropped, the held edits applied, said (the Ocean's);
     * a trap goes on to the fence, which stops the engine */
    try {
      if (!turboWorker) { /* created once, reused across sessions */
        turboWorker = new Worker(ASSETS.worker);
        turboWorker.onmessage = fenced(onTurboMessage);
        turboWorker.onerror = fenced(function (ev) {
          if (ev && ev.preventDefault) ev.preventDefault();   /* (said here: not also as the worker's uncaught error) */
          showError("The Turbo worker failed: " + (ev.message || "could not load worker.js"));
          turboLost();
        });
      }
      /* everything recorded up to the hand-off goes to the dashboards first;
       * the worker records on from here at the same interval */
      if (Module._evo_rec_flush) { Module._evo_rec_flush(); if (dash()) dash().pump(); }
      turboWorker.postMessage({ cmd: "start",
                                checkpoint: checkpoint,
                                js: moduleUrls.js, wasm: moduleUrls.wasm,
                                threads: Module._evo_threads ? Module._evo_threads() : 1,
                                recEvery: dash() ? dash().every() : 60,
                                culled: Module._evo_rec_culled ? Module._evo_rec_culled() : 0 });
    } catch (err) {
      if (isTrap(err)) throw err;
      showError("Turbo couldn't start (" + (err && err.message || err) + "): your run carries on here.");
      turboLost();
    }
  }
  function exitTurbo() {
    if (turboState !== "turbo") return;
    turboState = "exiting";
    updateLocks();
    turboWorker.postMessage({ cmd: "stop" });
  }

  /* ---- input ---- */
  canvas.addEventListener("click", fenced(function (e) {
    if (!engineOk() || turboState !== "live") return;
    var rect = canvas.getBoundingClientRect();
    var wx = (e.clientX - rect.left) * (canvas.width / rect.width);
    var wy = (e.clientY - rect.top) * (canvas.height / rect.height);
    /* the mouse picks within 25 world px; a finger within ~24 CSS px, which
     * on a phone-sized canvas is several times farther */
    var reach = lastPointer === "mouse" ? 25 : Math.max(25, 24 * canvas.width / rect.width);
    var best = nearestFish(wx, wy, reach * reach);
    selectedId = best >= 0 ? fishId(best) : null;
    if (best >= 0) everSelected = true;
  }));
  /* Index of the creature whose head is nearest (wx, wy), at most
   * sqrt(maxD2) away, or -1. Ties go to the later creature. */
  function nearestFish(wx, wy, maxD2) {
    var n = Module._evo_creature_count();
    var segs = new Float32Array(heap(), Module._evo_creature_segments(), n * 12);
    var best = -1, bestD2 = maxD2;
    for (var i = 0; i < n; i++) {
      var dx = segs[12 * i] - wx, dy = segs[12 * i + 1] - wy;
      var d2 = dx * dx + dy * dy;
      if (d2 <= bestD2) { bestD2 = d2; best = i; }
    }
    return best;
  }
  function fishId(index) {
    return new Float64Array(heap(), Module._evo_creature_ids(), index + 1)[index];
  }
  /* The tank: a short tap or click picks the fish nearest it on screen, empty
   * water lets go; a drag, pinch or long press belongs to the camera. */
  var tap = null;
  sceneCanvas.addEventListener("pointerdown", function (e) {
    /* only the primary button picks; right and middle drag the camera */
    tap = e.isPrimary && e.button === 0 ? { x: e.clientX, y: e.clientY, t: performance.now(), id: e.pointerId } : null;
  });
  sceneCanvas.addEventListener("pointercancel", function () { tap = null; });
  sceneCanvas.addEventListener("pointerup", fenced(function (e) {
    if (!tap || e.pointerId !== tap.id) return;
    var moved = Math.hypot(e.clientX - tap.x, e.clientY - tap.y), held = performance.now() - tap.t;
    tap = null;
    if (moved > 8 || held > 600 || !view3d || !engineOk() || turboState !== "live") return;
    var best = scene.pick(snapshot(-1), e.clientX, e.clientY, e.pointerType === "mouse" ? 18 : 30);
    selectedId = best >= 0 ? fishId(best) : null;
    if (best >= 0) everSelected = true;
  }));
  function toggleFollow() {
    if (!view3d || selectedId === null) return;
    scene.setFollow(!scene.following());
  }
  function onFollowChange(on) {
    el("followbtn").setAttribute("aria-pressed", on ? "true" : "false");
    el("followbtn").title = on ? "Stop following (F)" : "Follow this fish (F)";
    if (on) toast(coarseMQ.matches ? "Following. Drag to circle around it." : "Following. Drag to circle around it; F stops.");
  }

  /* The part of the screen the tank is framed in: below the top bar and above
   * the dock on a desktop (like the flat world's stage), the whole screen on
   * compact ones, where the controls float over it; less the open settings. */
  function updateInsets() {
    if (!scene) return;
    var vh = window.innerHeight, open = drawerEl.classList.contains("open");
    var top = 0, bottom = 0, right = 0;
    if (!compactMQ.matches) {
      top = el("topbar").getBoundingClientRect().bottom + 6;
      bottom = vh - el("dock").getBoundingClientRect().top + 6;
    }
    if (open && wideMQ.matches) right = drawerEl.getBoundingClientRect().width;
    else if (open) {
      /* a phone's sheet leaves a strip too small to frame the whole tank
       * in; then the view stays put and the sheet simply covers its foot */
      var sheetTop = drawerEl.getBoundingClientRect().top;
      bottom = sheetTop - top >= vh * 0.3 ? vh - sheetTop : bottom;
    }
    scene.setInsets({ top: Math.round(top), right: Math.round(right), bottom: Math.round(Math.max(0, bottom)), left: 0 });
  }

  /* ---- switching between the flat world and the tank ---- */
  function remember(on) { try { localStorage.setItem(VIEW_KEY, on ? "3d" : "flat"); } catch (e) { /* private mode */ } }
  function loadScene() {
    if (sceneLoad) return sceneLoad;
    sceneLoad = (window.EvoScene ? EvoScene.load() : Promise.reject(new Error("scene3d.js missing")))
      .then(function () {
        scene = EvoScene.create(sceneCanvas, {
          coarse: coarseMQ.matches, reducedMotion: reducedMQ.matches,
          bodyScale: bodyScale, onFollowChange: onFollowChange
        });
        if (!scene) throw new Error("no WebGL2");
        return scene;
      })
      .catch(function (e) {
        console.warn("evo_boids: tank view unavailable", e);
        sceneLoad = null;
        return null;
      });
    return sceneLoad;
  }
  /* fromUser: the switch was flipped, so the choice is remembered. A start
   * from ?view= or from the remembered choice doesn't write it again; a
   * tank that fails to start forgets it, so later visits don't retry. */
  function setView(on, fromUser) {
    el("view3d").checked = on;
    if (!on) {
      if (fromUser) remember(false);
      if (!view3d) return;
      if (scene.following()) scene.setFollow(false);
      view3d = false;
      document.body.classList.remove("view-3d");
      updateModeline();
      return;
    }
    if (view3d) return;
    el("view3d").disabled = true;
    return loadScene().then(fenced(function (sc) {
      el("view3d").disabled = false;
      if (!sc) {
        el("view3d").checked = false;
        remember(false);
        showError("The tank view couldn't start here (it needs WebGL2, and three.js has to load).");
        return;
      }
      if (!el("view3d").checked) return;   /* switched off again while loading */
      view3d = true;
      document.body.classList.add("view-3d");
      sceneW = sceneH = 0;   /* (re)frame the tank on the next frame */
      scene.resize();
      updateInsets();
      if (fromUser) remember(true);
      updateModeline();
    }));
  }

  /* Escape also closes the dashboards (dashboard.js) and ends the tour
   * (guide.js), in their own keydown handlers. Seen here first, in the
   * capture phase, so the same press doesn't also let go of the fish. */
  var escHandledElsewhere = false;
  window.addEventListener("keydown", function (e) {
    if (e.key === "Escape") escHandledElsewhere = !!(dash() && dash().isOpen()) || !!document.getElementById("guide");
  }, true);
  window.addEventListener("keydown", fenced(function (e) {
    /* the failure screen: its buttons take their own keys (Tab, Enter, Space); no shortcut acts behind it */
    if (el("splash").classList.contains("failed")) return;
    /* Escape always closes what is open, regardless of what has focus —
     * blurring the focused control so the sim shortcuts work again. */
    if (e.key === "Escape") {
      /* one owner for each Esc: the tour or the charts take theirs, and
       * nothing behind them closes with it; the question first (Keep it) */
      if (!escHandledElsewhere && asking) { cancelAsk(); return; }
      if (!escHandledElsewhere) {
        if (drawerEl.classList.contains("open")) setDrawer(false);
        else if (statOpen) setStatPanel(false);
        else selectedId = null;
      }
      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
      return;
    }
    var t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "BUTTON" ||
              t.tagName === "SELECT" || t.tagName === "SUMMARY")) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    /* the tank's camera */
    if (view3d && (e.key === "c" || e.key === "C")) { scene.resetView(true); return; }
    if (view3d && (e.key === "f" || e.key === "F")) { toggleFollow(); return; }
    /* sim-mutating shortcuts are locked while turbo owns the trajectory
     * (Escape above stays live) */
    if (turboState !== "live") {
      if (e.code === "Space" || e.key === "ArrowUp" || e.key === "ArrowDown" ||
          e.key === "+" || e.key === "=" || e.key === "-" ||
          e.key === "r" || e.key === "R") {
        showNote("Stop Turbo first.");
        e.preventDefault();
      }
      return;
    }
    if (e.code === "Space") {
      setPaused(!paused);
      e.preventDefault();
    } else if (e.key === "ArrowUp" || e.key === "+" || e.key === "=") {
      setSpeed(simSpeed + 1);
      e.preventDefault();
    } else if (e.key === "ArrowDown" || e.key === "-") {
      setSpeed(simSpeed - 1);
      e.preventDefault();
    } else if (e.key === "r" || e.key === "R") {
      /* a new seed, asked first when the run has something to lose: the
       * question takes the focus (its answer: Enter replaces, Esc keeps);
       * R again while it shows goes back to it */
      if (asking) { el("startconfirm").focus(); return; }
      if (requestNewSeed() === "asked") el("startconfirm").focus();
    }
  }));

  /* ---- settings: a bottom sheet on narrow screens, a side panel on wide ones ---- */
  var drawerEl = el("drawer"), menuBtn = el("menubtn");
  function setDrawer(open) {
    if (open && dash()) dash().close();
    drawerEl.classList.toggle("open", open);
    document.body.classList.toggle("sheet-open", open);
    menuBtn.setAttribute("aria-expanded", open ? "true" : "false");
    if (!open) { hideTip(); if (asking) hideAsk(); }   /* a question no one can see is no question: closing the sheet keeps the run */
    if (open) setStatPanel(false);
    if (scene) { updateInsets(); setTimeout(updateInsets, 320); }   /* and after the slide */
  }
  menuBtn.addEventListener("click", function () {
    setDrawer(!drawerEl.classList.contains("open"));
    this.blur();
  });
  el("drawerclose").addEventListener("click", function () { setDrawer(false); this.blur(); });
  /* drag the sheet's grip (or header) down to close it */
  (function () {
    var start = null, grip = el("grip"), head = drawerEl.querySelector(".sheet-head");
    function down(e) {
      if (wideMQ.matches || e.target.closest("button")) return;
      start = { y: e.clientY, id: e.pointerId, dy: 0 };
      drawerEl.classList.add("dragging");
      e.currentTarget.setPointerCapture(e.pointerId);
    }
    function move(e) {
      if (!start || e.pointerId !== start.id) return;
      start.dy = Math.max(0, e.clientY - start.y);
      drawerEl.style.transform = "translateY(" + start.dy + "px)";
    }
    function up(e) {
      if (!start || e.pointerId !== start.id) return;
      drawerEl.classList.remove("dragging");
      drawerEl.style.transform = "";
      if (start.dy > Math.min(120, drawerEl.offsetHeight * 0.25)) setDrawer(false);
      start = null;
    }
    [grip, head].forEach(function (n) {
      n.addEventListener("pointerdown", down);
      n.addEventListener("pointermove", move);
      n.addEventListener("pointerup", up);
      n.addEventListener("pointercancel", up);
    });
  })();

  /* ---- shared hover tooltip (one fixed div, styled in index.html) ---- */
  var tipEl = document.createElement("div");
  tipEl.id = "tooltip";
  var tipDesc = document.createElement("div");
  tipDesc.className = "tipd";
  var tipTry = document.createElement("div");
  tipTry.className = "tipt";
  tipEl.appendChild(tipDesc);
  tipEl.appendChild(tipTry);
  document.body.appendChild(tipEl);
  var tipTimer = 0;
  var tipFor = null;  /* the row whose tip is showing */
  function hideTip() {
    clearTimeout(tipTimer);
    tipEl.style.display = "none";
    tipFor = null;
  }
  function showTip(rowEl, tip) {
    tipDesc.textContent = tip.d;
    tipTry.textContent = tip.t;
    tipEl.style.display = "block";
    tipFor = rowEl;
    var dr = drawerEl.getBoundingClientRect();
    var lr = rowEl.getBoundingClientRect();
    var left, top;
    if (wideMQ.matches && dr.left >= tipEl.offsetWidth + 16) {
      /* to the LEFT of the side panel, centred on the row */
      left = Math.max(6, dr.left - 10 - tipEl.offsetWidth);
      top = lr.top + lr.height / 2 - tipEl.offsetHeight / 2;
    } else {
      /* over the sheet: below the row, or above it near the bottom */
      left = Math.max(8, Math.min(lr.left, window.innerWidth - tipEl.offsetWidth - 8));
      top = lr.bottom + 4;
      if (top + tipEl.offsetHeight > window.innerHeight - 6) top = lr.top - 4 - tipEl.offsetHeight;
    }
    top = Math.max(6, Math.min(top, window.innerHeight - tipEl.offsetHeight - 6));
    tipEl.style.left = left + "px";
    tipEl.style.top = top + "px";
  }
  /* Mouse: the tip shows on hover. Touch: tapping the setting's name toggles
   * it (and does not toggle the switch or focus the input). */
  function attachTip(rowEl, key) {
    var tip = TIPS[key];
    if (!tip) return;
    rowEl.addEventListener("mouseenter", function () {
      if (lastPointer !== "mouse") return;
      clearTimeout(tipTimer);
      tipTimer = setTimeout(function () { showTip(rowEl, tip); }, 200);
    });
    rowEl.addEventListener("mouseleave", function () {
      if (lastPointer === "mouse") hideTip();
    });
    var name = rowEl.querySelector(".lt");
    if (name) name.addEventListener("click", function (e) {
      if (lastPointer === "mouse") return;
      e.preventDefault();
      if (tipFor === rowEl) hideTip();
      else showTip(rowEl, tip);
    });
  }
  panelsEl.addEventListener("scroll", hideTip);
  /* a touch anywhere but on a setting's name closes an open tip */
  document.addEventListener("pointerdown", function (e) {
    if (tipFor && e.pointerType !== "mouse" && !(e.target.closest && e.target.closest(".lt"))) hideTip();
  });

  function btn(id, fn) {
    el(id).addEventListener("click", fenced(function () { fn(); this.blur(); }));
  }
  /* A button that may ask before it replaces the run (replaceRun). Pressed
   * from the keyboard (its focus ring showing, or a click no pointer made),
   * the focus goes to the question's answer, as R's does, and comes back to
   * the button when it is answered Keep it (or Esc); a pointer's press blurs
   * it, as btn's (the Ocean's askBtn). */
  function askBtn(id, fn) {
    el(id).addEventListener("click", fenced(function (e) {
      var kb = EvoUI.pressedByKeyboard(this, e);
      if (fn() === "asked" && kb) { asking.opener = this; el("startconfirm").focus(); }
      else this.blur();
    }));
  }

  /* Settings that only matter while another one is on are dimmed, with the
   * reason under their name; they still save and restart as usual. */
  function hasPredators() { return intVal("predators", 0) > 0; }
  function hasCurrent() { return floatVal("currentStrength", 0) > 0; }
  var NEEDS = [
    [["adv_foodPatchRadius"], "needs food patches above 0", function () { return intVal("foodPatches", 0) > 0; }],
    [["adv_foodDrift", "adv_currentMode", "adv_currentDrift"], "needs a current (strength above 0)", hasCurrent],
    [["adv_currentEddies", "adv_currentCore"], "needs a current in the eddies shape",
      function () { return hasCurrent() && el("adv_currentMode").value === "0"; }],
    [["predatorEconomy", "adv_predatorSpeed", "adv_predatorPerception", "adv_predatorCaptureRadius",
      "adv_predatorCooldown"], "needs predators above 0", hasPredators],
    [["adv_predatorMeal", "adv_predatorMetabolism", "adv_predatorReproEnergy", "adv_predatorMaxAge",
      "adv_predatorMinPopulation", "adv_predatorMaxPopulation", "adv_predatorInheritance"],
      "needs predators, with their economy on", function () { return hasPredators() && el("predatorEconomy").checked; }],
    [["adv_predatorTraitMutation"], "needs hunters inherit traits on",
      function () { return hasPredators() && el("predatorEconomy").checked && el("adv_predatorInheritance").checked; }],
    [["adv_maxTurnRate"], "needs fast-swims-straight on", function () { return el("adv_triangularMotion").checked; }],
    [["adv_reproSoftWidth", "adv_reproGracePeriod"], "needs a breeding distance limit of 0 or more",
      function () { return floatVal("adv_reproMaxDistance", -1) >= 0; }],
    [["adv_bodyMutation"], "needs evolving bodies on", function () { return el("bodyModel").checked; }]
  ];
  function updateNeeds() {
    NEEDS.forEach(function (rule) {
      var on = rule[2]();
      rule[0].forEach(function (id) {
        var row = el(id).closest(".field");
        var hint = row.querySelector(".needs");
        if (!hint) {
          hint = document.createElement("span");
          hint.className = "needs";
          row.appendChild(hint);
        }
        row.classList.toggle("inert", !on);
        hint.textContent = on ? "" : rule[1];
      });
    });
  }
  /* Everything but the live settings applies on Restart: say so as soon as
   * one changes, so a change never looks ignored. */
  function setPending(on) {
    var b = el("restart");
    b.classList.toggle("pending", on);
    b.querySelector("span").textContent = on ? "Restart to apply" : "Restart";
  }
  function onEdit(e) {
    var t = e.target;
    updateNeeds();
    updateTabDots();
    if (!t || !t.id) return;
    if (t.id === "governor" || t.id === "view3d" || t.id === "fishShape" || t.id === "colourBrain" || t.id === "cpfile") return;   /* not settings Restart applies */
    if (t.id.indexOf("adv_") === 0 && LIVE[t.id.slice(4)]) return;  /* applies by itself (and withdraws a question once the world took it: liveApplied) */
    setupChanged();
    setPending(true);
  }

  buildSettings();
  panelsEl.addEventListener("input", onEdit);   /* while typing */
  panelsEl.addEventListener("change", onEdit);  /* switches, selects, steppers */
  askBtn("restart", requestRestart);
  btn("startconfirm", confirmAsk);
  btn("startcancel", cancelAsk);
  btn("pausebtn", function () { if (guardTurbo()) return; setPaused(!paused); });
  btn("slower", function () { if (guardTurbo()) return; setSpeed(simSpeed - 1); });
  btn("faster", function () { if (guardTurbo()) return; setSpeed(simSpeed + 1); });
  btn("turbobtn", function () {
    if (turboState === "live") enterTurbo();
    else if (turboState === "turbo") exitTurbo();
  });
  btn("turboexit", exitTurbo);
  btn("advreset", function () {
    var was = !!asking;
    resetAdvanced();
    Object.keys(BASIC_DEFAULTS).forEach(function (id) { setField(el(id), BASIC_DEFAULTS[id]); });
    setupChanged(true);
    setPending(true); updateNeeds(); updateTabDots();
    showNote("Every setting is back to its default. " + (was ? "Start again to review it." : "Restart to apply."));
  });
  btn("iclose", function () { selectedId = null; });
  btn("iexpand", function () {
    cardExpanded = !cardExpanded;
    cardEl.classList.toggle("expanded", cardExpanded);
    el("iexpand").setAttribute("aria-expanded", cardExpanded ? "true" : "false");
    el("iexpand").title = cardExpanded ? "Hide its brain" : "Show its brain";
    cardCache.sense = null;
  });
  askBtn("fitbtn", requestRestart);
  askBtn("randombtn", randomize);
  askBtn("randombig", randomize);
  btn("guidebtn", function () { if (window.EvoGuide) EvoGuide.start(); });
  if (el("to3dmenu") && el("to3d")) el("to3dmenu").href = el("to3d").href;   /* a phone's switch, in the live numbers: the deploy build renames the Ocean's page in #to3d */
  btn("followbtn", toggleFollow);
  btn("viewbtn", function () { if (view3d) scene.resetView(true); });
  el("view3d").addEventListener("change", fenced(function () { setView(this.checked, true); this.blur(); }));
  el("fishShape").addEventListener("change", fenced(function () { setFishShape(this.checked); this.blur(); }));
  /* Fish shapes: ?fish=1 / ?fish=0, else this visitor's last choice; off the
   * first time. WebGL2 only: in canvas 2D, Chrome fills the outlines at less
   * than half the frame rate it fills circles, so the 2D fallback keeps the
   * circles and the switch says why. */
  var FISH_KEY = "evo_boids.fishShape";
  function setFishShape(on) {
    if (!glScene || !glScene.fishShapes) return;
    if (on && !LOOK.fishShape) glScene.forgetFish();   /* history from before is stale */
    LOOK.fishShape = on;
    el("fishShape").checked = on;
    try { localStorage.setItem(FISH_KEY, on ? "1" : "0"); } catch (e) { /* private mode */ }
    if (Module) updateModeline();
  }
  (function () {
    var want = PARAMS.get("fish"), saved = null;
    try { saved = localStorage.getItem(FISH_KEY); } catch (e) { /* private mode */ }
    if (want !== "1" && want !== "0") want = saved === "1" ? "1" : "0";
    if (!glScene || !glScene.fishShapes) {
      var row = el("f_fishShape"), hint = document.createElement("span");
      el("fishShape").disabled = true;
      row.classList.add("inert");
      hint.className = "needs";
      hint.textContent = glScene ? "the fish-shape shader didn't compile in this browser; circles stay"
                                 : "needs WebGL2: this page is drawing with canvas 2D, which keeps the circles";
      row.appendChild(hint);
      return;
    }
    LOOK.fishShape = want === "1";
    el("fishShape").checked = LOOK.fishShape;
  })();
  /* Fish colour: by family line (the default) or by brain similarity — the
   * genome colour the native app draws. ?colour=brain / ?colour=family, else
   * this visitor's last choice (remembered only when they flip the switch).
   * The key is shared with the Ocean, whose "appearance" (its default) and
   * anything else but "brain" read as family here.
   * Display only: the shim fills the one colour buffer every renderer reads
   * from one or the other (evo_set_colour_mode), and the run is the same. */
  var COLOUR_KEY = "evo_boids.colourBy", colourBrain = false;
  function applyColourMode() {
    if (!engineOk() || !Module._evo_set_colour_mode) return;
    Module._evo_set_colour_mode(colourBrain ? 0 : 1);
    Module._evo_sync();
  }
  function setColourBrain(on, remember) {
    colourBrain = on;
    el("colourBrain").checked = on;
    if (remember) {
      try { localStorage.setItem(COLOUR_KEY, on ? "brain" : "family"); } catch (e) { /* private mode */ }
    }
    applyColourMode();
    if (Module) updateModeline();
  }
  (function () {
    var want = PARAMS.get("colour"), saved = null;
    try { saved = localStorage.getItem(COLOUR_KEY); } catch (e) { /* private mode */ }
    if (want !== "brain" && want !== "family") want = saved === "brain" ? "brain" : "family";
    colourBrain = want === "brain";
    el("colourBrain").checked = colourBrain;
  })();
  el("colourBrain").addEventListener("change", fenced(function () { setColourBrain(this.checked, true); this.blur(); }));
  var fitTimer = 0;
  window.addEventListener("resize", function () {
    if (scene) { scene.resize(); updateInsets(); }
    clearTimeout(fitTimer);
    fitTimer = setTimeout(function () { if (Module) updateFitButton(); if (scene) updateInsets(); }, 250);
  });
  if (reducedMQ.addEventListener) reducedMQ.addEventListener("change", function () {
    if (scene) scene.setReducedMotion(reducedMQ.matches);
  });
  btn("savecp", saveCheckpoint);
  /* Load world: the file is read, then opened, or first asked about when the
   * run has something to lose (the Ocean's From a file: the question names
   * the saved world with what the page could read of it). A file the page
   * cannot read as one (not JSON, or not an object) is refused here, never
   * handed to the engine unasked: its reader takes forms JSON does not (a
   * number such as +1), so what the page reads must never decide whether to
   * ask. Opened from the keyboard, the question takes the focus and Keep it
   * gives it back to Load world. */
  var fileOpener = null;
  el("loadcp").addEventListener("click", function (e) {
    if (!guardTurbo()) {
      fileOpener = EvoUI.pressedByKeyboard(this, e) ? this : null;
      el("cpfile").click();
    }
    this.blur();
  });
  /* {what}: the saved world, as the question names it; {bad}: why it is refused */
  function savedWorld(text, name) {
    var cp = null;
    try { cp = JSON.parse(text); } catch (e) { return { bad: "it is not valid JSON (" + (e && e.message || e) + ")" }; }
    if (!cp || typeof cp !== "object" || Array.isArray(cp)) return { bad: "it is not a saved world" };
    var w = cp.world || {}, n = cp.creatures ? cp.creatures.count : undefined, bits = [];
    if (typeof w.frame === "number") bits.push("frame " + w.frame.toLocaleString());
    if (typeof n === "number") bits.push(n.toLocaleString() + " fish");
    if (typeof w.width === "number" && typeof w.height === "number") bits.push(w.width + " × " + w.height);
    return { what: "the saved world" + (name ? " " + name : "") + (bits.length ? " (" + bits.join(", ") + ")" : "") };
  }
  var fileReq = 0, worldGen = 0;   /* (each pick; each new world: initWorld, a load) */
  el("cpfile").addEventListener("change", fenced(function () {
    var file = this.files && this.files[0], opener = fileOpener, my = ++fileReq, gen = worldGen;
    fileOpener = null;
    this.value = "";
    if (!file || !engineOk() || guardTurbo()) return;
    file.text().then(fenced(function (text) {
      if (!engineOk() || guardTurbo()) return;   /* (the engine stopped, or Turbo started, while it was read) */
      if (my !== fileReq) return;   /* (a newer pick: that one answers) */
      if (gen !== worldGen) { showNote("A new world started while " + (file.name || "the file") + " was read, so it was not opened: pick it again."); return; }
      var w = savedWorld(text, file.name);
      if (w.bad) { showError("Couldn't load that checkpoint: " + w.bad + ". Nothing changed."); return; }
      if (replaceRun("load", function () { openWorld(text); }, { world: w.what }) === "asked" && opener) {
        asking.opener = opener; el("startconfirm").focus();
      }
    }), function (err) { if (my === fileReq) showError("Couldn't read that file: " + err); });
  }));
  function openWorld(text) {
    if (!engineOk() || guardTurbo()) return;
    if (!loadCheckpointText(text)) return;   /* refused: the running world, its cap and its governor stay */
    /* the file's own cap (as the engine took it) becomes the user cap; the governor starts fresh */
    var cap = runCfg.maxPopulation || 0;
    userCap = cap;
    autoCap = 0;
    el("adv_maxPopulation").value = String(cap);
    resetGovernor();
    updateModeline();
    updateNeeds();
    updateTabDots();
  }
  el("governor").addEventListener("change", fenced(function () {
    governorOn = this.checked;
    if (!governorOn && autoCap) { autoCap = 0; applyCap(); }
    if (!governorOn) restoreDetail();
    govNote = "";
    this.blur();
  }));

  updateNeeds();
  updateTabDots();
  setSpeed(simSpeed);
  setPaused(false);

  /* ---- hooks for the first-visit guide (web/guide.js) ---- */
  var guideFish = null;   /* the fish the guide selected, released after its step */
  window.EvoApp = {
    ready: false,   /* the world is running; "evo:ready" fires on window then */
    touch: function () { return coarseMQ.matches; },
    /* the selected fish is the card: in every view and on every screen (the
     * flat view's canvas panel is gone; guide.js reads this to show the card) */
    compact: function () { return true; },
    has3D: function () { return view3d; },
    /* fish coloured by brain similarity (else by family line) */
    colourByBrain: function () { return colourBrain; },
    /* the Turbo intro's "Try Turbo" */
    startTurbo: fenced(function () { if (engineOk() && turboState === "live") enterTurbo(); }),
    setDrawer: setDrawer,
    setSheetTab: setSheetTab,
    /* Selects a fish for the guide to show, unless one is selected: the one
     * nearest a point left of centre, clear of a wide screen's card at the
     * right. Leaves everSelected alone, so the one-time hint still comes until
     * the visitor picks one. */
    inspectSomeFish: fenced(function () {
      if (!engineOk() || turboState !== "live") return false;
      if (selectedId !== null) return true;
      var best = nearestFish(WORLD_W * (view3d ? 0.4 : 0.35), WORLD_H * (view3d ? 0.45 : 0.5), Infinity);
      if (best < 0) return false;
      selectedId = guideFish = fishId(best);
      return true;
    }),
    releaseFish: function () {
      if (guideFish !== null && selectedId === guideFish) selectedId = null;
      guideFish = null;
    },
    /* CSS rect of the inspector being shown (the fish card), or null */
    inspectorRect: function () {
      if (selectedId === null || turboState !== "live") return null;
      return cardEl.hidden ? null : cardEl.getBoundingClientRect();
    }
  };

  /* ---- boot ---- */
  /* The splash as the page's failure screen (the Ocean's: ocean.js splashSay
   * and its ways on): the loading bar stops, the error in red, and the ways
   * on, the first one focused: the 3-D Ocean (#to3d's address, which the
   * deploy build rewrites) and Reload. A browser without WebAssembly SIMD
   * runs neither world, so the Ocean is not offered there. crashed: the
   * engine stopped mid-run (engineStopped), Reload first. */
  function failScreen(msg, crashed, noOcean) {
    var sp = el("splash"), st = el("splashstate");
    st.textContent = msg;
    st.className = "error";
    sp.classList.add("failed");
    sp.classList.remove("done");
    /* the page behind it is inert: no pointer, focus or key reaches its controls (the module is fenced as well: engineOk) */
    Array.prototype.forEach.call(document.body.children, function (c) { if (c !== sp) c.setAttribute("inert", ""); });
    var acts = document.createElement("div"), ways = [];
    acts.className = "splash-acts";
    if (!noOcean) {
      var ocean = document.createElement("a");
      ocean.id = "splashocean";
      ocean.href = el("to3d").getAttribute("href") || "ocean.html";
      ocean.textContent = "Open 3-D Ocean";
      ways.push(ocean);
    }
    var reload = document.createElement("button");
    reload.type = "button";
    reload.id = "splashreload";
    reload.textContent = "Reload";
    reload.addEventListener("click", function () { location.reload(); });
    if (crashed) ways.unshift(reload); else ways.push(reload);
    ways.forEach(function (w, i) { w.className = "btn" + (i === 0 ? " primary" : ""); acts.appendChild(w); });
    st.parentNode.appendChild(acts);
    ways[0].focus();
  }
  if (!window.EvoLoader || !ASSETS) {
    failScreen("The simulation couldn't start.\nThis page is missing " + (!window.EvoLoader ? "loader.js" : "EVO_ASSETS") + ".", false, false);
    showError((!window.EvoLoader ? "loader.js" : "EVO_ASSETS") + " missing from the page");
    return;
  }
  /* (the boot is fenced as a whole, its start too: a trap in a hook inside it, the dashboards' attach and reset, ends it) */
  EvoLoader.load().then(fenced(function (r) {
    Module = r.Module;
    threaded = r.threaded;
    threadWhy = r.why;
    moduleUrls = { js: r.js, wasm: r.wasm };
    if (Module._evo_stats_len) STATS_LEN = Module._evo_stats_len();
    applyColourMode();
    if (dash() && Module._evo_rec_take) dash().attach({
      module: fencedModule(), heap: heap, actionNames: ACTION_NAMES, setDrawer: setDrawer,
      runConfig: function () { return runCfg; },
      /* fish drawn by brain (genome colour) instead of by family line */
      colourByBrain: function () { return colourBrain; },
      /* what the fish wear now ("family" or "brain"), and the charts' way to show their family colours in the tank */
      colourMode: function () { return colourBrain ? "brain" : "family"; },
      showFamilyColours: fenced(function () { setColourBrain(false, true); }),
      /* the sampling interval, here and in a running Turbo worker */
      setRecEvery: fenced(function (every) {
        if (!engineOk()) return;
        Module._evo_rec_config(every, -1);
        if (turboWorker && (turboState === "entering" || turboState === "turbo"))
          turboWorker.postMessage({ cmd: "rec", every: every });
      })
    });
    /* Thread count: ?nthreads=N, else every pre-spawned worker plus this
     * thread (EvoLoader.poolThreads() — the -sPTHREAD_POOL_SIZE formula),
     * at most TOUCH_THREADS on a touch device. */
    var nt = parseInt(new URLSearchParams(location.search).get("nthreads"), 10);
    var touch = coarseMQ.matches;
    var pool = EvoLoader.poolThreads();
    if (threaded) Module._evo_set_threads(nt > 0 ? Math.min(nt, pool) : (touch ? Math.min(TOUCH_THREADS, pool) : pool));
    /* The single-threaded module starts with fewer creatures (see the
     * benchmark in README.md); either default can be changed in the settings. */
    basePop = threaded ? (touch ? TOUCH_POP_THREADED : DEFAULT_POP_THREADED)
                       : (touch ? TOUCH_POP_SINGLE : DEFAULT_POP_SINGLE);
    el("population").value = String(basePop);
    el("turbobtn").title = threaded
      ? "Turbo: run headless in a worker at full speed. Keeps running in background tabs; the hand-off is exact, but a threaded run is not reproducible."
      : "Turbo: run headless in a worker at full speed. Keeps running in background tabs; switching is bit-exact.";
    updateModeline();
    /* the tank view: ?view=3d / ?view=flat, else this visitor's last choice,
     * else the tank (?bench: the flat view, so its numbers compare with the
     * README's); never with ?gl=0, which forces the flat canvas-2D view */
    var want = PARAMS.get("view"), saved = null;
    try { saved = localStorage.getItem(VIEW_KEY); } catch (e) { /* private mode */ }
    if (want !== "3d" && want !== "flat") want = saved === "3d" || saved === "flat" ? saved : (bench ? "flat" : "3d");
    if (PARAMS.get("gl") === "0") {
      want = "flat";
      el("view3d").disabled = true;
      var row = el("f_view3d"), hint = document.createElement("span");
      row.classList.add("inert");
      hint.className = "needs";
      hint.textContent = "off with ?gl=0, which forces the flat canvas-2D view";
      row.appendChild(hint);
    }
    /* ?bench measures the view it starts in, so that one is loaded first */
    return Promise.resolve(want === "3d" ? setView(true) : null).then(fenced(start));
  })).catch(function (err) {
    var why = String(err && err.message || err);
    console.error("evo_boids: " + why);
    failScreen("The simulation couldn't start.\n" + why, false, !!(err && err.noSimd));
    showError("failed to load wasm module: " + why);
  });
  function updateModeline() {
    /* the claim as data too (data-replay "yes" / "no", data-why: the reasons' keys) */
    var ml = el("modeline"), why = threaded ? ["threaded"] : replayReasons().map(function (r) { return r[0]; });
    ml.dataset.replay = why.length ? "no" : "yes";
    ml.dataset.why = why.join(" ");
    ml.textContent = (threaded
      ? "Running the threaded module (" + threadCount() + " threads): fast, not reproducible from the seed."
      : "Running the single-threaded module (" + threadWhy + "): " + replayClaim() + ".") +
      " " + EvoUI.genomeLabel(runCfg) + ". Drawing: " + drawingName() + ".";
  }
  function start() {
    if (!engineOk()) return;
    if (bench) {
      bench.i = 0;
      benchNext();
      clearError();
    } else if (restart()) {
      clearError();
    }
    requestAnimationFrame(frame);
    if (!bench) {
      window.EvoApp.ready = true;
      window.dispatchEvent(new Event("evo:ready"));
      /* one quiet hint, once, for visitors who skip the tour */
      setTimeout(function () {
        if (!everSelected && selectedId === null && !document.getElementById("guide"))
          toast((coarseMQ.matches ? "Tap" : "Click") + " any fish to see its brain.");
      }, 9000);
    }
  }
})();
