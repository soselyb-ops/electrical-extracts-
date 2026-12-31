const STORE_KEY = "workers_local_v2";
const DRIVE_URL_KEY = "workers_gdrive_url_v1";
let state = { workers: [], entries: [] };
let editingEntryId = null;
let isSavingPayment = false;
let storageSource = "memory";
let activeSheetWorkerId = null;
let lastGeneratedPngDataUrl = null;
let lastGeneratedPngName = null;
let lastGeneratedPngBlob = null;

function uid() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}


function normalizePhoneForWa(raw) {
  let digits = String(raw || "").replace(/\D+/g, "");
  if (!digits) return "";
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.startsWith("0") && digits.length >= 10) {
    digits = "218" + digits.slice(1);
  }
  return digits;
}

function sendWorkerWhatsapp() {
  const data = loadData();
  const w = data.workers.find((x) => String(x.id) === String(activeSheetWorkerId));
  if (!w) return showStatus("اختر عاملاً أولاً.", true);

  const phone = normalizePhoneForWa(w.phone);
  if (!phone) {
    return showStatus("أضف رقم واتساب للعامل أولاً لإرساله مباشرة.", true);
  }

  const st = calcStats(w, data.entries);
  const workerEntries = data.entries.filter((e) => String(e.workerId) === String(w.id));
  const dayRows = workerEntries.filter((e) => e.type === "day" || e.type === "overtime" || e.type === "deduction");
  const payRows = workerEntries.filter((e) => e.type === "payment");
  const text = buildWorkerSummaryText(w, st, dayRows, payRows);

  downloadLastPng();
  const waUrl = `https://wa.me/${phone}?text=${encodeURIComponent(text)}`;
  window.open(waUrl, "_blank", "noopener,noreferrer");
  showStatus(`تم تجهيز الكشف وفتح واتساب على ${phone}؛ أرفق صورة PNG المنزّلة إذا أردت.`);
}

function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

function showStatus(msg, isError = false) {
  const el = document.getElementById("statusBanner");
  if (!el) return;
  el.textContent = msg;
  el.className = isError ? "status-banner error" : "status-banner";
}

window.addEventListener("error", (ev) => {
  showStatus(`خطأ: ${ev.message || "غير متوقع"}`, true);
});

function readCookie() {
  try {
    const m = document.cookie.match(/(?:^|; )workers_local_bk=([^;]+)/);
    if (!m) return null;
    return JSON.parse(decodeURIComponent(m[1]));
  } catch {
    return null;
  }
}

function writeCookie(data) {
  try {
    const encoded = encodeURIComponent(JSON.stringify(data));
    if (encoded.length < 3500) {
      document.cookie = `workers_local_bk=${encoded}; max-age=31536000; path=/; SameSite=Lax`;
    }
  } catch {}
}

function loadDriveUrl() {
  try {
    return localStorage.getItem(DRIVE_URL_KEY) || "";
  } catch {
    return "";
  }
}

function saveDriveUrl(url) {
  const clean = String(url || "").trim();
  try {
    localStorage.setItem(DRIVE_URL_KEY, clean);
  } catch {}
  return clean;
}

function extractDriveFileId(url) {
  const s = String(url || "").trim();
  if (!s) return "";
  const m1 = s.match(/\/d\/([a-zA-Z0-9_-]{10,})/);
  if (m1) return m1[1];
  const m2 = s.match(/[?&]id=([a-zA-Z0-9_-]{10,})/);
  if (m2) return m2[1];
  return "";
}

function toDirectDriveDownloadUrl(url) {
  const id = extractDriveFileId(url);
  if (id) return `https://drive.google.com/uc?export=download&id=${id}`;
  return String(url || "").trim();
}

function loadData() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.workers)) {
        state = {
          workers: parsed.workers,
          entries: Array.isArray(parsed.entries) ? parsed.entries : [],
        };
        storageSource = "localStorage";
        return state;
      }
    }
  } catch {}

  const ck = readCookie();
  if (ck && Array.isArray(ck.workers)) {
    state = {
      workers: ck.workers,
      entries: Array.isArray(ck.entries) ? ck.entries : [],
    };
    storageSource = "cookie";
    return state;
  }

  return state;
}

function saveData(next) {
  state = {
    workers: Array.isArray(next.workers) ? next.workers : [],
    entries: Array.isArray(next.entries) ? next.entries : [],
  };

  let savedLocal = false;
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(state));
    savedLocal = true;
    storageSource = "localStorage";
  } catch {
    storageSource = "cookie/memory";
  }

  writeCookie(state);
  if (!savedLocal) {
    showStatus("تعذر الحفظ الدائم في localStorage؛ صدّر JSON للاحتياط.", true);
  }
}

