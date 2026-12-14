// Progressive enhancement: the original select remains the form/replay value source.
// Keyboard behavior follows the WAI-ARIA select-only combobox pattern.
for (const select of document.querySelectorAll<HTMLSelectElement>(".select-control select")) {
  const wrapper = select.parentElement!;
  const options = Array.from(select.options);
  if (!options.length || select.multiple || select.disabled) continue;
  const name = select.getAttribute("aria-label") ?? Array.from(select.labels ?? []).map(label => label.textContent?.trim()).join(" ");
  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.id = `${select.id}-trigger`;
  trigger.className = "select-trigger";
  trigger.setAttribute("role", "combobox");
  trigger.setAttribute("aria-label", name);
  trigger.setAttribute("aria-haspopup", "listbox");
  trigger.setAttribute("aria-expanded", "false");
  const menu = document.createElement("div");
  menu.id = `${select.id}-menu`;
  menu.className = "select-menu";
  menu.hidden = true;
  menu.setAttribute("role", "listbox");
  menu.setAttribute("aria-label", name);
  trigger.setAttribute("aria-controls", menu.id);
  const items = options.map((option, index) => {
    const item = document.createElement("div");
    item.id = `${select.id}-option-${index}`;
    item.className = "select-option";
    item.setAttribute("role", "option");
    item.textContent = option.text;
    if (option.disabled) item.setAttribute("aria-disabled", "true");
    menu.append(item);
    return item;
  });
  let active = select.selectedIndex;
  let search = "";
  let lastKey = 0;
  const enabled = options.map((option, i) => option.disabled ? -1 : i).filter(i => i >= 0);
  if (!enabled.length) continue;

  function sync() {
    trigger.textContent = options[select.selectedIndex]?.text ?? "";
    items.forEach((item, index) => {
      item.setAttribute("aria-selected", String(index === (menu.hidden ? select.selectedIndex : active)));
      item.classList.toggle("is-current", index === select.selectedIndex);
    });
  }
  function position() {
    if (menu.hidden) return;
    const rect = trigger.getBoundingClientRect();
    const margin = 8;
    const width = Math.min(Math.max(rect.width, 180), window.innerWidth - margin * 2);
    menu.style.width = `${width}px`;
    menu.style.left = `${Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin))}px`;
    const below = window.innerHeight - rect.bottom - margin * 2;
    const above = rect.top - margin * 2;
    const up = below < menu.scrollHeight && above > below;
    menu.style.maxHeight = `${Math.max(44, up ? above : below)}px`;
    menu.style.top = `${up ? Math.max(margin, rect.top - menu.offsetHeight - margin) : rect.bottom + margin}px`;
  }
  function highlight(index: number) {
    active = index;
    trigger.setAttribute("aria-activedescendant", items[active]!.id);
    sync();
    items[active]!.scrollIntoView({ block: "nearest" });
  }
  function open() {
    // Safari does not focus buttons on pointer activation by default.
    trigger.focus({ preventScroll: true });
    menu.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    position();
    highlight(enabled.includes(select.selectedIndex) ? select.selectedIndex : enabled[0]!);
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
  }
  function close(commit = false) {
    if (menu.hidden) return;
    const changed = commit && select.selectedIndex !== active;
    if (commit) select.selectedIndex = active;
    menu.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    trigger.removeAttribute("aria-activedescendant");
    search = "";
    window.removeEventListener("resize", position);
    window.removeEventListener("scroll", position, true);
    sync();
    if (changed) {
      select.dispatchEvent(new Event("input", { bubbles: true }));
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }
  trigger.addEventListener("click", () => { if (menu.hidden) open(); else close(); });
  trigger.addEventListener("blur", () => close(true));
  trigger.addEventListener("keydown", event => {
    if (event.ctrlKey || event.metaKey) return;
    const wasOpen = !menu.hidden;
    const key = event.key;
    if (key === "Tab") { close(true); return; }
    if (key === "Escape") { if (wasOpen) { event.preventDefault(); close(); } return; }
    if (["Enter", " ", "ArrowDown", "ArrowUp", "Home", "End", "PageDown", "PageUp"].includes(key)) {
      event.preventDefault();
      if (wasOpen && (key === "Enter" || key === " " || (event.altKey && key === "ArrowUp"))) { close(true); return; }
      if (!wasOpen) open();
      if (key === "Home" || key === "PageUp") highlight(enabled[0]!);
      else if (key === "End" || key === "PageDown") highlight(enabled.at(-1)!);
      else if (wasOpen && !event.altKey && (key === "ArrowDown" || key === "ArrowUp")) {
        highlight(enabled[Math.max(0, Math.min(enabled.length - 1, enabled.indexOf(active) + (key === "ArrowDown" ? 1 : -1)))]!);
      }
      return;
    }
    if (key.length !== 1 || event.altKey) return;
    event.preventDefault();
    if (!wasOpen) open();
    const now = Date.now();
    search = now - lastKey > 700 ? key.toLowerCase() : search + key.toLowerCase();
    lastKey = now;
    const repeated = Array.from(search).every(char => char === search[0]);
    const prefix = repeated ? search[0]! : search;
    const start = enabled.indexOf(active) + (repeated ? 1 : 0);
    const ordered = enabled.slice(start).concat(enabled.slice(0, start));
    const match = ordered.find(index => options[index]!.text.toLowerCase().startsWith(prefix));
    if (match !== undefined) highlight(match);
  });
  // Preserve mouse focus without suppressing touch-generated clicks in WebKit.
  menu.addEventListener("mousedown", event => event.preventDefault());
  items.forEach((item, index) => {
    item.addEventListener("click", () => {
      if (options[index]!.disabled) return;
      highlight(index);
      close(true);
      trigger.focus({ preventScroll: true });
    });
  });
  document.addEventListener("pointerdown", event => {
    if (!wrapper.contains(event.target as Node) && !menu.contains(event.target as Node)) close(true);
  });
  select.addEventListener("change", sync);
  select.form?.addEventListener("reset", () => { close(); setTimeout(sync, 0); });
  wrapper.insertBefore(trigger, select);
  wrapper.append(menu);
  select.hidden = true;
  // The explicit label should focus the enhanced control, not its hidden source.
  for (const label of Array.from(select.labels ?? [])) label.htmlFor = trigger.id;
  sync();
}
