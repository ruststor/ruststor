// RustStor Vietnam (/vi/) — Progressive Enhancement Script
// Responsive Popover Navbar (ResizeObserver measurement, zero hardcoded breakpoint)

if (!Object.hasOwn(HTMLElement.prototype, "popover")) {
  import("https://unpkg.com/@oddbird/popover-polyfill@latest/dist/popover.min.js").catch(() => {});
}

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

    const wasOpen = menu.matches(":popover-open");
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
