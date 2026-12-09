/* Vehicles tool (pool vehicles, and Workboard vehicles shown greyed out).
   A separate module: it keeps its own data, screens and saving, and only borrows sign-in, the database
   connection, the top bar and the save log from index.html (passed in through Vehicles.init).
   Nothing here is loaded until the Vehicles tool is opened, and an error here can't stop the other tools.

   Database (see firestore.rules):
   - bookItems/{id}  things that can be booked. Now: vehicles (kind "vehicle", type "Pool" or "Workboard").
                     Later possibly equipment, using the same board. Only admins can add or change them.
   - staff/{email}   one per person: name, initials, team, left. Written by index.html when someone picks their
                     team; admins can change initials, team and "left" here.
   Version 3.9 is the groundwork: vehicles, staff and admins. Bookings and journeys come in later versions. */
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
}
function stop(){
  unsubs.forEach(f=>{ try{ f(); }catch(e){} }); unsubs = []; started = false;
  items.clear(); staff.clear(); loaded = {items:false, staff:false}; pending = {items:false, staff:false}; loadError = "";
}
// Redraw after new data, except on the add/edit form (it would lose what's being typed) or while typing.
function refresh(){
  if(!onScreen() || typing()) return;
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
  if(screen.join("/") !== (parts||[]).join("/")) draft = null;
  screen = parts || [];
  start();
  render(false);
}
function render(keepScroll){
  const y = window.scrollY;
  const [a, b, c] = screen;
  if(a==="new") renderEdit(null);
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
    h += `<h2>Vehicles</h2><div class="list">${vs.map(it=>{
      const st = statusOf(it), sub = subLine(it), fl = flagsHTML(it);
      return `<a class="item vitem${st.faded?" faded":""}" href="#/veh/v/${esc(it.id)}"><div class="main">
        <div class="title">${esc(it.name||"Vehicle")} <span class="vreg">${esc(it.reg||"")}</span></div>
        ${sub?`<div class="sub">${sub}</div>`:""}${fl?`<div class="vflags">${fl}</div>`:""}</div>
        <span class="pill ${st.cls}">${esc(st.label)}</span><span class="chev">›</span></a>`; }).join("")}</div>`;
  } else {
    h += `<div class="panel empty"><p class="muted">No vehicles have been set up yet.</p>
      ${isAdmin() && !pending.items ? `<button class="btn hv block" data-vact="seed">Add the current fleet (${STARTING_FLEET.length} vehicles)</button>
      <p class="muted small" style="margin:8px 0 0">The six vehicles on the Vehicle Board, plus the two Movanos and the Hilux as Workboard vehicles. You can change any of them afterwards.</p>` : ""}</div>`;
  }
  h += `<p class="muted small" style="margin-top:12px">Coming next: the booking board, then taking vehicles out and returning them.</p>`;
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
  const b = e.target.closest("[data-vact]"); if(!b) return;
  const act = b.dataset.vact;
  if(act==="save") saveDraft();
  else if(act==="seed") seedFleet();
});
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
  if(!onScreen() || e.key!=="Enter") return;
  if(e.target.matches && e.target.matches("input[data-vk]")){ e.preventDefault(); saveDraft(); }
  else if(e.target.matches && e.target.matches("input[data-staff]")) e.target.blur();
});

/* ---------- What index.html can call ---------- */
window.Vehicles = {
  init(host){ H = host; },
  route, stop,
  isAdmin,
  // For the launcher tile; null until the tool has been opened once.
  summary(){ if(!loaded.items) return null; const vs = vehicles().filter(v=>statusOf(v).rank<2); return `${vs.length} pool vehicle${vs.length===1?"":"s"}`; }
};
})();
