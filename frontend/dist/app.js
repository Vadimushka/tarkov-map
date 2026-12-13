// Связка окна с Go: события "snapshot" и "view", фильтр, этажи, настройки.
(() => {
  const go = () => window.go.main.App;
  const $ = (s) => document.querySelector(s);

  const FILTER_DEFAULTS = {
    position: true, trail: false, extract_own: true, extract_shared: true, extract_other: false, transit: true, labels: true,
    // вкладка «Лут и места»: по умолчанию только названия мест
    places: true, c_weapon: false, c_med: false, c_tech: false, c_safe: false, c_cache: false, c_body: false, c_misc: false,
    loot_all: false, locks: false, switches: false, hazards: false, weapons: false, bosses: false,
    spawn_pmc: false, spawn_scav: false, spawn_sniper: false, btr: false,
    // вкладка «Задания»
    quests: true,
  };
  const MODE = { pve: "PvE", regular: "PvP" };

  let side = "pmc";
  let filters = { ...FILTER_DEFAULTS };
  let snapshot = null;
  let view = null;
  let mapID = null;   // карта, чья подложка сейчас загружена
  let shotCount = 0;
  let content = null;    // метки вкладки «Лут и места» (GetMapContent)
  let contentKey = "";   // MapID#ContentGen загруженных меток

  function floorName(name) {
    if (!name) return "Основной";
    const m = /^(\d+)(st|nd|rd|th) Floor$/i.exec(name);
    if (m) return `${m[1]}-й этаж`;
    if (/^Underground/i.test(name)) return "Подземный уровень";
    return FLOOR_NAMES[name] || name;
  }
  // этажи по названиям tarkov.dev; Лаборатория и палубы Ледокола — только тайлами
  const FLOOR_NAMES = {
    Basement: "Подвал", Bunkers: "Бункеры", Garage: "Гараж", Tunnels: "Тоннели",
    "Second Level": "Второй уровень", Technical: "Технический уровень",
    Helipad: "Вертолётная площадка", "Gym/Canteen": "Спортзал и столовая",
    "Accommodation (lower)": "Жилая палуба, низ", "Accommodation (mid)": "Жилая палуба, середина",
    "Accommodation (upper)": "Жилая палуба, верх", "Officers' Deck": "Офицерская палуба",
    "Stairs (blocked)": "Лестница (закрыта)", Bridge: "Мостик", "Bridge Roof": "Крыша мостика",
    "Control Room": "Пункт управления", "Engine Room": "Машинное отделение",
    "Engine Room (upper)": "Машинное отделение, верх", "Fuel Pumps (lower)": "Топливные насосы, низ",
    "Fuel Pumps": "Топливные насосы", "Storage/Security": "Склад и охрана", Infirmary: "Лазарет",
  };

  // --- сторона и фильтр ---
  function applySide() {
    document.querySelectorAll("[name=side]").forEach((r) => (r.checked = r.value === side));
    const other = side === "pmc" ? "scav" : "pmc";
    document.querySelectorAll("[data-own]").forEach((s) => (s.style.background = `var(--${side})`));
    document.querySelectorAll("[data-other]").forEach((s) => (s.style.background = `var(--${other})`));
  }

  function applyFilters() {
    document.querySelectorAll("[data-f]").forEach((cb) => {
      cb.checked = !!filters[cb.dataset.f];
      TMap.setFilter(cb.dataset.f, cb.checked);
    });
  }

  document.querySelectorAll("[name=side]").forEach((r) =>
    r.addEventListener("change", () => {
      side = r.value;
      applySide();
      if (view) TMap.render(view, side);
      showNearest();
      go().SetSide(side).catch(console.error);
    }),
  );
  // один флажок бывает и на панели, и в окне: отметка расходится по всем копиям
  document.querySelectorAll("[data-f]").forEach((cb) =>
    cb.addEventListener("change", () => {
      const key = cb.dataset.f;
      filters[key] = cb.checked;
      document.querySelectorAll(`[data-f="${key}"]`).forEach((x) => (x.checked = cb.checked));
      TMap.setFilter(key, cb.checked);
      fillPresets();
      go().SetFilters(filters).catch(console.error);
    }),
  );

  // --- этажи ---
  function buildFloors(layers) {
    const box = $("#floors");
    box.replaceChildren();
    $("#floors").hidden = layers.length < 2;
    // палубы Ледокола — сверху вниз, как кнопки лифта; этажи остальных карт — как в данных
    const list = layers.every((l) => l.Level != null) ? [...layers].sort((a, b) => b.Level - a.Level) : layers;
    for (const l of list) {
      const lab = document.createElement("label");
      const r = document.createElement("input");
      r.type = "radio";
      r.name = "floor";
      r.value = l.ID;
      r.addEventListener("change", () => selectFloor(l.ID));
      lab.append(r, floorName(l.Name));
      box.appendChild(lab);
    }
  }

  function selectFloor(id) {
    TMap.setFloor(id);
    document.querySelectorAll("[name=floor]").forEach((r) => (r.checked = r.value === id));
    showLootFound();
  }
  TMap.onFloor(selectFloor); // Ctrl + колесо и ссылки «показать» в карточке

  // --- метки вкладки «Лут и места» ---
  function fillCounts(c) {
    const n = {};
    if (c) {
      for (const x of c.Containers) n["c_" + x.Group] = (n["c_" + x.Group] || 0) + 1;
      n.loot_all = c.Loot.length;
      n.locks = c.Locks.length;
      n.switches = c.Switches.length;
      n.hazards = c.Hazards.length;
      n.weapons = c.Weapons.length;
      n.bosses = new Set(c.Bosses.map((b) => b.Name)).size;
      for (const s of c.Spawns) n["spawn_" + s.Kind] = (n["spawn_" + s.Kind] || 0) + 1;
      n.btr = c.BTR.length;
    }
    document.querySelectorAll("[data-n]").forEach((s) => {
      const v = c ? n[s.dataset.n] || 0 : null;
      s.textContent = v === null ? "" : v;
      s.closest("label").classList.toggle("empty", v === 0);
    });
  }

  function dropContent() {
    content = null;
    contentKey = "";
    fillCounts(null);
    applyQuests();
    // поле выключают только метки карты без названий; нет меток — нет и причины
    lootQ.disabled = false;
    lootQ.placeholder = LOOT_PH;
    $("#loot-found").textContent = "";
  }

  // --- поиск лута на земле ---
  const lootQ = $("#loot-q");
  const LOOT_PH = lootQ.placeholder;
  let lootTimer = 0;

  // 1 место, 3 места, 5 мест, 11 мест, 21 место
  function places(n) {
    const d = n % 10, dd = n % 100;
    if (d === 1 && dd !== 11) return n + " место";
    if (d >= 2 && d <= 4 && (dd < 12 || dd > 14)) return n + " места";
    return n + " мест";
  }

  // строка остаётся в поле, даже когда оно неактивно: появятся названия — поиск вернётся
  let lootN = 0; // найдено на всех этажах: точки лута, контейнеры, замки

  function applyLootQuery() {
    lootN = TMap.setLootQuery(lootQ.disabled ? "" : lootQ.value);
    showLootFound();
  }

  // места других этажей скрыты — сказать, сколько из найденных видно на этом
  function showLootFound() {
    const q = lootQ.disabled ? "" : lootQ.value;
    const searching = q.split(",").some((w) => w.trim().length >= 2);
    let text = !searching ? "" : lootN ? "найдено " + places(lootN) : "не найдено";
    const off = text && lootN ? TMap.lootHitsElsewhere() : 0;
    if (off) text = `найдено ${lootN}, на этаже ${lootN - off}`;
    if (lootQ.disabled && lootQ.value.trim()) text = "нет названий предметов"; // placeholder закрыт строкой
    $("#loot-found").textContent = text;
  }

  function saveLootQuery() {
    go().SetLootQuery(lootQ.value).catch(console.error);
  }

  lootQ.addEventListener("input", () => {
    clearTimeout(lootTimer);
    lootTimer = setTimeout(() => {
      applyLootQuery();
      saveLootQuery();
    }, 150);
  });
  $("#loot-clear").addEventListener("click", () => {
    clearTimeout(lootTimer);
    lootQ.value = "";
    applyLootQuery();
    saveLootQuery();
  });

  // loadContent берёт метки, если сменилась карта или данные; false — ответ уже
  // устарел (карта сменилась между вызовами), вид надо перечитать
  async function loadContent(v) {
    const key = v.MapID + "#" + v.ContentGen;
    if (key === contentKey) return true;
    let c;
    try {
      c = await go().GetMapContent();
    } catch (e) {
      // метки — дополнение: без них карта, выходы и маршрут работают; следующий вид попробует снова
      console.error(e);
      dropContent();
      return true;
    }
    if (c.MapID !== v.MapID || c.Gen !== v.ContentGen) return false;
    for (const k of ["Places", "Containers", "Loot", "Locks", "Switches", "Hazards", "Weapons", "Bosses", "Spawns", "BTR", "Tasks"]) c[k] = c[k] || [];
    c.Items = c.Items || {};
    content = c;
    contentKey = key;
    lootQ.disabled = c.ItemsMissing;
    lootQ.placeholder = c.ItemsMissing ? "В этой версии программы нет названий предметов" : LOOT_PH;
    applyQuests(); // до setContent: слой заданий строится сразу с выбором этой карты
    lootN = TMap.setContent(c, lootQ.disabled ? "" : lootQ.value);
    fillCounts(c);
    showLootFound();
    return true;
  }

  // --- вкладка «Задания» ---
  // Сданные и проваленные — по логам игры и по цепочкам (это выводит Go) — на карте не видны, а в
  // списке собраны внизу в свёрнутую группу: видно, что программа скрыла, и если она ошиблась,
  // задание можно включить флажком. Без записи в логах задание обычное: его могли взять раньше,
  // чем начинаются логи, а спрятать нужное хуже, чем показать лишнее.
  const QUEST_STATUS = { start: "взято", done: "сдано", fail: "провалено" };
  let questStatus = {};          // id → "start" | "done" | "fail"
  let hiddenTasks = new Set();   // id снятых флажков у обычных заданий — из настроек
  let shownTasks = new Set();    // id включённых флажков у сданных — из настроек
  let closedOpen = false;        // группа «Сданы по логам» раскрыта
  const questQ = $("#quest-q"), questList = $("#quests");

  const closed = (t) => questStatus[t.ID] === "done" || questStatus[t.ID] === "fail";
  const isOn = (t) => (closed(t) ? shownTasks.has(t.ID) : !hiddenTasks.has(t.ID));
  function setOn(t, on) {
    if (closed(t)) {
      if (on) shownTasks.add(t.ID);
      else shownTasks.delete(t.ID);
    } else if (on) hiddenTasks.delete(t.ID);
    else hiddenTasks.add(t.ID);
  }

  // listed — задания под поиск по названию: обычные (взятые наверху) и сданные отдельно
  function listed() {
    if (!content) return { open: [], done: [] };
    const q = questQ.value.trim().toLowerCase().replaceAll("ё", "е");
    const all = content.Tasks.filter((t) => !q || t.Name.toLowerCase().replaceAll("ё", "е").includes(q));
    const taken = (t) => (questStatus[t.ID] === "start" ? 0 : 1);
    return { open: all.filter((t) => !closed(t)).sort((a, b) => taken(a) - taken(b)), done: all.filter(closed) };
  }
  // visible — то, что сейчас видно в списке: сданные — только при раскрытой группе
  const visible = () => {
    const { open, done } = listed();
    return closedOpen ? open.concat(done) : open;
  };

  function applyQuests() {
    const tasks = content ? content.Tasks : [];
    const on = tasks.filter(isOn);
    TMap.setQuests(new Set(on.map((t) => t.ID)), questStatus);
    let sum = content ? `На карте ${on.length} из ${tasks.length}` : "";
    const taken = tasks.filter((t) => questStatus[t.ID] === "start").length;
    if (taken) sum += ` · взято по логам: ${taken}`;
    $("#quest-sum").textContent = sum;
    renderQuestList();
  }

  const add = (parent, tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text) n.textContent = text;
    parent.appendChild(n);
    return n;
  };

  function renderQuestList() {
    const top = questList.scrollTop;
    questList.replaceChildren();
    const { open, done } = listed();
    const searching = !!questQ.value.trim();
    if (!open.length && !done.length) {
      add(questList, "div", "empty", content && content.Tasks.length ? "Ничего не найдено" : "На этой карте заданий нет");
      return;
    }
    if (!open.length) add(questList, "div", "empty", searching ? "Среди несданных ничего не найдено" : "Все задания этой карты сданы");
    for (const t of open) addTask(t);
    if (done.length) {
      const head = add(questList, "button", "group" + (closedOpen ? " open" : ""), `Сданы по логам: ${done.length}`);
      head.title = "Сданные и проваленные по логам игры и те, что идут в цепочке раньше взятых. На карте их не видно; если программа ошиблась, включите задание флажком";
      head.addEventListener("click", () => {
        closedOpen = !closedOpen;
        renderQuestList();
      });
      if (closedOpen) for (const t of done) addTask(t);
    }
    questList.scrollTop = top;
  }

  function addTask(t) {
    const on = isOn(t);
    const box = add(questList, "div", "task" + (on ? "" : " off"));
    const lab = add(box, "label");
    const cb = add(lab, "input");
    cb.type = "checkbox";
    cb.checked = on;
    cb.addEventListener("change", () => {
      setOn(t, cb.checked);
      box.classList.toggle("off", !cb.checked);
      saveTasks();
    });
    const name = add(lab, "span", "name", t.Name);
    const st = questStatus[t.ID];
    if (st) add(name, "span", "st " + st, QUEST_STATUS[st]);
    const meta = [t.Trader, t.Kappa ? "Каппа" : ""].filter(Boolean).join(" · ");
    if (meta) add(box, "div", "meta", meta);
    for (const o of t.Objectives) {
      const p = o.Zones[0] || o.Points[0];
      const row = add(box, "div", "obj" + (o.Optional ? " opt" : "") + (p ? " lnk" : ""), o.Text + (o.Optional ? " (необяз.)" : ""));
      if (p) {
        row.title = "Показать на карте";
        row.addEventListener("click", () => TMap.showPoint(p.PX, p.PY, p.Layer));
      }
    }
  }

  function saveTasks() {
    applyQuests();
    go().SetHiddenTasks([...hiddenTasks]).catch(console.error);
    go().SetShownTasks([...shownTasks]).catch(console.error);
  }

  // «Все» и «Ничего» — для заданий, видных в списке (с учётом поиска и свёрнутой группы)
  $("#quests-all").addEventListener("click", () => {
    for (const t of visible()) setOn(t, true);
    saveTasks();
  });
  $("#quests-none").addEventListener("click", () => {
    for (const t of visible()) setOn(t, false);
    saveTasks();
  });
  questQ.addEventListener("input", renderQuestList);

  function loadQuestStatus() {
    return go().GetQuestStatus().then((s) => {
      questStatus = s || {};
      applyQuests();
    }).catch(console.error);
  }

  // --- вид карты ---
  let busy = false, again = false;
  async function loadView() {
    if (busy) { again = true; return; }
    busy = true;
    try {
      do { again = false; await updateView(); } while (again);
    } catch (e) {
      console.error(e);
    } finally {
      busy = false;
    }
  }

  async function updateView() {
    const v = await go().GetView();
    v.Markers = v.Markers || [];
    v.Layers = v.Layers || [];
    if (!v.Supported) {
      view = null;
      mapID = null;
      viewError = "";
      TMap.clear();
      dropContent();
      showMessage();
      showNearest();
      return;
    }
    if (v.MapID !== mapID) {
      let text;
      try {
        text = await go().GetSVG(v.MapID);
      } catch (e) {
        view = null;
        mapID = null;
        viewError = "Не удалось загрузить карту: " + e;
        TMap.clear();
        dropContent();
        showMessage();
        showNearest();
        return;
      }
      viewError = "";
      mapID = v.MapID;
      shotCount = 0;
      $("#map").hidden = false;
      $("#msg").hidden = true;
      TMap.setSVG(text, v.Rect, v.Layers); // сбрасывает и метки
      dropContent();
      buildFloors(v.Layers);
      selectFloor(v.Layers.length ? v.Layers[0].ID : "");
    }
    if (!(await loadContent(v))) {
      again = true;
      return;
    }
    view = v;
    TMap.render(v, side);
    applyFilters();
    showNearest();
    const shots = v.Markers.filter((m) => m.Kind === "shot");
    // новый скрин — показать этаж, на котором он сделан, и при слежении удержать его в кадре
    if (shots.length > shotCount) {
      const last = shots[shots.length - 1];
      selectFloor(last.Layer);
      if ($("#follow").checked) TMap.keepInView(last.PX, last.PY);
    }
    shotCount = shots.length;
    $("#center").disabled = shots.length === 0;
    $("#fit").disabled = false;
  }

  // ошибка подложки живёт до следующей удачной загрузки: обновления статуса её не затирают
  let viewError = "";
  function showMessage() {
    $("#map").hidden = true;
    $("#msg").hidden = false;
    $("#msg").textContent = viewError || (snapshot && snapshot.Message) || "Ждём загрузки карты в игре";
    $("#center").disabled = true;
    $("#fit").disabled = true;
    buildFloors([]);
  }

  $("#fit").addEventListener("click", () => TMap.fit());

  $("#center").addEventListener("click", () => {
    const shots = view ? view.Markers.filter((m) => m.Kind === "shot") : [];
    if (!shots.length) return;
    TMap.centerOn(shots[shots.length - 1].PX, shots[shots.length - 1].PY);
    $("#follow").checked = true;
  });

  // --- ручной выбор карты ---
  const mapPick = $("#map-pick");
  let filling = null;

  // список заполняется, когда данные карт уже есть (при первом запуске их качают на старте)
  function fillMapPick() {
    if (mapPick.options.length > 1 || filling) return filling || Promise.resolve();
    filling = go().GetMaps().then((maps) => {
      for (const m of maps || []) {
        const o = new Option(m.Name, m.Scene);
        o.dataset.id = m.ID;
        mapPick.add(o);
      }
      syncMapPick();
    }).finally(() => (filling = null));
    return filling;
  }

  function syncMapPick() {
    const s = snapshot || {};
    const o = s.Manual ? [...mapPick.options].find((x) => x.dataset.id === s.MapID) : null;
    mapPick.value = o ? o.value : "";
  }

  // не ждать тика бэкенда (до секунды): снимок и вид — сразу
  mapPick.addEventListener("change", async () => {
    try {
      await go().SelectMap(mapPick.value);
      snapshot = await go().GetSnapshot();
      await updateStatus();
      await loadView();
    } catch (e) {
      console.error(e);
    }
  });

  // --- статусная строка ---
  function fmtDate(iso) {
    const d = new Date(iso);
    if (isNaN(d) || d.getFullYear() < 2000) return "";
    return d.toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  }

  // --- часы Таркова и таймер рейда ---
  // Время в Таркове идёт в 7 раз быстрее реального и по Москве (UTC+3); вторые часы — на 12 часов
  // позже (их выбирают при входе в рейд). На Заводе время стоит: днём 15:28, ночью 03:28.
  const HOUR = 3600e3;
  const FIXED_TIME = { factory: "15:28", "night-factory": "03:28" };
  const two = (n) => String(n).padStart(2, "0");
  function tarkovTime(ms, late) {
    const t = (ms * 7 + 3 * HOUR + (late ? 12 * HOUR : 0)) % (24 * HOUR);
    return two(Math.floor(t / HOUR)) + ":" + two(Math.floor((t % HOUR) / 60e3));
  }
  const when = (iso) => { const t = Date.parse(iso); return t > 0 ? t : 0; }; // нулевое время Go — 0001 год

  // ближайший выход своей стороны или совместный — по прямой от последнего скрина рейда
  function showNearest() {
    const near = $("#near");
    near.replaceChildren();
    let best = null;
    for (const m of view ? view.Markers : []) {
      if (m.Kind === "extract" && m.Dist >= 0 && (m.Faction === side || m.Faction === "shared") && (!best || m.Dist < best.Dist)) best = m;
    }
    if (!best) return;
    const b = document.createElement("b");
    b.textContent = `${best.Name}${best.Paid ? " ₽" : ""}${best.Switch ? " ⚡" : ""} — ${TMap.meters(best.Dist)}`;
    near.title = "Ближайший выход вашей стороны или совместный: по прямой от последнего скрина";
    near.append("ближайший выход ", b, " · ");
  }

  function tick() {
    const s = snapshot || {}, now = Date.now(), clock = $("#clock");
    clock.replaceChildren();
    const tt = document.createElement("span");
    tt.textContent = FIXED_TIME[s.MapID] || tarkovTime(now, false) + " / " + tarkovTime(now, true);
    tt.title = FIXED_TIME[s.MapID] ? "Время в Таркове: на Заводе оно не идёт" : "Время в Таркове: дневной и ночной рейд";
    clock.append(tt);
    const start = when(s.RaidStart);
    if (start && !when(s.RaidEnd) && s.RaidMinutes > 0) {
      const left = Math.round((start + s.RaidMinutes * 60e3 - now) / 1000), r = document.createElement("b");
      r.textContent = left > 0 ? `до конца рейда ${Math.floor(left / 60)}:${two(left % 60)}` : "время рейда вышло";
      r.className = left > 300 ? "" : "warn";
      r.title = `Рейд на этой карте — ${s.RaidMinutes} мин; отсчёт от начала рейда в логе игры`;
      clock.append(" · ", r);
    }
    clock.append(" · ");
  }
  setInterval(tick, 1000);

  async function updateStatus() {
    const s = snapshot || {};
    const [p, updated] = await Promise.all([go().GetPaths(), go().GetDataUpdated()]);
    tick();
    const st = $("#status-main");
    st.replaceChildren();
    const add = (text, cls, title) => {
      if (st.childNodes.length) st.append(" · ");
      const n = document.createElement(cls === "b" ? "b" : "span");
      if (cls && cls !== "b") n.className = cls;
      if (title) n.title = title;
      n.textContent = text;
      st.appendChild(n);
    };
    if (MODE[s.Mode]) add(MODE[s.Mode], "b");
    if (s.MapName) add(s.MapName, "b");
    if (s.Manual) add("выбрана вручную");
    syncMapPick();
    fillMapPick().catch(console.error);
    if (s.LastShot) add("последний скрин " + s.LastShot);
    add(p.GameFound ? "игра найдена" : "игра не найдена", p.GameFound ? "" : "bad", p.Game || "путь не задан");
    add(p.ShotsFound ? "скрины найдены" : "скрины не найдены", p.ShotsFound ? "" : "bad", p.Shots || "путь не задан");
    const d = fmtDate(updated);
    add(d ? "данные от " + d : "данных нет", d ? "" : "bad");
    if (s.Message) add(s.Message, "bad");
    $("#data-date").textContent = d ? "Данные от " + d : "Данных нет";
    if (!view) showMessage();
  }

  // --- окно «Слои и настройки»: справа над картой, без затемнения ---
  const panel = $("#panel");
  function selectTab(name) {
    document.querySelectorAll(".ptab").forEach((t) => {
      t.classList.toggle("active", t.dataset.tab === name);
      t.setAttribute("aria-selected", t.dataset.tab === name);
    });
    document.querySelectorAll(".ppane").forEach((p) => p.classList.toggle("active", p.dataset.pane === name));
    if (name === "app") fillSettings().catch(console.error);
    try { localStorage.setItem("panelTab", name); } catch (e) { /* без хранилища — не запоминаем */ }
  }
  function openPanel(on) {
    panel.hidden = !on;
    $("#open-panel").classList.toggle("primary", !on);
  }
  document.querySelectorAll(".ptab").forEach((t) => t.addEventListener("click", () => selectTab(t.dataset.tab)));
  $("#open-panel").addEventListener("click", () => openPanel(panel.hidden));
  $("#close-panel").addEventListener("click", () => openPanel(false));
  // Esc закрывает сначала карточку метки (это делает map.js), а окно — когда карточки нет
  addEventListener("keydown", (e) => {
    const typing = e.target.matches && e.target.matches("input[type=search], input:not([type])"); // Esc в поле — очистить поле
    if (e.key === "Escape" && $("#card").hidden && !typing) openPanel(false);
  }, true);
  let lastTab = "layers";
  try { lastTab = localStorage.getItem("panelTab") || "layers"; } catch (e) { /* первая вкладка */ }
  selectTab(document.querySelector(`.ptab[data-tab="${lastTab}"]`) ? lastTab : "layers");

  // --- наборы слоёв: флажки под своим названием ---
  let presets = []; // [{Name, Filters}]
  const presetPick = $("#preset-pick");
  const presetName = $("#preset-name");
  const isCurrent = (p) => Object.keys(FILTER_DEFAULTS).every((k) => !!filters[k] === (k in p.Filters ? !!p.Filters[k] : FILTER_DEFAULTS[k]));

  // fillPresets — список вверху и во вкладке «Наборы»; выбран набор, совпадающий с флажками
  function fillPresets() {
    const cur = presets.find(isCurrent);
    presetPick.replaceChildren(new Option(presets.length ? "Свой набор" : "Наборов нет", ""));
    for (const p of presets) presetPick.add(new Option(p.Name, p.Name));
    presetPick.value = cur ? cur.Name : "";
    const list = $("#preset-list");
    list.replaceChildren();
    if (!presets.length) {
      const d = document.createElement("div");
      d.className = "muted";
      d.textContent = "Наборов пока нет. Расставьте флажки во вкладке «Слои» и сохраните их здесь под своим названием.";
      list.appendChild(d);
    }
    for (const p of presets) {
      const row = document.createElement("div");
      row.className = "preset" + (p === cur ? " cur" : "");
      const name = document.createElement("span");
      name.className = "name";
      name.textContent = p.Name;
      const use = document.createElement("button");
      use.textContent = "Выбрать";
      use.addEventListener("click", () => applyPreset(p));
      const del = document.createElement("button");
      del.className = "del";
      del.textContent = "×";
      del.title = "Удалить набор";
      del.addEventListener("click", () => {
        presets = presets.filter((x) => x !== p);
        savePresets();
      });
      row.append(name, use, del);
      list.appendChild(row);
    }
  }

  function applyPreset(p) {
    for (const k in FILTER_DEFAULTS) filters[k] = k in p.Filters ? !!p.Filters[k] : FILTER_DEFAULTS[k];
    applyFilters();
    go().SetFilters(filters).catch(console.error);
    fillPresets();
  }

  function savePresets() {
    fillPresets();
    go().SetPresets(presets).catch(console.error);
  }

  presetPick.addEventListener("change", () => {
    const p = presets.find((x) => x.Name === presetPick.value);
    if (p) applyPreset(p);
  });
  $("#preset-save").addEventListener("click", () => {
    const name = presetName.value.trim();
    const res = $("#preset-result");
    if (!name) {
      res.textContent = "Введите название набора";
      return;
    }
    const p = { Name: name, Filters: { ...filters } };
    const i = presets.findIndex((x) => x.Name === name);
    if (i >= 0) presets[i] = p;
    else presets.push(p);
    res.textContent = i >= 0 ? `Набор «${name}» обновлён` : `Набор «${name}» сохранён`;
    presetName.value = "";
    savePresets();
  });
  presetName.addEventListener("keydown", (e) => {
    if (e.key === "Enter") $("#preset-save").click();
  });

  // --- вкладка «Настройки» ---
  async function fillSettings() {
    const [st, p] = await Promise.all([go().GetSettings(), go().GetPaths()]);
    $("#game-dir").value = st.GameDir || "";
    $("#shots-dir").value = st.ShotsDir || "";
    $("#game-dir").placeholder = "авто: " + (p.DetectedGame || "не найдено");
    $("#shots-dir").placeholder = "авто: " + (p.DetectedShots || "не найдено");
    $("#settings-result").textContent = "";
  }
  $("#save-paths").addEventListener("click", async () => {
    const res = $("#settings-result");
    try {
      await go().SetPaths($("#game-dir").value, $("#shots-dir").value);
      const p = await go().GetPaths();
      res.textContent = `Игра: ${p.GameFound ? "найдена" : "не найдена"} · скрины: ${p.ShotsFound ? "найдены" : "не найдены"}`;
      updateStatus().catch(console.error);
    } catch (e) {
      res.textContent = "Ошибка: " + e;
    }
  });

  // --- запуск ---
  window.addEventListener("load", async () => {
    go().GetVersion().then((v) => ($("#version").textContent = "Tarkov Map " + v)).catch(console.error);
    try {
      const st = await go().GetSettings();
      side = st.Side === "scav" ? "scav" : "pmc";
      // только известные ключи: устаревшие (например, прежний "route") отбрасываются
      const saved = st.Filters || {};
      for (const k in FILTER_DEFAULTS) filters[k] = k in saved ? !!saved[k] : FILTER_DEFAULTS[k];
      lootQ.value = st.LootQuery || "";
      hiddenTasks = new Set(st.HiddenTasks || []);
      shownTasks = new Set(st.ShownTasks || []);
      presets = (st.Presets || []).map((p) => ({ Name: p.Name, Filters: p.Filters || {} }));
    } catch (e) {
      console.error(e);
    }
    applySide();
    applyFilters();
    fillPresets();
    window.runtime.EventsOn("snapshot", (s) => {
      snapshot = s;
      updateStatus().catch(console.error);
    });
    window.runtime.EventsOn("view", () => loadView());
    window.runtime.EventsOn("quests", () => loadQuestStatus());
    await loadQuestStatus();
    snapshot = await go().GetSnapshot();
    await loadView();
    await updateStatus();
  });
})();
