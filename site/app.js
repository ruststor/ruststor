// RustStor Landing Page — Progressive Enhancement Script
// Follows modern-web-guidance: navbar, tabs (focusgroup + beforematch)

// 1. Conditional Popover API polyfill ONLY if browser lacks native support
if (!Object.hasOwn(HTMLElement.prototype, "popover")) {
  import("https://unpkg.com/@oddbird/popover-polyfill@latest/dist/popover.min.js").catch(() => {});
}

// 2. Responsive Navbar — measure natural inline row via ResizeObserver (no hardcoded breakpoint)
(() => {
  const header = document.querySelector(".site-header");
  const inner = header?.querySelector(".header-inner");
  const menu = document.getElementById("site-menu");
  if (!header || !inner || !menu) return;

  let lastHeaderWidth = 0;

  function syncNavLayout() {
    const currentWidth = header.clientWidth;
    const isCollapsed = !header.classList.contains("is-wide");
    if (isCollapsed && currentWidth <= lastHeaderWidth && lastHeaderWidth !== 0) {
      return;
    }
    lastHeaderWidth = currentWidth;

    const wasOpen = menu.matches(":popover-open") || menu.classList.contains(":popover-open");
    header.classList.add("is-measuring", "is-wide");
    menu.removeAttribute("popover");

    const fitsInline = inner.scrollWidth <= inner.clientWidth + 1;

    if (fitsInline) {
      header.classList.add("is-wide");
      menu.removeAttribute("popover");
    } else {
      header.classList.remove("is-wide");
      menu.setAttribute("popover", "auto");
      if (wasOpen && typeof menu.showPopover === "function") {
        try {
          menu.showPopover();
        } catch {
          // ignore if already open
        }
      }
    }

    requestAnimationFrame(() => header.classList.remove("is-measuring"));
  }

  // Close collapsed popover menu when clicking any anchor link inside it
  menu.addEventListener("click", (event) => {
    const link = event.target.closest("a");
    if (link && !header.classList.contains("is-wide") && typeof menu.hidePopover === "function") {
      try {
        menu.hidePopover();
      } catch {
        // ignore if already closed
      }
    }
  });

  const ro = new ResizeObserver(syncNavLayout);
  ro.observe(header);
  ro.observe(menu);
  if (document.fonts?.ready) {
    document.fonts.ready.then(syncNavLayout);
  }
  syncNavLayout();
})();

// 3. Accessible CLI Tabs — selection-follows-focus, hidden="until-found", beforematch sync,
//    plus native keyboard fallback when focusgroup is not yet supported
(() => {
  const tablist = document.querySelector(".tablist");
  if (!tablist) return;

  const tabs = Array.from(tablist.querySelectorAll('[role="tab"]'));
  const panels = tabs.map((tab) => document.querySelector(`[aria-labelledby="${tab.id}"]`));
  const copyBtn = document.getElementById("copy-cli-btn");
  const hasNativeFocusgroup = Object.hasOwn(HTMLElement.prototype, "focusGroup");

  function selectTab(targetTab, { scrollIntoView = true } = {}) {
    tabs.forEach((tab, idx) => {
      const active = tab === targetTab;
      tab.setAttribute("aria-selected", String(active));
      tab.toggleAttribute("focusgroupstart", active);
      if (!hasNativeFocusgroup) {
        tab.tabIndex = active ? 0 : -1;
      }

      const panel = panels[idx];
      if (panel) {
        if (active) {
          panel.removeAttribute("hidden");
          panel.tabIndex = 0;
        } else {
          panel.setAttribute("hidden", "until-found");
          panel.removeAttribute("tabindex");
        }
      }
    });

    if (scrollIntoView) {
      targetTab.scrollIntoView({ block: "nearest", inline: "nearest", container: "nearest" });
    }
  }

  tabs.forEach((tab, idx) => {
    if (!hasNativeFocusgroup) {
      tab.tabIndex = tab.getAttribute("aria-selected") === "true" ? 0 : -1;
    }

    tab.addEventListener("click", () => selectTab(tab));

    // Selection follows focus when moving with keyboard arrows
    tab.addEventListener("focus", () => {
      if (tab.getAttribute("aria-selected") !== "true") {
        selectTab(tab);
      }
    });

    // Fallback arrow-key roving navigation for browsers without native focusgroup
    if (!hasNativeFocusgroup) {
      tab.addEventListener("keydown", (event) => {
        let nextIdx = null;
        if (event.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
        else if (event.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length;
        else if (event.key === "Home") nextIdx = 0;
        else if (event.key === "End") nextIdx = tabs.length - 1;

        if (nextIdx !== null) {
          event.preventDefault();
          tabs[nextIdx].focus();
          selectTab(tabs[nextIdx]);
        }
      });
    }

    // Sync tab selection if browser Find-in-Page matches hidden="until-found" panel
    const panel = panels[idx];
    if (panel) {
      panel.addEventListener("beforematch", () => selectTab(tab));
    }
  });

  if (copyBtn) {
    copyBtn.addEventListener("click", async () => {
      const activeIdx = tabs.findIndex((t) => t.getAttribute("aria-selected") === "true");
      const text = panels[activeIdx]?.querySelector("pre")?.innerText || "";
      try {
        await navigator.clipboard.writeText(text);
        const orig = copyBtn.textContent;
        copyBtn.textContent = "Copied!";
        setTimeout(() => {
          copyBtn.textContent = orig;
        }, 1600);
      } catch {
        // Clipboard permission unavailable
      }
    });
  }
})();
