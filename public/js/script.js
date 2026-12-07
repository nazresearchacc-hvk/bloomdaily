(async () => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  let currentUser = null;
  let STORAGE_KEY = "bloom-cycle-calendar-v1";
  let AI_HISTORY_KEY = "bloom-ai-chat-v1";

  function setAuthMode(mode) {
    const signup = mode === "signup";
    $("signupForm").hidden = !signup;
    $("loginForm").hidden = signup;
    $("showSignup").classList.toggle("active", signup);
    $("showLogin").classList.toggle("active", !signup);
    $("authTitle").textContent = signup ? "Welcome to your softer space." : "Welcome back to Bloom.";
    $("authIntro").textContent = signup ? "Create your Bloom account. We'll personalize your space in the next step." : "Sign in to return to your personal Bloom space.";
    $("authStatus").textContent = "";
    $("authStatus").classList.remove("success");
  }

  async function authRequest(url, body) {
    const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin", body: JSON.stringify(body) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "Unable to complete that request.");
    return data;
  }

  async function requireAccount() {
    const screen = $("authScreen");
    const onboarding = $("onboardingScreen");
    const app = $("appShell");
    const params = new URLSearchParams(location.search);
    if (params.has("auth_error")) {
      history.replaceState({}, "", location.pathname);
      $("authStatus").textContent = "Google sign-in couldn't be completed. Please try again.";
    }
    try {
      const response = await fetch("/api/auth/me", { credentials: "same-origin" });
      const data = await response.json();
      if (response.ok && data.user) currentUser = data.user;
    } catch (_) { /* Show the account screen; API errors appear when the user submits. */ }

    if (!currentUser) {
      screen.hidden = false; onboarding.hidden = true; app.hidden = true;
      if (window.lucide) lucide.createIcons();
      await new Promise(resolve => {
        const finish = user => { currentUser = user; resolve(); };
        $("showSignup").addEventListener("click", () => setAuthMode("signup"));
        $("showLogin").addEventListener("click", () => setAuthMode("login"));
        $("googleSignupBtn").addEventListener("click", () => { location.href = "/api/auth/google"; });
        $("googleLoginBtn").addEventListener("click", () => { location.href = "/api/auth/google"; });
        $("signupForm").addEventListener("submit", async event => {
          event.preventDefault();
          const password = $("signupPassword").value;
          if (password !== $("signupConfirm").value) { $("authStatus").textContent = "Your passwords do not match."; return; }
          const button = $("signupSubmit"); button.disabled = true; button.textContent = "Creating your account…";
          try {
            const data = await authRequest("/api/auth/register", { email: $("signupEmail").value.trim(), password });
            finish(data.user);
          } catch (error) { $("authStatus").textContent = error.message; }
          finally { button.disabled = false; button.innerHTML = 'Create account <i data-lucide="arrow-right"></i>'; if (window.lucide) lucide.createIcons(); }
        });
        $("loginForm").addEventListener("submit", async event => {
          event.preventDefault(); const button = $("loginSubmit"); button.disabled = true; button.textContent = "Signing in…";
          try { const data = await authRequest("/api/auth/login", { email: $("loginEmail").value.trim(), password: $("loginPassword").value }); finish(data.user); }
          catch (error) { $("authStatus").textContent = error.message; }
          finally { button.disabled = false; button.innerHTML = 'Sign in <i data-lucide="arrow-right"></i>'; if (window.lucide) lucide.createIcons(); }
        });
      });
    }

    if (!currentUser.onboardingCompleted) {
      screen.hidden = true; app.hidden = true; onboarding.hidden = false;
      $("onboardingName").value = currentUser.name || "";
      if (window.lucide) lucide.createIcons();
      await new Promise(resolve => {
        $("onboardingForm").addEventListener("submit", async event => {
          event.preventDefault(); const button = $("onboardingSubmit"); button.disabled = true; button.textContent = "Saving your space…";
          try {
            const data = await authRequest("/api/onboarding", { name: $("onboardingName").value.trim(), focus: $("onboardingFocus").value });
            currentUser = data.user; resolve();
          } catch (error) { $("onboardingStatus").textContent = error.message; }
          finally { button.disabled = false; button.innerHTML = 'Continue to Bloom <i data-lucide="arrow-right"></i>'; if (window.lucide) lucide.createIcons(); }
        });
      });
    }

    const legacyCycleKey = "bloom-cycle-calendar-v1";
    const legacyAiKey = "bloom-ai-chat-v1";
    STORAGE_KEY = `bloom-cycle-calendar-v1:${currentUser.id}`;
    AI_HISTORY_KEY = `bloom-ai-chat-v1:${currentUser.id}`;
    if (!localStorage.getItem(STORAGE_KEY) && localStorage.getItem(legacyCycleKey)) {
      localStorage.setItem(STORAGE_KEY, localStorage.getItem(legacyCycleKey)); localStorage.removeItem(legacyCycleKey);
    }
    if (!localStorage.getItem(AI_HISTORY_KEY) && localStorage.getItem(legacyAiKey)) {
      localStorage.setItem(AI_HISTORY_KEY, localStorage.getItem(legacyAiKey)); localStorage.removeItem(legacyAiKey);
    }
    // Restore the account's latest cloud copy before the app reads local state.
    try {
      const cloudResponse = await fetch("/api/data", { credentials: "same-origin" });
      if (cloudResponse.ok) {
        const cloud = await cloudResponse.json();
        if (cloud.data && Object.keys(cloud.data).length) localStorage.setItem(STORAGE_KEY, JSON.stringify(cloud.data));
        else if (localStorage.getItem(STORAGE_KEY)) {
          await fetch("/api/data", { method: "PUT", headers: { "Content-Type": "application/json" }, credentials: "same-origin", body: JSON.stringify({ data: JSON.parse(localStorage.getItem(STORAGE_KEY)) }) });
        }
      }
    } catch (error) { console.warn("Cloud sync unavailable; using this device's cached copy.", error); }
    screen.hidden = true; onboarding.hidden = true; app.hidden = false;
    const displayName = currentUser.name || currentUser.email.split("@")[0] || "Bloom member";
    $("sidebarName").textContent = displayName;
    $("sidebarAvatar").textContent = displayName.charAt(0).toUpperCase();
    $("profileBtn").textContent = displayName.charAt(0).toUpperCase();
    $("personalGreeting").textContent = `${displayName.split(/\s+/)[0]}'s cycle,`;
    $("logoutBtn").addEventListener("click", async () => {
      if (!confirm("Sign out of your Bloom account? Your synced data will remain in your account.")) return;
      try { await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" }); } catch (_) {}
      location.reload();
    });
  }

  await requireAccount();
  let today = dateOnly(new Date());
  let state = loadState();
  let visibleMonth = new Date(today.getFullYear(), today.getMonth(), 1);
  let selectedDate = new Date(today);
  let toastTimer;

  function dateOnly(date) { return new Date(date.getFullYear(), date.getMonth(), date.getDate()); }
  function parseDate(value) {
    if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const [y, m, d] = value.split("-").map(Number);
    const date = new Date(y, m - 1, d);
    return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d ? date : null;
  }
  function dateKey(date) { return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`; }
  function addDays(date, days) { const result = new Date(date); result.setDate(result.getDate() + days); return dateOnly(result); }
  function daysBetween(a, b) { return Math.round((dateOnly(b) - dateOnly(a)) / 86400000); }
  function formatDate(date, options = { month: "short", day: "numeric", year: "numeric" }) { return date.toLocaleDateString(undefined, options); }
  function loadState() {
    const empty = { settings: null, periodStarts: [], periodLengths: {}, logs: {} };
    try {
      const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
      if (!parsed || typeof parsed !== "object") return empty;
      return {
        settings: parsed.settings && typeof parsed.settings === "object" ? parsed.settings : null,
        periodStarts: Array.isArray(parsed.periodStarts) ? parsed.periodStarts.filter(v => parseDate(v)) : [],
        periodLengths: parsed.periodLengths && typeof parsed.periodLengths === "object" ? parsed.periodLengths : {},
        logs: parsed.logs && typeof parsed.logs === "object" ? parsed.logs : {}
      };
    } catch (error) { console.warn("Could not read Bloom data", error); return empty; }
  }
  let cloudSaveTimer = null;
  function saveState() {
    try {
      const snapshot = JSON.stringify(state);
      localStorage.setItem(STORAGE_KEY, snapshot);
      clearTimeout(cloudSaveTimer);
      cloudSaveTimer = setTimeout(async () => {
        try {
          const response = await fetch("/api/data", { method: "PUT", headers: { "Content-Type": "application/json" }, credentials: "same-origin", body: JSON.stringify({ data: JSON.parse(snapshot) }) });
          if (!response.ok) showToast("Saved on this device; cloud sync needs attention.");
        } catch (_) { showToast("Saved on this device; cloud sync is temporarily unavailable."); }
      }, 650);
      return true;
    } catch (error) { showToast("Could not save. Browser storage may be unavailable or full."); return false; }
  }
  function settings() { return { cycleLength: Number(state.settings?.cycleLength) || 28, periodLength: Number(state.settings?.periodLength) || 5 }; }
  function sortedStarts() { return [...new Set(state.periodStarts)].filter(v => parseDate(v)).sort(); }
  function startsAsDates() { return sortedStarts().map(parseDate); }
  function latestStart() { const starts = startsAsDates(); return starts.length ? starts[starts.length - 1] : null; }

  // Use the median of up to the last six valid observed cycle intervals. A median
  // is less distorted by one unusually short or long cycle than a simple mean.
  function cycleIntervals() {
    const starts = startsAsDates();
    const gaps = [];
    for (let i = 1; i < starts.length; i++) {
      const gap = daysBetween(starts[i - 1], starts[i]);
      if (gap >= 15 && gap <= 60) gaps.push(gap);
    }
    return gaps.slice(-6);
  }
  function median(values) {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
  }
  function averageCycleLength() { return median(cycleIntervals()) || settings().cycleLength; }
  function averagePeriodLength() {
    const values = sortedStarts().map(key => Number(state.periodLengths[key])).filter(n => Number.isInteger(n) && n >= 1 && n <= 15);
    return median(values) || settings().periodLength;
  }
  function cycleAnchorForToday() {
    const last = latestStart();
    if (!last) return null;
    const length = averageCycleLength();
    if (last > today) return last;
    const elapsed = daysBetween(last, today);
    return addDays(last, Math.floor(elapsed / length) * length);
  }
  function nextPredictedStart() {
    const last = latestStart();
    if (!last) return null;
    const length = averageCycleLength();
    let candidate = addDays(last, length);
    while (candidate <= today) candidate = addDays(candidate, length);
    return candidate;
  }
  function recordedPeriodOn(date) {
    return sortedStarts().some(key => {
      const start = parseDate(key);
      const duration = Number(state.periodLengths[key]) || settings().periodLength;
      return date >= start && date < addDays(start, duration);
    });
  }
  function cycleInfo(date) {
    const starts = startsAsDates();
    if (!starts.length) return { cycleDay: null, type: "unknown", start: null, next: null, ovulation: null, fertileStart: null, fertileEnd: null };
    let anchor = null;
    starts.forEach(start => { if (start <= date) anchor = start; });
    // Before the first recorded period there is no reliable cycle-day reference.
    if (!anchor && date < starts[0]) return { cycleDay: null, type: "unknown", start: null, next: null, ovulation: null, fertileStart: null, fertileEnd: null };
    if (date > latestStart()) {
      const length = averageCycleLength();
      const elapsed = daysBetween(latestStart(), date);
      anchor = addDays(latestStart(), Math.floor(elapsed / length) * length);
    }
    const length = averageCycleLength();
    const next = addDays(anchor, length);
    const ovulation = addDays(next, -14);
    const fertileStart = addDays(ovulation, -5);
    const fertileEnd = addDays(ovulation, 1);
    const cycleDay = daysBetween(anchor, date) + 1;
    let type = "cycle";
    if (recordedPeriodOn(date)) type = "period";
    else if (date >= fertileStart && date <= fertileEnd) type = dateKey(date) === dateKey(ovulation) ? "ovulation" : "fertile";
    // Future period predictions are estimates only; do not label extrapolated past days as actual bleeding.
    if (anchor > latestStart() && date >= anchor && date < addDays(anchor, averagePeriodLength())) type = "predicted";
    return { cycleDay, type, start: anchor, next, ovulation, fertileStart, fertileEnd };
  }
  function typeLabel(type) {
    return ({ period: "Recorded period", predicted: "Predicted period", fertile: "Estimated fertile window", ovulation: "Estimated ovulation", cycle: "Cycle day", unknown: "No cycle data" })[type] || "Cycle day";
  }
  function showToast(message) {
    const toast = $("toast"); if (!toast) return;
    toast.textContent = message; toast.classList.add("show"); clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove("show"), 2600);
  }
  function openModal() {
    const modal = $("setupModal"); modal.classList.add("open"); modal.setAttribute("aria-hidden", "false");
    const last = latestStart(); $("lastPeriod").value = last ? dateKey(last) : dateKey(today);
    $("cycleLengthInput").value = settings().cycleLength; $("periodLengthInput").value = settings().periodLength;
    setTimeout(() => $("lastPeriod").focus(), 50);
  }
  function closeModal() { $("setupModal").classList.remove("open"); $("setupModal").setAttribute("aria-hidden", "true"); }

  function renderDashboard() {
    const anchor = cycleAnchorForToday();
    if (!anchor) {
      $("cycleDay").textContent = "—"; $("cycleStatus").textContent = "Add your most recent period start to begin.";
      $("cycleProgress").style.width = "0%"; $("cycleProgressLabel").textContent = "—";
      $("nextPeriod").textContent = "—"; $("periodCountdown").textContent = "Awaiting cycle information";
      $("ovulationDate").textContent = "—"; $("ovulationCountdown").textContent = "Add cycle details to see an estimate.";
      $("periodLength").textContent = "—"; return;
    }
    const cycleDay = daysBetween(anchor, today) + 1;
    const length = averageCycleLength();
    const next = nextPredictedStart();
    const ovulation = addDays(next, -14);
    const untilNext = daysBetween(today, next);
    const untilOvulation = daysBetween(today, ovulation);
    $("cycleDay").textContent = cycleDay;
    $("cycleStatus").textContent = recordedPeriodOn(today) ? "Your recorded period is underway." : "Every phase is part of your rhythm.";
    $("cycleProgress").style.width = `${Math.min(100, cycleDay / length * 100)}%`;
    $("cycleProgressLabel").textContent = `${Math.min(cycleDay, length)} of ${length} days`;
    $("nextPeriod").textContent = formatDate(next, { month: "short", day: "numeric" });
    $("periodCountdown").textContent = `Estimated in ${untilNext} day${untilNext === 1 ? "" : "s"}`;
    $("ovulationDate").textContent = formatDate(ovulation, { month: "short", day: "numeric" });
    $("ovulationCountdown").textContent = untilOvulation > 0 ? `About ${untilOvulation} days away` : untilOvulation === 0 ? "Estimated for today" : "Estimated date has passed";
    $("periodLength").textContent = `${averagePeriodLength()} days`;
  }
  function renderCalendar() {
    const year = visibleMonth.getFullYear(), month = visibleMonth.getMonth();
    $("monthTitle").textContent = visibleMonth.toLocaleDateString(undefined, { month: "long", year: "numeric" });
    $("calendarMonthShort").textContent = $("monthTitle").textContent;
    const firstDay = new Date(year, month, 1).getDay(), daysInMonth = new Date(year, month + 1, 0).getDate();
    const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    let html = weekdays.map(day => `<div class="weekday">${day}</div>`).join("");
    for (let i = 0; i < firstDay; i++) html += '<div class="calendar-day empty"></div>';
    for (let day = 1; day <= daysInMonth; day++) {
      const date = new Date(year, month, day), info = cycleInfo(date), key = dateKey(date);
      const classes = ["calendar-day"];
      if (info.type !== "unknown") classes.push(info.type);
      if (key === dateKey(today)) classes.push("today");
      if (key === dateKey(selectedDate)) classes.push("selected");
      if (state.logs[key]) classes.push("has-log");
      html += `<button type="button" class="${classes.join(" ")}" data-date="${key}" aria-label="${formatDate(date, { month: "long", day: "numeric", year: "numeric" })}, ${typeLabel(info.type)}"><span>${day}</span>${state.logs[key] ? '<span class="day-marker" aria-label="Has journal entry"></span>' : ""}</button>`;
    }
    const trailing = (7 - (firstDay + daysInMonth) % 7) % 7;
    for (let i = 0; i < trailing; i++) html += '<div class="calendar-day empty"></div>';
    $("calendarGrid").innerHTML = html;
    $("calendarGrid").querySelectorAll("button[data-date]").forEach(button => button.addEventListener("click", () => {
      selectedDate = parseDate(button.dataset.date); renderCalendar(); renderSelectedDay(); loadJournalForSelectedDate();
    }));
    if (window.lucide) lucide.createIcons();
  }
  function renderSelectedDay() {
    const info = cycleInfo(selectedDate), key = dateKey(selectedDate);
    $("selectedDate").textContent = formatDate(selectedDate, { weekday: "long", month: "long", day: "numeric" });
    $("selectedStatus").textContent = typeLabel(info.type);
    $("selectedCycleDay").textContent = info.cycleDay ? `Day ${info.cycleDay}` : "—";
    $("selectedPeriod").textContent = info.type === "period" ? "Recorded" : info.type === "predicted" ? "Predicted" : "No";
    $("selectedFertile").textContent = ["fertile", "ovulation"].includes(info.type) ? "Estimated yes" : "No";
    $("selectedLog").textContent = state.logs[key] ? "Saved" : "Not logged";
    $("trackingDate").textContent = formatDate(selectedDate, { weekday: "long", month: "long", day: "numeric", year: "numeric" });
  }
  function loadJournalForSelectedDate() {
    const log = state.logs[dateKey(selectedDate)] || {};
    document.querySelectorAll('input[name="mood"]').forEach(input => input.checked = input.value === log.mood);
    document.querySelectorAll('input[name="flow"]').forEach(input => input.checked = input.value === log.flow);
    document.querySelectorAll('input[name="symptoms"]').forEach(input => input.checked = (log.symptoms || []).includes(input.value));
    $("notes").value = log.notes || "";
    $("saveMessage").textContent = state.logs[dateKey(selectedDate)] ? "You have a saved entry for this day." : "";
  }
  function renderInsights() {
    const starts = sortedStarts();
    const intervals = cycleIntervals();
    $("averageCycle").textContent = intervals.length ? `${averageCycleLength()} days` : starts.length === 1 ? `${settings().cycleLength} days (your setting)` : "—";
    $("periodHistoryCount").textContent = starts.length;
    $("entryCount").textContent = Object.keys(state.logs).length;
    const list = $("historyList");
    if (!starts.length) list.innerHTML = '<p class="empty-state">No period records yet. Add your first period start date above.</p>';
    else list.innerHTML = starts.slice().reverse().map(key => {
      const date = parseDate(key), duration = Number(state.periodLengths[key]) || settings().periodLength;
      return `<div class="history-item"><div class="history-date"><span class="history-date-icon"><i data-lucide="calendar-heart"></i></span><div><strong>${formatDate(date, { month: "long", day: "numeric", year: "numeric" })}</strong><small>Period start recorded</small></div></div><span class="history-duration">${duration} days</span><div class="history-actions"><button class="history-action" type="button" data-edit-period="${key}">Edit</button><button class="history-action" type="button" data-delete-period="${key}">Delete</button></div></div>`;
    }).join("");
    list.querySelectorAll("[data-edit-period]").forEach(button => button.addEventListener("click", () => editPeriod(button.dataset.editPeriod)));
    list.querySelectorAll("[data-delete-period]").forEach(button => button.addEventListener("click", () => deletePeriod(button.dataset.deletePeriod)));
    if (window.lucide) lucide.createIcons();
  }
  function renderAll() {
    today = dateOnly(new Date());
    renderDashboard(); renderCalendar(); renderSelectedDay(); loadJournalForSelectedDate(); renderInsights();
    $("todayLabel").textContent = formatDate(today, { weekday: "short", month: "short", day: "numeric" });
    if ($("welcomeEyebrow")) $("welcomeEyebrow").textContent = `${formatDate(today, { weekday: "long" }).toUpperCase()}, YOUR MOMENT TO CHECK IN`;
  }
  function saveSetup(event) {
    event.preventDefault();
    const start = parseDate($("lastPeriod").value), cycleLength = Number($("cycleLengthInput").value), periodLength = Number($("periodLengthInput").value);
    if (!start || start > today) return showToast("Choose a valid period start date no later than today.");
    if (!Number.isInteger(cycleLength) || cycleLength < 15 || cycleLength > 60) return showToast("Cycle length must be between 15 and 60 days.");
    if (!Number.isInteger(periodLength) || periodLength < 1 || periodLength > 15) return showToast("Period duration must be between 1 and 15 days.");
    state.settings = { cycleLength, periodLength };
    const key = dateKey(start);
    if (!state.periodStarts.includes(key)) state.periodStarts.push(key);
    state.periodLengths[key] = periodLength;
    if (!saveState()) return;
    $("periodStartInput").value = key; $("periodDurationInput").value = periodLength;
    selectedDate = new Date(today); visibleMonth = new Date(today.getFullYear(), today.getMonth(), 1);
    closeModal(); renderAll(); showToast("Your cycle settings have been saved.");
  }
  function recordPeriod(event) {
    event.preventDefault();
    const start = parseDate($("periodStartInput").value), duration = Number($("periodDurationInput").value);
    if (!start || start > today) return showToast("Choose a valid period start date no later than today.");
    if (!Number.isInteger(duration) || duration < 1 || duration > 15) return showToast("Duration must be between 1 and 15 days.");
    const key = dateKey(start);
    if (!state.periodStarts.includes(key)) state.periodStarts.push(key);
    state.periodLengths[key] = duration;
    if (!saveState()) return;
    selectedDate = start; visibleMonth = new Date(start.getFullYear(), start.getMonth(), 1);
    renderAll(); showToast("Period start recorded.");
  }
  function editPeriod(oldKey) {
    const oldDuration = Number(state.periodLengths[oldKey]) || settings().periodLength;
    const newDate = prompt("Enter the period start date (YYYY-MM-DD):", oldKey);
    if (newDate === null) return;
    const date = parseDate(newDate.trim());
    if (!date || date > today) return showToast("Enter a valid date no later than today, using YYYY-MM-DD.");
    const durationText = prompt("How many days did this period last? (1–15)", String(oldDuration));
    if (durationText === null) return;
    const duration = Number(durationText);
    if (!Number.isInteger(duration) || duration < 1 || duration > 15) return showToast("Duration must be between 1 and 15 days.");
    const newKey = dateKey(date);
    state.periodStarts = state.periodStarts.filter(v => v !== oldKey);
    state.periodStarts.push(newKey); delete state.periodLengths[oldKey]; state.periodLengths[newKey] = duration;
    if (!saveState()) return;
    renderAll(); showToast("Period record updated.");
  }
  function deletePeriod(key) {
    if (!confirm(`Delete the period starting ${key}?`)) return;
    state.periodStarts = state.periodStarts.filter(v => v !== key); delete state.periodLengths[key];
    if (!saveState()) return;
    renderAll(); showToast("Period record deleted.");
  }
  function saveJournal(event) {
    event.preventDefault();
    const mood = document.querySelector('input[name="mood"]:checked')?.value || "";
    const flow = document.querySelector('input[name="flow"]:checked')?.value || "";
    const symptoms = [...document.querySelectorAll('input[name="symptoms"]:checked')].map(input => input.value);
    const notes = $("notes").value.trim(), key = dateKey(selectedDate);
    if (!mood && !flow && !symptoms.length && !notes) delete state.logs[key];
    else state.logs[key] = { mood, flow, symptoms, notes, updatedAt: new Date().toISOString() };
    // Flow logs are journal observations, not authoritative period-start records.
    if (!saveState()) return;
    renderCalendar(); renderSelectedDay(); renderInsights();
    $("saveMessage").textContent = state.logs[key] ? "Saved on this device." : "Empty entry cleared.";
    showToast(state.logs[key] ? "Your daily entry has been saved." : "Entry cleared.");
  }
  function exportData() {
    const payload = { app: "Bloom Cycle Calendar", exportedAt: new Date().toISOString(), ...state };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob), link = document.createElement("a");
    link.href = url; link.download = `bloom-cycle-data-${dateKey(today)}.json`;
    document.body.appendChild(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000); showToast("Your data export has been downloaded.");
  }
  function showSection(sectionId, updateUrl = true) {
    const target = document.getElementById(sectionId);
    if (!target || !target.classList.contains("section-block")) return;

    document.querySelectorAll(".section-block").forEach(section => {
      const isActive = section === target;
      section.classList.toggle("is-active", isActive);
      section.setAttribute("aria-hidden", String(!isActive));
    });

    document.querySelectorAll(".nav-link").forEach(link => {
      const isActive = link.getAttribute("href") === `#${sectionId}`;
      link.classList.toggle("active", isActive);
      if (isActive) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    });

    $("sidebar").classList.remove("open");

    if (updateUrl && window.location.hash !== `#${sectionId}`) {
      history.pushState({ sectionId }, "", `#${sectionId}`);
    }

    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function jumpToToday() {
    selectedDate = new Date(today);
    visibleMonth = new Date(today.getFullYear(), today.getMonth(), 1);
    renderAll();
    showSection("calendar");
  }

  function setupNavigation() {
    document.querySelectorAll('a[href^="#"]').forEach(link => {
      link.addEventListener("click", event => {
        const sectionId = link.getAttribute("href").slice(1);
        if (!document.getElementById(sectionId)?.classList.contains("section-block")) return;
        event.preventDefault();
        showSection(sectionId);
      });
    });

    $("menuBtn").addEventListener("click", () => $("sidebar").classList.toggle("open"));

    document.addEventListener("click", event => {
      if (window.innerWidth <= 850 &&
          !$ ("sidebar").contains(event.target) &&
          !$("menuBtn").contains(event.target)) {
        $("sidebar").classList.remove("open");
      }
    });

    window.addEventListener("popstate", () => {
      const sectionId = window.location.hash.slice(1) || "dashboard";
      showSection(sectionId, false);
    });

    const initialSection = window.location.hash.slice(1) || "dashboard";
    showSection(initialSection, false);
  }

  $("setupForm").addEventListener("submit", saveSetup);
  $("periodForm").addEventListener("submit", recordPeriod);
  $("trackingForm").addEventListener("submit", saveJournal);
  $("prevMonth").addEventListener("click", () => { visibleMonth = new Date(visibleMonth.getFullYear(), visibleMonth.getMonth() - 1, 1); renderCalendar(); });
  $("nextMonth").addEventListener("click", () => { visibleMonth = new Date(visibleMonth.getFullYear(), visibleMonth.getMonth() + 1, 1); renderCalendar(); });
  $("todayBtn")?.addEventListener("click", jumpToToday);
  $("logTodayBtn").addEventListener("click", () => { selectedDate = new Date(today); renderSelectedDay(); loadJournalForSelectedDate(); showSection("tracking"); });
  $("logSelectedBtn").addEventListener("click", () => { loadJournalForSelectedDate(); showSection("tracking"); });
  $("editCycleBtn").addEventListener("click", openModal); $("profileBtn").addEventListener("click", openModal);
  $("closeModalBtn").addEventListener("click", closeModal);
  $("setupModal").addEventListener("click", event => { if (event.target === $("setupModal") && state.settings) closeModal(); });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && state.settings && $("setupModal").classList.contains("open")) closeModal();
  });
  $("exportBtn").addEventListener("click", exportData); setupNavigation();
  $("periodStartInput").value = dateKey(today); $("periodStartInput").max = dateKey(today);
  $("lastPeriod").max = dateKey(today); $("periodDurationInput").value = settings().periodLength;
  renderAll(); if (!state.settings || !state.periodStarts.length) openModal();

  // Bloom AI: conversation is saved only in this browser. Personal cycle context
  // is excluded unless the user checks the consent box for that message.
  let aiHistory = [];
  let aiBusy = false;
  try {
    const savedChat = JSON.parse(localStorage.getItem(AI_HISTORY_KEY) || "[]");
    if (Array.isArray(savedChat)) aiHistory = savedChat.filter(m => m && ["user", "assistant"].includes(m.role) && typeof m.content === "string").slice(-40);
  } catch (_) { aiHistory = []; }
  const aiMessagesEl = $("aiMessages");
  function saveAiHistory() {
    try { localStorage.setItem(AI_HISTORY_KEY, JSON.stringify(aiHistory.slice(-40))); }
    catch (_) { $("aiStatus").textContent = "Chat could not be saved in this browser."; }
  }
  function addAiMessage(role, content, isError = false) {
    const row = document.createElement("div"); row.className = `ai-message ${role}${isError ? " error" : ""}`;
    const bubble = document.createElement("div"); bubble.className = "ai-bubble"; bubble.textContent = content;
    row.appendChild(bubble); aiMessagesEl.appendChild(row); aiMessagesEl.scrollTop = aiMessagesEl.scrollHeight;
  }
  function renderAiHistory() {
    aiMessagesEl.innerHTML = "";
    if (!aiHistory.length) addAiMessage("assistant", "Hi! I'm Bloom AI. You can ask me about menstrual cycles, common symptoms, or how to use your tracker. What would you like to know?");
    else aiHistory.forEach(m => addAiMessage(m.role, m.content));
  }
  function buildAiContext() {
    const starts = sortedStarts();
    const recentLogs = Object.entries(state.logs || {}).sort((a,b) => b[0].localeCompare(a[0])).slice(0, 7).map(([date, log]) => ({ date, mood: log.mood || "", flow: log.flow || "", symptoms: Array.isArray(log.symptoms) ? log.symptoms : [] }));
    return {
      recordedPeriodStartDates: starts.slice(-8),
      cycleLengthEstimateDays: averageCycleLength(),
      usualPeriodLengthDays: settings().periodLength,
      recentJournalEntries: recentLogs
    };
  }
  function setAiBusy(busy) {
    aiBusy = busy; $("aiSendBtn").disabled = busy; $("aiInput").disabled = busy;
    $("aiStatus").textContent = busy ? "Bloom AI is thinking…" : "Enter to send · Shift + Enter for a new line";
  }
  async function sendAiMessage(raw) {
    const content = String(raw || "").trim();
    if (!content || aiBusy) return;
    if (content.length > 2000) { $("aiStatus").textContent = "Please keep messages under 2,000 characters."; return; }
    const userMessage = { role: "user", content };
    aiHistory.push(userMessage); addAiMessage("user", content); saveAiHistory();
    $("aiInput").value = ""; $("aiSuggestions").hidden = true; setAiBusy(true);
    const typing = document.createElement("div"); typing.className = "ai-message assistant"; typing.id = "aiTyping";
    const typingBubble = document.createElement("div"); typingBubble.className = "ai-bubble";
    typingBubble.innerHTML = '<span class="ai-typing" aria-label="Typing"><i></i><i></i><i></i></span>';
    typing.appendChild(typingBubble); aiMessagesEl.appendChild(typing); aiMessagesEl.scrollTop = aiMessagesEl.scrollHeight;
    const payload = {
      messages: aiHistory.slice(-12).map(message => ({
        role: message.role,
        content: message.content.slice(0, 2000)
      })),
      shareContext: $("aiContextConsent").checked
    };
    if (payload.shareContext) payload.cycleContext = buildAiContext();
    try {
      const response = await fetch("/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
      if (typeof data.reply !== "string" || !data.reply.trim()) throw new Error("Bloom AI returned an empty reply. Please try again.");
      aiHistory.push({ role: "assistant", content: data.reply.trim() }); aiHistory = aiHistory.slice(-40); saveAiHistory();
      $("aiTyping")?.remove(); addAiMessage("assistant", data.reply.trim());
    } catch (error) {
      $("aiTyping")?.remove(); addAiMessage("assistant", error.message || "I couldn't connect just now. Please try again.", true);
      $("aiStatus").textContent = "Connection issue — check that the Bloom server is running.";
    } finally { setAiBusy(false); $("aiContextConsent").checked = false; $("aiInput").focus(); }
  }
  $("aiForm").addEventListener("submit", event => { event.preventDefault(); sendAiMessage($("aiInput").value); });
  $("aiInput").addEventListener("keydown", event => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); $("aiForm").requestSubmit(); } });
  $("aiSuggestions").addEventListener("click", event => { const button = event.target.closest(".ai-suggestion"); if (button) sendAiMessage(button.textContent); });
  $("clearAiBtn").addEventListener("click", () => {
    if (!confirm("Clear your Bloom AI conversation saved in this browser?")) return;
    aiHistory = []; saveAiHistory(); renderAiHistory(); $("aiSuggestions").hidden = false; $("aiStatus").textContent = "Conversation cleared.";
  });
  renderAiHistory();
  if (window.lucide) lucide.createIcons();
})();