function escapeHtml(str) {
  return String(str || "").replace(/[&<>"']/g, (m) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[m]));
}

function normalizeRates(w) {
  const raw = Array.isArray(w.rateHistory) && w.rateHistory.length
    ? w.rateHistory
    : [{ rate: Number(w.rate) || 0, effectiveDate: w.date || "1970-01-01" }];
  return raw.slice().sort((a, b) => String(a.effectiveDate).localeCompare(String(b.effectiveDate)));
}

function rateForDate(w, dateStr) {
  const hist = normalizeRates(w);
  let active = Number(hist[0]?.rate) || 0;
  for (const item of hist) {
    if (!dateStr || String(item.effectiveDate) <= String(dateStr)) {
      active = Number(item.rate) || 0;
    }
  }
  return active;
}

function calcStats(w, entries) {
  const list = entries.filter((e) => String(e.workerId) === String(w.id));
  let regularDays = 0;
  let overtimeDays = 0;
  let deductionDays = 0;
  let earned = 0;
  let paid = 0;

  for (const e of list) {
    const amt = Number(e.amount) || 0;
    const rate = rateForDate(w, e.date);
    if (e.type === "day") {
      regularDays += amt;
      earned += amt * rate;
    } else if (e.type === "overtime") {
      overtimeDays += amt;
      earned += amt * rate;
    } else if (e.type === "deduction") {
      deductionDays += amt;
      earned -= amt * rate;
    } else if (e.type === "payment") {
      paid += amt;
    }
  }

  return {
    regularDays,
    overtimeDays,
    deductionDays,
    netDays: regularDays + overtimeDays - deductionDays,
    earned,
    paid,
    balance: earned - paid,
    currentRate: rateForDate(w, todayStr()),
  };
}

function mergeImportedPayload(imported) {
  const current = loadData();
  const byName = new Map(current.workers.map((w) => [String(w.name || "").trim().toLowerCase(), w]));

  for (const w of (imported.workers || [])) {
    const key = String(w.name || "").trim().toLowerCase();
    if (key && !byName.has(key)) {
      const nw = { ...w, id: w.id || uid() };
      current.workers.push(nw);
      byName.set(key, nw);
    }
  }

  const existingIds = new Set(current.entries.map((x) => String(x.id)));
  for (const entry of (imported.entries || [])) {
    const target = byName.get(String(entry.workerName || "").trim().toLowerCase());
    const workerId = target ? target.id : entry.workerId;
    const eid = String(entry.id || uid());
    if (workerId && !existingIds.has(eid)) {
      current.entries.push({ ...entry, id: eid, workerId });
      existingIds.add(eid);
    }
  }

  saveData(current);
  render();
}

function render() {
  const data = loadData();
  const workers = data.workers;
  const entries = data.entries;
  const attDate = document.getElementById("attendanceDate").value || todayStr();
  const driveUrl = loadDriveUrl();

  document.getElementById("storageInfo").textContent =
    `العمال: ${workers.length} | القيود: ${entries.length} | الحفظ: ${storageSource}${driveUrl ? " | Drive مرتبط" : ""}`;

  const workerOptions = workers
    .map((w) => `<option value="${escapeHtml(w.id)}">${escapeHtml(w.name)} (${calcStats(w, entries).currentRate}/يوم)</option>`)
    .join("");

  for (const id of ["rateWorkerSelect", "payWorkerSelect"]) {
    const sel = document.getElementById(id);
    const prev = sel.value;
    sel.innerHTML = workerOptions;
    if (prev && workers.some((w) => String(w.id) === String(prev))) sel.value = prev;
  }

  document.getElementById("attendanceRoster").innerHTML = workers.length
    ? workers.map((w) => {
        const daySum = entries.filter((e) => String(e.workerId) === String(w.id) && e.date === attDate && e.type === "day")
          .reduce((a, e) => a + (Number(e.amount) || 0), 0);
        const otSum = entries.filter((e) => String(e.workerId) === String(w.id) && e.date === attDate && e.type === "overtime")
          .reduce((a, e) => a + (Number(e.amount) || 0), 0);
        const dedSum = entries.filter((e) => String(e.workerId) === String(w.id) && e.date === attDate && e.type === "deduction")
          .reduce((a, e) => a + (Number(e.amount) || 0), 0);
        const wid = escapeHtml(String(w.id));
        return `
          <div class="roster-row">
            <div>
              <strong>${escapeHtml(w.name)}</strong>
              <div class="muted">اليومية: ${rateForDate(w, attDate)} | حضور: ${daySum} | إضافي: ${otSum} | خصم: ${dedSum}</div>
            </div>
            <div class="roster-actions">
              <button type="button" class="btn-success btn-sm" data-mark-wid="${wid}" data-mark-type="day" data-mark-amt="0.5">نص يوم</button>
              <button type="button" class="btn-success btn-sm" data-mark-wid="${wid}" data-mark-type="day" data-mark-amt="1">يوم كامل</button>
              <button type="button" class="btn-warn btn-sm" data-mark-wid="${wid}" data-mark-type="overtime" data-mark-amt="0.5">+0.5 إضافي</button>
              <button type="button" class="btn-warn btn-sm" data-mark-wid="${wid}" data-mark-type="overtime" data-mark-amt="1">+1 إضافي</button>
              <button type="button" class="btn-deduct btn-sm" data-mark-wid="${wid}" data-mark-type="deduction" data-mark-amt="0.25">خصم ربع</button>
              <button type="button" class="btn-deduct btn-sm" data-mark-wid="${wid}" data-mark-type="deduction" data-mark-amt="0.5">خصم نص</button>
              <button type="button" class="btn-deduct btn-sm" data-mark-wid="${wid}" data-mark-type="deduction" data-mark-amt="1">خصم يوم</button>
            </div>
          </div>
        `;
      }).join("")
    : '<div class="muted">أضف عاملاً من الأعلى ليظهر هنا.</div>';

  const filterEl = document.getElementById("statementWorkerFilter");
  const prevFilter = filterEl.value;
  filterEl.innerHTML = `<option value="">كل العمال</option>` + workers
    .map((w) => `<option value="${escapeHtml(w.id)}">${escapeHtml(w.name)}</option>`)
    .join("");
  filterEl.value = prevFilter;

  document.getElementById("summaryList").innerHTML = workers.length
    ? workers.map((w) => {
        const st = calcStats(w, entries);
        const wid = escapeHtml(String(w.id));
        return `
          <div class="item">
            <div>
              <strong>${escapeHtml(w.name)}</strong>
              <div class="muted">اليومية: ${st.currentRate}${w.phone ? " | واتساب: " + escapeHtml(w.phone) : ""} | أيام: ${st.regularDays} | إضافي: ${st.overtimeDays} | خصم: ${st.deductionDays}</div>
            </div>
            <div class="item-actions">
              <span class="${st.balance >= 0 ? "balance-pos" : "balance-neg"}">الباقي: ${st.balance.toFixed(2)}</span>
              <button type="button" class="btn-edit" data-open-wid="${wid}">كشف حساب</button>
              <button type="button" class="btn-success" data-sheet-wid="${wid}">ورقة العامل</button>
            </div>
          </div>
        `;
      }).join("")
    : "<p>لا يوجد عمال بعد.</p>";

  const wMap = Object.fromEntries(workers.map((w) => [String(w.id), w]));
  const filtered = entries.filter((e) => !prevFilter || String(e.workerId) === String(prevFilter));
  const totalsEl = document.getElementById("statementTotals");
  const titleEl = document.getElementById("statementTitle");

  if (prevFilter && wMap[String(prevFilter)]) {
    const st = calcStats(wMap[String(prevFilter)], entries);
    titleEl.textContent = `كشف حساب ${wMap[String(prevFilter)].name}`;
    totalsEl.innerHTML = `
      <span>أيام: ${st.regularDays}</span>
      <span>إضافي: ${st.overtimeDays}</span>
      <span>خصم: ${st.deductionDays}</span>
      <span>القيمة له: ${st.earned.toFixed(2)}</span>
      <span>الواصلة: ${st.paid.toFixed(2)}</span>
      <span class="${st.balance >= 0 ? "balance-pos" : "balance-neg"}">الباقي: ${st.balance.toFixed(2)}</span>
    `;
  } else {
    titleEl.textContent = "كشف حساب تفصيلي";
    const totEarned = workers.reduce((a, w) => a + calcStats(w, entries).earned, 0);
    const totPaid = workers.reduce((a, w) => a + calcStats(w, entries).paid, 0);
    const net = totEarned - totPaid;
    totalsEl.innerHTML = `
      <span>إجمالي المستحق: ${totEarned.toFixed(2)}</span>
      <span>إجمالي الواصلة: ${totPaid.toFixed(2)}</span>
      <span class="${net >= 0 ? "balance-pos" : "balance-neg"}">الباقي العام: ${net.toFixed(2)}</span>
    `;
  }

  const labels = {
    day: "حضور / يومية",
    overtime: "إضافي",
    deduction: "خصم يومية",
    payment: "دفعة",
  };

  document.getElementById("entriesList").innerHTML = filtered.length
    ? filtered.slice().reverse().map((e) => {
        const w = wMap[String(e.workerId)];
        const rate = w ? rateForDate(w, e.date) : 0;
        const isDayType = e.type === "day" || e.type === "overtime" || e.type === "deduction";
        const sign = e.type === "deduction" ? "-" : "";
        const valText = isDayType
          ? `${sign}${Number(e.amount)} يوم × ${rate} = ${sign}${(Number(e.amount) * rate).toFixed(2)}`
          : `${Number(e.amount).toFixed(2)}`;
        const eid = escapeHtml(String(e.id));
        const actionsHtml = e.type === "payment"
          ? `<button type="button" class="btn-edit" data-edit-eid="${eid}">تعديل</button>
             <button type="button" class="btn-danger" data-del-eid="${eid}">حذف</button>`
          : `<button type="button" class="btn-danger" data-del-eid="${eid}">حذف</button>`;
        return `
          <div class="item">
            <div>
              <strong>${escapeHtml(w ? w.name : e.workerName || "عامل")}</strong> — ${labels[e.type] || e.type}
              <div class="muted">${escapeHtml(e.date || "")} | ${valText}${e.note ? " | " + escapeHtml(e.note) : ""}</div>
            </div>
            <div class="item-actions">${actionsHtml}</div>
          </div>
        `;
      }).join("")
    : "<p>لا توجد قيود مسجلة.</p>";
}

// === نافذة إعدادات وشروط التصدير والاستيراد + رابط Google Drive ===
function openRulesModal(includeJsonExport = false) {
  const modal = document.getElementById("rulesModal");
  const title = document.getElementById("modalTitle");
  const body = document.getElementById("modalBody");
  const driveUrl = loadDriveUrl();
  const payloadJson = JSON.stringify({ exportedAt: new Date().toISOString(), ...loadData() }, null, 2);

  title.textContent = includeJsonExport ? "تصدير JSON وربط Google Drive" : "إعدادات وشروط التصدير والاستيراد";
  body.innerHTML = `
    <div class="drive-box">
      <label for="driveUrlInput"><strong>رابط ملف Google Drive المشترك (للتصدير والرفع / الاستيراد منه):</strong></label>
      <input id="driveUrlInput" type="url" placeholder="https://drive.google.com/file/d/FILE_ID/view?usp=sharing" value="${escapeHtml(driveUrl)}" />
      <div class="item-actions">
        <button type="button" id="saveDriveBtn" class="btn-success btn-sm">حفظ رابط Drive</button>
        <button type="button" id="openDriveBtn" class="btn-edit btn-sm">فتح Drive للرفع/التحديث</button>
        <button type="button" id="importDriveBtn" class="btn-pay btn-sm">استيراد ودمج من Drive</button>
      </div>
      <div class="muted">ملاحظة: متصفح الويب/WebView لا يرفع ملفاً مباشرة داخل حساب Drive الخاص بك بدون صلاحيات OAuth، لذا يتم نسخ JSON وفتح رابط Drive لرفع/استبدال الملف ثم الاستيراد منه هنا.</div>
    </div>

    <ul class="rules-list">
      <li><strong>التصدير:</strong> يحفظ نسخة JSON محلياً، وإذا وُجد رابط Drive ينسخ JSON ويفتح Drive لتحديث نفس الملف.</li>
      <li><strong>الاستيراد:</strong> يدمج العمال بالاسم والقيود بالمعرّف دون مسح البيانات الحالية.</li>
      <li><strong>الطباعة والمشاركة:</strong> تتم من داخل <strong>ورقة العامل</strong> لكل عامل على حدة.</li>
      <li><strong>حماية الدفعات:</strong> بعد تسجيل أو تعديل أي دفعة يتم تفريغ خانة المبلغ والملاحظة وقفل الضغط المزدوج تلقائياً.</li>
    </ul>

    ${includeJsonExport ? `
      <label class="muted">نسخة JSON الكاملة:</label>
      <textarea id="jsonExportArea" class="json-box" readonly>${escapeHtml(payloadJson)}</textarea>
      <div class="item-actions">
        <button type="button" id="copyJsonBtn" class="btn-success btn-sm">نسخ JSON</button>
        <button type="button" id="shareJsonBtn" class="btn-edit btn-sm">مشاركة JSON</button>
      </div>
    ` : ""}
  `;
  modal.classList.remove("hidden");

  document.getElementById("saveDriveBtn").addEventListener("click", () => {
    const saved = saveDriveUrl(document.getElementById("driveUrlInput").value);
    render();
    showStatus(saved ? "تم حفظ رابط Google Drive." : "تم مسح رابط Google Drive.");
  });

  document.getElementById("openDriveBtn").addEventListener("click", async () => {
    const url = saveDriveUrl(document.getElementById("driveUrlInput").value);
    if (!url) return showStatus("أدخل رابط Google Drive أولاً.", true);
    try { await navigator.clipboard.writeText(payloadJson); } catch {}
    window.open(url, "_blank", "noopener,noreferrer");
    showStatus("تم نسخ JSON وفتح Google Drive لتحديث الملف.");
  });

  document.getElementById("importDriveBtn").addEventListener("click", async () => {
    const url = saveDriveUrl(document.getElementById("driveUrlInput").value);
    if (!url) return showStatus("أدخل رابط Google Drive أولاً.", true);
    const directUrl = toDirectDriveDownloadUrl(url);
    try {
      const res = await fetch(directUrl, { cache: "no-store" });
      if (!res.ok) throw new Error("HTTP");
      const imported = await res.json();
      mergeImportedPayload(imported);
      showStatus("تم الاستيراد والدمج من ملف Google Drive.");
    } catch {
      window.open(url, "_blank", "noopener,noreferrer");
      showStatus("تعذر الجلب المباشر من Drive (قد يتطلب صلاحية مشاركة عامة)؛ تم فتح الرابط للتحميل ثم استيراد JSON.", true);
    }
  });

  const copyBtn = document.getElementById("copyJsonBtn");
  if (copyBtn) {
    copyBtn.addEventListener("click", async () => {
      const ta = document.getElementById("jsonExportArea");
      try {
        await navigator.clipboard.writeText(ta.value);
        showStatus("تم نسخ JSON إلى الحافظة.");
      } catch {
        ta.select();
        document.execCommand("copy");
        showStatus("تم تحديد/نسخ JSON.");
      }
    });
  }

  const shareBtn = document.getElementById("shareJsonBtn");
  if (shareBtn) {
    shareBtn.addEventListener("click", async () => {
      const fileName = `workers-${todayStr()}.json`;
      try {
        const file = new File([payloadJson], fileName, { type: "application/json" });
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
          await navigator.share({ title: fileName, files: [file] });
          showStatus("تمت مشاركة ملف JSON.");
          return;
        }
      } catch {}
      try {
        await navigator.share({ title: fileName, text: payloadJson });
      } catch {
        showStatus("المشاركة غير مدعومة هنا؛ انسخ JSON من الصندوق.", true);
      }
    });
  }
}

async function triggerExport() {
  const payload = JSON.stringify({ exportedAt: new Date().toISOString(), ...loadData() }, null, 2);
  const fileName = `workers-${todayStr()}.json`;
  const driveUrl = loadDriveUrl();

  try {
    const blob = new Blob([payload], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  } catch {}

  if (driveUrl) {
    try { await navigator.clipboard.writeText(payload); } catch {}
    window.open(driveUrl, "_blank", "noopener,noreferrer");
    showStatus("تم نسخ JSON وفتح رابط Google Drive لرفع/تحديث الملف.");
  } else {
    showStatus("تمت محاولة التصدير؛ يمكنك ربط Google Drive أو نسخ JSON من النافذة.");
  }
  openRulesModal(true);
}

function buildWorkerPng(targetWorker, entries) {
  const st = calcStats(targetWorker, entries);
  const workerEntries = entries
    .filter((e) => String(e.workerId) === String(targetWorker.id))
    .slice()
    .sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")));

  const dayRows = workerEntries.filter((e) => e.type === "day" || e.type === "overtime" || e.type === "deduction");
  const payRows = workerEntries.filter((e) => e.type === "payment");

  const width = 1000;
  const pad = 32;
  const rowH = 42;
  const headerH = 225;
  const daysH = 46 + 40 + Math.max(1, dayRows.length) * rowH + 28;
  const paysH = 46 + 40 + Math.max(1, payRows.length) * rowH + 36;
  const height = headerH + daysH + paysH + 32;

  const canvas = document.createElement("canvas");
  const scale = 2;
  canvas.width = width * scale;
  canvas.height = height * scale;
  const ctx = canvas.getContext("2d");
  ctx.scale(scale, scale);

  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);

  ctx.fillStyle = "#102a43";
  ctx.fillRect(0, 0, width, 102);

  ctx.fillStyle = "#ffffff";
  ctx.font = "bold 28px Tahoma, Arial, sans-serif";
  ctx.textAlign = "right";
  ctx.fillText(`كشف حساب العامل: ${targetWorker.name}`, width - pad, 48);

  ctx.fillStyle = "#cbd5e1";
  ctx.font = "16px Tahoma, Arial, sans-serif";
  ctx.fillText(`التاريخ: ${todayStr()}   |   اليومية الحالية: ${st.currentRate}`, width - pad, 80);

  const cards = [
    { label: "صافي الأيام", val: `${st.netDays}`, sub: `حضور ${st.regularDays} / إضافي ${st.overtimeDays} / خصم ${st.deductionDays}`, color: "#0369a1" },
    { label: "القيمة له", val: st.earned.toFixed(2), sub: "إجمالي المستحق", color: "#15803d" },
    { label: "الواصلة", val: st.paid.toFixed(2), sub: `عدد الدفعات: ${payRows.length}`, color: "#0f766e" },
    { label: "الباقي", val: st.balance.toFixed(2), sub: st.balance >= 0 ? "مستحق للعامل" : "زيادة مدفوعة", color: st.balance >= 0 ? "#15803d" : "#b91c1c" },
  ];
  const gap = 12;
  const cardW = (width - pad * 2 - gap * 3) / 4;
  cards.forEach((c, idx) => {
    const x = width - pad - cardW - idx * (cardW + gap);
    const y = 118;
    ctx.fillStyle = "#f8fafc";
    ctx.strokeStyle = "#94a3b8";
    ctx.lineWidth = 1.5;
    ctx.fillRect(x, y, cardW, 88);
    ctx.strokeRect(x, y, cardW, 88);

    ctx.fillStyle = "#334155";
    ctx.font = "bold 14px Tahoma, Arial, sans-serif";
    ctx.fillText(c.label, x + cardW - 12, y + 26);

    ctx.fillStyle = c.color;
    ctx.font = "bold 22px Tahoma, Arial, sans-serif";
    ctx.fillText(c.val, x + cardW - 12, y + 56);

    ctx.fillStyle = "#64748b";
    ctx.font = "11px Tahoma, Arial, sans-serif";
    ctx.fillText(c.sub, x + cardW - 12, y + 77);
  });

  function drawSection(title, headColor, cols, rows, startY, emptyMsg) {
    let y = startY;
    ctx.fillStyle = "#102a43";
    ctx.font = "bold 20px Tahoma, Arial, sans-serif";
    ctx.fillText(title, width - pad, y + 28);
    y += 46;

    ctx.fillStyle = headColor;
    ctx.fillRect(pad, y, width - pad * 2, 40);
    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 15px Tahoma, Arial, sans-serif";
    cols.forEach((col) => ctx.fillText(col.label, col.x, y + 26));
    y += 40;

    if (!rows.length) {
      ctx.fillStyle = "#f8fafc";
      ctx.strokeStyle = "#cbd5e1";
      ctx.fillRect(pad, y, width - pad * 2, rowH);
      ctx.strokeRect(pad, y, width - pad * 2, rowH);
      ctx.fillStyle = "#64748b";
      ctx.font = "15px Tahoma, Arial, sans-serif";
      ctx.fillText(emptyMsg, width - pad - 14, y + 27);
      return y + rowH + 28;
    }

    rows.forEach((r, i) => {
      ctx.fillStyle = i % 2 === 0 ? "#ffffff" : "#f1f5f9";
      ctx.strokeStyle = "#cbd5e1";
      ctx.fillRect(pad, y, width - pad * 2, rowH);
      ctx.strokeRect(pad, y, width - pad * 2, rowH);
      ctx.fillStyle = r.color || "#0f172a";
      ctx.font = "15px Tahoma, Arial, sans-serif";
      cols.forEach((col) => ctx.fillText(String(r[col.key] ?? ""), col.x, y + 27));
      y += rowH;
    });
    return y + 28;
  }

  const typeLabels = { day: "حضور / يومية", overtime: "إضافي", deduction: "خصم يومية" };
  const dayCols = [
    { key: "date", label: "التاريخ", x: width - pad - 14 },
    { key: "type", label: "النوع", x: width - pad - 185 },
    { key: "days", label: "عدد الأيام", x: width - pad - 385 },
    { key: "rate", label: "اليومية", x: width - pad - 540 },
    { key: "value", label: "القيمة", x: width - pad - 700 },
  ];
  const dayFormatted = dayRows.map((e) => {
    const rate = rateForDate(targetWorker, e.date);
    const amt = Number(e.amount) || 0;
    const sign = e.type === "deduction" ? "-" : "";
    return {
      date: e.date || "",
      type: typeLabels[e.type] || e.type,
      days: `${sign}${amt}`,
      rate: rate.toFixed(2),
      value: `${sign}${(amt * rate).toFixed(2)}`,
      color: e.type === "deduction" ? "#991b1b" : "#0f172a",
    };
  });

  const nextY = drawSection("جدول الأيام والحضور والخصومات", "#1e3a5f", dayCols, dayFormatted, headerH, "لا توجد أيام مسجلة.");

  const payCols = [
    { key: "date", label: "التاريخ", x: width - pad - 14 },
    { key: "amount", label: "الواصلة / الدفعة", x: width - pad - 220 },
    { key: "note", label: "ملاحظة", x: width - pad - 450 },
  ];
  const payFormatted = payRows.map((e) => ({
    date: e.date || "",
    amount: (Number(e.amount) || 0).toFixed(2),
    note: e.note || "دفعة",
    color: "#0f766e",
  }));

  drawSection("جدول الدفعات الواصلة", "#0f766e", payCols, payFormatted, nextY, "لا توجد دفعات مسجلة.");

  const safeName = String(targetWorker.name || "worker").replace(/[\/:*?"<>|]/g, "_");
  return new Promise((resolve) => {
    const dataUrl = canvas.toDataURL("image/png");
    canvas.toBlob((blob) => {
      resolve({
        dataUrl,
        blob,
        fileName: `كشف-حساب-${safeName}-${todayStr()}.png`,
      });
    }, "image/png");
  });
}

function buildWorkerSummaryText(w, st, dayRows, payRows) {
  const lines = [
    `كشف حساب: ${w.name}`,
    `التاريخ: ${todayStr()}`,
    `صافي الأيام: ${st.netDays} (حضور ${st.regularDays} / إضافي ${st.overtimeDays} / خصم ${st.deductionDays})`,
    `القيمة له: ${st.earned.toFixed(2)}`,
    `الواصلة: ${st.paid.toFixed(2)} (${payRows.length} دفعة)`,
    `الباقي: ${st.balance.toFixed(2)}`,
    `عدد قيود الأيام: ${dayRows.length}`,
  ];
  return lines.join("\n");
}

async function openWorkerSheet(workerId) {
  const data = loadData();
  const w = data.workers.find((x) => String(x.id) === String(workerId));
  if (!w) return showStatus("اختر عاملاً أولاً.", true);

  activeSheetWorkerId = String(w.id);
  document.getElementById("statementWorkerFilter").value = activeSheetWorkerId;
  render();

  const st = calcStats(w, data.entries);
  const workerEntries = data.entries
    .filter((e) => String(e.workerId) === activeSheetWorkerId)
    .slice()
    .sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")));

  const dayRows = workerEntries.filter((e) => e.type === "day" || e.type === "overtime" || e.type === "deduction");
  const payRows = workerEntries.filter((e) => e.type === "payment");
  const typeLabels = { day: "حضور / يومية", overtime: "إضافي", deduction: "خصم يومية" };

  const png = await buildWorkerPng(w, data.entries);
  lastGeneratedPngDataUrl = png.dataUrl;
  lastGeneratedPngName = png.fileName;
  lastGeneratedPngBlob = png.blob;

  const summaryText = buildWorkerSummaryText(w, st, dayRows, payRows);

  document.getElementById("sheetTitle").textContent = `ورقة العامل: ${w.name}`;
  document.getElementById("sheetContent").innerHTML = `
    <div id="shareFeedback" class="share-fallback hidden">
      <div class="muted"><strong>المشاركة المباشرة غير مدعومة في هذا التاب/WebView؛</strong> انسخ الملخص أو نزّل صورة PNG ثم أرسلها عبر واتساب أو تيليجرام.</div>
      <textarea id="sheetSummaryText" class="json-box" style="min-height:110px;direction:rtl;text-align:right" readonly>${escapeHtml(summaryText)}</textarea>
      <div class="item-actions">
        <button type="button" id="copySummaryBtn" class="btn-edit btn-sm">نسخ الملخص</button>
        <button type="button" id="fallbackPngBtn" class="btn-success btn-sm">تنزيل صورة PNG</button>
      </div>
    </div>

    <div class="kpi-grid">
      <div class="kpi-card"><div class="label">صافي الأيام</div><div class="val">${st.netDays}</div><div class="muted">حضور ${st.regularDays} | إضافي ${st.overtimeDays} | خصم ${st.deductionDays}</div></div>
      <div class="kpi-card"><div class="label">القيمة له</div><div class="val balance-pos">${st.earned.toFixed(2)}</div><div class="muted">اليومية الحالية: ${st.currentRate}</div></div>
      <div class="kpi-card"><div class="label">الواصلة</div><div class="val" style="color:#0f766e">${st.paid.toFixed(2)}</div><div class="muted">عدد الدفعات: ${payRows.length}</div></div>
      <div class="kpi-card"><div class="label">الباقي</div><div class="val ${st.balance >= 0 ? "balance-pos" : "balance-neg"}">${st.balance.toFixed(2)}</div><div class="muted">${st.balance >= 0 ? "مستحق له" : "زيادة مدفوعة"}</div></div>
    </div>

    <h3>جدول الأيام</h3>
    <table class="sheet-table">
      <thead><tr><th>التاريخ</th><th>النوع</th><th>عدد الأيام</th><th>اليومية</th><th>القيمة</th></tr></thead>
      <tbody>
        ${dayRows.length ? dayRows.map((e) => {
          const rate = rateForDate(w, e.date);
          const amt = Number(e.amount) || 0;
          const sign = e.type === "deduction" ? "-" : "";
          return `<tr><td>${escapeHtml(e.date || "")}</td><td>${typeLabels[e.type] || e.type}</td><td>${sign}${amt}</td><td>${rate.toFixed(2)}</td><td>${sign}${(amt * rate).toFixed(2)}</td></tr>`;
        }).join("") : '<tr><td colspan="5">لا توجد أيام مسجلة</td></tr>'}
      </tbody>
    </table>

    <h3>جدول الدفعات</h3>
    <table class="sheet-table pay-table">
      <thead><tr><th>التاريخ</th><th>الواصلة / الدفعة</th><th>ملاحظة</th></tr></thead>
      <tbody>
        ${payRows.length ? payRows.map((e) => `<tr><td>${escapeHtml(e.date || "")}</td><td>${(Number(e.amount) || 0).toFixed(2)}</td><td>${escapeHtml(e.note || "دفعة")}</td></tr>`).join("") : '<tr><td colspan="3">لا توجد دفعات مسجلة</td></tr>'}
      </tbody>
    </table>

    <h3>معاينة صورة الكشف (PNG)</h3>
    <img src="${png.dataUrl}" alt="صورة كشف الحساب" class="preview-img" />
  `;

  document.getElementById("workerSheetModal").classList.remove("hidden");

  const copyBtn = document.getElementById("copySummaryBtn");
  if (copyBtn) {
    copyBtn.addEventListener("click", async () => {
      const ta = document.getElementById("sheetSummaryText");
      try {
        await navigator.clipboard.writeText(ta.value);
        showStatus("تم نسخ ملخص حساب العامل.");
      } catch {
        ta.select();
        document.execCommand("copy");
        showStatus("تم تحديد ملخص حساب العامل.");
      }
    });
  }
  const fbPng = document.getElementById("fallbackPngBtn");
  if (fbPng) fbPng.addEventListener("click", downloadLastPng);
}

function downloadLastPng() {
  if (!lastGeneratedPngDataUrl || !lastGeneratedPngName) return;
  const a = document.createElement("a");
  a.href = lastGeneratedPngDataUrl;
  a.download = lastGeneratedPngName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  showStatus(`تم تنزيل الصورة: ${lastGeneratedPngName}`);
}

async function shareLastPng() {
  if (!lastGeneratedPngDataUrl || !lastGeneratedPngName) return;
  const data = loadData();
  const w = data.workers.find((x) => String(x.id) === String(activeSheetWorkerId));
  const st = w ? calcStats(w, data.entries) : null;
  const workerEntries = w ? data.entries.filter((e) => String(e.workerId) === String(w.id)) : [];
  const dayRows = workerEntries.filter((e) => e.type === "day" || e.type === "overtime" || e.type === "deduction");
  const payRows = workerEntries.filter((e) => e.type === "payment");
  const summaryText = w && st ? buildWorkerSummaryText(w, st, dayRows, payRows) : lastGeneratedPngName;

  try {
    const blob = lastGeneratedPngBlob || await (await fetch(lastGeneratedPngDataUrl)).blob();
    const file = new File([blob], lastGeneratedPngName, { type: "image/png" });
    if (navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ title: lastGeneratedPngName, text: summaryText, files: [file] });
      showStatus("تمت مشاركة صورة الكشف.");
      return;
    }
  } catch (err) {
    if (err && err.name === "AbortError") {
      return showStatus("تم إلغاء المشاركة.");
    }
  }

  try {
    if (navigator.share) {
      await navigator.share({ title: lastGeneratedPngName, text: summaryText });
      showStatus("تمت مشاركة ملخص الكشف.");
      return;
    }
  } catch (err) {
    if (err && err.name === "AbortError") return;
  }

  const fb = document.getElementById("shareFeedback");
  if (fb) fb.classList.remove("hidden");
  showStatus("المشاركة المباشرة غير متاحة هنا؛ استخدم النسخ أو تنزيل PNG من الورقة.", true);
}

function mark(workerId, type, amount) {
  const date = document.getElementById("attendanceDate").value || todayStr();
  const data = loadData();
  const w = data.workers.find((x) => String(x.id) === String(workerId));
  data.entries.push({
    id: uid(),
    workerId: String(workerId),
    workerName: w?.name || "",
    date,
    type,
    amount,
    note: "تسجيل سريع",
  });
  saveData(data);
  showStatus("تم التسجيل");
  render();
}

function openStatement(id) {
  document.getElementById("statementWorkerFilter").value = String(id);
  render();
  document.getElementById("statementCard").scrollIntoView({ behavior: "smooth" });
}

function startEditPayment(id) {
  const data = loadData();
  const e = data.entries.find((x) => String(x.id) === String(id));
  if (!e || e.type !== "payment") return showStatus("تعذر العثور على الدفعة للتعديل", true);

  editingEntryId = String(e.id);
  const sel = document.getElementById("payWorkerSelect");
  if (sel && data.workers.some((w) => String(w.id) === String(e.workerId))) {
    sel.value = String(e.workerId);
  }
  document.getElementById("payDate").value = e.date || todayStr();
  document.getElementById("payAmount").value = Number(e.amount) || "";
  document.getElementById("payNote").value = e.note || "";
  document.getElementById("paySubmitBtn").textContent = "حفظ التعديل";
  document.getElementById("cancelEditBtn").classList.remove("hidden");
  document.getElementById("editBadge").classList.remove("hidden");
  document.getElementById("paymentCard").classList.add("editing-highlight");
  document.getElementById("editBadge").textContent = `وضع تعديل دفعة: ${e.workerName || ""}`;
  showStatus("تم تحميل الدفعة للتعديل؛ عدّل ثم اضغط حفظ التعديل.");
  document.getElementById("paymentCard").scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function delEntry(id) {
  if (!confirm("هل تريد حذف هذا القيد؟")) return;
  const data = loadData();
  data.entries = data.entries.filter((x) => String(x.id) !== String(id));
  if (editingEntryId && String(editingEntryId) === String(id)) {
    resetPaymentForm();
  }
  saveData(data);
  showStatus("تم حذف القيد");
  render();
}

function resetPaymentForm() {
  editingEntryId = null;
  isSavingPayment = false;
  const form = document.getElementById("paymentForm");
  if (form) form.reset();
  document.getElementById("payAmount").value = "";
  document.getElementById("payNote").value = "";
  document.getElementById("payDate").value = todayStr();
  const submitBtn = document.getElementById("paySubmitBtn");
  submitBtn.disabled = false;
  submitBtn.textContent = "تسجيل دفعة";
  document.getElementById("cancelEditBtn").classList.add("hidden");
  document.getElementById("editBadge").classList.add("hidden");
  document.getElementById("paymentCard").classList.remove("editing-highlight");
}

document.addEventListener("click", (e) => {
  const btn = e.target.closest("button");
  if (!btn) return;
  if (btn.dataset.markWid) {
    mark(btn.dataset.markWid, btn.dataset.markType, Number(btn.dataset.markAmt));
  } else if (btn.dataset.openWid) {
    openStatement(btn.dataset.openWid);
  } else if (btn.dataset.sheetWid) {
    openWorkerSheet(btn.dataset.sheetWid);
  } else if (btn.dataset.editEid) {
    startEditPayment(btn.dataset.editEid);
  } else if (btn.dataset.delEid) {
    delEntry(btn.dataset.delEid);
  }
});

document.getElementById("workerForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const name = document.getElementById("workerName").value.trim();
  const rate = Number(document.getElementById("workerRate").value);
  const effectiveDate = document.getElementById("workerEffectiveDate").value || todayStr();
  if (!name || !Number.isFinite(rate) || rate <= 0) {
    return showStatus("اكتب اسم العامل وأجرة صحيحة", true);
  }
  const data = loadData();
  const phone = normalizePhoneForWa(document.getElementById("workerPhone")?.value || "");
  data.workers.push({ id: uid(), name, phone, rate, rateHistory: [{ rate, effectiveDate }] });
  saveData(data);
  document.getElementById("workerName").value = "";
  const phoneEl = document.getElementById("workerPhone"); if (phoneEl) phoneEl.value = "";
  document.getElementById("workerRate").value = "";
  showStatus(`تمت إضافة "${name}"`);
  render();
});

document.getElementById("updateRateBtn").addEventListener("click", () => {
  const id = String(document.getElementById("rateWorkerSelect").value || "");
  const newRate = Number(document.getElementById("newRateInput").value);
  const effectiveDate = document.getElementById("newRateDate").value || todayStr();
  if (!id || !Number.isFinite(newRate) || newRate <= 0) {
    return showStatus("اختر العامل وأدخل اليومية الجديدة", true);
  }
  const data = loadData();
  const w = data.workers.find((x) => String(x.id) === id);
  if (!w) return;
  const hist = normalizeRates(w);
  hist.push({ rate: newRate, effectiveDate });
  w.rate = newRate;
  w.rateHistory = hist;
  saveData(data);
  document.getElementById("newRateInput").value = "";
  showStatus(`تم تطبيق الأجر ${newRate} من ${effectiveDate}`);
  render();
});

document.getElementById("paymentForm").addEventListener("submit", (e) => {
  e.preventDefault();
  if (isSavingPayment) return;

  const workerId = String(document.getElementById("payWorkerSelect").value || "");
  const date = document.getElementById("payDate").value || todayStr();
  const amountInput = document.getElementById("payAmount");
  const noteInput = document.getElementById("payNote");
  const amount = Number(amountInput.value);
  const note = noteInput.value.trim() || "دفعة";
  if (!workerId || !Number.isFinite(amount) || amount <= 0) {
    return showStatus("اختر العامل وأدخل قيمة دفعة صحيحة", true);
  }

  isSavingPayment = true;
  const submitBtn = document.getElementById("paySubmitBtn");
  submitBtn.disabled = true;

  try {
    const data = loadData();
    const w = data.workers.find((x) => String(x.id) === workerId);
    const wasEditing = editingEntryId !== null;

    if (wasEditing) {
      const idx = data.entries.findIndex((x) => String(x.id) === String(editingEntryId));
      if (idx >= 0) {
        data.entries[idx] = { ...data.entries[idx], workerId, workerName: w?.name || "", date, type: "payment", amount, note };
      }
    } else {
      data.entries.push({ id: uid(), workerId, workerName: w?.name || "", date, type: "payment", amount, note });
    }

    saveData(data);
    resetPaymentForm();
    amountInput.blur();
    noteInput.blur();
    render();
    showStatus(wasEditing ? "تم تعديل الدفعة وتفريغ الخانات." : "تم تسجيل الدفعة وتفريغ الخانات.");
  } finally {
    isSavingPayment = false;
    submitBtn.disabled = false;
  }
});

document.getElementById("cancelEditBtn").addEventListener("click", resetPaymentForm);
document.getElementById("statementWorkerFilter").addEventListener("change", render);
document.getElementById("attendanceDate").addEventListener("change", render);
document.getElementById("rulesBtn").addEventListener("click", () => openRulesModal(false));
document.getElementById("closeModalBtn").addEventListener("click", () => document.getElementById("rulesModal").classList.add("hidden"));
document.getElementById("closeSheetBtn").addEventListener("click", () => document.getElementById("workerSheetModal").classList.add("hidden"));
document.getElementById("exportBtn").addEventListener("click", triggerExport);
document.getElementById("openWorkerPageBtn").addEventListener("click", () => {
  const filterId = document.getElementById("statementWorkerFilter").value;
  if (!filterId) return showStatus("اختر عاملاً من القائمة أولاً لفتح ورقته.", true);
  openWorkerSheet(filterId);
});
document.getElementById("sheetDownloadPngBtn").addEventListener("click", downloadLastPng);
document.getElementById("sheetShareBtn").addEventListener("click", shareLastPng);
document.getElementById("sheetWhatsappBtn")?.addEventListener("click", sendWorkerWhatsapp);

document.getElementById("importInput").addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const imported = JSON.parse(await file.text());
    mergeImportedPayload(imported);
    e.target.value = "";
    showStatus("تم استيراد JSON ودمجه");
  } catch {
    showStatus("ملف JSON غير صالح", true);
  }
});

const today = todayStr();
document.getElementById("payDate").value = today;
document.getElementById("attendanceDate").value = today;
document.getElementById("workerEffectiveDate").value = today;
document.getElementById("newRateDate").value = today;
render();
