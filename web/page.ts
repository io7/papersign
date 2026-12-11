import { nextTick } from "vue";

// Every page names itself in the browser tab, so the tab list, the history
// and screen readers tell the pages apart.
export function setPageTitle(title?: string) {
  document.title = title ? `${title} · PaperSign` : "PaperSign";
}

// After a move to another page, focus goes to the new page's heading, so a
// screen reader announces where the reader is and the next Tab starts on the
// new page, not in the navigation. A page that has already placed focus
// itself keeps it. A page that shows its heading only after loading gets
// focus when the heading appears, for up to three seconds. The heading can be
// chosen with data-page-focus; otherwise it is the page's h1.
let focusRun = 0;
export function focusNewPage() {
  const run = ++focusRun;
  const started = performance.now();
  const attempt = () => {
    if (run !== focusRun) return;
    const main = document.getElementById("main");
    if (!main) return;
    const active = document.activeElement;
    if (active && active !== document.body && main.contains(active)) return;
    const target = main.querySelector<HTMLElement>("[data-page-focus], h1");
    if (target) {
      if (!target.hasAttribute("tabindex"))
        target.setAttribute("tabindex", "-1");
      target.focus();
      return;
    }
    if (performance.now() - started < 3000) requestAnimationFrame(attempt);
  };
  void nextTick(attempt);
}
