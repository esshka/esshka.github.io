/*
  /Users/esshka/hireme/ui.js
  Modal open/close, focus trap, Space-to-hide-overlay hotkey, live clock and
  telemetry, and the card-to-scene accent bridge.
  RELEVANT FILES: index.html, styles.css, components.css, modal_styles.css, proof.js
*/

(() => {
  const body = document.body;
  const modalEls = Array.from(document.querySelectorAll('[data-modal]'));
  const triggerEls = Array.from(document.querySelectorAll('[data-modal-trigger]'));
  const focusableSelector = [
    'a[href]',
    'button:not([disabled])',
    'textarea:not([disabled])',
    'input:not([disabled])',
    'select:not([disabled])',
    '[tabindex]:not([tabindex="-1"])'
  ].join(',');

  let activeModal = null;
  let lastTrigger = null;

  function getFocusable(modalEl) {
    return Array.from(modalEl.querySelectorAll(focusableSelector)).filter((el) => {
      return !el.hasAttribute('hidden') && el.getAttribute('aria-hidden') !== 'true';
    });
  }

  function openModal(modalEl, triggerEl) {
    if (!modalEl) return;
    if (activeModal && activeModal !== modalEl) {
      closeModal(activeModal, false);
    }

    lastTrigger = triggerEl || document.activeElement;
    modalEl.hidden = false;
    modalEl.setAttribute('aria-hidden', 'false');
    requestAnimationFrame(() => {
      modalEl.classList.add('active');
    });

    body.classList.add('modal-open');
    activeModal = modalEl;

    if (window.pauseWebGL) {
      window.pauseWebGL();
    }

    setTimeout(() => {
      const focusables = getFocusable(modalEl);
      const target = focusables[0] || modalEl.querySelector('.modal-content') || modalEl;
      target.focus();
    }, 10);
  }

  function closeModal(modalEl, restoreFocus = true) {
    if (!modalEl || modalEl.hidden) return;

    modalEl.classList.remove('active');
    modalEl.setAttribute('aria-hidden', 'true');

    window.setTimeout(() => {
      modalEl.hidden = true;

      if (activeModal === modalEl) {
        activeModal = null;
      }

      const anotherOpen = modalEls.some((modalNode) => !modalNode.hidden);
      if (!anotherOpen) {
        body.classList.remove('modal-open');
        if (window.resumeWebGL) {
          window.resumeWebGL();
        }
      }

      if (restoreFocus && lastTrigger && typeof lastTrigger.focus === 'function') {
        lastTrigger.focus();
      }
    }, 260);
  }

  function trapFocus(event) {
    if (!activeModal || event.key !== 'Tab') return;

    const focusables = getFocusable(activeModal);
    if (focusables.length === 0) return;

    const first = focusables[0];
    const last = focusables[focusables.length - 1];

    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  triggerEls.forEach((trigger) => {
    trigger.addEventListener('click', () => {
      openModal(document.getElementById(trigger.getAttribute('data-modal-trigger')), trigger);
    });
  });

  document.querySelectorAll('[data-close]').forEach((closeButton) => {
    closeButton.addEventListener('click', () => {
      closeModal(closeButton.closest('[data-modal]'));
    });
  });

  modalEls.forEach((modalEl) => {
    modalEl.addEventListener('click', (event) => {
      if (event.target === modalEl) {
        closeModal(modalEl);
      }
    });
  });

  document.addEventListener('keydown', (event) => {
    const onControl = event.target.closest('a, button, input, textarea, select, [contenteditable]');
    if (event.code === 'Space' && !activeModal && !onControl) {
      event.preventDefault();
      body.classList.toggle('overlay-hidden');
    }

    if (event.key === 'Escape' && activeModal) {
      closeModal(activeModal);
    }

    trapFocus(event);
  });

  /* ---- Live telemetry: the rail reports real scene state ---- */

  const setText = (el, value) => {
    if (el && el.textContent !== value) el.textContent = value;
  };

  const clockEl = document.getElementById('clock');
  const clockFmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Belgrade',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });

  function tickClock() {
    setText(clockEl, clockFmt.format(new Date()));
  }

  const fpsEl = document.getElementById('tFps');
  const tierEl = document.getElementById('tTier');
  const resEl = document.getElementById('tRes');
  const triedEl = document.getElementById('tTried');
  const refutedEl = document.getElementById('tRefuted');
  const proofEl = document.getElementById('tProof');

  function pollStats() {
    if (!window.webglStats) return;
    const stats = window.webglStats();
    setText(fpsEl, stats.fallback ? 'OFF' : String(stats.fps));
    setText(tierEl, stats.fallback ? '2D' : stats.tier.toUpperCase());
    setText(resEl, stats.fallback ? '—' : `${stats.width}×${stats.height}`);
    setText(triedEl, stats.fallback ? '—' : String(stats.tried));
    setText(refutedEl, stats.fallback ? '—' : String(stats.refuted));
    setText(proofEl, stats.solved ? 'FOUND ∎' : 'SEARCHING');
  }

  const syncScrolled = () => body.classList.toggle('scrolled', window.scrollY > 40);
  window.addEventListener('scroll', syncScrolled, { passive: true });
  syncScrolled();

  tickClock();
  pollStats();
  setInterval(tickClock, 1000);
  setInterval(pollStats, 500);

  /* ---- Cards retint the scene and switch its behaviour mode ---- */

  function hexToRgb(hex) {
    const raw = hex.trim().replace('#', '');
    const full = raw.length === 3 ? raw.replace(/./g, (c) => c + c) : raw;
    const n = parseInt(full, 16);
    if (!Number.isFinite(n)) return null;
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }

  document.querySelectorAll('[data-scene-mode]').forEach((tile) => {
    const mode = tile.dataset.sceneMode;
    let pair;

    const enter = () => {
      if (!pair) {
        const style = getComputedStyle(tile);
        pair = [
          hexToRgb(style.getPropertyValue('--accent')),
          hexToRgb(style.getPropertyValue('--accent-2')),
        ];
      }
      if (window.setSceneAccent && pair[0] && pair[1]) {
        window.setSceneAccent(pair[0], pair[1], mode);
      }
    };

    const leave = () => {
      if (window.setSceneAccent) window.setSceneAccent(null);
    };

    tile.addEventListener('mouseenter', enter);
    tile.addEventListener('mouseleave', leave);
    tile.addEventListener('focusin', enter);
    // Tabbing between links inside one card must not reset the scene in between.
    tile.addEventListener('focusout', (event) => {
      if (!tile.contains(event.relatedTarget)) leave();
    });
  });
})();
