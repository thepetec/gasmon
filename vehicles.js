/* Vehicles tool (pool vehicles, and Workboard vehicles shown greyed out).
   A separate module: it keeps its own data, screens and saving, and only borrows sign-in, the database
   connection, the top bar and the save log from index.html (passed in through Vehicles.init).
   Nothing here is loaded until the Vehicles tool is opened, and an error here can't stop the other tools.

   Database (see firestore.rules):
   - bookItems/{id}  things that can be booked. Now: vehicles (kind "vehicle", type "Pool" or "Workboard").
                     Later possibly equipment, using the same board. Only admins can add or change them.
   - staff/{email}   one per person: name, initials, team, left. Written by index.html when someone picks their
                     team; admins can change initials, team and "left" here.
   - bookSlots/{itemId_YYYY-MM-DD_SLOT}  one half-day slot on the booking board (SLOT = AM, PM or EVE):
                     people (initials) and an optional note. Anyone can change any slot; every change is in the
                     save log, which is also the slot's history. Clearing a slot empties it (nothing is deleted).
   3.9: vehicles, staff and admins. 4.0: the booking board (month and day views). Journeys come next. */
(function(){
"use strict";

// Admins can add and edit vehicles and staff. MUST match isAdmin() in firestore.rules.
const ADMINS = ["peter@geosphere-environmental.co.uk", "tom.powling@geosphere-environmental.co.uk", "petercoynework@gmail.com"];
const TEAMS = ["SI", "Eco", "Admin"];
const TYPES = ["Pool", "Workboard"];
const DUE_SOON_DAYS = 30;

// The fleet as on the Vehicle Board (December 2026), plus the Workboard vehicles. Offered to admins once,
// when no vehicles have been set up. Mileage, MOT and service are left blank: mileage is set by the first
// journey recorded in the app, and the dates can be added at any time.
const STARTING_FLEET = [
  {type:"Pool", name:"Peugeot Expert", reg:"MH74 JYV"},
  {type:"Pool", name:"Peugeot Expert", reg:"MH74 JZA"},
  {type:"Pool", name:"Kia Ceed Sportswagon", reg:"BV24 ZPZ"},
  {type:"Pool", name:"Kia Sportage", reg:"AV25 NBK", priorityFor:"FT"},
  {type:"Pool", name:"Kia Sportage", reg:"AV25 LHM", priorityFor:"FT", notes:"Roof rack. Best for bat surveys."},
  {type:"Pool", name:"Skoda Kodiaq", reg:"AX73 GGP", lastResort:true, availableUntil:"2027-01-13",
   notes:"Please use other vehicles first. High mileage and mustn't be damaged."},
  {type:"Workboard", name:"Vauxhall Movano", reg:"AX17 FJU"},
  {type:"Workboard", name:"Vauxhall Movano", reg:"AX17 FJN"},
  {type:"Workboard", name:"Toyota Hilux", reg:"EN17 VKU"}
];

let H = null;                  // what index.html lends us
const items = new Map();       // id -> bookable item
const staff = new Map();       // email -> staff record
let unsubs = [], started = false;
let loaded = {items:false, staff:false}, pending = {items:false, staff:false};
let loadError = "";
let screen = [];               // current route parts, e.g. ["v","veh_AV25NBK","edit"]
let draft = null;              // values of the add/edit form while it's open

/* Booking board state */
const SLOTS = ["AM", "PM", "EVE"];
const SLOT_NAMES = {AM:"Morning", PM:"Afternoon", EVE:"Evening / overnight"};
const slotsMonth = new Map();  // slot id -> slot, for the month on screen
const slotsSoon = new Map();   // slot id -> slot, today and the next 13 days (home screen)
let monthShown = "", monthUnsub = null, monthLoaded = false;
let soonUnsub = null, soonFrom = "", soonLoaded = false;
let slotError = "";
let sel = null;                // board selection {a:{r,c}, f:{r,c}}
let dragging = false;
let editor = null;             // open editor {targets, single}
let lastUndo = null;           // slots as they were before the last change
let refreshWaiting = false;
let lastPointer = "mouse";      // how the last tap or click was made: mouse, touch or pen
// England and Wales bank holidays. Updated from gov.uk when online; this list covers until then.
const BANK_HOLS = {"2026-01-01":"New Year's Day","2026-04-03":"Good Friday","2026-04-06":"Easter Monday","2026-05-04":"Early May bank holiday",
  "2026-05-25":"Spring bank holiday","2026-08-31":"Summer bank holiday","2026-12-25":"Christmas Day","2026-12-28":"Boxing Day (substitute day)",
  "2027-01-01":"New Year's Day","2027-03-26":"Good Friday","2027-03-29":"Easter Monday","2027-05-03":"Early May bank holiday",
  "2027-05-31":"Spring bank holiday","2027-08-30":"Summer bank holiday","2027-12-27":"Christmas Day (substitute day)","2027-12-28":"Boxing Day (substitute day)",
  "2028-01-03":"New Year's Day (substitute day)","2028-04-14":"Good Friday","2028-04-17":"Easter Monday","2028-05-01":"Early May bank holiday",
  "2028-05-29":"Spring bank holiday","2028-08-28":"Summer bank holiday","2028-12-25":"Christmas Day","2028-12-26":"Boxing Day"};

/* ---------- Helpers ---------- */
const esc = s => H.esc(s);
const filled = v => v !== undefined && v !== null && String(v).trim() !== "";
const me = () => String((H.user()||{}).email||"").toLowerCase();
const isAdmin = () => ADMINS.includes(me());
function todayStr(){ const d=new Date(); d.setMinutes(d.getMinutes()-d.getTimezoneOffset()); return d.toISOString().slice(0,10); }
function fmtDay(s){ if(!s) return ""; const d=new Date(s+"T12:00:00"); return isNaN(d) ? String(s) : d.toLocaleDateString("en-GB",{day:"numeric",month:"short",year:"numeric"}); }
function daysUntil(s){ if(!s) return null; const a=new Date(s+"T12:00:00"), b=new Date(todayStr()+"T12:00:00"); return isNaN(a) ? null : Math.round((a-b)/86400000); }
function normReg(s){ return String(s||"").toUpperCase().replace(/\s+/g," ").trim(); }
function regId(reg){ return "veh_" + normReg(reg).replace(/[^A-Z0-9]/g,""); }
function sortName(a,b){ return String(a.name||"").localeCompare(String(b.name||"")) || String(a.reg||"").localeCompare(String(b.reg||"")); }
function typing(){ const a=document.activeElement; return !!(a && a.matches && a.matches("main input, main textarea")); }
function onScreen(){ return H && H.curKind()==="veh"; }

/* ---------- Data ---------- */
function start(){
  if(started) return; started = true;
  const FB = H.FB, db = H.db();
  const fail = what => e => {
    loadError = e && e.code==="permission-denied"
      ? `The database refused access to ${what}. Publish the updated Firestore rules (version 3.9 adds bookItems and staff). Gas monitoring, DRIT tests and field records aren't affected.`
      : `Vehicles sync problem (${what}): ` + (e && (e.code||e.message));
    loaded.items = loaded.staff = true; refresh();
  };
  unsubs.push(FB.onSnapshot(FB.collection(db,"bookItems"), {includeMetadataChanges:true}, snap => {
    items.clear(); snap.forEach(d => items.set(d.id, {...d.data(), id:d.id}));
    loaded.items = true; pending.items = snap.metadata.hasPendingWrites; loadError = ""; refresh();
  }, fail("vehicles")));
  unsubs.push(FB.onSnapshot(FB.collection(db,"staff"), {includeMetadataChanges:true}, snap => {
    staff.clear(); snap.forEach(d => staff.set(d.id, {...d.data(), id:d.id}));
    loaded.staff = true; pending.staff = snap.metadata.hasPendingWrites; refresh();
  }, fail("the staff list")));
  watchSoon();
}
function stop(){
  unsubs.forEach(f=>{ try{ f(); }catch(e){} }); unsubs = []; started = false;
  for(const f of [monthUnsub, soonUnsub]) if(f) try{ f(); }catch(e){}
  monthUnsub = soonUnsub = null; monthShown = soonFrom = ""; monthLoaded = soonLoaded = false; slotsMonth.clear(); slotsSoon.clear(); slotError = "";
  closeEditor(true); sel = null; lastUndo = null;
  items.clear(); staff.clear(); loaded = {items:false, staff:false}; pending = {items:false, staff:false}; loadError = "";
}
// Redraw after new data, except on the add/edit form (it would lose what's being typed) or while typing.
function refresh(){
  if(!onScreen()) return;
  if(editor || typing()){ refreshWaiting = true; return; } // redraw once the editor closes
  refreshWaiting = false;
  if((screen[0]==="new" || screen[2]==="edit") && draft) return; // form already showing
  render(true);
}
function saved(p, what){
  p.catch(e => { loadError = `Couldn't save ${what}: ` + (e.code||e.message); H.toast(loadError, 5000); refresh(); });
}
function writeItem(id, fields, isNew){
  const FB = H.FB, db = H.db(), by = me();
  const stamp = isNew ? {createdAt:FB.serverTimestamp(), createdBy:by} : {};
  const full = {...fields, ...stamp, updatedAt:FB.serverTimestamp(), updatedBy:by};
  saved(isNew ? FB.setDoc(FB.doc(db,"bookItems",id), full, {merge:true}) : FB.updateDoc(FB.doc(db,"bookItems",id), full), "the vehicle");
  H.logSave("bookItems", id, fields, isNew ? "create" : "update");
}
function writeStaff(email, fields){
  const FB = H.FB;
  saved(FB.updateDoc(FB.doc(H.db(),"staff",email), {...fields, updatedAt:FB.serverTimestamp(), updatedBy:me()}), "the staff list");
  H.logSave("staff", email, fields, "update");
}

/* ---------- Status ---------- */
// Version 3.9 only knows whether a vehicle is in use. Bookings, journeys and off-road periods
// (later versions) will add "Out with …", "Booked" and "Off road".
function statusOf(it){
  const left = daysUntil(it.availableUntil);
  if(it.active===false) return {label:"Not in use", cls:"mute-p", rank:3, faded:true};
  if(left!==null && left<0) return {label:"Gone back", cls:"mute-p", rank:3, faded:true};
  if(it.type==="Workboard") return {label:"Workboard", cls:"mute-p", rank:2, faded:true};
  return {label:"Available", cls:"ok-p", rank:it.lastResort ? 1 : 0, faded:false};
}
function dueFlag(label, date){
  const n = daysUntil(date); if(n===null) return "";
  if(n<0) return `<span class="pill warn-p">${label} overdue</span>`;
  if(n<=DUE_SOON_DAYS) return `<span class="pill soon-p">${label} due ${esc(fmtDay(date))}</span>`;
  return "";
}
function flagsHTML(it){
  const st = statusOf(it); if(st.rank===3) return "";
  const f = [dueFlag("MOT", it.motDue), dueFlag("Service", it.serviceDue)];
  if(it.lastResort) f.push(`<span class="pill mute-p">Last resort</span>`);
  return f.filter(Boolean).join(" ");
}
function subLine(it){
  const bits = [];
  if(filled(it.priorityFor)) bits.push(`Priority for ${esc(it.priorityFor)}`);
  if(filled(it.availableUntil) && daysUntil(it.availableUntil)>=0) bits.push(`Temporary, until ${esc(fmtDay(it.availableUntil))}`);
  if(it.type==="Workboard" && it.active!==false) bits.push("Booked on the Workboard");
  if(filled(it.notes)) bits.push(esc(it.notes));
  return bits.join(" · ");
}
function vehicles(){
  return [...items.values()].filter(i=>i.kind==="vehicle" && !i.deleted)
    .sort((a,b)=>statusOf(a).rank-statusOf(b).rank || sortName(a,b));
}

/* ---------- Screens ---------- */
function route(parts){
  H.setCur({kind:"veh"}); H.setLastMod("veh");
  if(screen.join("/") !== (parts||[]).join("/")){ draft = null; sel = null; }
  closeEditor(true);
  screen = parts || [];
  start();
  render(false);
}
function render(keepScroll){
  const y = window.scrollY;
  const [a, b, c] = screen;
  setWide(a==="board");
  if(a==="board") renderBoard(/^\d{4}-\d{2}$/.test(b||"") ? b : todayStr().slice(0,7));
  else if(a==="day") renderDay(/^\d{4}-\d{2}-\d{2}$/.test(b||"") ? b : todayStr());
  else if(a==="new") renderEdit(null);
  else if(a==="staff") renderStaff();
  else if(a==="v" && b && c==="edit") renderEdit(b);
  else if(a==="v" && b) renderItem(b);
  else renderHome();
  if(keepScroll) window.scrollTo(0, y);
}
function waitHTML(){ return `<p class="muted" style="text-align:center;padding:40px 0">Loading…</p>`; }
function errHTML(){ return loadError ? `<p class="notice err-notice">${esc(loadError)}</p>` : ""; }
const WIP = `<p class="notice" style="border-left-color:var(--warn)"><strong>Work in progress.</strong> Vehicles is being set up and tested. Keep using the Vehicle Board and the log books for now.</p>`;

function renderHome(){
  H.bar("Vehicles", "#/", null, "Tools");
  const app = document.getElementById("app");
  let h = WIP + errHTML();
  if(!loaded.items){ app.innerHTML = h + waitHTML(); return; }
  const vs = vehicles();
  if(vs.length){
    h += `<div class="row" style="margin:4px 0 2px">${wideScreen()
      ? `<a class="btn hv" href="#/veh/board">Booking board</a><a class="btn" href="#/veh/day">Day view</a>`
      : `<a class="btn hv" href="#/veh/day">Book (day view)</a><a class="btn" href="#/veh/board">Month board</a>`}</div>`;
    h += myBookingsHTML();
    h += `<h2>Vehicles today</h2><div class="list">${vs.map(it=>{
      const st = todayStatus(it), sub = subLine(it), fl = flagsHTML(it);
      return `<a class="item vitem${st.faded?" faded":""}" href="#/veh/v/${esc(it.id)}"><div class="main">
        <div class="title">${esc(it.name||"Vehicle")} <span class="vreg">${esc(it.reg||"")}</span></div>
        ${st.today?`<div class="sub"><b>Today: ${st.today}</b></div>`:""}${sub?`<div class="sub">${sub}</div>`:""}${fl?`<div class="vflags">${fl}</div>`:""}</div>
        <span class="pill ${st.cls}">${esc(st.label)}</span><span class="chev">›</span></a>`; }).join("")}</div>`;
  } else {
    h += `<div class="panel empty"><p class="muted">No vehicles have been set up yet.</p>
      ${isAdmin() && !pending.items ? `<button class="btn hv block" data-vact="seed">Add the current fleet (${STARTING_FLEET.length} vehicles)</button>
      <p class="muted small" style="margin:8px 0 0">The six vehicles on the Vehicle Board, plus the two Movanos and the Hilux as Workboard vehicles. You can change any of them afterwards.</p>` : ""}</div>`;
  }
  h += `<p class="muted small" style="margin-top:12px">Coming next: taking vehicles out and returning them.</p>`;
  if(isAdmin()) h += `<h2>Admin</h2><div class="row"><a class="btn" href="#/veh/new">Add a vehicle</a><a class="btn" href="#/veh/staff">Staff and initials</a></div>`;
  app.innerHTML = h;
}

function renderItem(id){
  const it = items.get(id);
  if(!it){ H.bar("Vehicle", "#/veh", "veh"); document.getElementById("app").innerHTML = errHTML() + (loaded.items ? `<div class="panel empty"><p class="muted">This vehicle isn't on the list.</p></div>` : waitHTML()); return; }
  H.bar(it.name || "Vehicle", "#/veh", "veh", "Vehicles");
  const st = statusOf(it), fl = flagsHTML(it);
  const row = (k, v) => `<dt>${k}</dt><dd>${v}</dd>`;
  const none = `<span class="muted" style="font-weight:500">Not set</span>`;
  let h = errHTML() + `<div class="panel summary"><p style="margin:0 0 10px"><span class="pill ${st.cls}">${esc(st.label)}</span> ${fl}</p><dl>
    ${row("Registration", esc(it.reg)||none)}
    ${row("Type", esc(it.type||"Pool") + (it.type==="Workboard" ? ` <span class="muted small" style="font-weight:500">(booked on the Workboard)</span>` : ""))}
    ${row("In use", it.active===false ? "No" : "Yes")}
    ${filled(it.notes) ? row("Notes", esc(it.notes)) : ""}
    ${filled(it.priorityFor) ? row("Priority for", esc(it.priorityFor)) : ""}
    ${it.lastResort ? row("Last resort", "Yes, use other vehicles first") : ""}
    ${filled(it.availableUntil) ? row("Available until", esc(fmtDay(it.availableUntil))) : ""}
    ${row("Mileage", filled(it.mileage) ? esc(Number(it.mileage).toLocaleString("en-GB")) : `<span class="muted" style="font-weight:500">Set by its first journey in the app</span>`)}
    ${row("MOT due", filled(it.motDue) ? esc(fmtDay(it.motDue)) : none)}
    ${row("Service due", [filled(it.serviceDue)?esc(fmtDay(it.serviceDue)):"", filled(it.serviceDueMiles)?esc(Number(it.serviceDueMiles).toLocaleString("en-GB"))+" miles":""].filter(Boolean).join(" or ") || none)}
  </dl></div>`;
  h += isAdmin() ? `<div style="margin-top:14px"><a class="btn primary block" href="#/veh/v/${esc(id)}/edit">Edit vehicle</a></div>`
                 : `<p class="muted small" style="margin-top:12px">Only admins can change vehicle details.</p>`;
  document.getElementById("app").innerHTML = h;
}

/* Add / edit form. Kept in "draft" until Save, so a sync update can't wipe it. */
function blankDraft(){ return {type:"Pool", name:"", reg:"", notes:"", priorityFor:"", lastResort:false, availableUntil:"", motDue:"", serviceDue:"", serviceDueMiles:"", active:true}; }
function draftFrom(it){ const d = blankDraft(); for(const k of Object.keys(d)) if(it[k]!==undefined && it[k]!==null) d[k] = it[k]; d.serviceDueMiles = filled(it.serviceDueMiles) ? String(it.serviceDueMiles) : ""; return d; }
function segHTML(key, opts, val){
  return `<div class="seg" role="group" data-vseg="${key}">${opts.map(([v,l])=>`<button type="button" data-val="${esc(v)}" aria-pressed="${String(v)===String(val)}">${esc(l)}</button>`).join("")}</div>`;
}
function renderEdit(id){
  const it = id ? items.get(id) : null;
  if(!isAdmin()){ H.bar("Vehicles", "#/veh", "veh"); document.getElementById("app").innerHTML = `<div class="panel"><p>Only admins can add or change vehicles.</p></div>`; return; }
  if(id && !it){ H.bar("Edit vehicle", "#/veh", "veh"); document.getElementById("app").innerHTML = errHTML() + (loaded.items ? `<div class="panel empty"><p class="muted">This vehicle isn't on the list.</p></div>` : waitHTML()); return; }
  if(!draft) draft = it ? draftFrom(it) : blankDraft();
  const d = draft;
  H.bar(it ? "Edit vehicle" : "Add a vehicle", it ? `#/veh/v/${id}` : "#/veh", "veh", "Cancel");
  const inp = (k, label, extra, hint) => `<div class="field wide"><label for="v_${k}">${label}${hint?` <span class="unit">${hint}</span>`:""}</label><input type="text" id="v_${k}" data-vk="${k}" value="${esc(d[k])}" autocomplete="off" ${extra||""}></div>`;
  const date = (k, label) => `<div class="field"><label for="v_${k}">${label}</label><input type="date" id="v_${k}" data-vk="${k}" value="${esc(d[k])}"></div>`;
  document.getElementById("app").innerHTML = errHTML() + `<div class="panel"><div class="grid">
    ${inp("name","Name",'placeholder="e.g. Kia Sportage"')}
    ${inp("reg","Registration",'autocapitalize="characters" autocorrect="off" spellcheck="false" placeholder="e.g. AV25 NBK"')}
    <div class="field wide"><label>Type</label>${segHTML("type", TYPES.map(t=>[t, t==="Workboard"?"Workboard (greyed out)":t]), d.type)}
      <p class="muted small" style="margin:4px 0 0">Workboard vehicles are booked on the Workboard. They're listed here greyed out; change them to Pool to make them bookable.</p></div>
    <div class="field wide"><label for="v_notes">Notes <span class="unit">shown on the board</span></label><textarea id="v_notes" data-vk="notes" rows="2" placeholder="e.g. Roof rack. Best for bat surveys.">${esc(d.notes)}</textarea></div>
    ${inp("priorityFor","Priority for",'autocapitalize="characters" autocorrect="off" spellcheck="false" placeholder="e.g. FT"',"initials, optional")}
    <div class="field wide"><label>Last resort</label>${segHTML("lastResort", [[false,"No"],[true,"Yes, use other vehicles first"]], d.lastResort)}</div>
    <div class="field wide"><label for="v_availableUntil">Available until <span class="unit">for temporary vehicles; leave blank if not</span></label><input type="date" id="v_availableUntil" data-vk="availableUntil" value="${esc(d.availableUntil)}"></div>
    ${date("motDue","MOT due")}
    ${date("serviceDue","Service due")}
    <div class="field wide"><label for="v_serviceDueMiles">Service due at <span class="unit">miles, optional</span></label><input type="text" id="v_serviceDueMiles" data-vk="serviceDueMiles" inputmode="numeric" value="${esc(d.serviceDueMiles)}" autocomplete="off"></div>
    <div class="field wide"><label>In use</label>${segHTML("active", [[true,"Yes"],[false,"No, sold or gone"]], d.active)}</div>
    <div class="field wide"><p class="muted small" style="margin:0">Mileage isn't entered here: the first journey recorded in the app sets it.</p></div>
    <div class="field wide"><button class="btn primary block" data-vact="save">${it ? "Save changes" : "Add vehicle"}</button><p class="warn" id="v_err"></p></div>
  </div></div>`;
  if(!it){ const el = document.getElementById("v_name"); if(el) el.focus({preventScroll:true}); }
}
function readDraft(){
  document.querySelectorAll("main [data-vk]").forEach(el => { draft[el.dataset.vk] = el.value; });
  return draft;
}
function cleanDraft(d){
  const miles = String(d.serviceDueMiles||"").replace(/[,\s]/g,"");
  return {kind:"vehicle", type:TYPES.includes(d.type)?d.type:"Pool", name:String(d.name||"").trim(), reg:normReg(d.reg),
    notes:String(d.notes||"").trim(), priorityFor:String(d.priorityFor||"").trim().toUpperCase(), lastResort:!!d.lastResort,
    availableUntil:d.availableUntil||"", motDue:d.motDue||"", serviceDue:d.serviceDue||"",
    serviceDueMiles: /^\d+$/.test(miles) ? Number(miles) : null, active:d.active!==false};
}
function saveDraft(){
  const id = screen[0]==="v" ? screen[1] : null, it = id ? items.get(id) : null;
  const v = cleanDraft(readDraft()), err = document.getElementById("v_err");
  const fail = m => { if(err) err.textContent = m; };
  if(!v.name) return fail("Give the vehicle a name, e.g. Kia Sportage.");
  if(!v.reg) return fail("Enter the registration.");
  if(filled(draft.serviceDueMiles) && v.serviceDueMiles===null) return fail("Service miles should be a whole number, e.g. 60000.");
  const compact = r => normReg(r).replace(/[^A-Z0-9]/g,"");
  const clash = [...items.values()].find(x => x.id!==id && compact(x.reg)===compact(v.reg));
  if(clash) return fail(`${clash.name} already has the registration ${v.reg}.`);
  if(!it){
    const newId = items.has(regId(v.reg)) ? "veh_"+H.uid() : regId(v.reg);
    writeItem(newId, v, true); draft = null; H.toast(`Added ${v.name}`); location.hash = `#/veh/v/${newId}`; return;
  }
  const changes = {};
  for(const [k,val] of Object.entries(v)){ const old = it[k] ?? (typeof val==="boolean" ? (k==="active") : (k==="serviceDueMiles" ? null : "")); if(old!==val) changes[k] = val; }
  draft = null;
  if(Object.keys(changes).length){ writeItem(it.id, changes, false); H.toast("Saved"); }
  location.hash = `#/veh/v/${it.id}`;
}
function seedFleet(){
  if(!isAdmin() || vehicles().length) return;
  if(!confirm(`Add ${STARTING_FLEET.length} vehicles: the six on the Vehicle Board and three Workboard vehicles?`)) return;
  for(const f of STARTING_FLEET){
    const v = cleanDraft({...blankDraft(), ...f});
    if(!items.has(regId(v.reg))) writeItem(regId(v.reg), v, true);
  }
  H.toast("Vehicles added");
}

/* Staff and initials (admins). Everyone appears here once they've picked their team in the app. */
function renderStaff(){
  H.bar("Staff and initials", "#/veh", "veh", "Vehicles");
  const app = document.getElementById("app");
  if(!isAdmin()){ app.innerHTML = `<div class="panel"><p>Only admins can change staff details.</p></div>`; return; }
  if(!loaded.staff){ app.innerHTML = errHTML() + waitHTML(); return; }
  const people = [...staff.values()].sort((a,b)=>!!a.left-!!b.left || String(a.name||a.id).localeCompare(String(b.name||b.id)));
  const counts = {}; people.filter(p=>!p.left).forEach(p=>{ const k=String(p.initials||"").toUpperCase(); if(k) counts[k]=(counts[k]||0)+1; });
  let h = errHTML() + `<p class="notice">People appear here once they've opened the app and picked their team. Initials are used on the booking board, so two people mustn't share them (e.g. use CJB for the second CB).</p>`;
  if(!people.length) h += `<div class="panel empty"><p class="muted">Nobody yet.</p></div>`;
  h += `<div class="list">${people.map(p=>{
    const dup = !p.left && counts[String(p.initials||"").toUpperCase()]>1;
    return `<div class="panel staffrow${p.left?" faded":""}">
      <p style="margin:0 0 8px"><b>${esc(p.name||p.id)}</b><br><span class="muted small">${esc(p.id)}</span></p>
      <div class="grid">
        <div class="field${dup?" has-warn":""}"><label for="s_${esc(p.id)}">Initials</label><input type="text" id="s_${esc(p.id)}" data-staff="${esc(p.id)}" data-sk="initials" value="${esc(p.initials)}" autocapitalize="characters" autocomplete="off" autocorrect="off" spellcheck="false">
          ${dup?`<p class="warn">Shared with someone else.</p>`:""}</div>
        <div class="field"><label>Team</label>${segHTML("team:"+p.id, TEAMS.map(t=>[t,t]), p.team)}</div>
        <div class="field wide"><label>Left the company</label>${segHTML("left:"+p.id, [[false,"No"],[true,"Yes"]], !!p.left)}</div>
      </div></div>`; }).join("")}</div>`;
  app.innerHTML = h;
}

/* ---------- Booking board (4.0) ---------- */
// Laid out like the Vehicle Board workbook: days down the side, each vehicle across as AM / PM / EVE.
// Click a cell and type initials; drag to select several; Delete clears; Ctrl+Z undoes the last change.
// On a phone, the day view is easier: one day, one card per vehicle, tap a slot to book it.
const slotId = (itemId, date, slot) => `${itemId}_${date}_${slot}`;
function getSlot(itemId, date, slot){ const id = slotId(itemId, date, slot); return slotsMonth.get(id) || slotsSoon.get(id) || null; }
function peopleOf(s){ return s && Array.isArray(s.people) ? s.people.filter(Boolean) : []; }
function noteOf(s){ return s && filled(s.note) ? String(s.note) : ""; }
function ymd(d){ return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`; }
function addDays(s, n){ const d = new Date(s+"T12:00:00"); d.setDate(d.getDate()+n); return ymd(d); }
function addMonths(ym, n){ const d = new Date(ym+"-15T12:00:00"); d.setMonth(d.getMonth()+n); return ymd(d).slice(0,7); }
function monthDays(ym){ const out = []; for(let d = ym+"-01"; d.slice(0,7)===ym; d = addDays(d,1)) out.push(d); return out; }
function dayLabel(s, opts){ return new Date(s+"T12:00:00").toLocaleDateString("en-GB", opts||{weekday:"short", day:"numeric", month:"short"}); }
function isWeekend(s){ const g = new Date(s+"T12:00:00").getDay(); return g===0 || g===6; }
function wideScreen(){ return window.matchMedia("(min-width: 900px)").matches; }
function coarse(){ return window.matchMedia("(pointer: coarse)").matches; }
function setWide(on){ document.body.classList.toggle("vwide", !!on); }
function sameList(a, b){ return a.length===b.length && a.every((x,i)=>x===b[i]); }
// Initials used for "mine" highlighting and the "Me" button: the staff record's, else from the account name.
function myInitials(){
  const s = staff.get(me()); if(s && filled(s.initials)) return String(s.initials).toUpperCase();
  return String((H.user()||{}).displayName||"").split(/\s+/).filter(Boolean).map(w=>w[0].toUpperCase()).join("");
}
function knownInitials(){ return new Set([...staff.values()].filter(p=>!p.left && filled(p.initials)).map(p=>String(p.initials).toUpperCase())); }
// Can this vehicle be booked on this day? Workboard vehicles and temporary vehicles after their date can't.
function bookable(v, date){
  if(!v || v.active===false || v.type==="Workboard") return false;
  if(filled(v.availableUntil) && date > v.availableUntil) return false;
  return true;
}
function poolForMonth(ym){
  return vehicles().filter(v => v.active!==false && !(filled(v.availableUntil) && v.availableUntil < ym+"-01"));
}

function watchQuery(from, to, map, onDone){
  const FB = H.FB, db = H.db();
  return FB.onSnapshot(FB.query(FB.collection(db,"bookSlots"), FB.where("date",">=",from), FB.where("date","<=",to)), {includeMetadataChanges:true}, snap => {
    map.clear(); snap.forEach(d => map.set(d.id, {...d.data(), id:d.id}));
    slotError = ""; onDone(); refresh();
  }, e => {
    slotError = e && e.code==="permission-denied"
      ? "The database refused access to bookings. Publish the updated Firestore rules (version 4.0 adds bookSlots). The other tools aren't affected."
      : "Bookings sync problem: " + (e && (e.code||e.message));
    onDone(); refresh();
  });
}
function watchMonth(ym){
  if(monthShown===ym && monthUnsub) return;
  if(monthUnsub) try{ monthUnsub(); }catch(e){}
  slotsMonth.clear(); monthShown = ym; monthLoaded = false;
  monthUnsub = watchQuery(ym+"-01", ym+"-31", slotsMonth, ()=>{ monthLoaded = true; });
}
function watchSoon(){
  const t = todayStr(); if(soonFrom===t && soonUnsub) return;
  if(soonUnsub) try{ soonUnsub(); }catch(e){}
  soonFrom = t; soonLoaded = false;
  soonUnsub = watchQuery(t, addDays(t, 13), slotsSoon, ()=>{ soonLoaded = true; });
}

/* Home screen: today's bookings on each vehicle and the person's own bookings. */
function todayStatus(it){
  const st = statusOf(it); if(st.rank>=2) return st;
  const t = todayStr(), bits = SLOTS.map(s => { const p = peopleOf(getSlot(it.id, t, s)); return p.length ? `${s} ${p.join("/")}` : ""; }).filter(Boolean);
  if(!bookable(it, t)) return {...st, label:"Gone back", cls:"mute-p", faded:true};
  return bits.length ? {...st, label:"Booked today", cls:"soon-p", today:esc(bits.join(" · "))} : st;
}
function myBookingsHTML(){
  if(!soonLoaded) return "";
  const mine = myInitials(); if(!mine) return "";
  const rows = new Map(); // date|item -> slots
  for(const s of slotsSoon.values()){
    if(!peopleOf(s).includes(mine) || !items.has(s.itemId)) continue;
    const k = s.date+"|"+s.itemId; if(!rows.has(k)) rows.set(k, []); rows.get(k).push(s.slot);
  }
  if(!rows.size) return "";
  const list = [...rows.entries()].sort((a,b)=>a[0].localeCompare(b[0])).map(([k, sl]) => {
    const [date, id] = k.split("|"), v = items.get(id);
    sl.sort((a,b)=>SLOTS.indexOf(a)-SLOTS.indexOf(b));
    return `<a class="item" href="#/veh/day/${date}" style="min-height:52px"><div class="main"><div class="title">${esc(date===todayStr() ? "Today" : dayLabel(date))} · ${esc(sl.join(", "))}</div><div class="sub">${esc(v.name)} ${esc(v.reg||"")}</div></div><span class="chev">›</span></a>`;
  }).join("");
  return `<h2>Your bookings (${esc(mine)}), next two weeks</h2><div class="list">${list}</div>`;
}

/* Month board */
let boardCols = [], boardDays = [];
function renderBoard(ym){
  watchMonth(ym);
  const app = document.getElementById("app");
  H.bar(dayLabel(ym+"-01", {month:"long", year:"numeric"}), "#/veh", "veh", "Vehicles");
  let h = errHTML() + (slotError ? `<p class="notice err-notice">${esc(slotError)}</p>` : "");
  h += `<div class="vtool"><a class="btn small-btn" href="#/veh/board/${addMonths(ym,-1)}" aria-label="Previous month">‹ ${esc(dayLabel(addMonths(ym,-1)+"-01",{month:"short"}))}</a>
    <span class="mon">${esc(dayLabel(ym+"-01", {month:"long", year:"numeric"}))}</span>
    <a class="btn small-btn" href="#/veh/board/${addMonths(ym,1)}" aria-label="Next month">${esc(dayLabel(addMonths(ym,1)+"-01",{month:"short"}))} ›</a>
    ${ym!==todayStr().slice(0,7) ? `<a class="btn small-btn" href="#/veh/board">This month</a>` : ""}
    <a class="btn small-btn" href="#/veh/day/${ym===todayStr().slice(0,7) ? todayStr() : ym+"-01"}">Day view</a>
    <span class="muted small vhelp">${coarse() ? "Tap a cell to book it." : "Click a cell and type initials (e.g. PC or GP/AW), then Enter. Drag to select several. Delete clears. Ctrl+Z undoes."}</span></div>`;
  if(!wideScreen()) h += `<p class="notice small">On a phone the <a href="#/veh/day">day view</a> is easier. Scroll sideways to see every vehicle.</p>`;
  if(!loaded.items || !monthLoaded){ app.innerHTML = h + waitHTML(); return; }
  const vs = poolForMonth(ym);
  if(!vs.length){ app.innerHTML = h + `<div class="panel empty"><p class="muted">No vehicles set up yet.</p></div>`; return; }
  boardDays = monthDays(ym);
  boardCols = vs.flatMap(v => SLOTS.map(slot => ({v, slot})));
  const mine = myInitials(), t = todayStr();
  let head1 = `<tr><th class="corner" colspan="2" rowspan="2">${esc(dayLabel(ym+"-01",{month:"short", year:"numeric"}))}</th>`;
  let head2 = `<tr>`;
  for(const v of vs){
    const wb = v.type==="Workboard";
    const x = [wb ? "Booked on the Workboard" : "", filled(v.priorityFor) ? `Priority for ${esc(v.priorityFor)}` : "",
      filled(v.availableUntil) ? `Until ${esc(fmtDay(v.availableUntil))}` : "", v.lastResort ? "Last resort" : "", filled(v.notes) ? esc(v.notes) : ""].filter(Boolean).join(" · ");
    head1 += `<th class="vh${wb?" wb":""}${v.lastResort?" lr":""}" colspan="3" title="${esc([v.name, v.reg, v.notes].filter(Boolean).join(" · "))}"><a href="#/veh/v/${esc(v.id)}"><span class="nm">${esc(v.name)}</span> <span class="r">${esc(v.reg||"")}</span></a>${x?`<span class="x">${x}</span>`:""}</th>`;
    head2 += SLOTS.map((s,i)=>`<th class="sh${i===0?" v0":""}${wb?" wb":""}">${s}</th>`).join("");
  }
  head1 += `</tr>`; head2 += `</tr>`;
  const body = boardDays.map((d, r) => {
    const bh = BANK_HOLS[d], cls = [isWeekend(d)?"wk":"", bh?"bh":"", d===t?"today":""].filter(Boolean).join(" ");
    const cells = boardCols.map(({v, slot}, c) => {
      const s = getSlot(v.id, d, slot), p = peopleOf(s), n = noteOf(s);
      const ok = bookable(v, d), wb = v.type==="Workboard";
      const k = ["c", slot==="AM"?"v0":"", wb?"wbc":(!ok?"off":""), mine && p.includes(mine)?"mine":""].filter(Boolean).join(" ");
      const tip = ok ? [p.join("/"), n].filter(Boolean).join(" · ") : (wb ? "Booked on the Workboard" : `Not available after ${fmtDay(v.availableUntil)}`);
      return `<td class="${k}" data-r="${r}" data-c="${c}"${tip?` title="${esc(tip)}"`:""}>${esc(p.join("/"))}${n?`<span class="n">${esc(n)}</span>`:""}</td>`;
    }).join("");
    return `<tr class="${cls}"${bh?` title="${esc(bh)}"`:""}><th class="dn">${esc(dayLabel(d,{weekday:"short"}))}</th><th class="dd">${+d.slice(8)}</th>${cells}</tr>`;
  }).join("");
  h += `<div class="vwrap" id="vwrap"><table class="vboard" id="vboard"><thead>${head1}${head2}</thead><tbody>${body}</tbody></table></div>
    <p class="muted small" style="margin-top:8px">Your bookings are highlighted. Weekends and bank holidays are shaded. Hover over a day to see the bank holiday's name.</p>`;
  const keep = document.getElementById("vwrap"), sx = keep ? keep.scrollLeft : 0, sy = keep ? keep.scrollTop : null;
  app.innerHTML = h;
  // The second header row sticks just under the first.
  const tb = document.getElementById("vboard"), r1 = tb.tHead.rows[0];
  tb.tHead.rows[1].querySelectorAll("th").forEach(th => th.style.top = r1.offsetHeight + "px");
  const wrap = document.getElementById("vwrap");
  if(sy!==null){ wrap.scrollLeft = sx; wrap.scrollTop = sy; }
  else if(ym===t.slice(0,7)){ const row = tb.tBodies[0].rows[boardDays.indexOf(t)]; if(row) wrap.scrollTop = Math.max(0, row.offsetTop - r1.offsetHeight*2 - 60); }
  if(sel && (sel.f.r>=boardDays.length || sel.f.c>=boardCols.length)) sel = null;
  paintSel();
}
function cellEl(r, c){ return document.querySelector(`#vboard td[data-r="${r}"][data-c="${c}"]`); }
function selRect(){ if(!sel) return null; return {r0:Math.min(sel.a.r,sel.f.r), r1:Math.max(sel.a.r,sel.f.r), c0:Math.min(sel.a.c,sel.f.c), c1:Math.max(sel.a.c,sel.f.c)}; }
function paintSel(){
  document.querySelectorAll("#vboard td.sel").forEach(td => td.classList.remove("sel"));
  const q = selRect(); if(!q) return;
  for(let r=q.r0; r<=q.r1; r++) for(let c=q.c0; c<=q.c1; c++){ const td = cellEl(r,c); if(td) td.classList.add("sel"); }
}
// The bookable slots in the selection.
function selTargets(){
  const q = selRect(), out = []; if(!q) return out;
  for(let r=q.r0; r<=q.r1; r++) for(let c=q.c0; c<=q.c1; c++){
    const col = boardCols[c], d = boardDays[r]; if(col && d && bookable(col.v, d)) out.push({itemId:col.v.id, date:d, slot:col.slot});
  }
  return out;
}
function moveSel(dr, dc, extend){
  if(!sel) sel = {a:{r:0,c:0}, f:{r:0,c:0}};
  const f = {r:Math.max(0, Math.min(boardDays.length-1, sel.f.r+dr)), c:Math.max(0, Math.min(boardCols.length-1, sel.f.c+dc))};
  sel = extend ? {a:sel.a, f} : {a:f, f};
  paintSel(); const td = cellEl(f.r, f.c); if(td) td.scrollIntoView({block:"nearest", inline:"nearest"});
}

/* Day view (phones; works on a laptop too) */
function renderDay(d){
  watchMonth(d.slice(0,7));
  const app = document.getElementById("app"), t = todayStr();
  H.bar(d===t ? "Today" : dayLabel(d, {weekday:"long", day:"numeric", month:"short"}), "#/veh", "veh", "Vehicles");
  const bh = BANK_HOLS[d];
  let h = errHTML() + (slotError ? `<p class="notice err-notice">${esc(slotError)}</p>` : "");
  h += `<div class="vtool"><a class="btn small-btn" href="#/veh/day/${addDays(d,-1)}" aria-label="Previous day">‹ ${esc(dayLabel(addDays(d,-1),{weekday:"short"}))}</a>
    <input type="date" id="vday_pick" value="${esc(d)}" aria-label="Go to date" style="flex:1;min-width:150px;font-size:17px;min-height:44px">
    <a class="btn small-btn" href="#/veh/day/${addDays(d,1)}" aria-label="Next day">${esc(dayLabel(addDays(d,1),{weekday:"short"}))} ›</a></div>
    <div class="row" style="margin:0 0 6px">${d!==t?`<a class="btn small-btn" href="#/veh/day">Today</a>`:""}<a class="btn small-btn" href="#/veh/board/${d.slice(0,7)}">Month board</a></div>`;
  if(isWeekend(d) || bh) h += `<p class="notice small">${esc(bh || "Weekend")}</p>`;
  if(!loaded.items || !monthLoaded){ app.innerHTML = h + waitHTML(); return; }
  const mine = myInitials();
  const vs = vehicles().filter(v => v.active!==false);
  const pool = vs.filter(v => bookable(v, d)), other = vs.filter(v => !bookable(v, d));
  h += `<div class="list vday">${pool.map(v => {
    const sl = SLOTS.map(s => { const x = getSlot(v.id, d, s), p = peopleOf(x), n = noteOf(x);
      return `<button type="button" class="vslot${mine && p.includes(mine)?" mine":""}${p.length||n?" taken":""}" data-vact="day-slot" data-item="${esc(v.id)}" data-slot="${s}" aria-label="${esc(v.name)} ${SLOT_NAMES[s]}: ${esc(p.join(", ")||"free")}">
        <small>${s}</small><span>${esc(p.join("/")) || "–"}</span>${n?`<em>${esc(n)}</em>`:""}</button>`; }).join("");
    const sub = subLine(v);
    return `<div class="panel"><div style="display:flex;align-items:baseline;gap:8px"><div style="flex:1;min-width:0"><b>${esc(v.name)}</b> <span class="vreg">${esc(v.reg||"")}</span>${sub?`<div class="sub muted small">${sub}</div>`:""}</div>
      <button type="button" class="btn small-btn" data-vact="day-all" data-item="${esc(v.id)}">Whole day</button></div>
      <div class="slots">${sl}</div></div>`;
  }).join("") || `<div class="panel empty"><p class="muted">No vehicles can be booked on this day.</p></div>`}</div>`;
  if(other.length) h += `<h2>Not bookable here</h2><div class="list">${other.map(v=>`<div class="item faded" style="min-height:52px"><div class="main"><div class="title">${esc(v.name)} <span class="vreg">${esc(v.reg||"")}</span></div><div class="sub">${v.type==="Workboard" ? "Booked on the Workboard" : `Not available after ${esc(fmtDay(v.availableUntil))}`}</div></div></div>`).join("")}</div>`;
  app.innerHTML = h;
}

/* Editor: one slot, a whole day or a selection of cells. Pops up by the cell on a laptop, from the bottom on a phone. */
function openEditor(targets, anchor, firstKey){
  closeEditor(true);
  if(!targets.length){ H.toast("Those slots can't be booked."); return; }
  const single = targets.length===1, t0 = targets[0], v = items.get(t0.itemId), s0 = single ? getSlot(t0.itemId, t0.date, t0.slot) : null;
  const sameItemDay = targets.every(x=>x.itemId===t0.itemId && x.date===t0.date);
  const title = single ? `${v.name} · ${dayLabel(t0.date)} · ${SLOT_NAMES[t0.slot]}`
    : sameItemDay ? `${v.name} · ${dayLabel(t0.date)} · ${targets.map(x=>x.slot).join(", ")}` : `${targets.length} slots selected`;
  // A whole day with the same booking in every slot starts filled in with it.
  const slots = targets.map(x => getSlot(x.itemId, x.date, x.slot)), texts = new Set(slots.map(x => peopleOf(x).join("/")+"|"+noteOf(x)));
  const start = texts.size===1 ? [...texts][0].split("|") : ["", ""];
  const mine = myInitials();
  const el = document.createElement("div"); el.className = "veditor"; el.id = "veditor"; el.setAttribute("role","dialog"); el.setAttribute("aria-label","Book");
  el.innerHTML = `<p class="vtitle">${esc(title)}</p>
    <div class="field"><label for="ve_people">Initials <span class="unit">e.g. PC, or GP/AW for two people</span></label>
      <input type="text" id="ve_people" value="${esc(firstKey!==undefined ? firstKey.toUpperCase() : start[0])}" autocomplete="off" autocorrect="off" spellcheck="false" autocapitalize="characters" enterkeyhint="done"></div>
    ${mine ? `<div class="chips" style="margin:6px 0 2px"><button type="button" class="chip" data-vact="ed-me">${esc(mine)}</button><button type="button" class="chip" data-vact="ed-addme">+ ${esc(mine)}</button></div>` : ""}
    <div class="field" style="margin-top:8px"><label for="ve_note">Note <span class="unit">optional, e.g. "back 6pm"</span></label>
      <input type="text" id="ve_note" value="${esc(firstKey!==undefined ? (texts.size===1 ? start[1] : "") : start[1])}" autocomplete="off" enterkeyhint="done"></div>
    <p class="warn" id="ve_err"></p><p class="muted small" id="ve_hint" style="margin:4px 0 0"></p>
    <div class="row" style="margin-top:10px"><button type="button" class="btn primary" data-vact="ed-save">Save</button><button type="button" class="btn" data-vact="ed-clear">Clear</button><button type="button" class="btn" data-vact="ed-cancel">Cancel</button></div>
    ${single ? `<p style="margin:10px 0 0"><button type="button" class="linkbtn" data-vact="ed-history">History</button></p><div id="ve_hist" class="small"></div>` : ""}`;
  document.body.appendChild(el);
  editor = {targets, single, anchor};
  placeEditor();
  const inp = document.getElementById("ve_people");
  inp.focus(); const n = inp.value.length; try{ inp.setSelectionRange(n, n); }catch(e){}
  hintEditor();
}
function placeEditor(){
  const el = document.getElementById("veditor"); if(!el || !editor) return;
  if(window.matchMedia("(max-width: 700px)").matches || !editor.anchor){ el.classList.add("sheet"); return; }
  const r = editor.anchor.getBoundingClientRect(), w = el.offsetWidth, hgt = el.offsetHeight;
  let x = r.left + window.scrollX, y = r.bottom + window.scrollY + 6;
  x = Math.max(window.scrollX + 8, Math.min(x, window.scrollX + window.innerWidth - w - 8));
  if(r.bottom + hgt + 12 > window.innerHeight) y = Math.max(window.scrollY + 8, r.top + window.scrollY - hgt - 6);
  el.style.left = x + "px"; el.style.top = y + "px";
}
function closeEditor(quiet){
  const el = document.getElementById("veditor"); if(el) el.remove();
  const was = !!editor; editor = null;
  if(was && !quiet && refreshWaiting) refresh();
}
function parsePeople(text){
  const toks = String(text||"").toUpperCase().split(/[\s\/,&+]+/).filter(Boolean);
  const bad = toks.filter(t => !/^[A-Z]{1,5}$/.test(t));
  return {people:[...new Set(toks.filter(t => /^[A-Z]{1,5}$/.test(t)))], bad};
}
function hintEditor(){
  const inp = document.getElementById("ve_people"), hint = document.getElementById("ve_hint"); if(!inp || !hint) return;
  const {people} = parsePeople(inp.value), known = knownInitials();
  const unknown = known.size ? people.filter(p => !known.has(p)) : [];
  hint.textContent = unknown.length ? `Not on the staff list: ${unknown.join(", ")}. That's fine if it's right.` : "";
}
function edSave(clear){
  if(!editor) return;
  const err = document.getElementById("ve_err");
  let people = [], note = "";
  if(!clear){
    const r = parsePeople(document.getElementById("ve_people").value);
    if(r.bad.length){ err.textContent = `Use initials only (letters), e.g. PC or GP/AW. Put anything else in the note.`; return; }
    people = r.people; note = String(document.getElementById("ve_note").value||"").trim().slice(0, 60);
    if(!people.length && !note) clear = true;
  }
  const targets = editor.targets, single = editor.single, mine = myInitials();
  // Changing several slots at once that other people have booked: check first.
  if(!single){
    const others = new Set(); for(const x of targets) peopleOf(getSlot(x.itemId, x.date, x.slot)).forEach(p => { if(p!==mine && !people.includes(p)) others.add(p); });
    if(others.size && !confirm(`This changes slots booked by ${[...others].join(", ")}. Carry on?`)) return;
  }
  const n = writeSlots(targets.map(x => ({...x, people, note})));
  const onBoard = screen[0]==="board";
  closeEditor();
  if(n) H.toast(clear ? `Cleared ${n} slot${n===1?"":"s"}` : `Booked ${n} slot${n===1?"":"s"}` + (onBoard && !coarse() ? " · Ctrl+Z to undo" : ""));
  if(onBoard && single && sel) moveSel(1, 0, false);
}
function writeSlots(changes, isUndo){
  const FB = H.FB, db = H.db(), by = me(), undo = [];
  const real = changes.filter(c => { const s = getSlot(c.itemId, c.date, c.slot); return !(sameList(peopleOf(s), c.people) && noteOf(s)===(c.note||"")); });
  if(!real.length) return 0;
  const batch = FB.writeBatch(db);
  for(const c of real){
    const id = slotId(c.itemId, c.date, c.slot), s = getSlot(c.itemId, c.date, c.slot);
    undo.push({itemId:c.itemId, date:c.date, slot:c.slot, people:peopleOf(s).slice(), note:noteOf(s)});
    const data = {itemId:c.itemId, date:c.date, slot:c.slot, people:c.people, note:c.note||""};
    const local = {...data, id, updatedBy:by};
    (slotsMonth.has(id) || c.date.slice(0,7)===monthShown ? slotsMonth : slotsSoon).set(id, local);
    if(c.date >= soonFrom && c.date <= addDays(soonFrom||todayStr(), 13)) slotsSoon.set(id, local);
    batch.set(FB.doc(db,"bookSlots",id), {...data, updatedAt:FB.serverTimestamp(), updatedBy:by, ...(s ? {} : {createdAt:FB.serverTimestamp(), createdBy:by})}, {merge:true});
    H.logSave("bookSlots", id, {people:c.people, note:c.note||""}, isUndo ? "undo" : (s ? "update" : "create"));
  }
  saved(batch.commit(), "the booking");
  if(!isUndo) lastUndo = undo;
  refresh();
  return real.length;
}
function undoLast(){
  if(!lastUndo){ H.toast("Nothing to undo."); return; }
  const u = lastUndo; lastUndo = null;
  const n = writeSlots(u, true); H.toast(n ? `Undone (${n} slot${n===1?"":"s"})` : "Nothing to undo.");
}
function clearSelection(){
  const targets = selTargets().filter(x => { const s = getSlot(x.itemId, x.date, x.slot); return peopleOf(s).length || noteOf(s); });
  if(!targets.length) return;
  const mine = myInitials(), others = new Set();
  targets.forEach(x => peopleOf(getSlot(x.itemId, x.date, x.slot)).forEach(p => { if(p!==mine) others.add(p); }));
  if(others.size && !confirm(`Clear ${targets.length} slot${targets.length===1?"":"s"}, including bookings by ${[...others].join(", ")}?`)) return;
  const n = writeSlots(targets.map(x => ({...x, people:[], note:""})));
  if(n) H.toast(`Cleared ${n} slot${n===1?"":"s"} · Ctrl+Z to undo`);
}
// A slot's history comes from the save log (every change is logged there and can't be edited).
function showHistory(){
  if(!editor || !editor.single) return;
  const x = editor.targets[0], id = slotId(x.itemId, x.date, x.slot), box = document.getElementById("ve_hist"); if(!box) return;
  box.textContent = "Loading…";
  const FB = H.FB; let done = false, un = null;
  un = FB.onSnapshot(FB.query(FB.collection(H.db(),"saveLog"), FB.where("docId","==",id)), snap => {
    if(done) return; done = true; setTimeout(()=>{ try{ un && un(); }catch(e){} }, 0);
    const rows = []; snap.forEach(d => rows.push(d.data()));
    rows.sort((a,b) => String(b.phoneTime||"").localeCompare(String(a.phoneTime||"")));
    if(!rows.length){ box.innerHTML = `<p class="muted" style="margin:6px 0 0">No changes yet.</p>`; return; }
    box.innerHTML = `<ul class="vhist">${rows.slice(0,20).map(r => {
      const ch = Object.fromEntries((r.changes||[]).map(c => [c.path, c.value]));
      const p = Array.isArray(ch.people) ? ch.people.join("/") : "", n = ch.note || "";
      const who = (staff.get(String(r.by||"").toLowerCase())||{}).name || String(r.by||"").split("@")[0];
      const when = r.phoneTime ? new Date(r.phoneTime).toLocaleString("en-GB",{day:"numeric",month:"short",hour:"2-digit",minute:"2-digit"}) : "";
      return `<li><b>${esc(p||n ? [p,n].filter(Boolean).join(" · ") : "Cleared")}</b><br><span class="muted">${esc(when)} · ${esc(who)}${r.kind==="undo"?" (undo)":""}</span></li>`; }).join("")}</ul>`;
    placeEditor();
  }, e => { done = true; box.textContent = "History isn't available: " + (e.code||e.message); });
}

/* Bank holidays from gov.uk, kept for a week on this device. The built-in list covers until then. */
function loadBankHols(){
  const KEY = "vehicles.bankHols";
  try{ const c = JSON.parse(localStorage.getItem(KEY)||"null"); if(c && c.days){ Object.assign(BANK_HOLS, c.days); if(Date.now()-c.at < 7*864e5) return; } }catch(e){}
  if(!navigator.onLine || !window.fetch) return;
  fetch("https://www.gov.uk/bank-holidays.json").then(r => r.ok ? r.json() : null).then(j => {
    const ev = j && j["england-and-wales"] && j["england-and-wales"].events; if(!Array.isArray(ev)) return;
    const days = {}; ev.forEach(e => { if(e && /^\d{4}-\d{2}-\d{2}$/.test(e.date)) days[e.date] = e.title; });
    Object.assign(BANK_HOLS, days); try{ localStorage.setItem(KEY, JSON.stringify({at:Date.now(), days})); }catch(e){}
    refresh();
  }).catch(()=>{});
}

const STYLE = `
body.vwide main{max-width:none;padding-left:10px;padding-right:10px}
.vtool{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:0 0 10px}
.vtool .mon{font-size:19px;font-weight:800;min-width:140px;text-align:center}
.vtool .vhelp{flex:1 1 260px}
.vtool .btn.small-btn{min-height:40px;padding:6px 12px}
.vwrap{overflow:auto;max-height:calc(100vh - 230px);border:1px solid var(--line);border-radius:10px;background:var(--surface)}
table.vboard{border-collapse:separate;border-spacing:0;font-size:13px;user-select:none;-webkit-user-select:none}
.vboard th,.vboard td{border-right:1px solid var(--line);border-bottom:1px solid var(--line);padding:0}
.vboard thead th{position:sticky;top:0;background:var(--surface);z-index:3}
.vboard th.corner{left:0;z-index:5;font-size:13px;padding:6px;text-align:left;vertical-align:bottom}
.vboard th.vh{padding:6px 8px;text-align:left;vertical-align:top;min-width:150px;max-width:230px;font-weight:700;border-left:2px solid var(--muted)}
.vboard th.vh a{text-decoration:none;display:block}
.vboard th.vh .nm{font-weight:800}
.vboard th.vh .r{font-weight:600;color:var(--muted);white-space:nowrap}
.vboard th.vh .x{display:block;font-weight:500;font-size:11.5px;color:var(--muted);line-height:1.25;margin-top:2px;max-height:2.6em;overflow:hidden}
.vboard th.vh.lr{background:color-mix(in srgb,var(--warn-bg) 70%,var(--surface))}
.vboard th.vh.wb,.vboard th.sh.wb{color:var(--muted);background:var(--field)}
.vboard th.sh{font-size:11px;font-weight:800;color:var(--muted);padding:3px 0;text-align:center;letter-spacing:.04em}
.vboard .v0{border-left:2px solid var(--muted)}
.vboard tbody th{position:sticky;background:var(--surface);z-index:2;font-weight:600;padding:0 6px;text-align:left;white-space:nowrap}
.vboard tbody th.dn{left:0;min-width:46px;color:var(--muted)}
.vboard tbody th.dd{left:46px;min-width:30px;text-align:right;font-variant-numeric:tabular-nums}
.vboard td.c{min-width:48px;max-width:96px;height:32px;text-align:center;font-weight:750;cursor:cell;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding:1px 3px;line-height:1.1;background:var(--surface)}
.vboard td.c .n{display:block;font-weight:500;font-size:10.5px;color:var(--muted);overflow:hidden;text-overflow:ellipsis}
.vboard tr.wk td.c,.vboard tr.wk th,.vboard tr.bh td.c,.vboard tr.bh th{background:color-mix(in srgb,var(--line) 50%,var(--surface))}
.vboard tr.bh th.dn{color:var(--hv-text)}
.vboard tr.today th{background:var(--hv);color:var(--hv-ink)}
.vboard td.c.mine{background:color-mix(in srgb,var(--hv) 24%,var(--surface))}
.vboard td.c.off{background:repeating-linear-gradient(45deg,var(--field) 0 5px,var(--line) 5px 6px);cursor:not-allowed}
.vboard td.c.wbc{background:var(--field);min-width:30px;cursor:default}
.vboard td.c.sel{box-shadow:inset 0 0 0 2px var(--hv);background-color:color-mix(in srgb,var(--hv) 12%,var(--surface))}
.veditor{position:absolute;z-index:30;background:var(--surface);border:2px solid var(--hv);border-radius:12px;padding:12px 14px;width:330px;max-width:calc(100vw - 16px);box-shadow:0 8px 28px rgba(0,0,0,.28)}
.veditor.sheet{position:fixed;left:0;right:0;bottom:0;top:auto;width:auto;max-width:none;border-radius:16px 16px 0 0;border-width:2px 0 0;padding:14px 14px calc(14px + env(safe-area-inset-bottom,0px));max-height:85vh;overflow:auto}
.veditor .vtitle{font-weight:800;margin:0 0 8px}
.veditor input[type=text]{font-size:19px;min-height:48px}
.veditor .row .btn{flex:1 1 80px;min-height:46px}
.vhist{list-style:none;margin:6px 0 0;padding:0;max-height:180px;overflow:auto}
.vhist li{padding:5px 0;border-top:1px solid var(--line)}
.vday .slots{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;margin-top:10px}
.vslot{min-height:58px;border:2px solid var(--line);border-radius:10px;background:var(--field);display:flex;flex-direction:column;align-items:center;justify-content:center;font-weight:800;font-size:16px;cursor:pointer;padding:4px;min-width:0}
.vslot small{font-size:11px;font-weight:800;color:var(--muted);letter-spacing:.05em}
.vslot span{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.vslot em{font-style:normal;font-weight:500;font-size:11px;color:var(--muted);max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.vslot.taken{background:var(--surface)}
.vslot.mine{border-color:var(--hv);background:color-mix(in srgb,var(--hv) 18%,var(--surface))}
`;

/* ---------- Events (own attribute names, so index.html's handlers never see them) ---------- */
document.addEventListener("click", e => {
  if(!onScreen()) return;
  const segBtn = e.target.closest(".seg[data-vseg] button");
  if(segBtn){
    const key = segBtn.parentElement.dataset.vseg, raw = segBtn.dataset.val;
    const val = raw==="true" ? true : raw==="false" ? false : raw;
    segBtn.parentElement.querySelectorAll("button").forEach(b=>b.setAttribute("aria-pressed", String(b===segBtn)));
    const m = key.match(/^(team|left):(.+)$/);
    if(m){ if(isAdmin()) writeStaff(m[2], {[m[1]]: val}); return; }
    if(draft){ readDraft(); draft[key] = val; }
    return;
  }
  const b = e.target.closest("[data-vact]");
  if(!b){
    // Board: on a phone or tablet, tapping a cell opens it straight away.
    const td = e.target.closest("#vboard td.c");
    if(td && lastPointer!=="mouse" && !editor){ const r=+td.dataset.r, c=+td.dataset.c; sel = {a:{r,c}, f:{r,c}}; paintSel(); openEditor(selTargets(), td); }
    else if(editor && !e.target.closest("#veditor") && !e.target.closest("#vboard td.c")) closeEditor();
    return;
  }
  const act = b.dataset.vact;
  if(act==="save") saveDraft();
  else if(act==="seed") seedFleet();
  else if(act==="day-slot"){ const d = screen[1] && /^\d{4}-/.test(screen[1]) ? screen[1] : todayStr(); openEditor([{itemId:b.dataset.item, date:d, slot:b.dataset.slot}], b); }
  else if(act==="day-all"){ const d = screen[1] && /^\d{4}-/.test(screen[1]) ? screen[1] : todayStr(); openEditor(SLOTS.map(s=>({itemId:b.dataset.item, date:d, slot:s})), b); }
  else if(act==="ed-save") edSave(false);
  else if(act==="ed-clear") edSave(true);
  else if(act==="ed-cancel") closeEditor();
  else if(act==="ed-history") showHistory();
  else if(act==="ed-me" || act==="ed-addme"){
    const inp = document.getElementById("ve_people"), m = myInitials();
    const cur = parsePeople(inp.value).people.filter(p=>p!==m);
    inp.value = (act==="ed-me" ? [m] : [...cur, m]).join("/"); hintEditor(); inp.focus();
  }
});
// Board: drag with the mouse to select several cells; double-click to edit.
document.addEventListener("pointerdown", e => {
  lastPointer = e.pointerType || "mouse";
  if(!onScreen() || e.pointerType!=="mouse" || e.button!==0) return;
  const td = e.target.closest("#vboard td.c"); if(!td) return;
  e.preventDefault(); if(editor) closeEditor();
  const r = +td.dataset.r, c = +td.dataset.c;
  sel = e.shiftKey && sel ? {a:sel.a, f:{r,c}} : {a:{r,c}, f:{r,c}}; dragging = true; paintSel();
});
document.addEventListener("pointerover", e => {
  if(!dragging) return; const td = e.target.closest && e.target.closest("#vboard td.c"); if(!td) return;
  const f = {r:+td.dataset.r, c:+td.dataset.c}; if(sel && (f.r!==sel.f.r || f.c!==sel.f.c)){ sel = {a:sel.a, f}; paintSel(); }
});
document.addEventListener("pointerup", () => { dragging = false; });
document.addEventListener("dblclick", e => {
  if(!onScreen()) return; const td = e.target.closest("#vboard td.c"); if(!td) return;
  const r = +td.dataset.r, c = +td.dataset.c; sel = {a:{r,c}, f:{r,c}}; paintSel(); openEditor(selTargets(), td);
});
document.addEventListener("input", e => {
  if(!e.target || e.target.id!=="ve_people") return;
  const el = e.target, pos = el.selectionStart, up = el.value.toUpperCase();
  if(up!==el.value){ el.value = up; try{ el.setSelectionRange(pos, pos); }catch(err){} }
  hintEditor();
});
// Day view date picker.
document.addEventListener("change", e => { if(onScreen() && e.target.id==="vday_pick" && /^\d{4}-\d{2}-\d{2}$/.test(e.target.value)) location.hash = "#/veh/day/" + e.target.value; });
document.addEventListener("change", e => {
  if(!onScreen()) return;
  const el = e.target;
  if(el.dataset && el.dataset.staff && el.dataset.sk==="initials" && isAdmin()){
    const v = String(el.value||"").toUpperCase().replace(/[^A-Z]/g,"");
    el.value = v;
    if(!v){ H.toast("Initials can't be blank."); refresh(); return; }
    const p = staff.get(el.dataset.staff);
    if(p && p.initials!==v){ writeStaff(el.dataset.staff, {initials:v}); H.toast(`Initials set to ${v}`); }
  }
});
document.addEventListener("keydown", e => {
  if(!onScreen()) return;
  // Editor open: Enter saves, Escape cancels.
  if(editor){
    if(e.key==="Escape"){ e.preventDefault(); closeEditor(); }
    else if(e.key==="Enter" && e.target.closest && e.target.closest("#veditor") && e.target.matches("input")){ e.preventDefault(); edSave(false); }
    return;
  }
  // Board keys (not while typing somewhere else).
  if(screen[0]==="board" && document.getElementById("vboard") && !typing()){
    const k = e.key, mod = e.ctrlKey || e.metaKey;
    if(mod && (k==="z" || k==="Z")){ e.preventDefault(); undoLast(); return; }
    if(!sel) { if(k.startsWith("Arrow")){ e.preventDefault(); moveSel(0,0,false); } return; }
    if(k==="ArrowDown"){ e.preventDefault(); moveSel(1,0,e.shiftKey); }
    else if(k==="ArrowUp"){ e.preventDefault(); moveSel(-1,0,e.shiftKey); }
    else if(k==="ArrowRight" || (k==="Tab" && !e.shiftKey)){ e.preventDefault(); moveSel(0,1,e.shiftKey && k!=="Tab"); }
    else if(k==="ArrowLeft" || (k==="Tab" && e.shiftKey)){ e.preventDefault(); moveSel(0,-1,e.shiftKey && k!=="Tab"); }
    else if(k==="Enter" || k==="F2"){ e.preventDefault(); openEditor(selTargets(), cellEl(sel.f.r, sel.f.c)); }
    else if(k==="Delete" || k==="Backspace"){ e.preventDefault(); clearSelection(); }
    else if(k==="Escape"){ sel = null; paintSel(); }
    else if(!mod && !e.altKey && /^[a-zA-Z]$/.test(k)){ e.preventDefault(); openEditor(selTargets(), cellEl(sel.f.r, sel.f.c), k); }
    return;
  }
  if(e.key!=="Enter") return;
  if(e.target.matches && e.target.matches("input[data-vk]")){ e.preventDefault(); saveDraft(); }
  else if(e.target.matches && e.target.matches("input[data-staff]")) e.target.blur();
});

/* ---------- What index.html can call ---------- */
window.Vehicles = {
  init(host){
    H = host;
    try{ const st = document.createElement("style"); st.textContent = STYLE; document.head.appendChild(st); }catch(e){}
    loadBankHols();
    window.addEventListener("resize", () => { if(editor) placeEditor(); });
  },
  route, stop,
  isAdmin,
  // For the launcher tile; null until the tool has been opened once.
  summary(){ if(!loaded.items) return null; const vs = vehicles().filter(v=>statusOf(v).rank<2); return `${vs.length} pool vehicle${vs.length===1?"":"s"}`; }
};
})();
