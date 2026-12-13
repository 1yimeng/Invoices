import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getAuth, onAuthStateChanged, signInWithPopup, GoogleAuthProvider, signOut
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
  collection, doc, onSnapshot, setDoc, deleteDoc, writeBatch, query, orderBy
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";

// ---------- constants ----------
// Company details (name, address, phone, email, GST #) are NOT in this file: they are saved in
// Firestore under the signed-in user (Settings screen), so they are not visible on the public site.
const NUMBER_PREFIX = "2021-";   // invoice no. shown as 2021-1246
const DEFAULT_NEXT = 1247;       // used until a counter is saved
const GST_PERCENT = 5;
const TIMEZONE = "America/Edmonton";
const TERMS = "Net 14";
const DEFAULT_WORK_DESC = "Labour and material";
const DEFAULT_DRIVE_FOLDER = "Invoices";
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file"; // only files this app creates
const TOKEN_MAX_AGE_MS = 50 * 60 * 1000; // Google access tokens last ~1 hour

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
// Offline cache: phone keeps working with no signal and syncs when back online.
const db = initializeFirestore(app, {
  localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() })
});

const $ = (id) => document.getElementById(id);
const views = ["vLogin", "vList", "vEdit", "vPreview", "vSettings"];

let uid = null;
let nextSeq = DEFAULT_NEXT;
let business = null;     // company details loaded from Firestore after sign-in
let invoices = [];
let current = null;      // invoice being edited/previewed (null = new)
let draftSeq = DEFAULT_NEXT;
let draftDate = "";
let unsubs = [];

// ---------- helpers ----------
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
}
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// Today's date in Edmonton as YYYY-MM-DD.
function todayEdmonton() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit"
  }).format(new Date());
}
// 2026-11-15 -> Nov/15/2026
function fmtDate(iso) {
  const [y, m, d] = iso.split("-");
  return `${MONTHS[parseInt(m, 10) - 1]}/${d}/${y}`;
}
const toCents = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : 0;
};
const money = (cents) => new Intl.NumberFormat("en-CA", { style: "currency", currency: "CAD" }).format(cents / 100);
const centsToInput = (c) => (c ? (c / 100).toFixed(2) : "");

function totals(labourCents, materialCents) {
  const subtotal = labourCents + materialCents;
  const gst = Math.round((subtotal * GST_PERCENT) / 100);
  return { subtotal, gst, total: subtotal + gst };
}
const invTotals = (inv) => totals(inv.labour?.cents || 0, inv.material?.cents || 0);

// Back navigation: every screen with a back target adds one browser history entry, so the
// phone's back gesture/button and the header Back button both go to the previous screen.
let currentBack = null;
let navFromPop = false;

function show(view, title, { back = null } = {}) {
  views.forEach((v) => ($(v).hidden = v !== view));
  $("bar").hidden = view === "vLogin";
  $("title").textContent = title;
  $("navBack").hidden = !back;
  $("navSettings").hidden = view === "vSettings";
  currentBack = back;
  if (back) {
    if (navFromPop) history.replaceState({ inner: true }, "");
    else history.pushState({ inner: true }, "");
  }
  window.scrollTo(0, 0);
}

window.addEventListener("popstate", () => {
  if (!currentBack) return;
  const go = currentBack;
  navFromPop = true;
  try { go(); } finally { navFromPop = false; }
});
$("navBack").onclick = () => {
  if (history.state?.inner) history.back();
  else currentBack?.();
};

const userDoc = (...path) => doc(db, "users", uid, ...path);
const invCol = () => collection(db, "users", uid, "invoices");


// ---------- Google Drive ----------
let driveAuth = { token: null, at: 0 };

async function popupWithDrive() {
  const provider = new GoogleAuthProvider();
  provider.addScope(DRIVE_SCOPE);
  if (auth.currentUser?.email) provider.setCustomParameters({ login_hint: auth.currentUser.email });
  const res = await signInWithPopup(auth, provider);
  const cred = GoogleAuthProvider.credentialFromResult(res);
  driveAuth = { token: cred?.accessToken || null, at: Date.now() };
}

