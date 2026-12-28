(() => {
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const mobileQuery = window.matchMedia("(max-width: 720px)");

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const smoothstep = (a, b, x) => {
    const t = clamp((x - a) / (b - a), 0, 1);
    return t * t * (3 - 2 * t);
  };

  /* ------------------------------------------------------------------------
     1. MULTIPLANE GATE PARALLAX: 4-LAYER SIDE-ANGLE 3D FAN
     ------------------------------------------------------------------------ */
  const siteNav = document.getElementById("siteNav");
  const navToggle = document.getElementById("navToggle");
  const mobileDrawer = document.getElementById("mobileDrawer");
  const gateRunway = document.getElementById("gateRunway");
  const gateStage = document.getElementById("gateStage");
  const shutterLeft = document.getElementById("shutterLeft");
  const shutterRight = document.getElementById("shutterRight");
  const gateCover = document.getElementById("gateCover");
  const cuttingMat = document.getElementById("cuttingMat");
  const stackRoot = document.getElementById("stackRoot");
  const paneBackdrop = document.getElementById("paneBackdrop");
  const paneBase = document.getElementById("paneBase");
  const paneMid = document.getElementById("paneMid");
  const paneTop = document.getElementById("paneTop");
  const layerTags = Array.from(document.querySelectorAll(".layer-tag"));
  const heroMasthead = document.getElementById("heroMasthead");
  const heroActions = document.getElementById("heroActions");
  const openGateBtn = document.getElementById("openGateBtn");

  let pointerX = 0;
  let pointerY = 0;
  let scrollProgress = 0;
  let rafPending = false;

  const isDesktopGate = () => !reducedMotion && !mobileQuery.matches;

  function renderGate() {
    rafPending = false;
    if (!isDesktopGate()) {
      siteNav.classList.add("visible");
      return;
    }

    const rect = gateRunway.getBoundingClientRect();
    const scrollable = Math.max(1, gateRunway.offsetHeight - window.innerHeight);
    scrollProgress = clamp(-rect.top / scrollable, 0, 1);
    const p = scrollProgress;

    // 1. Nearly closed 35mm optical gate at p=0 -> completely offscreen by p=0.48
    const doorOpen = smoothstep(0.0, 0.48, p);
    const mouseShift = pointerX * 2.0;
    const leftPct = Math.min(-6, -(6 + doorOpen * 98) + mouseShift);
    const rightPct = Math.max(6, 6 + doorOpen * 98 + mouseShift);
    shutterLeft.style.transform = `translate3d(${leftPct.toFixed(2)}%, 0, 0)`;
    shutterRight.style.transform = `translate3d(${rightPct.toFixed(2)}%, 0, 0)`;

    // 2. Opening cover fades cleanly as shutters part
    const coverOpacity = 1 - smoothstep(0.02, 0.2, p);
    gateCover.style.opacity = coverOpacity.toFixed(3);
    gateCover.style.transform = `translate3d(0, ${(-p * 26).toFixed(1)}px, 0)`;
    gateCover.classList.toggle("is-hidden", coverOpacity < 0.08);

    // 3. Sticky nav appears once shutters clear
    siteNav.classList.toggle("visible", p > 0.3);

    // 4. Masthead & actions arrive smoothly when the film theater locks flat
    const chromeIn = smoothstep(0.58, 0.88, p);
    heroMasthead.style.opacity = chromeIn.toFixed(3);
    heroMasthead.style.transform = `translate3d(0, ${((1 - chromeIn) * 14).toFixed(1)}px, 0)`;
    heroActions.style.opacity = chromeIn.toFixed(3);
    heroActions.style.transform = `translate3d(0, ${((1 - chromeIn) * 16).toFixed(1)}px, 0)`;

    // 5. True Side-Angle 4-Layer Optical Bench Fan (~60deg Y rotation + pure local Z spacing)
    // Pure translateZ under rotateY(+58deg) fans all 4 panes cleanly side-by-side in screen X!
    const fanOpen = smoothstep(0.08, 0.44, p);
    const fanClose = 1 - smoothstep(0.64, 0.9, p);
    const fan = fanOpen * fanClose;

    const rotY = fan * 58 + pointerX * 6 * (0.2 + fan);
    const rotX = fan * 7 - pointerY * 3.5 * (0.2 + fan);
    const scale = 0.78 * fan + 1.0 * (1 - fan);

    stackRoot.style.transform = `scale(${scale.toFixed(3)}) rotateY(${rotY.toFixed(2)}deg) rotateX(${rotX.toFixed(2)}deg)`;
    cuttingMat.style.transform = `translate3d(${(-pointerX * 5).toFixed(1)}px, ${(-pointerY * 3).toFixed(1)}px, 0)`;

    const zStep = fan * 168;
    paneBackdrop.style.transform = `translate3d(0px, 0px, ${(-zStep * 1.5).toFixed(1)}px)`;
    paneBase.style.transform = `translate3d(0px, 0px, ${(-zStep * 0.5).toFixed(1)}px)`;
    paneMid.style.transform = `translate3d(0px, 0px, ${(zStep * 0.5).toFixed(1)}px)`;
    paneTop.style.transform = `translate3d(0px, 0px, ${(zStep * 1.5).toFixed(1)}px)`;

    // Fade helper panes cleanly into the flat playable Film Theater at the end of the runway
    const extraAlpha = 1 - smoothstep(0.76, 0.92, p);
    paneBackdrop.style.opacity = extraAlpha.toFixed(3);
    paneMid.style.opacity = extraAlpha.toFixed(3);
    paneTop.style.opacity = extraAlpha.toFixed(3);

    const tagAlpha = smoothstep(0.32, 0.55, fan);
    layerTags.forEach((tag) => {
      tag.style.opacity = tagAlpha.toFixed(3);
    });
  }

  function scheduleGate() {
    if (!rafPending) {
      rafPending = true;
      window.requestAnimationFrame(renderGate);
    }
  }

  window.addEventListener("scroll", scheduleGate, { passive: true });
  window.addEventListener("resize", scheduleGate, { passive: true });
  mobileQuery.addEventListener("change", scheduleGate);

  if (gateStage) {
    gateStage.addEventListener("pointermove", (e) => {
      if (!isDesktopGate()) return;
      const r = gateStage.getBoundingClientRect();
      pointerX = ((e.clientX - r.left) / r.width) * 2 - 1;
      pointerY = ((e.clientY - r.top) / r.height) * 2 - 1;
      scheduleGate();
    });
    gateStage.addEventListener("pointerleave", () => {
      pointerX = 0;
      pointerY = 0;
      scheduleGate();
    });
  }

  if (openGateBtn) {
    openGateBtn.addEventListener("click", () => {
      const targetY =
        gateRunway.offsetTop + Math.max(0, gateRunway.offsetHeight - window.innerHeight);
      window.scrollTo({ top: targetY, behavior: reducedMotion ? "auto" : "smooth" });
    });
  }

  if (navToggle && mobileDrawer) {
    navToggle.addEventListener("click", () => {
      const next = navToggle.getAttribute("aria-expanded") !== "true";
      navToggle.setAttribute("aria-expanded", String(next));
      mobileDrawer.hidden = !next;
    });
    mobileDrawer.querySelectorAll("a").forEach((link) => {
      link.addEventListener("click", () => {
        navToggle.setAttribute("aria-expanded", "false");
        mobileDrawer.hidden = true;
      });
    });
  }

  renderGate();

  /* ------------------------------------------------------------------------
     2. HERO FILM THEATER (POSTER-FIRST, STREAMS ONLY ON CLICK)
     ------------------------------------------------------------------------ */
  const theaterViewport = document.getElementById("theaterViewport");
  const promoVideo = document.getElementById("promoVideo");
  const theaterPlayBtn = document.getElementById("theaterPlayBtn");
  const heroPlayCta = document.getElementById("heroPlayCta");
  const chapterBtns = Array.from(document.querySelectorAll(".chap-btn"));

  function startFilm(seekSeconds) {
    theaterViewport.classList.add("playing");
    if (typeof seekSeconds === "number" && !Number.isNaN(seekSeconds)) {
      const applySeek = () => {
        promoVideo.currentTime = Math.min(seekSeconds, promoVideo.duration || seekSeconds);
      };
      if (promoVideo.readyState >= 1) {
        applySeek();
      } else {
        promoVideo.addEventListener("loadedmetadata", applySeek, { once: true });
      }
    }
    const playPromise = promoVideo.play();
    if (playPromise && typeof playPromise.catch === "function") {
      playPromise.catch((err) => {
        promoVideo.setAttribute("data-play-blocked", String(err?.name || "blocked"));
        promoVideo.controls = true;
      });
    }
  }

  if (theaterPlayBtn) {
    theaterPlayBtn.addEventListener("click", () => startFilm(0));
  }
  if (heroPlayCta) {
    heroPlayCta.addEventListener("click", () => {
      if (isDesktopGate() && scrollProgress < 0.85) {
        const targetY =
          gateRunway.offsetTop + Math.max(0, gateRunway.offsetHeight - window.innerHeight);
        window.scrollTo({ top: targetY, behavior: reducedMotion ? "auto" : "smooth" });
      }
      startFilm(0);
    });
  }
  chapterBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      chapterBtns.forEach((b) => b.classList.toggle("active", b === btn));
      startFilm(Number(btn.dataset.seek));
    });
  });

  /* ------------------------------------------------------------------------
     3. HORIZONTAL 35MM CONTACT-SHEET LIGHT TABLE & BRASS LOUPE
     ------------------------------------------------------------------------ */
  const STEPS = [
    {
      title: "Rehearse over MCP or CLI",
      desc: "Your agent drives numbered accessibility targets in a live browser, Electron app, or desktop window.",
      cmd: "s.ready()",
      src: "/media/step-01.webp",
    },
    {
      title: "Capture cleanly with virtual-timeline pacing",
      desc: "Skips idle model waits and dead air while keeping live CSS animations and spinners real-time.",
      cmd: 's.click({ role: "button", name: "Promote" })',
      src: "/media/step-02.webp",
    },
    {
      title: "Eased camera zooms and smooth cursors",
      desc: "Draws pointer motion, click ripples, and spring-eased camera framing in post, never fighting the DOM.",
      cmd: 's.zoom({ role: "dialog" })',
      src: "/media/step-03.webp",
    },
    {
      title: "Time-lapse long waits automatically",
      desc: "Compress slow builds, installs, or deploys at 8x speed while preserving crisp completion beats.",
      cmd: "s.lapse(8, () => s.waitFor(...))",
      src: "/media/step-04.webp",
    },
    {
      title: "Verify on steps.jpg, ship in seconds",
      desc: "Every run writes a labeled contact sheet so you or your agent verify every frame without scrubbing.",
      cmd: "npx screenplay render --preset github",
      src: "/media/step-05.webp",
    },
  ];

  const filmFrames = Array.from(document.querySelectorAll(".film-frame"));
  const brassLoupe = document.getElementById("brassLoupe");
  const loupeImg = document.getElementById("loupeImg");
  const stepTitle = document.getElementById("stepTitle");
  const stepDesc = document.getElementById("stepDesc");
  const stepCmd = document.getElementById("stepCmd");

  function setActiveStep(index) {
    const step = STEPS[index];
    if (!step) return;
    filmFrames.forEach((btn, i) => {
      const active = i === index;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));
    });
    if (brassLoupe && loupeImg) {
      const leftPercent = 10 + index * 20;
      brassLoupe.style.left = `${leftPercent}%`;
      loupeImg.src = step.src;
    }
    stepTitle.textContent = step.title;
    stepDesc.textContent = step.desc;
    stepCmd.textContent = step.cmd;
  }

  filmFrames.forEach((btn, i) => {
    btn.addEventListener("click", () => setActiveStep(i));
    btn.addEventListener("mouseenter", () => setActiveStep(i));
  });

  setActiveStep(2);

  /* ------------------------------------------------------------------------
     3B. INTERACTIVE 4-TAB FEATURE SPOTLIGHT & CAPABILITY CATALOG FILTER
     ------------------------------------------------------------------------ */
  const SPOTLIGHTS = [
    {
      title: "3D Lifted UI",
      desc: "Pop dialogs and cards into 3D space with perspective tilt, Z-axis parallax, depth blur, raised shadow, and diagonal light sweep.",
      code: 's.lift({ role: "dialog" })',
      poster: "/media/poster-lifted-ui.webp",
      mp4: "/media/lifted-ui.mp4",
      alt: "3D Lifted UI showing a modal popped off the page with perspective tilt and depth blur",
    },
    {
      title: "Terminal + Code + Browser",
      desc: "Bind a live PTY shell with pre-capture secret masking, syntax-highlighted diffs, and a browser on one clock with automatic layout cuts and causal pulse arrows.",
      code: "s.director.enable()",
      poster: "/media/poster-devflow.webp",
      mp4: "/media/devflow-director.mp4",
      alt: "Split terminal and browser with pre-capture secret masking and a causal request pulse arrow",
    },
    {
      title: "Auto-PII & Synthetic Data",
      desc: "Detect emails, API keys, JWTs, credit cards, SSNs, and database connection strings automatically, swapping real records for seeded fake data before first paint.",
      code: 'redact: { auto: true, style: "replace" }',
      poster: "/media/poster-privacy.webp",
      mp4: "/media/privacy-replace.mp4",
      alt: "Wipe comparison showing real database credentials and emails replaced with synthetic data",
    },
    {
      title: "Multiplayer Split Screen",
      desc: "Record two or more isolated users with separate cookies, light/dark themes, and colored cursor badges on one synchronized timeline.",
      code: 's.actor("alice") / s.actor("bob")',
      poster: "/media/poster-multiplayer.webp",
      mp4: "/media/multiplayer.mp4",
      alt: "Split screen of Alice in light theme and Bob in dark theme synced with colored cursor badges",
    },
  ];

  const spotlightTabs = Array.from(document.querySelectorAll(".spotlight-tab"));
  const spotlightViewport = document.getElementById("spotlightViewport");
  const spotlightPoster = document.getElementById("spotlightPoster");
  const spotlightVideo = document.getElementById("spotlightVideo");
  const spotlightPlayBtn = document.getElementById("spotlightPlayBtn");
  const spotlightPlayLabel = document.getElementById("spotlightPlayLabel");
  const spotlightTitle = document.getElementById("spotlightTitle");
  const spotlightDesc = document.getElementById("spotlightDesc");
  const spotlightCode = document.getElementById("spotlightCode");

  let activeSpotlight = 0;

  function playSpotlight(idx) {
    const item = SPOTLIGHTS[idx];
    if (!item || !spotlightVideo || !spotlightViewport) return;
    spotlightVideo.muted = true;
    spotlightVideo.loop = true;
    spotlightVideo.poster = item.poster;
    if (spotlightVideo.getAttribute("src") !== item.mp4) {
      spotlightVideo.setAttribute("src", item.mp4);
      spotlightVideo.load();
    }
    spotlightViewport.classList.add("is-playing");
    const playPromise = spotlightVideo.play();
    if (playPromise && typeof playPromise.catch === "function") {
      playPromise.catch((err) => {
        spotlightVideo.setAttribute("data-play-blocked", String(err?.name || "blocked"));
        spotlightVideo.controls = true;
      });
    }
  }

  function selectSpotlight(idx, autoPlay) {
    const item = SPOTLIGHTS[idx];
    if (!item) return;
    activeSpotlight = idx;
    spotlightTabs.forEach((tab, i) => {
      const on = i === idx;
      tab.classList.toggle("active", on);
      tab.setAttribute("aria-selected", String(on));
    });
    if (spotlightPoster) {
      spotlightPoster.src = item.poster;
      spotlightPoster.alt = item.alt;
    }
    if (spotlightTitle) spotlightTitle.textContent = item.title;
    if (spotlightDesc) spotlightDesc.textContent = item.desc;
    if (spotlightCode) spotlightCode.textContent = item.code;
    if (spotlightPlayLabel) spotlightPlayLabel.textContent = `Play ${item.title} clip`;
    if (spotlightPlayBtn) {
      spotlightPlayBtn.setAttribute("aria-label", `Play ${item.title} render`);
    }

    if (autoPlay && !reducedMotion) {
      playSpotlight(idx);
    } else if (spotlightVideo && spotlightViewport) {
      spotlightVideo.pause();
      spotlightVideo.poster = item.poster;
      spotlightViewport.classList.remove("is-playing");
    }
  }

  spotlightTabs.forEach((tab, i) => {
    tab.addEventListener("click", () => selectSpotlight(i, true));
  });

  if (spotlightPlayBtn) {
    spotlightPlayBtn.addEventListener("click", () => playSpotlight(activeSpotlight));
  }

  const catalogFilters = Array.from(document.querySelectorAll(".catalog-filter"));
  const catalogCards = Array.from(document.querySelectorAll("#catalogGrid .feature-card"));
  const catalogCount = document.getElementById("catalogCount");

  function setCatalogCategory(category) {
    let visible = 0;
    let activeLabel = "All";
    catalogFilters.forEach((btn) => {
      const on = btn.dataset.category === category;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-selected", String(on));
      if (on) activeLabel = btn.textContent.trim();
    });
    catalogCards.forEach((card) => {
      const match = category === "all" || card.dataset.category === category;
      card.hidden = !match;
      if (match) visible += 1;
    });
    if (catalogCount) {
      catalogCount.textContent =
        category === "all"
          ? `Showing all ${visible} capabilities`
          : `Showing ${visible} capabilities in ${activeLabel}`;
    }
  }

  catalogFilters.forEach((btn) => {
    btn.addEventListener("click", () => setCatalogCategory(btn.dataset.category || "all"));
  });

  /* ------------------------------------------------------------------------
     4. BRASS-CLIPPED ACETATE STAGE: PIXEL-ALIGNED BEFORE / AFTER (0% -> 100%)
     ------------------------------------------------------------------------ */
  const PROMPTS = [
    {
      before: "/media/pair-secrets-before.webp",
      after: "/media/pair-secrets-after.webp",
      wipe: 50,
      status: "Drag across HARBOR_API_KEY to watch live redaction + smart callouts",
      tag: "redact + callout",
      label: "Exposed secrets ↔ Blurred + callouts",
    },
    {
      before: "/media/pair-spotlight-before.webp",
      after: "/media/pair-spotlight-after.webp",
      wipe: 50,
      status: "Spotlight dims the page around the live URL with an automatic caption",
      tag: "spotlight + caption",
      label: "Plain dashboard ↔ Spotlight + caption",
    },
    {
      before: "/media/step-02.webp",
      after: "/media/plate-tilt.webp",
      wipe: 50,
      status: "Adds 3D perspective tilt, ocean backdrop, and 16x motion blur in post",
      tag: "3D tilt + blur",
      label: "Flat capture ↔ 3D tilted Metal frame",
    },
    {
      before: "/media/step-01.webp",
      after: "/media/plate-pip.webp",
      wipe: 50,
      status: "Wraps the raw browser take with dark chrome, chapter bar, and PiP",
      tag: "chrome + PiP",
      label: "Raw browser ↔ Full studio framing",
    },
  ];

  const promptBtns = Array.from(document.querySelectorAll(".prompt-item"));
  const promptAutoBtn = document.getElementById("promptAutoBtn");
  const promptProgressFill = document.getElementById("promptProgressFill");
  const promptStatus = document.getElementById("promptStatus");
  const promptTag = document.getElementById("promptTag");
  const wipeLabel = document.getElementById("wipeLabel");
  const wipeBeforeImg = document.getElementById("wipeBeforeImg");
  const wipeAfterImg = document.getElementById("wipeAfterImg");
  const wipeBeforeClip = document.getElementById("wipeBeforeClip");
  const wipeBeforeBadge = document.getElementById("wipeBeforeBadge");
  const wipeAfterBadge = document.getElementById("wipeAfterBadge");
  const wipeBlade = document.getElementById("wipeBlade");
  const wipeRange = document.getElementById("wipeRange");
  const snapBtns = Array.from(document.querySelectorAll(".snap-btn"));

  let activePrompt = 0;
  let promptAuto = !reducedMotion;
  let promptElapsed = 0;
  const PROMPT_DURATION = 5600;
  let lastTick = performance.now();

  function pausePromptAuto() {
    promptAuto = false;
    promptAutoBtn.setAttribute("aria-pressed", "false");
    promptAutoBtn.textContent = "Paused";
  }

  function setWipe(pct) {
    const clamped = clamp(pct, 0, 100);
    wipeRange.value = String(Math.round(clamped));
    wipeBeforeClip.style.clipPath = `inset(0 ${(100 - clamped).toFixed(2)}% 0 0)`;
    wipeBlade.style.left = `${clamped.toFixed(2)}%`;
    wipeBeforeBadge.style.opacity = clamped < 12 ? "0" : "1";
    wipeAfterBadge.style.opacity = clamped > 88 ? "0" : "1";
    snapBtns.forEach((btn) => {
      btn.classList.toggle("active", Math.abs(Number(btn.dataset.wipe) - clamped) <= 4);
    });
  }

  function selectPrompt(idx) {
    activePrompt = idx;
    const item = PROMPTS[idx];
    promptBtns.forEach((b, i) => {
      const on = i === idx;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", String(on));
    });
    wipeBeforeImg.src = item.before;
    wipeAfterImg.src = item.after;
    promptStatus.textContent = item.status;
    promptTag.textContent = item.tag;
    wipeLabel.textContent = item.label;
    setWipe(item.wipe);
    promptElapsed = 0;
    promptProgressFill.style.width = "0%";
  }

  promptBtns.forEach((btn, i) => {
    btn.addEventListener("click", () => {
      pausePromptAuto();
      selectPrompt(i);
    });
  });

  if (promptAutoBtn) {
    promptAutoBtn.setAttribute("aria-pressed", String(promptAuto));
    promptAutoBtn.textContent = promptAuto ? "Auto" : "Paused";
    promptAutoBtn.addEventListener("click", () => {
      promptAuto = !promptAuto;
      promptAutoBtn.setAttribute("aria-pressed", String(promptAuto));
      promptAutoBtn.textContent = promptAuto ? "Auto" : "Paused";
      lastTick = performance.now();
    });
  }

  wipeRange.addEventListener("input", () => {
    pausePromptAuto();
    setWipe(Number(wipeRange.value));
  });

  snapBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      pausePromptAuto();
      setWipe(Number(btn.dataset.wipe));
    });
  });

  function tickPrompts(now) {
    const dt = now - lastTick;
    lastTick = now;
    if (promptAuto && document.visibilityState === "visible") {
      promptElapsed += dt;
      const pct = clamp((promptElapsed / PROMPT_DURATION) * 100, 0, 100);
      promptProgressFill.style.width = `${pct.toFixed(1)}%`;
      if (promptElapsed >= PROMPT_DURATION) {
        selectPrompt((activePrompt + 1) % PROMPTS.length);
      }
    }
    window.requestAnimationFrame(tickPrompts);
  }

  selectPrompt(0);
  if (!reducedMotion) {
    window.requestAnimationFrame(tickPrompts);
  }

  /* ------------------------------------------------------------------------
     5. "INSIDE BLOOD" COMPOSITOR ANIMATION & LIVE RENDER RACE
     ------------------------------------------------------------------------ */
  const compositorStage = document.getElementById("compositorStage");
  const compToggleBtn = document.getElementById("compToggleBtn");
  if (compositorStage && compToggleBtn) {
    if (reducedMotion) {
      compositorStage.classList.add("paused");
      compToggleBtn.textContent = "Play";
      compToggleBtn.setAttribute("aria-pressed", "true");
    }
    compToggleBtn.addEventListener("click", () => {
      const paused = compositorStage.classList.toggle("paused");
      compToggleBtn.setAttribute("aria-pressed", String(paused));
      compToggleBtn.textContent = paused ? "Play" : "Pause";
    });
  }

  const BENCHMARKS = [
    {
      workload: "stress-4k60 · 180 frames · 3840×2160 · 16× motion blur",
      speedup: "4.74× faster",
      bloodSec: 2.87,
      skiaSec: 13.6,
      bloodStat: "2.87 s · 62.6 fps",
      skiaStat: "13.60 s · 13.2 fps",
      note: "Apple M5 Pro median of 3 fresh runs, startup and VideoToolbox encode included. 67% lower peak RAM (4,929 → 1,605 MiB).",
    },
    {
      workload: "spotlight · 731 frames · 1080p60 · captions + spotlights",
      speedup: "1.98× faster",
      bloodSec: 1.0,
      skiaSec: 1.98,
      bloodStat: "1.00 s · 732 fps",
      skiaStat: "1.98 s · 369 fps",
      note: "Apple M5 Pro median of 3 fresh runs with 0.995 SSIM vs Skia and 85% lower peak RAM (1,396 → 209 MiB).",
    },
    {
      workload: "spotlight GIF · 244 frames · 540p20 · pure-Blood SIMD",
      speedup: "1.95× faster · −35% size",
      bloodSec: 0.7,
      skiaSec: 1.36,
      bloodStat: "700 ms · 2.02 MB",
      skiaStat: "1.36 s · 3.10 MB",
      note: "blood_gif encodes in pure Blood with SIMD and zero FFmpeg pipe, producing a 35% smaller file and higher SSIM (0.985 vs 0.980).",
    },
  ];

  const raceTabs = Array.from(document.querySelectorAll(".race-tab"));
  const raceReplayBtn = document.getElementById("raceReplayBtn");
  const raceWorkload = document.getElementById("raceWorkload");
  const raceSpeedup = document.getElementById("raceSpeedup");
  const bloodStat = document.getElementById("bloodStat");
  const skiaStat = document.getElementById("skiaStat");
  const bloodFill = document.getElementById("bloodFill");
  const skiaFill = document.getElementById("skiaFill");
  const raceNote = document.getElementById("raceNote");
  const bloodSection = document.getElementById("blood-engine");

  let activeBench = 0;
  let raceRaf = null;

  function runRace(idx, animate) {
    activeBench = idx;
    const b = BENCHMARKS[idx];
    raceTabs.forEach((t, i) => {
      const on = i === idx;
      t.classList.toggle("active", on);
      t.setAttribute("aria-selected", String(on));
    });
    raceWorkload.textContent = b.workload;
    raceSpeedup.textContent = b.speedup;
    bloodStat.textContent = b.bloodStat;
    skiaStat.textContent = b.skiaStat;
    raceNote.textContent = b.note;

    if (raceRaf) cancelAnimationFrame(raceRaf);

    const bloodFinal = 94;
    const skiaAtFinish = clamp((b.bloodSec / b.skiaSec) * 88, 14, 72);

    if (!animate || reducedMotion) {
      bloodFill.style.width = `${bloodFinal}%`;
      skiaFill.style.width = `${skiaAtFinish.toFixed(1)}%`;
      return;
    }

    const start = performance.now();
    const duration = 1450;
    function step(now) {
      const t = clamp((now - start) / duration, 0, 1);
      const eased = 1 - (1 - t) ** 3;
      bloodFill.style.width = `${(eased * bloodFinal).toFixed(1)}%`;
      skiaFill.style.width = `${(eased * skiaAtFinish).toFixed(1)}%`;
      if (t < 1) {
        raceRaf = window.requestAnimationFrame(step);
      }
    }
    bloodFill.style.width = "0%";
    skiaFill.style.width = "0%";
    raceRaf = window.requestAnimationFrame(step);
  }

  raceTabs.forEach((t, i) => {
    t.addEventListener("click", () => runRace(i, true));
  });
  if (raceReplayBtn) {
    raceReplayBtn.addEventListener("click", () => runRace(activeBench, true));
  }

  runRace(0, false);
  let raceTriggered = false;
  if ("IntersectionObserver" in window && bloodSection && !reducedMotion) {
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting) && !raceTriggered) {
          raceTriggered = true;
          runRace(0, true);
          obs.disconnect();
        }
      },
      { threshold: 0.25 },
    );
    obs.observe(bloodSection);
  }

  /* ------------------------------------------------------------------------
     6. CALL-SHEET INSTALL TICKET (FOR YOUR AGENT <-> MANUAL SETUP)
     ------------------------------------------------------------------------ */
  const modeTabs = Array.from(document.querySelectorAll(".mode-tab"));
  const panelAgent = document.getElementById("panelAgent");
  const panelManual = document.getElementById("panelManual");

  modeTabs.forEach((tab) => {
    tab.addEventListener("click", () => {
      const isAgent = tab.dataset.mode === "agent";
      modeTabs.forEach((t) => {
        const on = t === tab;
        t.classList.toggle("active", on);
        t.setAttribute("aria-selected", String(on));
      });
      panelAgent.hidden = !isAgent;
      panelManual.hidden = isAgent;
    });
  });

  const MCP_CMDS = {
    claude: "claude mcp add screenplay -- npx -y screenplay-video mcp",
    codex: "codex mcp add screenplay -- npx -y screenplay-video mcp",
    cli: "npm i -D screenplay-video && npx screenplay setup",
  };

  const mcpTabs = Array.from(document.querySelectorAll(".mcp-tab"));
  const cmdMcp = document.getElementById("cmdMcp");

  mcpTabs.forEach((tab) => {
    tab.addEventListener("click", () => {
      const key = tab.dataset.mcp;
      mcpTabs.forEach((t) => {
        const on = t === tab;
        t.classList.toggle("active", on);
        t.setAttribute("aria-selected", String(on));
      });
      if (MCP_CMDS[key]) {
        cmdMcp.textContent = MCP_CMDS[key];
      }
    });
  });

  document.querySelectorAll(".copy-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const target = document.getElementById(btn.dataset.copyTarget);
      if (!target) return;
      const text = target.textContent.replace(/\s+/g, " ").trim();
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        const area = document.createElement("textarea");
        area.value = text;
        document.body.appendChild(area);
        area.select();
        document.execCommand("copy");
        area.remove();
      }
      const prev = btn.textContent;
      btn.textContent = "Copied";
      btn.classList.add("copied");
      window.setTimeout(() => {
        btn.textContent = prev;
        btn.classList.remove("copied");
      }, 1600);
    });
  });
})();