// Must be called from a tap (it may open the Google popup).
async function driveToken() {
  if (driveAuth.token && Date.now() - driveAuth.at < TOKEN_MAX_AGE_MS) return driveAuth.token;
  await popupWithDrive();
  if (!driveAuth.token) throw new Error("Google did not return a Drive token.");
  return driveAuth.token;
}

async function driveApi(token, url, opts = {}) {
  const r = await fetch(url, { ...opts, headers: { Authorization: `Bearer ${token}`, ...(opts.headers || {}) } });
  if (!r.ok) throw new Error(`Drive error ${r.status}`);
  return r.json();
}

async function ensureFolder(token) {
  const folderName = driveFolder();
  const q = encodeURIComponent(
    `name='${folderName.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}' and mimeType='application/vnd.google-apps.folder' and trashed=false`
  );
  const found = await driveApi(token, `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&pageSize=1`);
  if (found.files?.length) return found.files[0].id;
  const created = await driveApi(token, "https://www.googleapis.com/drive/v3/files?fields=id", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: folderName, mimeType: "application/vnd.google-apps.folder" })
  });
  return created.id;
}

async function uploadPdf(token, blob, name) {
  const folderId = await ensureFolder(token);
  const boundary = "inv" + Math.random().toString(36).slice(2);
  const meta = JSON.stringify({ name, parents: [folderId], mimeType: "application/pdf" });
  const body = new Blob([
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n` +
    `--${boundary}\r\nContent-Type: application/pdf\r\n\r\n`,
    blob,
    `\r\n--${boundary}--`
  ]);
  return driveApi(token, "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name", {
    method: "POST",
    headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
    body
  });
}

// Fingerprint of everything printed on the PDF, to tell if an invoice changed since its last upload.
// Built from fixed-order arrays: Firestore returns map keys in a different order than we wrote them,
// so stringifying the objects directly would make an unchanged invoice look edited.
const canon = (n, d, cn, ct, ce, ca, l, m) => JSON.stringify([
  n, d, cn, ct, ce, ca, l ? [l.desc, l.cents] : null, m ? [m.desc, m.cents] : null
]);
const sigOf = (inv) => canon(
  inv.number, inv.date, inv.clientName, inv.clientTel, inv.clientEmail,
  inv.clientAddress, inv.labour, inv.material
);
// Signatures saved by the first version stored labour/material as objects; convert them.
function normalizeSig(s) {
  try {
    const p = JSON.parse(s);
    if (Array.isArray(p) && p.length === 8 && p[6] && !Array.isArray(p[6])) return canon(...p);
  } catch { /* not JSON: compare as is */ }
  return s;
}
const driveFolder = () => business?.driveFolder || DEFAULT_DRIVE_FOLDER;
const inDrive = (inv) => inv.driveFiles?.length > 0 && normalizeSig(inv.driveSig) === sigOf(inv);

// ---------- auth ----------
$("btnSignIn").onclick = async () => {
  $("loginErr").textContent = "";
  try {
    await popupWithDrive();
  } catch (e) {
    $("loginErr").textContent = `Sign-in failed (${e.code || e.message}).`;
    console.error(e);
  }
};
$("btnSignOut").onclick = () => signOut(auth);

onAuthStateChanged(auth, (user) => {
  unsubs.forEach((u) => u());
  unsubs = [];
  if (!user) {
    uid = null;
    business = null;
    show("vLogin", "Invoices");
    return;
  }
  uid = user.uid;
  unsubs.push(onSnapshot(userDoc("meta", "counter"), (snap) => {
    if (snap.exists() && Number.isInteger(snap.data().next)) nextSeq = snap.data().next;
  }));
  unsubs.push(onSnapshot(userDoc("meta", "business"), (snap) => {
    business = snap.exists() ? snap.data() : null;
    // First run: ask for company details (only trust a server-confirmed "missing" doc).
    if (!snap.exists() && !snap.metadata.fromCache) openSettings("Enter your company details to get started.");
  }, (e) => console.error(e)));
  unsubs.push(onSnapshot(query(invCol(), orderBy("seq", "desc")), (snap) => {
    // Ignore test invoices saved by the earlier generic version of the app (different shape).
    invoices = snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((i) => i.date && i.labour);
    if (!$("vList").hidden) renderList();
  }, (e) => console.error(e)));
  showList();
}, (e) => console.error(e));

// ---------- list ----------
function showList() {
  show("vList", "Invoices");
  renderList();
}

function renderList() {
  const el = $("list");
  el.textContent = "";
  $("empty").hidden = invoices.length > 0;
  invoices.forEach((inv) => {
    const b = document.createElement("button");
    b.className = "card";
    b.innerHTML =
      `<span><span class="num">${esc(inv.number)}</span><br>` +
      `<span class="sub">${esc(inv.clientName)} &middot; ${esc(fmtDate(inv.date))}</span></span>` +
      `<span class="amt">${esc(money(invTotals(inv).total))}<br>` +
      (inDrive(inv) ? `<span class="badge paid">In Drive</span>`
        : `<span class="badge unpaid">${inv.driveFiles?.length ? "Edited, not in Drive" : "Not in Drive"}</span>`) +
      `</span>`;
    b.onclick = () => openEditor(inv);
    el.appendChild(b);
  });
}
$("btnNew").onclick = () => openEditor(null);

// ---------- editor ----------
const form = $("form");

function readForm() {
  const f = new FormData(form);
  return {
    seq: draftSeq,
    number: `${NUMBER_PREFIX}${draftSeq}`,
    date: draftDate,
    clientName: f.get("clientName").trim(),
    clientTel: f.get("clientTel").trim(),
    clientEmail: f.get("clientEmail").trim(),
    clientAddress: f.get("clientAddress").trim(),
    // One work line. Stored in the "labour" field so older invoices keep working; "material" is unused now.
    labour: { desc: f.get("workDesc").trim() || DEFAULT_WORK_DESC, cents: toCents(f.get("workAmt")) },
    material: null
  };
}

function updateTotals() {
  const f = new FormData(form);
  const t = totals(toCents(f.get("workAmt")), 0);
  $("tSub").textContent = money(t.subtotal);
  $("tGst").textContent = money(t.gst);
  $("tTot").textContent = money(t.total);
}
form.workAmt.addEventListener("input", updateTotals);

function openEditor(inv) {
  current = inv ? { ...inv } : null;
  form.reset();
  $("formErr").textContent = "";
  draftSeq = inv ? inv.seq : nextSeq;
  draftDate = inv ? inv.date : todayEdmonton();
  $("numLabel").textContent = `${NUMBER_PREFIX}${draftSeq}`;
  $("dateLabel").textContent = fmtDate(draftDate);
  if (inv) {
    form.clientName.value = inv.clientName;
    form.clientTel.value = inv.clientTel || "";
    form.clientEmail.value = inv.clientEmail || "";
    form.clientAddress.value = inv.clientAddress || "";
    // Older invoices may have a separate material line: merge it into the single work line.
    const parts = [inv.labour, inv.material].filter(Boolean);
    form.workDesc.value = parts.map((p) => p.desc).join("\n");
    form.workAmt.value = centsToInput(parts.reduce((s, p) => s + p.cents, 0));
  }
  $("btnDelete").hidden = !inv;
  updateTotals();
  show("vEdit", inv ? inv.number : "New invoice", { back: showList });
}

function saveErrorText(err) {
  if (err.code === "permission-denied") {
    return `Could not save: this Google account (${auth.currentUser?.email || "unknown"}) is not allowed.`;
  }
  return err.code ? `Could not save (${err.code}).` : err.message || "Could not save.";
}

// Firestore applies the write to the local cache immediately but only resolves the commit once the
// server confirms it, which can take seconds on a phone (or never, offline). Wait briefly so a rejection
// (e.g. permission-denied) still shows inline, then carry on; a later rejection is reported in an alert.
const SERVER_WAIT_MS = 1500;
async function commitQuickly(batch) {
  let failed = null;
  const p = batch.commit().catch((err) => { failed = err; console.error(err); });
  await Promise.race([p, new Promise((r) => setTimeout(r, SERVER_WAIT_MS))]);
  if (failed) throw failed;
  p.then(() => { if (failed) alert(saveErrorText(failed)); });
}

async function save() {
  const data = readForm();
  if (!data.labour.cents) throw new Error("Enter the amount.");
  const batch = writeBatch(db);
  if (current?.id) {
    batch.set(userDoc("invoices", current.id), {
      ...data, createdAt: current.createdAt,
      driveFiles: current.driveFiles || [], driveSig: current.driveSig || ""
    });
    await commitQuickly(batch);
    current = { ...current, ...data };
    return;
  }
  const ref = doc(invCol());
  const createdAt = Date.now();
  batch.set(ref, { ...data, createdAt });
  batch.set(userDoc("meta", "counter"), { next: Math.max(nextSeq, data.seq + 1) });
  await commitQuickly(batch);
  nextSeq = Math.max(nextSeq, data.seq + 1);
  current = { id: ref.id, ...data, createdAt };
}

// Disable a button and show a busy label while an action runs.
async function busy(btn, label, fn) {
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = label;
  try { return await fn(); } finally { btn.disabled = false; btn.textContent = old; }
}

form.onsubmit = async (e) => {
  e.preventDefault();
  $("formErr").textContent = "";
  await busy(form.querySelector('button[type="submit"]'), "Saving...", async () => {
    try {
      await save();
      showList();
    } catch (err) {
      $("formErr").textContent = saveErrorText(err);
    }
  });
};

$("btnDelete").onclick = async () => {
  if (!current?.id || !confirm(`Delete ${current.number}? This cannot be undone.`)) return;
  try {
    await deleteDoc(userDoc("invoices", current.id));
    showList();
  } catch (err) {
    $("formErr").textContent = "Could not delete.";
    console.error(err);
  }
};

$("btnPreview").onclick = async () => {
  $("formErr").textContent = "";
  if (!form.reportValidity()) {
    $("formErr").textContent = "Fill in the highlighted fields first.";
    return;
  }
  await busy($("btnPreview"), "Saving...", async () => {
    try {
      await save();
      openPreview(current);
    } catch (err) {
      $("formErr").textContent = saveErrorText(err);
    }
  });
};

// ---------- preview / PDF ----------
function openPreview(inv) {
  if (!business?.name) { openSettings("Enter your company details before creating a PDF."); return; }
  const t = invTotals(inv);
  const rows = [inv.labour, inv.material].filter(Boolean);
  const billLines = [inv.clientName, inv.clientAddress, inv.clientTel, inv.clientEmail].filter(Boolean);
  $("paper").innerHTML =
    `<div class="p-title">INVOICE</div>` +
    `<div class="p-head">` +
      `<div class="p-co"><strong>${esc(business.name)}</strong><br>` +
      `${esc(business.address || "").split("\n").join("<br>")}<br>Phone: ${esc(business.phone)}<br>` +
      `Email address: ${esc(business.email)}</div>` +
      `<table class="p-box"><tr><td>Invoice No.</td><td class="c">${esc(inv.number)}</td></tr>` +
      `<tr><td>GST #</td><td class="c">${esc(business.gstNumber)}</td></tr>` +
      `<tr><td>Date</td><td class="c">${esc(fmtDate(inv.date))}</td></tr></table>` +
    `</div>` +
    `<div class="p-bill"><strong>Bill to:</strong>` +
      `<div class="p-bill-body">${billLines.map(esc).join("<br>")}</div></div>` +
    `<table class="p-work"><thead><tr><th>Work Description</th><th class="amt">Amount</th></tr></thead><tbody>` +
      rows.map((r) => `<tr class="line"><td class="pre">${esc(r.desc)}</td><td class="amt">${esc(money(r.cents))}</td></tr>`).join("") +
      `<tr class="fill"><td></td><td></td></tr>` +
      `<tr class="sum"><td class="lbl">Total</td><td class="amt">${esc(money(t.subtotal))}</td></tr>` +
      `<tr class="sum"><td class="lbl">GST ${GST_PERCENT}%:</td><td class="amt">${esc(money(t.gst))}</td></tr>` +
      `<tr class="grand"><td class="lbl">Total Amount:</td><td class="amt">${esc(money(t.total))}</td></tr>` +
    `</tbody></table>` +
    `<div class="p-terms">Term: ${esc(TERMS)}<br>Please make cheque payable to ${esc(business.name)}.<br>` +
    `or e-transfer to ${esc(business.email)}</div>`;
  prepared = null;
  $("btnShare").textContent = "Save to Drive & create PDF";
  $("driveMsg").className = "muted";
  $("driveMsg").textContent = "";
  show("vPreview", inv.number, { back: () => openEditor(current) });
}
$("btnEditFromPreview").onclick = () => openEditor(current);

// Two taps on purpose. Phones only open the share sheet straight from a tap; after the Google popup,
// PDF creation and upload (several seconds) the browser refuses it, and the fallback opened the PDF in
// this tab, losing the Drive status. So tap 1 creates the PDF and saves it to Drive; tap 2 shares it.
let prepared = null; // { file, sig } for the PDF ready to share

function sharePrepared() {
  const { file } = prepared;
  const openFallback = () => {
    const url = URL.createObjectURL(file);
    const a = document.createElement("a");
    a.href = url;
    a.download = file.name;
    a.target = "_blank";     // never replace this page with the PDF
    a.rel = "noopener";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  };
  if (navigator.canShare?.({ files: [file] })) {
    navigator.share({ files: [file], title: current.number }).catch((err) => {
      if (err.name !== "AbortError") { console.error(err); openFallback(); }
    });
  } else {
    openFallback();
  }
}

$("btnShare").onclick = async () => {
  const btn = $("btnShare");
  const msg = $("driveMsg");
  const inv = current;

  // Second tap: share the PDF that is already made (no waiting, so the share sheet is allowed).
  if (prepared && prepared.sig === sigOf(inv)) { sharePrepared(); return; }

  if (typeof html2pdf === "undefined") {
    msg.className = "err";
    msg.textContent = "PDF library did not load. Check your connection and reload.";
    return;
  }
  msg.className = "muted";
  msg.textContent = "Creating PDF and saving to Google Drive...";
  btn.disabled = true;
  btn.textContent = "Working...";
  const needUpload = !inDrive(inv);
  let driveError = "";
  try {
    // Get the Drive token first: the Google popup needs to open straight from the tap.
    let token = null;
    if (needUpload) {
      try { token = await driveToken(); }
      catch (e) { driveError = `Could not connect to Google Drive (${e.code || e.message}).`; console.error(e); }
    }
    const safeName = inv.clientName.replace(/[\\/:*?"<>|]/g, "").trim();
    const filename = `${inv.number} ${safeName}.pdf`;
    const blob = await html2pdf().set({
      margin: 10, filename, image: { type: "jpeg", quality: 0.95 },
      html2canvas: { scale: 2 }, jsPDF: { unit: "mm", format: "letter", orientation: "portrait" }
    }).from($("paper")).outputPdf("blob");
    prepared = { file: new File([blob], filename, { type: "application/pdf" }), sig: sigOf(inv) };

    let uploaded = null;
    if (token) {
      const version = (inv.driveFiles?.length || 0) + 1;
      const driveName = version === 1 ? filename : filename.replace(/\.pdf$/, ` (v${version}).pdf`);
      try { uploaded = await uploadPdf(token, blob, driveName); }
      catch (e) { driveError = `Upload to Drive failed (${e.message}).`; console.error(e); }
    }

    if (uploaded) {
      const driveFiles = [...(inv.driveFiles || []), { id: uploaded.id, name: uploaded.name, at: Date.now() }];
      const driveSig = sigOf(inv);
      current = { ...inv, driveFiles, driveSig };
      setDoc(userDoc("invoices", inv.id), { driveFiles, driveSig }, { merge: true })
        .catch((err) => { console.error(err); alert(`Saved to Drive, but could not record it (${err.code || err.message}).`); });
      msg.className = "ok";
      msg.textContent = `Saved to Google Drive > ${driveFolder()} > ${uploaded.name}`;
    } else if (!needUpload) {
      msg.className = "ok";
      msg.textContent = "This version is already in Google Drive.";
    } else {
      msg.className = "err";
      msg.textContent = `${driveError || "Not saved to Drive."} Go back and tap Preview / PDF again to retry.`;
    }
    btn.textContent = "Share PDF";
  } catch (err) {
    prepared = null;
    btn.textContent = "Save to Drive & create PDF";
    msg.className = "err";
    msg.textContent = "Could not create the PDF.";
    console.error(err);
  } finally {
    btn.disabled = false;
  }
};

// ---------- settings ----------
const sForm = $("settingsForm");
$("prefixLabel").textContent = NUMBER_PREFIX;

function openSettings(message = "") {
  $("settingsMsg").textContent = message;
  const b = business || {};
  sForm.bName.value = b.name || "";
  sForm.bAddress.value = b.address || "";
  sForm.bPhone.value = b.phone || "";
  sForm.bEmail.value = b.email || "";
  sForm.bGst.value = b.gstNumber || "";
  sForm.bDrive.value = b.driveFolder || "";
  sForm.nextNumber.value = nextSeq;
  show("vSettings", "Settings", { back: business ? showList : null });
}
$("navSettings").onclick = () => openSettings();

sForm.onsubmit = async (e) => {
  e.preventDefault();
  const f = new FormData(sForm);
  const n = parseInt(f.get("nextNumber"), 10);
  if (!Number.isInteger(n) || n < 1) { $("settingsMsg").textContent = "Enter a whole number for the next invoice."; return; }
  const biz = {
    name: f.get("bName").trim(),
    address: f.get("bAddress").trim(),
    phone: f.get("bPhone").trim(),
    email: f.get("bEmail").trim(),
    gstNumber: f.get("bGst").trim(),
    driveFolder: f.get("bDrive").trim() || DEFAULT_DRIVE_FOLDER
  };
  try {
    const batch = writeBatch(db);
    batch.set(userDoc("meta", "business"), biz);
    batch.set(userDoc("meta", "counter"), { next: n });
    await batch.commit();
    const firstRun = !business;
    business = biz;
    nextSeq = n;
    if (firstRun) { showList(); return; }   // first setup done: go straight to the invoice list
    $("settingsMsg").textContent = `Saved. The next invoice will be ${NUMBER_PREFIX}${n}.`;
  } catch (err) {
    $("settingsMsg").textContent = err.code === "permission-denied"
      ? `Could not save: this Google account (${auth.currentUser?.email || "unknown"}) is not allowed. Its UID must be added to the Firestore rules.`
      : `Could not save (${err.code || err.message}).`;
    console.error(err);
  }
};

$("btnExport").onclick = () => {
  const blob = new Blob([JSON.stringify({ nextSeq, invoices }, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `invoices-backup-${todayEdmonton()}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
};
