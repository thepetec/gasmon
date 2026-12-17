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
   - vehState/{itemId}  latest mileage, who has the vehicle out, and open problems from the checks. Anyone can write.
   - journeys/{id}      one per trip: start (mileage, reference, six checks) and return (mileage). Anyone can return
                        a vehicle for someone else. Never deleted.
   - damage/{id}, damagePhotos/{id}, vehConfig/settings  damage reports with photos, and who their emails go to.
   - vehConfig/admins   the list of admins (besides the built-in owners), changed in the app by any admin.
   3.9: vehicles, staff and admins. 4.0: the booking board. 4.1: taking out and returning, exports. 4.2: damage
   reports. 4.3: admin list kept in the app. 4.6: off-road periods, temporary replacements, service due by miles.
   bookItems also hold (4.6): offRoadPeriods [{id, from, to, note}] (not bookable on those days) and replacements
   [{id, itemId, from, to}] (another vehicle, type "Replacement", takes over this one's bookings on those days). */
(function(){
"use strict";

// Owners are always admins and can't be removed. MUST match isOwner() in firestore.rules.
// Other admins are kept in the app (vehConfig/admins). Remove the test gmail when moving to a company account.
const OWNERS = ["peter@geosphere-environmental.co.uk", "petercoynework@gmail.com"];
// When the admin list doesn't exist yet, an owner's app creates it with these people (they were admins before 4.3).
const FIRST_ADMINS = ["tom.powling@geosphere-environmental.co.uk"];
let adminList = [], adminsKnown = false;
const TEAMS = ["SI", "Eco", "Admin"];
const TYPES = ["Pool", "Workboard", "Replacement"];   // Replacement: a temporary vehicle standing in for another (4.6)
const DUE_SOON_DAYS = 30;
const SERVICE_SOON_MILES = 500;
const SERVICE_SOON_DAYS = 14;   // "Service due" shows 2 weeks before the yearly date (4.7.1)
const SERVICE_MONTHS = 12;      // default: a service is due 12 months after the last one (per vehicle from 4.7.3)
function serviceMonths(it){ return filled(it.serviceIntervalMonths) ? Number(it.serviceIntervalMonths) : SERVICE_MONTHS; }
const LEASE_WARN_MILES = 5000;   // lease vehicles: a notice shows this many miles before the lease mileage limit (4.6.1)  // "Service due" shows this many miles before the service mileage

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
let loaded = {items:false, staff:false, state:false, trips:false, damage:false}, pending = {items:false, staff:false};
let loadError = "";            // last save that failed
const listenErr = {};          // what -> problem loading it (kept separately, so one part loading fine can't hide another's problem)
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
const isAdmin = () => OWNERS.includes(me()) || adminList.includes(me());
function todayStr(){ const d=new Date(); d.setMinutes(d.getMinutes()-d.getTimezoneOffset()); return d.toISOString().slice(0,10); }
function fmtDay(s){ if(!s) return ""; const d=new Date(s+"T12:00:00"); return isNaN(d) ? String(s) : d.toLocaleDateString("en-GB",{day:"numeric",month:"short",year:"numeric"}); }
function daysUntil(s){ if(!s) return null; const a=new Date(s+"T12:00:00"), b=new Date(todayStr()+"T12:00:00"); return isNaN(a) ? null : Math.round((a-b)/86400000); }
function normReg(s){ return String(s||"").toUpperCase().replace(/\s+/g," ").trim(); }
function regId(reg){ return "veh_" + normReg(reg).replace(/[^A-Z0-9]/g,""); }
function sortName(a,b){ return String(a.name||"").localeCompare(String(b.name||"")) || String(a.reg||"").localeCompare(String(b.reg||"")); }
function typing(){ const a=document.activeElement; return !!(a && a.matches && a.matches("main input, main textarea")); }
function onScreen(){ return H && H.curKind()==="veh"; }
function shortDay(s){ return dayLabel(s, {day:"numeric", month:"short"}); }
function spanText(from, to){ return from===to ? shortDay(from) : `${shortDay(from)} to ${shortDay(to)}`; }

/* Off-road periods and temporary replacements (4.6) */
function periodsOf(v){ return Array.isArray(v && v.offRoadPeriods) ? v.offRoadPeriods.filter(p => p && p.from && p.to) : []; }
function offRoadOn(v, date){ return periodsOf(v).find(p => date>=p.from && date<=p.to) || null; }
function repsOf(v){ return Array.isArray(v && v.replacements) ? v.replacements.filter(r => r && r.itemId && r.from && r.to) : []; }
// The replacement standing in for vehicle v on a date: {id, itemId, from, to, car}.
// Replacements whose vehicle still exists (one deleted from the database is ignored everywhere but the admin list, 4.7.2).
function liveReps(v){ return repsOf(v).filter(r => items.has(r.itemId)); }
function repOn(v, date){ const r = liveReps(v).find(x => date>=x.from && date<=x.to); return r ? {...r, car:items.get(r.itemId) || null} : null; }
// Every period a replacement vehicle covers: [{orig, id, from, to}], earliest first.
function coverList(rv){
  const out = [];
  for(const v of items.values()) if(v.kind==="vehicle" && v.id!==rv.id) repsOf(v).forEach(r => { if(r.itemId===rv.id) out.push({...r, orig:v}); });
  return out.sort((a,b) => a.from.localeCompare(b.from));
}
function coveringOn(rv, date){ return coverList(rv).find(c => date>=c.from && date<=c.to) || null; }
// Whose bookings a vehicle uses on a date: its own, or (for a replacement) the vehicle it's standing in for.
function bookFor(v, date){ if(v && v.type==="Replacement"){ const c = coveringOn(v, date); return c ? c.orig : null; } return v; }
// "Ford Fiesta AB12 CDE (for Kia Ceed)" on days a replacement stands in; the vehicle's own name otherwise.
function carTitleHTML(v, date){
  const r = v.type==="Replacement" ? null : repOn(v, date), c = v.type==="Replacement" ? coveringOn(v, date) : null;
  if(r && r.car) return `${esc(r.car.name)} <span class="vreg">${esc(r.car.reg||"")}</span> <span class="vfor">(for ${esc(v.name)})</span>`;
  if(c) return `${esc(v.name)} <span class="vreg">${esc(v.reg||"")}</span> <span class="vfor">(for ${esc(c.orig.name)})</span>`;
  return `${esc(v.name)} <span class="vreg">${esc(v.reg||"")}</span>`;
}
// Why a vehicle can't be booked on a day (for tips and lists).
function whyNot(v, d){
  if(v.type==="Workboard") return "Booked on the Workboard";
  if(v.offRoad) return "Off road" + (filled(v.offRoadNote) ? ": " + v.offRoadNote : "");
  const p = offRoadOn(v, d); if(p) return `Off road ${spanText(p.from, p.to)}` + (filled(p.note) ? ": " + p.note : "");
  if(filled(v.availableUntil) && d > v.availableUntil) return `Not available after ${fmtDay(v.availableUntil)}`;
  if(v.type==="Replacement") return "Temporary replacement: booked through the vehicle it stands in for";
  return "Not bookable";
}

/* ---------- Data ---------- */
function start(){
  if(started) return; started = true;
  const FB = H.FB, db = H.db();
  const good = what => { delete listenErr[what]; };
  const fail = what => e => {
    listenErr[what] = e && e.code==="permission-denied"
      ? `The database refused access to ${what}. Publish the latest Firestore rules. Gas monitoring, DRIT tests and field records aren't affected.`
      : `Vehicles sync problem (${what}): ` + (e && (e.code||e.message));
    loaded.items = loaded.staff = loaded.state = loaded.trips = loaded.damage = true; refresh();
  };
  unsubs.push(FB.onSnapshot(FB.collection(db,"bookItems"), {includeMetadataChanges:true}, snap => {
    items.clear(); snap.forEach(d => items.set(d.id, {...d.data(), id:d.id}));
    loaded.items = true; pending.items = snap.metadata.hasPendingWrites; good("vehicles"); refresh();
  }, fail("vehicles")));
  unsubs.push(FB.onSnapshot(FB.collection(db,"staff"), {includeMetadataChanges:true}, snap => {
    staff.clear(); snap.forEach(d => staff.set(d.id, {...d.data(), id:d.id}));
    loaded.staff = true; pending.staff = snap.metadata.hasPendingWrites; good("the staff list"); refresh();
  }, fail("the staff list")));
  unsubs.push(FB.onSnapshot(FB.collection(db,"vehState"), snap => {
    vstate.clear(); snap.forEach(d => vstate.set(d.id, {...d.data(), id:d.id})); loaded.state = true; good("vehicle mileage"); refresh();
  }, fail("vehicle mileage")));
  unsubs.push(FB.onSnapshot(FB.query(FB.collection(db,"journeys"), FB.where("status","==","out")), snap => {
    openTrips.clear(); snap.forEach(d => openTrips.set(d.id, {...d.data(), id:d.id})); loaded.trips = true; good("journeys"); refresh();
  }, fail("journeys")));
  unsubs.push(FB.onSnapshot(FB.query(FB.collection(db,"damage"), FB.where("status","==","open")), snap => {
    openDamage.clear(); snap.forEach(d => openDamage.set(d.id, {...d.data(), id:d.id})); loaded.damage = true; good("damage reports"); refresh();
  }, fail("damage reports")));
  unsubs.push(FB.onSnapshot(FB.doc(db,"vehConfig","settings"), snap => { vconfig = snap.exists() ? snap.data() : {}; refresh(); }, () => {}));
  unsubs.push(FB.onSnapshot(FB.doc(db,"vehConfig","admins"), snap => {
    const d = snap.exists() ? snap.data() : null;
    adminList = d && Array.isArray(d.emails) ? d.emails.map(e => String(e).toLowerCase()) : [];
    adminsKnown = true;
    // First time after 4.3: carry over the admins who were built in before.
    if(!d && !(snap.metadata && snap.metadata.fromCache) && OWNERS.includes(me())) saveAdmins(FIRST_ADMINS, "first list");
    refresh();
  }, () => { adminsKnown = true; }));
  watchSoon();
}
function stop(){
  unsubs.forEach(f=>{ try{ f(); }catch(e){} }); unsubs = []; started = false;
  for(const f of [monthUnsub, soonUnsub]) if(f) try{ f(); }catch(e){}
  monthUnsub = soonUnsub = null; monthShown = soonFrom = ""; monthLoaded = soonLoaded = false; slotsMonth.clear(); slotsSoon.clear(); slotError = "";
  closeEditor(true); sel = null; lastUndo = null;
  vstate.clear(); openTrips.clear(); stopItemTrips(); tripDraft = null; releaseOffer = null;
  openDamage.clear(); vconfig = {}; adminList = []; adminsKnown = false; dmgDraft = null; stopItemDamage(); stopReport(); justReported = "";
  items.clear(); staff.clear(); loaded = {items:false, staff:false, state:false, trips:false, damage:false}; pending = {items:false, staff:false}; loadError = ""; for(const k in listenErr) delete listenErr[k];
}
// Redraw after new data, except on the add/edit form (it would lose what's being typed) or while typing.
function refresh(){
  if(!onScreen()) return;
  if(editor || typing()){ refreshWaiting = true; return; } // redraw once the editor closes
  refreshWaiting = false;
  if((screen[0]==="new" || screen[2]==="edit") && draft) return; // form already showing
  if((screen[0]==="out" || screen[0]==="ret") && tripDraft && !releaseOffer){ readTrip(); }   // keep what's typed, redraw warnings
  if(screen[0]==="damage" && screen[1]==="new" && dmgDraft) readDamage();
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
  if(it.type==="Workboard") return {label:"Workboard", cls:"mute-p", rank:2, faded:false}; // greyed on the board, not in the list
  if(it.offRoad) return {label:"Off road", cls:"mute-p", rank:2, faded:true};
  const t = todayStr();
  if(it.type==="Replacement"){
    const c = coveringOn(it, t); if(c) return {label:"Standing in", cls:"ok-p", rank:0, faded:false};
    return coverList(it).some(x => x.from > t) ? {label:"Not yet", cls:"mute-p", rank:2, faded:true} : {label:"Not replacing", cls:"mute-p", rank:3, faded:true};
  }
  if(repOn(it, t)) return {label:"Replaced", cls:"mute-p", rank:2, faded:true};
  if(offRoadOn(it, t)) return {label:"Off road", cls:"mute-p", rank:2, faded:true};
  return {label:"Available", cls:"ok-p", rank:it.lastResort ? 1 : 0, faded:false};
}
function dueFlag(label, date){
  const n = daysUntil(date); if(n===null) return "";
  if(n<0) return `<span class="pill warn-p">${label} overdue</span>`;
  if(n<=DUE_SOON_DAYS) return `<span class="pill soon-p">${label} due ${esc(fmtDay(date))}</span>`;
  return "";
}
// Next service (4.7.1): 12 months after the last service, or at last service mileage + service interval,
// whichever comes first. Vehicles still holding the older "Service due" date/miles use those until updated.
function addMonthsDay(s, n){ const [y,m,d] = String(s).split("-").map(Number); if(!y) return ""; const dt = new Date(y, m-1+n, d, 12); if(dt.getDate()!==d) dt.setDate(0); return ymd(dt); }
function nextServiceDate(it){ return filled(it.lastService) ? addMonthsDay(it.lastService, serviceMonths(it)) : (filled(it.serviceDue) ? it.serviceDue : ""); }
function nextServiceMiles(it){
  if(filled(it.lastServiceMiles) && filled(it.serviceIntervalMiles)) return Number(it.lastServiceMiles) + Number(it.serviceIntervalMiles);
  return filled(it.serviceDueMiles) ? Number(it.serviceDueMiles) : null;
}
function serviceLeft(it){ const due = nextServiceMiles(it), last = lastMiles(it.id); return due!==null && last!==null ? due - last : null; }
function serviceFlag(it){
  const dueDate = nextServiceDate(it), n = daysUntil(dueDate), left = serviceLeft(it);
  if((n!==null && n<0) || (left!==null && left<=0)) return `<span class="pill warn-p">Service overdue</span>`;
  const bits = [];
  if(n!==null && n<=SERVICE_SOON_DAYS) bits.push(`due ${esc(fmtDay(dueDate))}`);
  if(left!==null && left<=SERVICE_SOON_MILES) bits.push(`in ${esc(miles(left))} miles`);
  return bits.length ? `<span class="pill soon-p">Service ${bits.join(" or ")}</span>` : "";
}
// Lease mileage limit (4.6.1): optional per vehicle.
function leaseLeft(it){ const lim = filled(it.leaseMiles) ? Number(it.leaseMiles) : null, last = lastMiles(it.id); return lim!==null && last!==null ? lim - last : null; }
function leaseFlag(it){
  const left = leaseLeft(it); if(left===null) return "";
  if(left <= 0) return `<span class="pill warn-p">Over lease limit by ${esc(miles(-left))} miles</span>`;
  return left <= LEASE_WARN_MILES ? `<span class="pill soon-p">Lease limit: ${esc(miles(left))} miles left</span>` : "";
}
// A mileage reading lower than the one before (4.6.3): flagged for admins until one marks it checked.
// The note left on the latest return (e.g. "Parked round the back"), shown to the next driver (4.6.4).
function lastReturnHTML(id, block){
  const r = stateOf(id).lastReturn; if(!r || !filled(r.note)) return "";
  const who = r.initials || (r.by ? whoName(r.by) : ""), when = r.at ? fmtWhen(r.at) : "";
  return block ? `<p class="notice small" style="margin:0 0 10px"><b>Note from the last return</b>${who ? ` (${esc(who)}${when ? `, ${esc(when)}` : ""})` : ""}: ${esc(r.note)}</p>`
    : `${esc(r.note)} <span class="muted small" style="font-weight:500">${esc([who, when].filter(Boolean).join(", "))}</span>`;
}
function mileageCheckOf(id){ const c = stateOf(id).mileageCheck; return c && c.text ? c : null; }
function mileageCheckHTML(it){
  const c = mileageCheckOf(it.id); if(!c || !isAdmin()) return "";
  return `<div class="notice err-notice small" style="margin-bottom:12px"><p style="margin:0 0 6px"><b>Mileage check:</b> ${esc(c.text)}${c.by ? `, by ${esc(whoName(c.by))}` : ""}${c.at ? ` on ${esc(fmtDay(String(c.at).slice(0,10)))}` : ""}. Check the dashboard; if the current mileage is wrong, use <b>Edit vehicle</b> to correct it.</p>
    <button class="btn small-btn" data-vact="mc-clear" data-item="${esc(it.id)}">Mark checked</button></div>`;
}
function flagsHTML(it){
  const st = statusOf(it); if(st.rank===3) return "";
  const f = [damagePills(it.id), problemPills(it.id), tripsOut(it.id).length>1 ? `<span class="pill warn-p">Out twice: check</span>` : "", dueFlag("MOT", it.motDue), serviceFlag(it), leaseFlag(it), isAdmin() && mileageCheckOf(it.id) ? `<span class="pill warn-p">Mileage check</span>` : ""];
  if(it.lastResort) f.push(`<span class="pill mute-p">Last resort</span>`);
  return f.filter(Boolean).join(" ");
}
function subLine(it){
  const bits = [];
  if(filled(it.priorityFor)) bits.push(`Priority for ${esc(it.priorityFor)}`);
  if(filled(it.availableUntil) && daysUntil(it.availableUntil)>=0) bits.push(`Temporary, until ${esc(fmtDay(it.availableUntil))}`);
  if(it.type==="Workboard" && it.active!==false) bits.push("Booked on the Workboard");
  if(it.offRoad && it.active!==false) bits.push(esc(filled(it.offRoadNote) ? "Off road: " + it.offRoadNote : "Off road for now"));
  if(it.active!==false) bits.push(...periodLines(it).map(esc));
  if(filled(it.notes)) bits.push(esc(it.notes));
  if(damageText(it.id)) bits.push(esc(damageText(it.id)));
  return bits.join(" · ");
}
// Current and coming (next 14 days) off-road periods and replacements, in words.
function periodLines(it){
  const t = todayStr(), soon = addDays(t, 14), out = [];
  if(it.type==="Replacement"){
    for(const c of coverList(it)) if(c.to >= t && c.from <= soon)
      out.push(c.from <= t ? `Until ${shortDay(c.to)} (${c.orig.reg||c.orig.name} is off the road)` : `Stands in for ${c.orig.name} ${c.orig.reg||""} ${spanText(c.from, c.to)}`);
    return out;
  }
  for(const p of periodsOf(it)) if(p.to >= t && p.from <= soon)
    out.push((p.from <= t ? `Off road until ${shortDay(p.to)}` : `Off road ${spanText(p.from, p.to)}`) + (filled(p.note) ? ": " + p.note : ""));
  for(const r of liveReps(it)) if(r.to >= t && r.from <= soon){ const car = items.get(r.itemId), nm = car ? `${car.name} ${car.reg||""}`.trim() : "A replacement";
    out.push(r.from <= t ? `${nm} is standing in for it until ${shortDay(r.to)}` : `${nm} stands in for it ${spanText(r.from, r.to)}`); }
  return out;
}
function vehicles(){
  return [...items.values()].filter(i=>i.kind==="vehicle" && !i.deleted)
    .sort((a,b)=>statusOf(a).rank-statusOf(b).rank || sortName(a,b));
}
// Month board and day view order (4.7.2): an admin-set "Month board position", otherwise the old Vehicle Board's
// order (Experts first), then the rest by name.
const BOARD_DEFAULT = ["MH74JYV","MH74JZA","BV24ZPZ","AV25NBK","AV25LHM","AX73GGP"];
function boardKey(v){
  if(filled(v.boardOrder)) return Number(v.boardOrder);
  const i = BOARD_DEFAULT.indexOf(String(v.reg||"").replace(/[^A-Z0-9]/gi,"").toUpperCase());
  return i>=0 ? i+1 : 1000;
}
function byBoard(a,b){ return boardKey(a)-boardKey(b) || sortName(a,b); }
// Vehicles home order (4.7.2): Workboard vehicles first (they have no bookings or Take out buttons above them),
// then the rest as before; vehicles no longer in use stay at the bottom.
function homeOrder(vs){ const g = v => statusOf(v).rank===3 ? 2 : v.type==="Workboard" ? 0 : 1; return vs.map((v,i)=>[v,i]).sort((a,b)=>g(a[0])-g(b[0]) || a[1]-b[1]).map(x=>x[0]); }

/* ---------- Screens ---------- */
function route(parts){
  H.setCur({kind:"veh"}); H.setLastMod("veh");
  if(screen.join("/") !== (parts||[]).join("/")){ draft = null; sel = null; tripDraft = null; if(releaseOffer && !(parts[0]==="ret" && parts[1]===releaseOffer.jid)) releaseOffer = null; }
  if(!(parts && parts[0]==="v" && parts[1] && !parts[2])){ stopItemTrips(); stopItemDamage(); }
  if(!(parts && parts[0]==="v" && periodNotice && parts[1]===periodNotice.itemId)) periodNotice = null;
  if(!(parts && parts[0]==="v" && damagePrompt && parts[1]===damagePrompt.itemId && !parts[2])) damagePrompt = null;
  if(screen.join("/") !== (parts||[]).join("/")) for(const k in perForm) delete perForm[k];
  if(!(parts && parts[0]==="damage" && parts[1] && parts[1]!=="new")) stopReport();
  if(!(parts && parts[0]==="damage" && parts[1]===justReported)) justReported = "";
  if(!(parts && parts[0]==="damage" && parts[1]==="new")) dmgDraft = null;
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
  else if(a==="damage" && b==="new" && c) renderDamageNew(c);
  else if(a==="damage" && b) renderDamage(b);
  else if(a==="out" && b) renderOut(b);
  else if(a==="ret" && b) renderRet(b);
  else if(a==="new") renderEdit(null);
  else if(a==="staff") renderStaff();
  else if(a==="v" && b && c==="edit") renderEdit(b);
  else if(a==="v" && b){ watchItemTrips(b); watchItemDamage(b); renderItem(b); }
  else renderHome();
  if(keepScroll) window.scrollTo(0, y);
}
function waitHTML(){ return `<p class="muted" style="text-align:center;padding:40px 0">Loading…</p>`; }
function errHTML(){
  const all = [...new Set([...Object.values(listenErr), loadError].filter(Boolean))];
  return all.map(m => `<p class="notice err-notice">${esc(m)}</p>`).join("");
}
const WIP = `<p class="notice" style="border-left-color:var(--warn)"><strong>Work in progress.</strong> Vehicles is being set up and tested. Keep using the Vehicle Board and the log books for now.</p>`;

function renderHome(){
  H.bar("Vehicles", "#/", null, "Tools");
  const app = document.getElementById("app");
  let h = WIP + errHTML();
  if(!loaded.items){ app.innerHTML = h + waitHTML(); return; }
  const vs = homeOrder(vehicles());
  if(vs.length){
    h += `<div class="row" style="margin:4px 0 2px">${wideScreen()
      ? `<a class="btn hv" href="#/veh/board">Booking board</a><a class="btn" href="#/veh/day">Day view</a>`
      : `<a class="btn hv" href="#/veh/day">Book (day view)</a><a class="btn" href="#/veh/board">Month board</a>`}</div>`;
    h += myTripsHTML() + myBookingsHTML();
    h += `<h2>Vehicles today</h2><div class="list">${vs.map(it=>{
      const st = todayStatus(it), sub = subLine(it), fl = flagsHTML(it);
      return `<a class="item vitem${st.faded?" faded":""}" href="#/veh/v/${esc(it.id)}"><div class="main">
        <div class="title">${it.type==="Replacement" ? carTitleHTML(it, todayStr()) : `${esc(it.name||"Vehicle")} <span class="vreg">${esc(it.reg||"")}</span>`}</div>
        ${st.today?`<div class="sub"><b>${st.label.startsWith("Out") ? "" : "Today: "}${st.today}</b></div>`:""}${sub?`<div class="sub">${sub}</div>`:""}${fl?`<div class="vflags">${fl}</div>`:""}</div>
        <span class="pill ${st.cls}">${esc(st.label)}</span><span class="chev">›</span></a>`; }).join("")}</div>`;
  } else {
    h += `<div class="panel empty"><p class="muted">No vehicles have been set up yet.</p>
      ${isAdmin() && !pending.items ? `<button class="btn hv block" data-vact="seed">Add the current fleet (${STARTING_FLEET.length} vehicles)</button>
      <p class="muted small" style="margin:8px 0 0">The six vehicles on the Vehicle Board, plus the two Movanos and the Hilux as Workboard vehicles. You can change any of them afterwards.</p>` : ""}</div>`;
  }
  // Admin section: vehicles, staff, damage email addresses, and the mileage and journey exports.
  if(isAdmin()) h += `<h2>Admin</h2><div class="row"><a class="btn" href="#/veh/new">Add a vehicle</a><a class="btn" href="#/veh/staff">Staff and initials</a></div>`
    + damageSettingsHTML() + (vs.length ? mileageHTML() : "") + adminsHTML();
  app.innerHTML = h;
}

// After a take-out with a check marked Problem: ask the driver to send a damage report (4.6.2).
function damagePromptHTML(it){
  if(!damagePrompt || damagePrompt.itemId!==it.id) return "";
  const ps = damagePrompt.problems || []; if(!ps.length) return "";
  const n = ps.map(p => CHECK_NAMES[p.check]||p.check), names = n.length>1 ? n.slice(0,-1).join(", ") + " and " + n[n.length-1] : n[0];
  return `<div class="notice err-notice" style="margin-bottom:12px"><p style="margin:0 0 6px"><b>You marked ${esc(names)} as a problem.</b> If it may need attention or repair, please send a damage report with photos, so it gets seen to and others know before they take the vehicle.</p>
    <div class="row"><button class="btn primary small-btn" data-vact="dm-from-problems" data-item="${esc(it.id)}">Report damage</button><button class="btn small-btn" data-vact="dm-prompt-no">Not now</button></div></div>`;
}
// Start a damage report filled in from check problems (what and whether it's safe).
function damageFromProblems(itemId, ps){
  if(!ps || !ps.length) return;
  dmgDraft = {itemId, desc:ps.map(p => `${CHECK_NAMES[p.check]||p.check}: ${p.note||""}`.trim()).join("\n"), safe:ps.some(p => p.safe===false) ? "no" : "yes", photos:[], busy:false};
  damagePrompt = null;
  location.hash = `#/veh/damage/new/${itemId}`;
}
function renderItem(id){
  const it = items.get(id);
  if(!it){ H.bar("Vehicle", "#/veh", "veh"); document.getElementById("app").innerHTML = errHTML() + (loaded.items ? `<div class="panel empty"><p class="muted">This vehicle isn't on the list.</p></div>` : waitHTML()); return; }
  H.bar(it.name || "Vehicle", "#/veh", "veh", "Vehicles");
  const st = todayStatus(it), fl = flagsHTML(it);
  const row = (k, v) => `<dt>${k}</dt><dd>${v}</dd>`;
  const none = `<span class="muted" style="font-weight:500">Not set</span>`;
  let h = errHTML() + damagePromptHTML(it) + mileageCheckHTML(it) + `<div class="panel summary"><p style="margin:0 0 10px"><span class="pill ${st.cls}">${esc(st.label)}</span> ${fl}</p><dl>
    ${row("Registration", esc(it.reg)||none)}
    ${row("Type", esc(it.type||"Pool") + (it.type==="Workboard" ? ` <span class="muted small" style="font-weight:500">(booked on the Workboard)</span>` : ""))}
    ${row("In use", it.active===false ? "No" : "Yes")}
    ${filled(it.notes) ? row("Notes", esc(it.notes)) : ""}
    ${filled(it.priorityFor) ? row("Priority for", esc(it.priorityFor)) : ""}
    ${it.lastResort ? row("Last resort", "Yes, use other vehicles first") : ""}
    ${filled(it.availableUntil) ? row("Available until", esc(fmtDay(it.availableUntil))) : ""}
    ${it.offRoad ? row("Off road", esc(it.offRoadNote || "Yes, not bookable for now")) : ""}
    ${lastReturnHTML(id, false) ? row("Return note", lastReturnHTML(id, false)) : ""}
    ${row("Mileage", lastMiles(id)!==null ? `${esc(miles(lastMiles(id)))} <span class="muted small" style="font-weight:500">${esc(fmtWhen(stateOf(id).mileageAt))}</span>` : `<span class="muted" style="font-weight:500">Set by its first trip in the app</span>`)}
    ${row("MOT due", filled(it.motDue) ? esc(fmtDay(it.motDue)) : none)}
    ${filled(it.lastService) || filled(it.lastServiceMiles) ? row("Last service", [filled(it.lastService)?esc(fmtDay(it.lastService)):"", filled(it.lastServiceMiles)?"at "+esc(miles(Number(it.lastServiceMiles)))+" miles":""].filter(Boolean).join(" ")) : ""}
    ${filled(it.serviceIntervalMiles) || filled(it.lastService) ? row("Service interval", [filled(it.serviceIntervalMiles) ? esc(miles(Number(it.serviceIntervalMiles)))+" miles" : "", serviceMonths(it)+" months"].filter(Boolean).join(" or ")) : ""}
    ${row("Next service", [nextServiceDate(it)?esc(fmtDay(nextServiceDate(it))):"", nextServiceMiles(it)!==null?esc(miles(nextServiceMiles(it)))+" miles"+(serviceLeft(it)!==null ? ` <span class="muted small" style="font-weight:500">(${serviceLeft(it)>0 ? `${esc(miles(serviceLeft(it)))} to go` : `${esc(miles(-serviceLeft(it)))} over`})</span>` : ""):""].filter(Boolean).join(" or ") || none)}
    ${filled(it.leaseMiles) ? row("Lease limit", esc(miles(Number(it.leaseMiles)))+" miles"+(leaseLeft(it)!==null ? ` <span class="muted small" style="font-weight:500">(${leaseLeft(it)>0 ? `${esc(miles(leaseLeft(it)))} to go` : `${esc(miles(-leaseLeft(it)))} over`})</span>` : "")) : ""}
  </dl></div>`;
  h += tripBlockHTML(it) + periodsHTML(it);
  h += isAdmin() ? `<div style="margin-top:18px"><a class="btn block" href="#/veh/v/${esc(id)}/edit">Edit vehicle (admin)</a></div>`
                 : `<p class="muted small" style="margin-top:14px">Only admins can change vehicle details.</p>`;
  document.getElementById("app").innerHTML = h;
}

/* Off-road periods and temporary replacements (4.6), on the vehicle page. Everyone sees them; admins add and remove
   them here (saved straight away, not through the edit form). */
const perForm = {};            // what's typed in the add forms, kept across redraws
let periodNotice = null;       // {itemId, html}: bookings found in a newly added off-road period
let damagePrompt = null;       // {itemId, problems}: after a take-out with check problems, offer a damage report (4.6.2)
function pf(k, dflt){ return perForm[k]!==undefined ? perForm[k] : (dflt||""); }
function periodsHTML(it){
  const t = todayStr(), adm = isAdmin(), active = it.active!==false;
  let h = "";
  if(periodNotice && periodNotice.itemId===it.id) h += periodNotice.html;
  if(it.type==="Replacement"){
    const cov = coverList(it).filter(c => c.to >= t);
    h += `<h2>Standing in for</h2>` + (cov.length ? `<div class="list">${cov.map(c => `<a class="item" style="min-height:52px" href="#/veh/v/${esc(c.orig.id)}"><div class="main"><div class="title">${esc(c.orig.name)} <span class="vreg">${esc(c.orig.reg||"")}</span></div><div class="sub">${esc(spanText(c.from, c.to))}${c.from<=t ? " (now)" : ""}</div></div><span class="chev">›</span></a>`).join("")}</div>`
      : `<p class="muted small">Not standing in for any vehicle now or later.${adm ? " Add it from the vehicle it replaces (that vehicle's page, Temporary replacements)." : ""}</p>`);
    return h;
  }
  if(it.type==="Workboard" || !active) return h;
  const byFrom = (a,b) => a.from.localeCompare(b.from);
  const offs = periodsOf(it).filter(p => p.to >= t).sort(byFrom);
  const reps = repsOf(it).filter(r => r.to >= t && items.has(r.itemId)).sort(byFrom);
  // Past periods and replacements, and replacements whose vehicle has been deleted: admins can still remove them (4.7.2).
  const oldOffs = periodsOf(it).filter(p => p.to < t).sort(byFrom).reverse();
  const oldReps = repsOf(it).filter(r => r.to < t || !items.has(r.itemId)).sort(byFrom).reverse();
  const dateIn = (k, label, dflt) => `<div class="field"><label for="${k}">${label}</label><input type="date" id="${k}" data-pf="${k}" value="${esc(pf(k, dflt))}"></div>`;
  h += `<h2>Off road periods</h2>`;
  h += offs.length ? `<div class="list">${offs.map(p => `<div class="item" style="min-height:52px"><div class="main"><div class="title" style="font-size:15px">${esc(spanText(p.from, p.to))}${p.from<=t ? " (now)" : ""}</div>${filled(p.note)?`<div class="sub">${esc(p.note)}</div>`:""}</div>
      ${adm ? `<button class="btn small-btn" data-vact="per-del" data-item="${esc(it.id)}" data-pid="${esc(p.id)}">Remove</button>` : ""}</div>`).join("")}</div>` : `<p class="muted small">None planned.</p>`;
  if(adm) h += `<div class="panel" style="margin-top:8px"><p style="margin:0 0 6px"><b>Add an off-road period</b> <span class="muted small">(admin)</span></p>
    <p class="muted small" style="margin:0 0 8px">It can't be booked on those days. Anyone already booked is shown on the board and on their home screen, and you'll see who to tell. If a replacement takes over its bookings, use Temporary replacements below instead.</p>
    <div class="rgdates">${dateIn("or_from","From",t)}${dateIn("or_to","To","")}</div>
    <div class="field" style="margin-top:8px"><label for="or_note">Reason <span class="unit">optional, shown to everyone</span></label><input type="text" id="or_note" data-pf="or_note" value="${esc(pf("or_note"))}" autocomplete="off" placeholder="e.g. Service at Kia, Taunton"></div>
    <div class="row" style="margin-top:8px"><button class="btn" data-vact="per-add" data-item="${esc(it.id)}">Add off-road period</button></div><p class="warn" id="or_err"></p></div>`;
  h += `<h2>Temporary replacements</h2>`;
  h += reps.length ? `<div class="list">${reps.map(r => { const car = items.get(r.itemId) || {name:"Replacement", reg:""};
      return `<div class="item" style="min-height:52px"><a class="main" href="#/veh/v/${esc(r.itemId)}" style="text-decoration:none;color:inherit"><div class="title" style="font-size:15px">${esc(car.name)} <span class="vreg">${esc(car.reg||"")}</span></div><div class="sub">${esc(spanText(r.from, r.to))}${r.from<=t ? " (now)" : ""}</div></a>
      ${adm ? `<button class="btn small-btn" data-vact="rep-del" data-item="${esc(it.id)}" data-rid="${esc(r.id)}">Remove</button>` : ""}</div>`; }).join("")}</div>` : `<p class="muted small">None.</p>`;
  if(adm) h += `<div class="panel" style="margin-top:8px"><p style="margin:0 0 6px"><b>Add a temporary replacement</b> <span class="muted small">(admin)</span></p>
    <p class="muted small" style="margin:0 0 8px">For when this vehicle is in for repair and another one stands in. Bookings stay as they are and are shown as e.g. "Ford Fiesta (for ${esc(it.name)})". The replacement is taken out and returned in the app as usual and keeps its own mileage.</p>
    <div class="grid"><div class="field"><label for="rp_name">Replacement's name</label><input type="text" id="rp_name" data-pf="rp_name" value="${esc(pf("rp_name"))}" autocomplete="off" placeholder="e.g. Ford Fiesta"></div>
      <div class="field"><label for="rp_reg">Registration</label><input type="text" id="rp_reg" data-pf="rp_reg" value="${esc(pf("rp_reg"))}" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" placeholder="e.g. AB12 CDE"></div></div>
    <div class="rgdates" style="margin-top:8px">${dateIn("rp_from","From",t)}${dateIn("rp_to","To","")}</div>
    <div class="row" style="margin-top:8px"><button class="btn" data-vact="rep-add" data-item="${esc(it.id)}">Add replacement</button></div><p class="warn" id="rp_err"></p></div>`;
  if(adm && (oldOffs.length || oldReps.length)){
    const rowHTML = (title, sub, act, attr, extra) => `<div class="item" style="min-height:48px"><div class="main"><div class="title" style="font-size:14.5px">${title}</div>${sub ? `<div class="sub">${sub}</div>` : ""}</div>
      <button class="btn small-btn" data-vact="${act}" data-item="${esc(it.id)}" ${attr}>Remove</button></div>`;
    h += `<details class="others" style="margin-top:14px"><summary>Past off-road periods and replacements (${oldOffs.length + oldReps.length})</summary>
      <p class="muted small" style="margin:6px 2px">Still shown on the month board for those dates. Remove any that were only tests or mistakes.</p><div class="list">
      ${oldOffs.map(p => rowHTML(`Off road ${esc(spanText(p.from, p.to))}`, filled(p.note) ? esc(p.note) : "", "per-del", `data-pid="${esc(p.id)}"`)).join("")}
      ${oldReps.map(r => { const car = items.get(r.itemId);
        return rowHTML(car ? `${esc(car.name)} <span class="vreg">${esc(car.reg||"")}</span>` : "Replacement (vehicle deleted)", esc(spanText(r.from, r.to)) + (car ? "" : " · no longer shown anywhere"), "rep-del", `data-rid="${esc(r.id)}"`); }).join("")}
    </div></details>`;
  }
  return h;
}
function readPer(){ document.querySelectorAll("main [data-pf]").forEach(el => { perForm[el.dataset.pf] = el.value; }); }
const reDate = /^\d{4}-\d{2}-\d{2}$/;
function overlaps(list, from, to, skipId){ return list.find(x => x.id!==skipId && !(to < x.from || from > x.to)) || null; }
function addPeriod(id){
  if(!isAdmin()) return; readPer();
  const it = items.get(id), err = document.getElementById("or_err"), fail = m => { if(err) err.textContent = m; };
  if(!it) return;
  const from = pf("or_from", todayStr()), to = pf("or_to"), note = String(pf("or_note")).trim().slice(0,120);
  if(!reDate.test(from) || !reDate.test(to)) return fail("Pick the first and last day it's off road.");
  if(to < from) return fail("The last day is before the first.");
  if(to < todayStr()) return fail("That period is already over.");
  const clash = overlaps(periodsOf(it), from, to); if(clash) return fail(`It's already off road ${spanText(clash.from, clash.to)}. Remove that period first, or pick other days.`);
  const p = {id:"or_"+H.uid(), from, to, note, by:me(), at:nowISO()};
  writeItem(id, {offRoadPeriods:[...periodsOf(it), p]}, false);
  items.set(id, {...it, offRoadPeriods:[...periodsOf(it), p]});
  for(const k of ["or_from","or_to","or_note"]) delete perForm[k];
  H.toast(`Off road ${spanText(from, to)}`);
  checkPeriodBookings(it, p);
  render(true);
}
// Who's already booked in a new off-road period: shown on the vehicle page so the admin can tell them.
async function checkPeriodBookings(it, p){
  periodNotice = {itemId:it.id, html:`<p class="notice small">Checking bookings ${esc(spanText(p.from, p.to))}…</p>`}; render(true);
  slotsExtra.clear();
  const ok = await fetchSlots(p.from, p.to);
  const cur = items.get(it.id) || it, covered = d => !!repOn(cur, d);
  const all = ok ? [...slotsExtra.values()].filter(x => x.itemId===it.id && x.date>=p.from && x.date<=p.to && peopleOf(x).length) : [];
  const nRep = all.filter(x => covered(x.date)).length;
  const found = ok ? all.filter(x => !covered(x.date))
    .sort((a,b) => a.date.localeCompare(b.date) || SLOTS.indexOf(a.slot)-SLOTS.indexOf(b.slot)) : [];
  slotsExtra.clear();
  const byDay = new Map(); found.forEach(x => { const k = x.date; if(!byDay.has(k)) byDay.set(k, []); byDay.get(k).push(`${x.slot} ${peopleOf(x).join("/")}`); });
  const people = [...new Set(found.flatMap(peopleOf))];
  periodNotice = {itemId:it.id, html: !ok ? `<p class="notice err-notice small">Couldn't check the bookings in that period (no signal?). Look at the month board for red-outlined cells.</p>`
    : !found.length ? `<p class="notice small">Nobody is booked on the ${esc(it.name)} ${esc(spanText(p.from, p.to))}${nRep ? ` apart from ${nRep} slot${nRep===1?"":"s"} on days a replacement stands in (they use the replacement)` : ""}.</p>`
    : `<div class="notice err-notice small"><p style="margin:0 0 4px"><b>Already booked ${esc(spanText(p.from, p.to))}:</b> tell ${esc(people.join(", "))} to book another vehicle. Their bookings stay on the board with a red outline until they're cleared.${nRep ? ` (${nRep} more slot${nRep===1?"":"s"} on days a replacement stands in are fine: they use the replacement.)` : ""}</p>
      <ul style="margin:0;padding-left:18px">${[...byDay.entries()].map(([d, l]) => `<li>${esc(dayLabel(d))}: ${esc(l.join(", "))}</li>`).join("")}</ul></div>`};
  refresh();
}
function delPeriod(id, pid){
  if(!isAdmin()) return;
  const it = items.get(id), p = periodsOf(it).find(x => x.id===pid); if(!p) return;
  if(!confirm(`Remove the off-road period ${spanText(p.from, p.to)}? The ${it.name} becomes bookable on those days again.`)) return;
  const list = periodsOf(it).filter(x => x.id!==pid);
  writeItem(id, {offRoadPeriods:list}, false); items.set(id, {...it, offRoadPeriods:list});
  if(periodNotice && periodNotice.itemId===id) periodNotice = null;
  H.toast("Removed"); render(true);
}
function addReplacement(id){
  if(!isAdmin()) return; readPer();
  const it = items.get(id), err = document.getElementById("rp_err"), fail = m => { if(err) err.textContent = m; };
  if(!it) return;
  const name = String(pf("rp_name")).trim(), reg = normReg(pf("rp_reg")), from = pf("rp_from", todayStr()), to = pf("rp_to");
  if(!name) return fail("Give the replacement a name, e.g. Ford Fiesta.");
  if(!reg) return fail("Enter the replacement's registration.");
  if(!reDate.test(from) || !reDate.test(to)) return fail("Pick the first and last day it stands in.");
  if(to < from) return fail("The last day is before the first.");
  if(to < todayStr()) return fail("That period is already over.");
  const mine = overlaps(liveReps(it), from, to); if(mine) return fail(`A replacement already stands in ${spanText(mine.from, mine.to)}. Remove it first, or pick other days.`);
  const compact = r => normReg(r).replace(/[^A-Z0-9]/g,"");
  let car = [...items.values()].find(x => x.kind==="vehicle" && compact(x.reg)===compact(reg));
  if(car && car.id===id) return fail("That's this vehicle's own registration.");
  if(car && car.type!=="Replacement") return fail(`${reg} is already on the list as ${car.name} (${car.type||"Pool"}). A replacement must be a vehicle that isn't otherwise bookable.`);
  if(car){
    const busy = coverList(car).find(c => !(to < c.from || from > c.to));
    if(busy) return fail(`${car.name} ${reg} is already standing in for ${busy.orig.name} ${spanText(busy.from, busy.to)}.`);
    const fix = {}; if(car.active===false) fix.active = true; if(car.name!==name) fix.name = name;
    if(Object.keys(fix).length){ writeItem(car.id, fix, false); items.set(car.id, {...car, ...fix}); }
  } else {
    const newId = items.has(regId(reg)) ? "veh_"+H.uid() : regId(reg);
    const v = cleanDraft({...blankDraft(), type:"Replacement", name, reg, notes:""});
    writeItem(newId, v, true); car = {...v, id:newId}; items.set(newId, car);
  }
  const r = {id:"rp_"+H.uid(), itemId:car.id, from, to, by:me(), at:nowISO()};
  writeItem(id, {replacements:[...repsOf(it), r]}, false); items.set(id, {...it, replacements:[...repsOf(it), r]});
  for(const k of ["rp_name","rp_reg","rp_from","rp_to"]) delete perForm[k];
  H.toast(`${name} stands in for the ${it.name} ${spanText(from, to)}`);
  render(true);
}
function delReplacement(id, rid){
  if(!isAdmin()) return;
  const it = items.get(id), r = repsOf(it).find(x => x.id===rid); if(!r) return;
  const car = items.get(r.itemId) || {name:"the deleted replacement"};
  if(!confirm(`Remove ${car.name} as the ${it.name}'s replacement ${spanText(r.from, r.to)}? Bookings stay on the ${it.name}.`)) return;
  const list = repsOf(it).filter(x => x.id!==rid);
  writeItem(id, {replacements:list}, false); items.set(id, {...it, replacements:list});
  H.toast("Removed"); render(true);
}

/* Add / edit form. Kept in "draft" until Save, so a sync update can't wipe it. */
function blankDraft(){ return {type:"Pool", name:"", reg:"", notes:"", priorityFor:"", lastResort:false, availableUntil:"", motDue:"", lastService:"", lastServiceMiles:"", serviceIntervalMiles:"", serviceIntervalMonths:"", leaseMiles:"", boardOrder:"", active:true, offRoad:false, offRoadNote:"", correctMiles:""}; }
function draftFrom(it){ const d = blankDraft(); for(const k of Object.keys(d)) if(it[k]!==undefined && it[k]!==null) d[k] = it[k]; for(const k of ["lastServiceMiles","serviceIntervalMiles","serviceIntervalMonths","boardOrder"]) d[k] = filled(it[k]) ? String(it[k]) : ""; d.leaseMiles = filled(it.leaseMiles) ? String(it.leaseMiles) : ""; d.correctMiles = ""; return d; }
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
    <div class="field wide"><label>Type</label>${segHTML("type", TYPES.map(t=>[t, t==="Workboard"?"Workboard (greyed out)":t==="Replacement"?"Temporary replacement":t]), d.type)}
      <p class="muted small" style="margin:4px 0 0">Workboard vehicles are booked on the Workboard. They're listed here greyed out; change them to Pool to make them bookable.
      Temporary replacements aren't booked themselves: add them from the page of the vehicle they stand in for.</p></div>
    <div class="field wide"><label for="v_notes">Notes <span class="unit">shown on the board</span></label><textarea id="v_notes" data-vk="notes" rows="2" placeholder="e.g. Roof rack. Best for bat surveys.">${esc(d.notes)}</textarea></div>
    ${inp("priorityFor","Priority for",'autocapitalize="characters" autocorrect="off" spellcheck="false" placeholder="e.g. FT"',"initials, optional")}
    <div class="field wide"><label>Last resort</label>${segHTML("lastResort", [[false,"No"],[true,"Yes, use other vehicles first"]], d.lastResort)}</div>
    <div class="field wide"><label for="v_availableUntil">Available until <span class="unit">for temporary vehicles; leave blank if not</span></label><input type="date" id="v_availableUntil" data-vk="availableUntil" value="${esc(d.availableUntil)}"></div>
    ${date("motDue","MOT due")}
    ${date("lastService","Last service")}
    <div class="field wide"><label for="v_lastServiceMiles">Last service mileage <span class="unit">miles, optional</span></label><input type="text" id="v_lastServiceMiles" data-vk="lastServiceMiles" inputmode="numeric" value="${esc(d.lastServiceMiles)}" autocomplete="off"></div>
    <div class="field wide"><label for="v_serviceIntervalMiles">Service interval <span class="unit">miles, e.g. 10000</span></label><input type="text" id="v_serviceIntervalMiles" data-vk="serviceIntervalMiles" inputmode="numeric" value="${esc(d.serviceIntervalMiles)}" autocomplete="off">
    </div>
    <div class="field wide"><label for="v_serviceIntervalMonths">Service interval <span class="unit">months; blank = 12</span></label><input type="text" id="v_serviceIntervalMonths" data-vk="serviceIntervalMonths" inputmode="numeric" value="${esc(d.serviceIntervalMonths)}" autocomplete="off" placeholder="12">
      <p class="muted small" style="margin:4px 0 0">The next service is due this many months after the last one, or at last service mileage + interval, whichever comes first. "Service due" shows from 2 weeks or ${esc(miles(SERVICE_SOON_MILES))} miles before.${it && (filled(it.serviceDue) || filled(it.serviceDueMiles)) && !filled(d.lastService) && !filled(d.lastServiceMiles) ? ` Previously set: service due ${esc([filled(it.serviceDue)?fmtDay(it.serviceDue):"", filled(it.serviceDueMiles)?miles(Number(it.serviceDueMiles))+" miles":""].filter(Boolean).join(" or "))} (used until you fill these in).` : ""}</p></div>
    <div class="field wide"><label for="v_boardOrder">Month board position <span class="unit">optional; 1 = first column</span></label><input type="text" id="v_boardOrder" data-vk="boardOrder" inputmode="numeric" value="${esc(d.boardOrder)}" autocomplete="off">
      <p class="muted small" style="margin:4px 0 0">Order on the month board and day view. Leave blank for the usual order (as on the old Vehicle Board, Experts first).</p></div>
    <div class="field wide"><label for="v_leaseMiles">Lease mileage limit <span class="unit">miles, lease vehicles only, e.g. 80000</span></label><input type="text" id="v_leaseMiles" data-vk="leaseMiles" inputmode="numeric" value="${esc(d.leaseMiles)}" autocomplete="off">
      <p class="muted small" style="margin:4px 0 0">A notice shows on the vehicle when it's within ${esc(miles(LEASE_WARN_MILES))} miles of the limit.</p></div>
    <div class="field wide"><label>Bookable</label>${segHTML("offRoad", [[false,"Yes"],[true,"No, off road for now"]], d.offRoad)}
      <p class="muted small" style="margin:4px 0 0">Off road vehicles are greyed out like Workboard vehicles and can't be booked. Existing bookings stay on the board.
      For set dates (e.g. a service next week), use "Add an off-road period" on the vehicle page instead.</p></div>
    <div class="field wide"><label for="v_offRoadNote">Off road reason <span class="unit">optional, shown to everyone</span></label><input type="text" id="v_offRoadNote" data-vk="offRoadNote" value="${esc(d.offRoadNote)}" autocomplete="off" placeholder="e.g. In for repair until Friday"></div>
    <div class="field wide"><label>In use</label>${segHTML("active", [[true,"Yes"],[false,"No, sold or gone"]], d.active)}</div>
    ${it ? `<div class="field wide"><label for="v_correctMiles">Correct the mileage <span class="unit">leave blank unless it's wrong${lastMiles(id)!==null ? `; now ${esc(miles(lastMiles(id)))}` : ""}</span></label><input type="text" id="v_correctMiles" data-vk="correctMiles" inputmode="numeric" value="${esc(d.correctMiles)}" autocomplete="off"></div>`
         : `<div class="field wide"><p class="muted small" style="margin:0">Mileage isn't entered here: the first trip recorded in the app sets it.</p></div>`}
    <div class="field wide"><button class="btn primary block" data-vact="save">${it ? "Save changes" : "Add vehicle"}</button><p class="warn" id="v_err"></p></div>
  </div></div>`;
  if(!it){ const el = document.getElementById("v_name"); if(el) el.focus({preventScroll:true}); }
}
function readDraft(){
  document.querySelectorAll("main [data-vk]").forEach(el => { draft[el.dataset.vk] = el.value; });
  return draft;
}
function cleanDraft(d){
  const num = x => { const t = String(x||"").replace(/[,\s]/g,""); return /^\d+$/.test(t) ? Number(t) : null; };
  const lease = String(d.leaseMiles||"").replace(/[,\s]/g,"");
  return {kind:"vehicle", type:TYPES.includes(d.type)?d.type:"Pool", name:String(d.name||"").trim(), reg:normReg(d.reg),
    notes:String(d.notes||"").trim(), priorityFor:String(d.priorityFor||"").trim().toUpperCase(), lastResort:!!d.lastResort,
    availableUntil:d.availableUntil||"", motDue:d.motDue||"", lastService:d.lastService||"",
    lastServiceMiles:num(d.lastServiceMiles), serviceIntervalMiles:num(d.serviceIntervalMiles), serviceIntervalMonths:num(d.serviceIntervalMonths), boardOrder:num(d.boardOrder), leaseMiles: /^\d+$/.test(lease) ? Number(lease) : null, active:d.active!==false,
    offRoad:!!d.offRoad, offRoadNote:String(d.offRoadNote||"").trim().slice(0,120)};
}
function saveDraft(){
  const id = screen[0]==="v" ? screen[1] : null, it = id ? items.get(id) : null;
  const v = cleanDraft(readDraft()), err = document.getElementById("v_err");
  const fail = m => { if(err) err.textContent = m; };
  if(!v.name) return fail("Give the vehicle a name, e.g. Kia Sportage.");
  if(!v.reg) return fail("Enter the registration.");
  if(filled(draft.lastServiceMiles) && v.lastServiceMiles===null) return fail("Last service mileage should be a whole number, e.g. 45200.");
  if(filled(draft.serviceIntervalMonths) && !(v.serviceIntervalMonths>=1 && v.serviceIntervalMonths<=60)) return fail("The service interval in months should be a whole number from 1 to 60, e.g. 24.");
  if(filled(draft.boardOrder) && v.boardOrder===null) return fail("Month board position should be a whole number, e.g. 1.");
  if(filled(draft.serviceIntervalMiles) && v.serviceIntervalMiles===null) return fail("The service interval should be a whole number of miles, e.g. 10000.");
  if(v.lastService && v.lastService > todayStr()) return fail("The last service date is in the future.");
  // The new fields replace the older "Service due" date / miles once filled in.
  if(it && v.lastService && filled(it.serviceDue)) v.serviceDue = "";
  if(it && v.lastServiceMiles!==null && v.serviceIntervalMiles!==null && filled(it.serviceDueMiles)) v.serviceDueMiles = null;
  if(filled(draft.leaseMiles) && v.leaseMiles===null) return fail("The lease limit should be a whole number of miles, e.g. 80000.");
  const compact = r => normReg(r).replace(/[^A-Z0-9]/g,"");
  const clash = [...items.values()].find(x => x.id!==id && compact(x.reg)===compact(v.reg));
  if(clash) return fail(`${clash.name} already has the registration ${v.reg}.`);
  if(!it){
    const newId = items.has(regId(v.reg)) ? "veh_"+H.uid() : regId(v.reg);
    writeItem(newId, v, true); draft = null; H.toast(`Added ${v.name}`); location.hash = `#/veh/v/${newId}`; return;
  }
  if(filled(draft.correctMiles)){
    const cm = parseMiles(draft.correctMiles);
    if(cm===null) return fail("The corrected mileage should be a whole number, e.g. 45210.");
    if(!confirm(`Set the ${it.name}'s mileage to ${miles(cm)}?`)) return;
    writeState(it.id, {mileage:cm, mileageAt:nowISO(), mileageBy:me(), mileageSource:"correction"});
  }
  const changes = {};
  for(const [k,val] of Object.entries(v)){ const old = it[k] ?? (typeof val==="boolean" ? (k==="active") : (["serviceDueMiles","leaseMiles","lastServiceMiles","serviceIntervalMiles","serviceIntervalMonths","boardOrder"].includes(k) ? null : "")); if(old!==val) changes[k] = val; }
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
function getSlot(itemId, date, slot){ const id = slotId(itemId, date, slot); return slotsMonth.get(id) || slotsSoon.get(id) || slotsExtra.get(id) || null; }
// Someone booked on more than one vehicle at the same time (same day and slot), 4.6.2.
// Index of date|slot|initials -> vehicle ids, from every booking loaded (month board, next two weeks, extra).
function dblIndex(){
  const idx = new Map(), seen = new Set();
  for(const m of [slotsMonth, slotsSoon, slotsExtra]) for(const [id, x] of m){
    if(seen.has(id)) continue; seen.add(id);
    const v = items.get(x.itemId); if(!v || v.type==="Workboard" || v.active===false) continue;
    for(const ini of peopleOf(x)){ const k = `${x.date}|${x.slot}|${String(ini).toUpperCase()}`; if(!idx.has(k)) idx.set(k, []); if(!idx.get(k).includes(x.itemId)) idx.get(k).push(x.itemId); }
  }
  return idx;
}
// [{ini, others:[vehicle]}] for people in this slot who are also booked on another vehicle at the same time.
function dblIn(idx, itemId, date, slot){
  return peopleOf(getSlot(itemId, date, slot)).map(ini => ({ini, others:(idx.get(`${date}|${slot}|${String(ini).toUpperCase()}`)||[]).filter(i => i!==itemId).map(i => items.get(i)).filter(Boolean)})).filter(x => x.others.length);
}
function dblText(list){ return list.map(x => `${x.ini} is also booked on the ${x.others.map(o => `${o.name} ${o.reg||""}`.trim()).join(" and the ")}`).join("; "); }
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
// Can this vehicle be booked on this day? Workboard vehicles, temporary vehicles after their date and vehicles in
// an off-road period can't. Replacements aren't booked themselves: they use the bookings of the vehicle they stand in for.
function bookable(v, date){
  if(!v || v.active===false || v.type==="Workboard" || v.type==="Replacement" || v.offRoad) return false;
  if(offRoadOn(v, date) && !repOn(v, date)) return false;   // a replacement standing in keeps the day bookable (4.6)
  if(filled(v.availableUntil) && date > v.availableUntil) return false;
  return true;
}
function poolForMonth(ym){
  return vehicles().filter(v => v.active!==false && v.type!=="Replacement" && !(filled(v.availableUntil) && v.availableUntil < ym+"-01")).sort(byBoard);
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
  const st = statusOf(it), out = tripsOut(it.id)[0];
  if(out) return {...st, label:`Out with ${out.initials||whoName(out.by)}`, cls:"out-p", faded:false, today:esc(`Since ${fmtWhen(out.startAt)}${out.ref ? " · " + out.ref : ""}`)};
  if(st.rank>=2) return st;
  const t = todayStr(), bk = bookFor(it, t) || it;   // a replacement shows the bookings of the vehicle it stands in for
  const bits = SLOTS.map(s => { const p = peopleOf(getSlot(bk.id, t, s)); return p.length ? `${s} ${p.join("/")}` : ""; }).filter(Boolean);
  if(!bookable(bk, t)) return {...st, label:"Gone back", cls:"mute-p", faded:true};
  // Which slots are booked today, e.g. "Booked PM+EVE" (4.6.4).
  const booked = SLOTS.filter(x => peopleOf(getSlot(bk.id, t, x)).length);
  return bits.length ? {...st, label:`Booked ${booked.join("+")}`, cls:"soon-p", today:esc(bits.join(" · "))} : st;
}
function myTripsHTML(){
  const mine = myTrips(); if(!mine.length) return "";
  return `<h2>You have out</h2><div class="list">${mine.map(j => { const v = items.get(j.itemId) || {name:j.name, reg:j.reg};
    return `<div class="item" style="min-height:52px;border-color:var(--hv)"><div class="main"><div class="title">${esc(v.name)} <span class="vreg">${esc(v.reg||"")}</span></div><div class="sub">Since ${esc(fmtWhen(j.startAt))}${j.ref?` · ${esc(j.ref)}`:""}</div></div>
      <a class="btn hv small-btn" href="#/veh/ret/${esc(j.id)}">Return</a></div>`; }).join("")}</div>`;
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
  let clashes = 0;
  const dIdx = dblIndex();
  const list = [...rows.entries()].sort((a,b)=>a[0].localeCompare(b[0])).map(([k, sl]) => {
    const [date, id] = k.split("|"), v = items.get(id);
    sl.sort((a,b)=>SLOTS.indexOf(a)-SLOTS.indexOf(b));
    // On days a replacement stands in, the replacement is the one to take out.
    const r = repOn(v, date), car = r && r.car ? r.car : v, off = !bookable(v, date) && v.type!=="Workboard";
    if(off) clashes++;
    // Also booked on another vehicle at the same time?
    const also = sl.map(s => { const o = (dIdx.get(`${date}|${s}|${mine}`)||[]).filter(i => i!==id).map(i => items.get(i)).filter(Boolean); return o.length ? `${s} (${o.map(x => `${x.name} ${x.reg||""}`.trim()).join(", ")})` : ""; }).filter(Boolean);
    const canTake = !off && date===todayStr() && car.active!==false && !tripsOut(car.id).length && !myTrips().some(j=>j.itemId===car.id);
    return `<div class="item${off?" vclash":r && r.car?" vrepbk":also.length?" vdblbk":""}" style="min-height:52px"><a class="main" href="#/veh/day/${date}" style="text-decoration:none;color:inherit"><div class="title">${esc(date===todayStr() ? "Today" : dayLabel(date))} · ${esc(sl.join(", "))}</div><div class="sub">${carTitleHTML(v, date)}</div>
      ${off ? `<div class="sub vwarn">${esc(whyNot(v, date))}. Book another vehicle.</div>` : r && r.car ? `<div class="sub vamb">${esc(v.name)} is off the road: you'll have the ${esc(r.car.name)} ${esc(r.car.reg||"")}.</div>` : ""}
      ${also.length ? `<div class="sub vdbl">Also booked on another vehicle at the same time: ${esc(also.join(", "))}. Free one of them.</div>` : ""}</a>
      ${canTake ? `<a class="btn hv small-btn" href="#/veh/out/${esc(car.id)}">Take out</a>` : `<span class="chev">›</span>`}</div>`;
  }).join("");
  return `<h2>Your bookings (${esc(mine)}), next two weeks</h2>${clashes ? `<p class="notice err-notice small">${clashes===1 ? "One of your bookings is" : `${clashes} of your bookings are`} on a vehicle that's now off road. Book another vehicle for ${clashes===1 ? "it" : "them"}.</p>` : ""}<div class="list">${list}</div>`;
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
  const m0 = ym+"-01", m1 = ym+"-31", focus = ym===t.slice(0,7) ? t : m0;
  for(const v of vs){
    const wb = v.type==="Workboard" || !!v.offRoad;
    // Off-road periods and replacements that touch this month (4.6).
    const offs = periodsOf(v).filter(p => p.to >= m0 && p.from <= m1).map(p => `Off road ${spanText(p.from, p.to)}${filled(p.note) ? ": " + p.note : ""}`);
    const reps = liveReps(v).filter(r => r.to >= m0 && r.from <= m1), repNow = repOn(v, focus);
    const repTxt = reps.map(r => { const car = items.get(r.itemId); return `${car ? `${car.name} ${car.reg||""}`.trim() : "Replacement"} ${spanText(r.from, r.to)}`; });
    const x = [damageText(v.id) ? esc(damageText(v.id)) : "", v.type==="Workboard" ? "Booked on the Workboard" : "", v.offRoad ? esc("Off road" + (filled(v.offRoadNote) ? ": " + v.offRoadNote : "")) : "",
      ...offs.map(o => `<b class="vwarn">${esc(o)}</b>`), ...repTxt.map(o => `<b>${esc(o)}</b>`), filled(v.priorityFor) ? `Priority for ${esc(v.priorityFor)}` : "",
      filled(v.availableUntil) ? `Until ${esc(fmtDay(v.availableUntil))}` : "", v.lastResort ? "Last resort" : "", filled(v.notes) ? esc(v.notes) : ""].filter(Boolean).join(" · ");
    const nm = repNow && repNow.car ? `<span class="nm">${esc(repNow.car.name)}</span> <span class="r">${esc(repNow.car.reg||"")}</span> <span class="vfor">(for ${esc(v.name)})</span>`
      : `<span class="nm">${esc(v.name)}</span> <span class="r">${esc(v.reg||"")}</span>`;
    head1 += `<th class="vh${wb?" wb":""}${v.lastResort?" lr":""}" colspan="3" title="${esc([v.name, v.reg, v.notes, ...offs, ...repTxt].filter(Boolean).join(" · "))}"><a href="#/veh/v/${esc(v.id)}">${nm}</a>${x?`<span class="x">${x}</span>`:""}</th>`;
    head2 += SLOTS.map((s,i)=>`<th class="sh${i===0?" v0":""}${wb?" wb":""}">${s}</th>`).join("");
  }
  head1 += `</tr>`; head2 += `</tr>`;
  const dIdx = dblIndex();
  const body = boardDays.map((d, r) => {
    const bh = BANK_HOLS[d], cls = [isWeekend(d)?"wk":"", bh?"bh":"", d===t?"today":""].filter(Boolean).join(" ");
    const cells = boardCols.map(({v, slot}, c) => {
      const s = getSlot(v.id, d, slot), p = peopleOf(s), n = noteOf(s);
      const ok = bookable(v, d), wb = v.type==="Workboard", rp = ok ? repOn(v, d) : null, dbl = wb ? [] : dblIn(dIdx, v.id, d, slot);
      const k = ["c", slot==="AM"?"v0":"", wb?"wbc":(!ok?"off":""), !ok && !wb && p.length?"clash":"", rp?"rep":"", rp && p.length?"repbk":"", dbl.length?"dbl":"", mine && p.includes(mine)?"mine":""].filter(Boolean).join(" ");
      const tip = ok ? [p.join("/"), n, dbl.length ? dblText(dbl) + " at the same time" : "", rp && rp.car ? (p.length ? `Uses the replacement: ${rp.car.name} ${rp.car.reg||""}` : `${rp.car.name} ${rp.car.reg||""} stands in`) : ""].filter(Boolean).join(" · ")
        : [p.join("/"), whyNot(v, d), p.length && !wb ? "Booked: needs another vehicle" : ""].filter(Boolean).join(" · ");
      return `<td class="${k}" data-r="${r}" data-c="${c}"${tip?` title="${esc(tip)}"`:""}>${esc(p.join("/"))}${n?`<span class="n">${esc(n)}</span>`:""}</td>`;
    }).join("");
    return `<tr class="${cls}"${bh?` title="${esc(bh)}"`:""}><th class="dn">${esc(dayLabel(d,{weekday:"short"}))}</th><th class="dd">${+d.slice(8)}</th>${cells}</tr>`;
  }).join("");
  h += `<div class="vwrap" id="vwrap"><table class="vboard" id="vboard"><thead>${head1}${head2}</thead><tbody>${body}</tbody></table></div>
    <p class="muted small" style="margin-top:8px">Your bookings are highlighted. Weekends and bank holidays are shaded. Hover over a day to see the bank holiday's name.
      Hatched cells can't be booked (off road); a red outline is a booking that needs another vehicle. Dotted cells: a replacement stands in that day (the vehicle's page says which); an amber outline is a booking that will use the replacement. A purple dashed outline means someone is booked on two vehicles at the same time.</p>`;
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
  const vs = vehicles().filter(v => v.active!==false && v.type!=="Replacement").sort(byBoard);   // replacements show on the vehicle they stand in for
  const pool = vs.filter(v => bookable(v, d)), other = vs.filter(v => !bookable(v, d));
  const dIdx = dblIndex();
  h += `<div class="list vday">${pool.map(v => {
    const dbls = [];
    const sl = SLOTS.map(s => { const x = getSlot(v.id, d, s), p = peopleOf(x), n = noteOf(x), dbl = dblIn(dIdx, v.id, d, s);
      if(dbl.length) dbls.push(`${s}: ${dblText(dbl)}`);
      return `<button type="button" class="vslot${mine && p.includes(mine)?" mine":""}${p.length||n?" taken":""}${p.length && repOn(v, d)?" repbk":""}${dbl.length?" dbl":""}" data-vact="day-slot" data-item="${esc(v.id)}" data-slot="${s}" aria-label="${esc(v.name)} ${SLOT_NAMES[s]}: ${esc(p.join(", ")||"free")}">
        <small>${s}</small><span>${esc(p.join("/")) || "–"}</span>${n?`<em>${esc(n)}</em>`:""}</button>`; }).join("");
    const sub = subLine(v);
    return `<div class="panel"><div><b>${carTitleHTML(v, d)}</b>${sub?`<div class="sub muted small">${sub}</div>`:""}</div>
      <div class="slots">${sl}</div>${dbls.length ? `<div class="sub small vdbl" style="margin-top:6px">${dbls.map(esc).join("<br>")}</div>` : ""}
      <div class="row" style="margin-top:8px"><button type="button" class="btn small-btn" data-vact="day-all" data-item="${esc(v.id)}">Whole day</button><button type="button" class="btn small-btn" data-vact="day-range" data-item="${esc(v.id)}">Several days</button></div></div>`;
  }).join("") || `<div class="panel empty"><p class="muted">No vehicles can be booked on this day.</p></div>`}</div>`;
  if(other.length) h += `<h2>Not bookable here</h2><div class="list">${other.map(v=>{
    // Bookings made before the vehicle went off road: they need another vehicle.
    const left = v.type==="Workboard" ? [] : SLOTS.map(s => { const p = peopleOf(getSlot(v.id, d, s)); return p.length ? `${s} ${p.join("/")}` : ""; }).filter(Boolean);
    return `<div class="item faded${left.length?" vclash":""}" style="min-height:52px"><a class="main" href="#/veh/v/${esc(v.id)}" style="text-decoration:none;color:inherit"><div class="title">${esc(v.name)} <span class="vreg">${esc(v.reg||"")}</span></div><div class="sub">${esc(whyNot(v, d))}</div>
      ${left.length ? `<div class="sub vwarn">Still booked: ${esc(left.join(" · "))}. Needs another vehicle.</div>` : ""}</a></div>`; }).join("")}</div>`;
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
  if(editor.range) return rangeSave(clear);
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
    if(c.date.slice(0,7)===monthShown) slotsMonth.set(id, local);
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
// Booked cells that can no longer be booked (off road): they can still be cleared.
function selBookedOff(){
  const q = selRect(), out = []; if(!q) return out;
  for(let r=q.r0; r<=q.r1; r++) for(let c=q.c0; c<=q.c1; c++){
    const col = boardCols[c], d = boardDays[r];
    if(col && d && col.v.type!=="Workboard" && !bookable(col.v, d) && peopleOf(getSlot(col.v.id, d, col.slot)).length) out.push({itemId:col.v.id, date:d, slot:col.slot});
  }
  return out;
}
// A tap or Delete on a booking in an off-road period: offer to clear it (it can't be changed to anything else).
function clearOffRoad(list, v){
  const booked = list.filter(x => peopleOf(getSlot(x.itemId, x.date, x.slot)).length || noteOf(getSlot(x.itemId, x.date, x.slot)));
  const why = v ? whyNot(v, list[0].date) : "Can't be booked";
  if(!booked.length){ H.toast(`That slot can't be booked. ${why}.`); return; }
  const who = [...new Set(booked.flatMap(x => peopleOf(getSlot(x.itemId, x.date, x.slot))))].join(", ");
  if(!confirm(`${why}.\n\nClear ${booked.length===1 ? "the booking" : `${booked.length} bookings`} by ${who || "someone"}? Make sure they know to book another vehicle.`)) return;
  const n = writeSlots(booked.map(x => ({...x, people:[], note:""})));
  if(n) H.toast(`Cleared ${n} slot${n===1?"":"s"}`);
}
function clearSelection(){
  const targets = [...selTargets(), ...selBookedOff()].filter(x => { const s = getSlot(x.itemId, x.date, x.slot); return peopleOf(s).length || noteOf(s); });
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

/* ---------- Damage reports (4.2) ---------- */
// damage/{id}: one report (description, safe to drive, photo ids, open/fixed).
// damagePhotos/{id}: one compressed photo each (about 100–200 KB), loaded only when a report is opened.
// vehConfig/settings: who damage emails go to (admins can change it). The app can't send email itself on the free
// plan, so "Email report" opens the phone's email app with the recipients, details and a link to the report filled in.
const DEFAULT_DAMAGE_TO = "peter@geosphere-environmental.co.uk";   // testing addresses; admins change them in the app
const DEFAULT_DAMAGE_CC = "petercoynework@gmail.com";
const MAX_PHOTOS = 3, PHOTO_TARGET = 200*1024;
const openDamage = new Map();  // report id -> open report
let vconfig = {};
let dmgDraft = null;           // report form while it's open
let itemDamage = {id:"", list:[], loaded:false, unsub:null};
let reportView = {id:"", photos:[], loaded:false, unsub:null, report:null, unsubR:null};

function damageOpen(itemId){ return [...openDamage.values()].filter(d=>d.itemId===itemId).sort((a,b)=>String(b.at).localeCompare(String(a.at))); }
// Damage worth flagging on the list, board, day view and take-out screen: anything not safe to drive (until fixed),
// and safe-to-drive damage for its first week only, since small chips and scrapes often never get repaired.
// All open damage is still listed on the vehicle page and in "Already reported".
const DAMAGE_FLAG_DAYS = 7;
function damageAlert(itemId){ const cutoff = Date.now() - DAMAGE_FLAG_DAYS*864e5; return damageOpen(itemId).filter(d => d.safe===false || new Date(d.at).getTime() >= cutoff); }
function damageTo(){ return filled(vconfig.damageTo) ? String(vconfig.damageTo) : DEFAULT_DAMAGE_TO; }
function damageCc(){ return filled(vconfig.damageCc) ? String(vconfig.damageCc) : DEFAULT_DAMAGE_CC; }
function damagePills(id){
  const ds = damageAlert(id); if(!ds.length) return "";
  return ds.some(d=>d.safe===false) ? `<span class="pill warn-p">Damage: not safe to drive</span>` : `<span class="pill mute-p">Damage reported</span>`;
}
function damageText(id){
  const ds = damageAlert(id); if(!ds.length) return "";
  return ds.some(d=>d.safe===false) ? "Damage: NOT safe to drive" : "Damage reported (safe to drive)";
}
function appLink(hash){ return location.origin + location.pathname + hash; }
function mailtoLink(to, cc, subject, lines){
  const enc = s => encodeURIComponent(s).replace(/%20/g, "%20");
  return `mailto:${to.split(/[;,\s]+/).filter(Boolean).map(encodeURIComponent).join(",")}?` +
    [cc ? "cc=" + cc.split(/[;,\s]+/).filter(Boolean).map(encodeURIComponent).join(",") : "", "subject=" + enc(subject), "body=" + enc(lines.join("\r\n"))].filter(Boolean).join("&");
}
function damageMail(d){
  const v = items.get(d.itemId) || {name:d.name, reg:d.reg};
  const safe = d.safe===false ? "NOT safe to drive" : "Safe to drive";
  return mailtoLink(damageTo(), damageCc(), `Vehicle damage: ${v.name} ${v.reg||""} – ${safe}`.replace(/\s+/g," "),
    [`Damage reported on ${v.name} ${v.reg||""}`, "", `Safe to drive: ${d.safe===false ? "NO" : "Yes"}`, `Reported by: ${whoName(d.by)} (${d.initials||""})`,
     `When: ${fmtWhen(d.at)}${ymd(new Date(d.at))===todayStr() ? " today" : ""}`, "", "What's wrong:", d.description||"", "",
     `Photos: ${(d.photoIds||[]).length} (in the app)`, `Open the report: ${appLink("#/veh/damage/"+d.id)}`]);
}
function problemMail(itemId, p){
  const v = items.get(itemId) || {};
  const name = CHECK_NAMES[p.check]||p.check, safe = p.safe===false ? "NOT safe to drive" : "Safe to drive";
  return mailtoLink(damageTo(), damageCc(), `Vehicle check problem: ${v.name} ${v.reg||""} – ${name} – ${safe}`.replace(/\s+/g," "),
    [`Problem found in the checks on ${v.name} ${v.reg||""}`, "", `Check: ${name}`, `Safe to drive: ${p.safe===false ? "NO" : "Yes"}`,
     `Reported by: ${whoName(p.by)} (${p.initials||""})`, `When: ${fmtWhen(p.at)}`, "", "What's wrong:", p.note||"", "", `Open the vehicle: ${appLink("#/veh/v/"+itemId)}`]);
}
function watchItemDamage(id){
  if(itemDamage.id===id && itemDamage.unsub) return;
  stopItemDamage(); itemDamage = {id, list:[], loaded:false, unsub:null};
  const FB = H.FB;
  itemDamage.unsub = FB.onSnapshot(FB.query(FB.collection(H.db(),"damage"), FB.where("itemId","==",id)), snap => {
    const l = []; snap.forEach(d => l.push({...d.data(), id:d.id}));
    itemDamage.list = l.sort((a,b)=>String(b.at).localeCompare(String(a.at))); itemDamage.loaded = true; refresh();
  }, () => { itemDamage.loaded = true; refresh(); });
}
function stopItemDamage(){ if(itemDamage.unsub) try{ itemDamage.unsub(); }catch(e){} itemDamage = {id:"", list:[], loaded:false, unsub:null}; }
function watchReport(id){
  if(reportView.id===id && reportView.unsub) return;
  stopReport(); reportView = {id, photos:[], loaded:false, unsub:null, report:null, unsubR:null};
  const FB = H.FB, db = H.db();
  reportView.unsubR = FB.onSnapshot(FB.doc(db,"damage",id), snap => { reportView.report = snap.exists() ? {...snap.data(), id} : false; refresh(); }, () => { reportView.report = false; refresh(); });
  reportView.unsub = FB.onSnapshot(FB.query(FB.collection(db,"damagePhotos"), FB.where("damageId","==",id)), snap => {
    const l = []; snap.forEach(d => l.push({...d.data(), id:d.id})); reportView.photos = l.sort((a,b)=>String(a.at).localeCompare(String(b.at))); reportView.loaded = true; refresh();
  }, () => { reportView.loaded = true; refresh(); });
}
function stopReport(){ for(const f of [reportView.unsub, reportView.unsubR]) if(f) try{ f(); }catch(e){} reportView = {id:"", photos:[], loaded:false, unsub:null, report:null, unsubR:null}; }

/* Vehicle page: damage section. */
function damageBlockHTML(it){
  let h = `<h2>Damage</h2>`;
  const open = damageOpen(it.id);
  if(open.length) h += `<div class="list">${open.map(d => damageItemHTML(d)).join("")}</div>`;
  else h += `<p class="muted small" style="margin:0 2px 8px">No damage reported.</p>`;
  h += `<a class="btn block" href="#/veh/damage/new/${esc(it.id)}">Report damage</a>`;
  if(itemDamage.id===it.id && itemDamage.loaded){
    const fixed = itemDamage.list.filter(d=>d.status==="fixed").slice(0,5);
    if(fixed.length) h += `<p class="muted small" style="margin:12px 2px 4px"><b>Fixed</b></p><div class="list">${fixed.map(d => damageItemHTML(d)).join("")}</div>`;
  }
  return h;
}
function damageItemHTML(d){
  const fixed = d.status==="fixed";
  return `<a class="item${fixed?" faded":""}" href="#/veh/damage/${esc(d.id)}" style="min-height:52px"><div class="main"><div class="title" style="font-size:15px">${esc(String(d.description||"").slice(0,80))}</div>
    <div class="sub">${esc(d.initials||whoName(d.by))} · ${esc(fmtWhen(d.at))}${(d.photoIds||[]).length ? ` · ${(d.photoIds||[]).length} photo${(d.photoIds||[]).length===1?"":"s"}` : ""}${fixed ? ` · fixed ${esc(fmtWhen(d.fixedAt))}` : ""}</div></div>
    ${fixed ? `<span class="pill mute-p">Fixed</span>` : d.safe===false ? `<span class="pill warn-p">Not safe</span>` : `<span class="pill mute-p">Safe to drive</span>`}<span class="chev">›</span></a>`;
}

/* New report */
function renderDamageNew(itemId){
  const v = items.get(itemId), app = document.getElementById("app");
  H.bar("Report damage", `#/veh/v/${itemId}`, "veh", "Cancel");
  if(!loaded.items || !loaded.damage){ app.innerHTML = errHTML() + waitHTML(); return; }
  if(!v){ app.innerHTML = `<div class="panel empty"><p class="muted">This vehicle isn't on the list.</p></div>`; return; }
  if(!dmgDraft || dmgDraft.itemId!==itemId) dmgDraft = {itemId, desc:"", safe:"", photos:[], busy:false};
  const d = dmgDraft, open = damageOpen(itemId);
  let h = errHTML() + `<div class="panel" style="margin-bottom:10px"><b>${esc(v.name)}</b> <span class="vreg">${esc(v.reg||"")}</span></div>`;
  if(open.length) h += `<div class="notice"><b>Already reported on this vehicle.</b> If it's one of these, there's no need to report it again:</div><div class="list" style="margin-bottom:12px">${open.map(x=>damageItemHTML(x)).join("")}</div>`;
  h += `<div class="panel"><div class="grid">
    <div class="field wide"><label for="dm_desc">What's damaged?</label><textarea id="dm_desc" data-dk="desc" rows="3" placeholder="e.g. Scrape on the rear bumper, passenger side">${esc(d.desc)}</textarea></div>
    <div class="field wide"><label>Safe to drive?</label>${segHTML("dsafe", [["yes","Yes, safe to drive"],["no","No, not safe"]], d.safe)}</div>
    <div class="field wide"><label>Photos <span class="unit">up to ${MAX_PHOTOS}</span></label>
      ${d.photos.length ? `<div class="dthumbs">${d.photos.map((p,i)=>`<div class="dthumb"><img src="${p.data}" alt="Photo ${i+1}"><button type="button" class="linkbtn" data-vact="dm-del" data-i="${i}">Remove</button></div>`).join("")}</div>` : ""}
      ${d.busy ? `<p class="muted small">Preparing photo…</p>` : d.photos.length < MAX_PHOTOS ? `<div class="row">
        <label class="btn small-btn" style="cursor:pointer">Take photo<input type="file" id="dm_cam" accept="image/*" capture="environment" hidden></label>
        <label class="btn small-btn" style="cursor:pointer">Choose photo<input type="file" id="dm_lib" accept="image/*" multiple hidden></label></div>` : ""}</div>
    <div class="field wide"><button class="btn primary block" data-vact="dm-save"${d.busy?" disabled":""}>Save report</button><p class="warn" id="dm_err"></p>
      <p class="muted small" style="margin:6px 0 0">Next you can email it to ${esc(damageTo())} (copy to ${esc(damageCc())}).</p></div>
  </div></div>`;
  app.innerHTML = h;
}
function readDamage(){ const el = document.getElementById("dm_desc"); if(dmgDraft && el) dmgDraft.desc = el.value; return dmgDraft; }
// Shrink a photo to a JPEG of about 200 KB or less, keeping it upright.
function compressPhoto(file){
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file), img = new Image();
    img.onload = () => {
      try{
        let out = null;
        for(const [max, q] of [[1280,.72],[1280,.6],[1024,.6],[1024,.5],[800,.5],[800,.4],[640,.4]]){
          const sc = Math.min(1, max/Math.max(img.naturalWidth, img.naturalHeight)), w = Math.max(1, Math.round(img.naturalWidth*sc)), h = Math.max(1, Math.round(img.naturalHeight*sc));
          const c = document.createElement("canvas"); c.width = w; c.height = h; c.getContext("2d").drawImage(img, 0, 0, w, h);
          const data = c.toDataURL("image/jpeg", q), bytes = Math.round((data.length - 23) * 3 / 4);
          out = {data, w, h, bytes}; if(bytes <= PHOTO_TARGET) break;
        }
        URL.revokeObjectURL(url); resolve(out);
      }catch(e){ URL.revokeObjectURL(url); reject(e); }
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("That file isn't a photo the phone can read.")); };
    img.src = url;
  });
}
async function addPhotos(files){
  if(!dmgDraft) return;
  readDamage();
  const room = MAX_PHOTOS - dmgDraft.photos.length, list = [...files].slice(0, Math.max(0, room));
  if(!list.length) return;
  dmgDraft.busy = true; render(true);
  for(const f of list){
    try{ const p = await compressPhoto(f); if(dmgDraft) dmgDraft.photos.push(p); }
    catch(e){ H.toast("Couldn't use that photo: " + (e.message||e), 5000); }
  }
  if(dmgDraft){ dmgDraft.busy = false; render(true); }
  if(files.length > list.length) H.toast(`Only ${MAX_PHOTOS} photos per report.`);
}
function saveDamage(){
  const d = readDamage(), err = document.getElementById("dm_err"), fail = m => { if(err) err.textContent = m; };
  if(!d || d.busy) return;
  const desc = String(d.desc||"").trim();
  if(!desc) return fail("Say what's damaged.");
  if(!d.safe) return fail("Is it safe to drive?");
  const v = items.get(d.itemId) || {}, FB = H.FB, db = H.db(), at = nowISO(), did = "d_" + H.uid(), batch = FB.writeBatch(db);
  const photoIds = d.photos.map(p => { const pid = "dp_" + H.uid();
    batch.set(FB.doc(db,"damagePhotos",pid), {damageId:did, itemId:d.itemId, data:p.data, w:p.w, h:p.h, bytes:p.bytes, at, by:me()}); return pid; });
  const report = {itemId:d.itemId, name:v.name||"", reg:v.reg||"", description:desc.slice(0,1000), safe:d.safe==="yes", photoIds, status:"open", at, by:me(), initials:myInitials()};
  batch.set(FB.doc(db,"damage",did), {...report, createdAt:FB.serverTimestamp()});
  saved(batch.commit(), "the damage report");
  H.logSave("damage", did, {...report, photoIds:photoIds.length}, "create");
  openDamage.set(did, {...report, id:did});
  dmgDraft = null; justReported = did;
  location.hash = `#/veh/damage/${did}`;
}
let justReported = "";

/* One report */
function renderDamage(id){
  const app = document.getElementById("app");
  watchReport(id);
  const r = reportView.report || openDamage.get(id);
  if(!r){ H.bar("Damage", "#/veh", "veh", "Vehicles"); app.innerHTML = errHTML() + (reportView.report===false ? `<div class="panel empty"><p class="muted">This report can't be found.</p></div>` : waitHTML()); return; }
  const v = items.get(r.itemId) || {name:r.name, reg:r.reg};
  H.bar("Damage", `#/veh/v/${r.itemId}`, "veh", v.name||"Vehicle");
  const fixed = r.status==="fixed";
  let h = errHTML();
  if(justReported===id) h += `<p class="notice"><b>Saved.</b> Now email it, so it gets seen.</p>`;
  h += `<div class="panel summary"><p style="margin:0 0 8px">${fixed ? `<span class="pill mute-p">Fixed</span>` : r.safe===false ? `<span class="pill warn-p">Not safe to drive</span>` : `<span class="pill mute-p">Safe to drive</span>`}</p><dl>
    <dt>Vehicle</dt><dd>${esc(v.name||"")} ${esc(v.reg||"")}</dd>
    <dt>Reported</dt><dd>${esc(whoName(r.by))} · ${esc(fmtWhen(r.at))}</dd>
    ${fixed ? `<dt>Fixed</dt><dd>${esc(whoName(r.fixedBy))} · ${esc(fmtWhen(r.fixedAt))}${filled(r.fixNote) ? `<br>${esc(r.fixNote)}` : ""}</dd>` : ""}
  </dl><p style="margin:10px 0 0;white-space:pre-wrap">${esc(r.description||"")}</p></div>`;
  const n = (r.photoIds||[]).length;
  if(n){
    h += `<h2>Photos</h2>`;
    h += reportView.loaded && reportView.photos.length ? `<div class="dphotos">${reportView.photos.map((p,i)=>`<img src="${p.data}" alt="Damage photo ${i+1}" data-vact="dm-zoom">`).join("")}</div>`
      : `<p class="muted small">${reportView.loaded ? "The photos haven't reached this phone yet (they upload when the reporter's phone has signal)." : "Loading photos…"}</p>`;
  }
  h += `<div style="margin-top:14px"><a class="btn ${justReported===id ? "hv" : ""} block" href="${esc(damageMail(r))}" data-vact="dm-mail">Email report</a>
    <p class="muted small" style="margin:6px 2px 0">To ${esc(damageTo())}, copy to ${esc(damageCc())}. The email links back to this report, where the photos are.</p></div>`;
  if(isAdmin() && !fixed) h += `<div class="panel" style="margin-top:14px"><div class="field"><label for="dm_fix">Fix note <span class="unit">optional</span></label><input type="text" id="dm_fix" autocomplete="off" placeholder="e.g. Repaired at Kwik Fit"></div>
    <button class="btn block" style="margin-top:8px" data-vact="dm-fixed">Mark fixed</button></div>`;
  app.innerHTML = h;
}
function markDamageFixed(){
  const r = reportView.report; if(!r || !isAdmin()) return;
  if(!confirm("Mark this damage as fixed?")) return;
  const note = String((document.getElementById("dm_fix")||{}).value||"").trim().slice(0,200), FB = H.FB;
  const fields = {status:"fixed", fixedAt:nowISO(), fixedBy:me(), fixNote:note};
  saved(FB.updateDoc(FB.doc(H.db(),"damage",r.id), {...fields, updatedAt:FB.serverTimestamp()}), "the damage report");
  H.logSave("damage", r.id, fields, "update");
  openDamage.delete(r.id); reportView.report = {...r, ...fields};
  H.toast("Marked fixed"); refresh();
}

/* Admins (4.3). The owners below are always admins (so the app can never be left without one); everyone else is
   in the list kept in vehConfig/admins, which any admin can change from the Admin section. firestore.rules checks
   the same two things. */
let adminsOpen = false;
document.addEventListener("toggle", e => { if(e.target && e.target.id==="adm_box") adminsOpen = e.target.open; }, true);
function adminsHTML(){
  const list = adminList.slice().sort();
  const staffOpts = [...staff.values()].filter(p => !p.left && p.id && !OWNERS.includes(p.id) && !list.includes(p.id)).map(p => `<option value="${esc(p.id)}">${esc(p.name||"")}</option>`).join("");
  // Collapsed by default, like "Other teams' tools" on the main page (4.6.2); stays open across redraws once opened.
  return `<details class="others vadmins" id="adm_box"${adminsOpen ? " open" : ""}><summary>Admins (${OWNERS.length + list.length})</summary><div class="panel" style="margin-top:6px">
    <p class="muted small" style="margin:0 0 8px">Admins can add and edit vehicles, change staff initials, mark damage fixed, change these settings and use the exports.</p>
    <div class="list">${OWNERS.map(e => `<div class="item" style="min-height:44px"><div class="main"><div class="title" style="font-size:15px">${esc(whoName(e))}</div><div class="sub">${esc(e)} · built in, can't be removed</div></div></div>`).join("")}
      ${list.map(e => `<div class="item" style="min-height:44px"><div class="main"><div class="title" style="font-size:15px">${esc(whoName(e))}</div><div class="sub">${esc(e)}</div></div><button class="btn small-btn" data-vact="adm-del" data-email="${esc(e)}">Remove</button></div>`).join("")}</div>
    <div class="field" style="margin-top:8px"><label for="adm_new">Add an admin <span class="unit">their Geosphere email</span></label>
      <input type="email" id="adm_new" list="adm_staff" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="name@geosphere-environmental.co.uk"><datalist id="adm_staff">${staffOpts}</datalist></div>
    <button class="btn small-btn" style="margin-top:8px" data-vact="adm-add">Add admin</button><p class="warn" id="adm_err"></p></div></details>`;
}
function saveAdmins(list, what){
  const FB = H.FB, emails = [...new Set(list.map(e => String(e).toLowerCase().trim()).filter(Boolean))].filter(e => !OWNERS.includes(e));
  saved(FB.setDoc(FB.doc(H.db(),"vehConfig","admins"), {emails, updatedAt:FB.serverTimestamp(), updatedBy:me()}, {merge:true}), "the admin list");
  H.logSave("vehConfig", "admins", {emails, change:what}, "update");
  adminList = emails; adminsKnown = true; refresh();
}
function addAdmin(){
  if(!isAdmin()) return;
  const el = document.getElementById("adm_new"), err = document.getElementById("adm_err"), e = String(el.value||"").toLowerCase().trim();
  if(!/^[^@\s]+@geosphere-environmental\.co\.uk$/.test(e)){ err.textContent = "Enter a Geosphere email address (…@geosphere-environmental.co.uk)."; return; }
  if(OWNERS.includes(e) || adminList.includes(e)){ err.textContent = "They're already an admin."; return; }
  saveAdmins([...adminList, e], "added " + e); H.toast(`${whoName(e)} is now an admin`);
}
function removeAdmin(e){
  if(!isAdmin() || OWNERS.includes(e)) return;
  if(!confirm(e===me() ? "Remove yourself as an admin? You'll lose access to the Admin section." : `Remove ${whoName(e)} as an admin?`)) return;
  saveAdmins(adminList.filter(x => x!==e), "removed " + e); H.toast("Admin removed");
}

/* Admin: who damage emails go to. */
function damageSettingsHTML(){
  return `<div class="panel" style="margin-top:10px"><p style="margin:0 0 6px"><b>Damage report emails</b></p>
    <div class="field"><label for="vc_to">To</label><input type="text" id="vc_to" value="${esc(damageTo())}" autocomplete="off" inputmode="email"></div>
    <div class="field" style="margin-top:6px"><label for="vc_cc">Copy to <span class="unit">separate several with commas</span></label><input type="text" id="vc_cc" value="${esc(damageCc())}" autocomplete="off" inputmode="email"></div>
    <button class="btn small-btn" style="margin-top:8px" data-vact="vc-save">Save email addresses</button><p class="warn" id="vc_err"></p></div>`;
}
function saveDamageSettings(){
  if(!isAdmin()) return;
  const to = String(document.getElementById("vc_to").value||"").trim(), cc = String(document.getElementById("vc_cc").value||"").trim();
  const ok = s => s.split(/[;,\s]+/).filter(Boolean).every(a => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a));
  const err = document.getElementById("vc_err");
  if(!to || !ok(to)) { err.textContent = "Enter a valid To address."; return; }
  if(cc && !ok(cc)) { err.textContent = "Check the copy-to addresses."; return; }
  const FB = H.FB, fields = {damageTo:to, damageCc:cc};
  saved(FB.setDoc(FB.doc(H.db(),"vehConfig","settings"), {...fields, updatedAt:FB.serverTimestamp(), updatedBy:me()}, {merge:true}), "the email addresses");
  H.logSave("vehConfig", "settings", fields, "update");
  vconfig = {...vconfig, ...fields}; err.textContent = ""; H.toast("Email addresses saved");
}

/* Several days at once (day view): a date range, which slots each day, and whether to skip weekends and bank
   holidays. Slots already booked by someone else are left alone and listed afterwards. */
const slotsExtra = new Map();  // slots fetched for a range outside the month and fortnight already loaded
const RANGE_MAX_DAYS = 31;
// Opened two ways: "Several days" on the day view (several days on), and tapping a cell on the month board on a
// phone or tablet (opts.tap = the slot tapped; one day unless "Several days" is switched on).
function openRange(itemId, date, anchor, opts){
  opts = opts || {};
  closeEditor(true);
  const v = items.get(itemId); if(!v) return;
  const mine = myInitials(), tap = opts.tap || "", several = !tap;
  const t0 = tap ? getSlot(itemId, date, tap) : null, taken = tap && (peopleOf(t0).length || noteOf(t0));
  // A free cell starts as a new booking for AM and PM (plus EVE if that's what was tapped);
  // a booked cell starts as just that slot, ready to change.
  // Several days (day view) starts with all three slots (4.6.2).
  const on = !tap ? [...SLOTS] : taken ? [tap] : [...new Set(["AM", "PM", ...(tap==="EVE" ? ["EVE"] : [])])];
  const el = document.createElement("div"); el.className = "veditor"; el.id = "veditor"; el.setAttribute("role","dialog"); el.setAttribute("aria-label","Book");
  el.innerHTML = `<p class="vtitle">${esc(v.name)} ${esc(v.reg||"")} · ${tap ? esc(dayLabel(date)) : "several days"}</p>
    <div class="field"><label for="ve_people">Initials <span class="unit">e.g. PC, or GP/AW for two people</span></label>
      <input type="text" id="ve_people" value="${esc(taken ? peopleOf(t0).join("/") : mine)}" autocomplete="off" autocorrect="off" spellcheck="false" autocapitalize="characters" enterkeyhint="done"></div>
    ${mine ? `<div class="chips" style="margin:6px 0 2px"><button type="button" class="chip" data-vact="ed-me">${esc(mine)}</button><button type="button" class="chip" data-vact="ed-addme">+ ${esc(mine)}</button></div>` : ""}
    <div class="field" style="margin-top:8px"><label>${tap ? "Slots" : "Each day"}</label><div class="seg" role="group">${SLOTS.map(s=>`<button type="button" data-vact="rng-slot" data-slot="${s}" aria-pressed="${on.includes(s)}">${s}</button>`).join("")}</div></div>
    ${tap ? `<div class="field" style="margin-top:8px"><div class="seg" role="group"><button type="button" data-vact="rng-multi" aria-pressed="false">Several days</button></div></div>` : ""}
    <div id="vr_more"${tap ? " hidden" : ""}>
      <div class="rgdates" style="margin-top:8px"><div class="field"><label for="vr_from">From</label><input type="date" id="vr_from" value="${esc(date)}"></div>
        <div class="field"><label for="vr_to">To</label><input type="date" id="vr_to" value="${esc(addDays(date, 1))}"></div></div>
      <div class="field" style="margin-top:8px"><div class="seg" role="group"><button type="button" data-vact="rng-wk" aria-pressed="true">Skip weekends and bank holidays</button></div></div>
    </div>
    <div class="field" style="margin-top:8px"><label for="ve_note">Note <span class="unit">optional</span></label><input type="text" id="ve_note" value="${esc(taken ? noteOf(t0) : "")}" autocomplete="off" enterkeyhint="done"></div>
    <p class="muted small" id="vr_sum" style="margin:8px 0 0"></p><p class="warn" id="ve_err"></p><p class="muted small" id="ve_hint" style="margin:4px 0 0"></p>
    <div class="row" style="margin-top:10px"><button type="button" class="btn primary" data-vact="rng-save">${tap ? "Save" : "Book"}</button>${tap ? `<button type="button" class="btn" data-vact="ed-clear">Clear</button>` : ""}<button type="button" class="btn" data-vact="ed-cancel">Cancel</button></div>
    ${tap ? `<p style="margin:10px 0 0"><button type="button" class="linkbtn" data-vact="ed-history">History of the ${esc(tap)} slot</button></p><div id="ve_hist" class="small"></div>` : ""}`;
  document.body.appendChild(el);
  editor = {range:true, itemId, date, anchor, several, tap, single:!!tap, targets: tap ? [{itemId, date, slot:tap}] : []};
  placeEditor(); updateRange(); hintEditor();
}
function rangeTargets(){
  if(!editor || !editor.range) return {targets:[], days:[], err:""};
  const v = items.get(editor.itemId);
  const from = editor.several ? (document.getElementById("vr_from")||{}).value : editor.date;
  const to = editor.several ? (document.getElementById("vr_to")||{}).value : editor.date;
  const re = /^\d{4}-\d{2}-\d{2}$/;
  if(!re.test(from||"") || !re.test(to||"")) return {targets:[], days:[], err:"Pick the first and last day."};
  if(to < from) return {targets:[], days:[], err:"The last day is before the first."};
  const slots = SLOTS.filter(s => { const b = document.querySelector(`#veditor [data-vact="rng-slot"][data-slot="${s}"]`); return b && b.getAttribute("aria-pressed")==="true"; });
  if(!slots.length) return {targets:[], days:[], err:"Pick at least one of AM, PM or EVE."};
  const skip = editor.several && (document.querySelector('#veditor [data-vact="rng-wk"]')||{getAttribute:()=>"true"}).getAttribute("aria-pressed")==="true";
  const days = [];
  for(let d = from, n = 0; d <= to; d = addDays(d, 1), n++){
    if(n >= RANGE_MAX_DAYS) return {targets:[], days:[], err:`That's more than ${RANGE_MAX_DAYS} days. Book a month at a time.`};
    if(skip && (isWeekend(d) || BANK_HOLS[d])) continue;
    if(bookable(v, d)) days.push(d);
  }
  return {targets: days.flatMap(d => slots.map(s => ({itemId:v.id, date:d, slot:s}))), days, slots, err: days.length ? "" : "No bookable days in that range."};
}
function updateRange(){
  const sum = document.getElementById("vr_sum"), err = document.getElementById("ve_err"); if(!sum) return;
  const more = document.getElementById("vr_more"); if(more) more.hidden = !editor.several;
  const r = rangeTargets(); if(err) err.textContent = "";
  if(r.err){ sum.textContent = r.err; return; }
  const first = r.days[0], last = r.days[r.days.length-1];
  sum.textContent = r.days.length===1 && !editor.several ? `${r.slots.join(", ")} on ${dayLabel(first)}.`
    : `${r.targets.length} slot${r.targets.length===1?"":"s"}: ${r.days.length} day${r.days.length===1?"":"s"} from ${dayLabel(first)}${last!==first ? ` to ${dayLabel(last)}` : ""} (${r.slots.join(", ")}).`;
}
// Load the bookings for the range first, so nobody's booking is overwritten unseen.
function fetchSlots(from, to){
  return new Promise(resolve => {
    const FB = H.FB; let done = false, un = null;
    const finish = ok => { if(done) return; done = true; setTimeout(()=>{ try{ un && un(); }catch(e){} }, 0); resolve(ok); };
    un = FB.onSnapshot(FB.query(FB.collection(H.db(),"bookSlots"), FB.where("date",">=",from), FB.where("date","<=",to)),
      snap => { snap.forEach(d => slotsExtra.set(d.id, {...d.data(), id:d.id})); finish(true); }, () => finish(false));
    setTimeout(() => finish(false), 8000);
  });
}
// Save (or Clear). Other people's bookings in the chosen slots are left alone and listed afterwards, except the
// cell that was tapped: that's the one being looked at, so it can be changed (or cleared).
async function rangeSave(clear){
  if(!editor || !editor.range || editor.busy) return;
  const err = document.getElementById("ve_err"), fail = m => { if(err) err.textContent = m; };
  let p = {people:[], bad:[]}, note = "";
  if(!clear){
    p = parsePeople(document.getElementById("ve_people").value);
    if(p.bad.length) return fail("Use initials only (letters), e.g. PC or GP/AW.");
    if(!p.people.length) return fail(editor.tap ? "Enter the initials to book, or use Clear." : "Enter the initials to book.");
    note = String(document.getElementById("ve_note").value||"").trim().slice(0, 60);
  }
  const r = rangeTargets(); if(r.err) return fail(r.err);
  editor.busy = true; fail(""); const btn = document.querySelector('#veditor [data-vact="rng-save"]'), label = btn ? btn.textContent : "";
  if(btn){ btn.disabled = true; btn.textContent = "Checking…"; }
  slotsExtra.clear();
  const okFetch = await fetchSlots(r.days[0], r.days[r.days.length-1]);
  if(!editor){ slotsExtra.clear(); return; }
  if(!okFetch){ editor.busy = false; if(btn){ btn.disabled = false; btn.textContent = label; } return fail("Couldn't check the existing bookings for those days. Try again with signal."); }
  const mine = myInitials(), tapId = editor.tap ? slotId(editor.itemId, editor.date, editor.tap) : "", skipped = [], todo = [];
  for(const x of r.targets){
    const cur = getSlot(x.itemId, x.date, x.slot);
    if(clear && !peopleOf(cur).length && !noteOf(cur)) continue;
    const others = peopleOf(cur).filter(q => q!==mine && !p.people.includes(q));
    if(others.length && slotId(x.itemId, x.date, x.slot)!==tapId) skipped.push(`${dayLabel(x.date)} ${x.slot} (${others.join("/")})`);
    else todo.push({...x, people:p.people, note});
  }
  const n = writeSlots(todo);
  slotsExtra.clear(); closeEditor();
  H.toast(`${clear ? "Cleared" : "Booked"} ${n} slot${n===1?"":"s"}` + (skipped.length ? `. Booked by someone else, so left alone: ${skipped.join(", ")}` : ""), skipped.length ? 9000 : 3000);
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
.dthumbs{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px}
.dthumb{display:flex;flex-direction:column;align-items:center;gap:2px}
.dthumb img{width:96px;height:96px;object-fit:cover;border-radius:8px;border:1px solid var(--line)}
.dphotos{display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:8px}
.dphotos img{width:100%;border-radius:8px;border:1px solid var(--line);cursor:zoom-in}
.dphotos img.big{grid-column:1/-1;cursor:zoom-out}
.pill.out-p{background:var(--hv);color:var(--hv-ink)}
.chkrow{display:flex;align-items:center;gap:10px;margin:6px 0}
.chkrow .chkname{flex:0 0 96px;font-weight:700}
.chkrow .seg{flex:1}
.chkprob{margin:0 0 10px 0;padding:8px;border-left:4px solid var(--warn);background:var(--field);border-radius:6px}
.chkprob textarea{width:100%;margin-bottom:6px}
body.vwide main{max-width:none;padding-left:10px;padding-right:10px}
.vtool{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:0 0 10px}
.vtool .mon{font-size:19px;font-weight:800;min-width:140px;text-align:center}
.vtool .vhelp{flex:1 1 260px}
.vtool .btn.small-btn{min-height:40px;padding:6px 12px}
.vwrap{position:relative;z-index:0;isolation:isolate;overflow:auto;max-height:calc(100vh - 230px);border:1px solid var(--line);border-radius:10px;background:var(--surface)}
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
.rgdates{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.rgdates input[type=date]{font-size:17px;min-height:46px;width:100%}
.vhist{list-style:none;margin:6px 0 0;padding:0;max-height:180px;overflow:auto}
.vhist li{padding:5px 0;border-top:1px solid var(--line)}
.vday .slots{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;margin-top:10px}
.vslot{min-height:58px;border:2px solid var(--line);border-radius:10px;background:var(--field);display:flex;flex-direction:column;align-items:center;justify-content:center;font-weight:800;font-size:16px;cursor:pointer;padding:4px;min-width:0}
.vslot small{font-size:11px;font-weight:800;color:var(--muted);letter-spacing:.05em}
.vslot span{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.vslot em{font-style:normal;font-weight:500;font-size:11px;color:var(--muted);max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.vslot.taken{background:var(--surface)}
.vslot.mine{border-color:var(--hv);background:color-mix(in srgb,var(--hv) 18%,var(--surface))}
.vfor{font-weight:500;font-size:.85em;color:var(--muted);white-space:nowrap}
.vwarn{color:var(--warn-text,#b3261e)}
.item.vclash{border-color:var(--warn)}
.vboard td.c.clash{box-shadow:inset 0 0 0 2px var(--warn);color:var(--warn-text,#b3261e);cursor:pointer}
.vboard td.c.dbl{outline:2px dashed #7C3AED;outline-offset:-3px}
.vslot.dbl{outline:2px dashed #7C3AED;outline-offset:-3px}
.item.vdblbk{border-color:#7C3AED}
.vdbl{color:#6D28D9;font-weight:600}
:root[data-theme="dark"] .vdbl{color:#C4B5FD}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]) .vdbl{color:#C4B5FD}}
details.vadmins{margin-top:14px}
.vboard td.c.repbk{box-shadow:inset 0 0 0 2px #E0A800}
.vslot.repbk{border-color:#E0A800}
.item.vrepbk{border-color:#E0A800}
.vamb{color:#9A6F00;font-weight:600}
:root[data-theme="dark"] .vamb{color:#F2C14E}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]) .vamb{color:#F2C14E}}
.vboard td.c.sel.repbk,.vboard td.c.sel.clash{box-shadow:inset 0 0 0 2px var(--hv)}
.vboard tr td.c.rep{background-image:radial-gradient(color-mix(in srgb,var(--hv) 55%,transparent) 1px,transparent 1.3px);background-size:6px 6px}
.vboard th.vh .vfor{display:block;font-size:11.5px}
`;

/* ---------- Taking out and returning (4.1) ---------- */
// vehState/{itemId}: the vehicle's latest mileage, who has it out, and open problems from the checks.
// journeys/{id}: one per trip, from taking out to returning. Anyone can return a vehicle for someone else.
// The vehicle checks asked at take-out (4.5.1: Glass, Screenwash, Tyres, Lights).
const CHECKS = [["glass","Glass"], ["screenwash","Screenwash"], ["tyres","Tyres"], ["lights","Lights"]];
// Checks used before 4.5.1, kept only so older trips and problems still show proper names.
const OLD_CHECKS = [["gps","GPS"], ["oil","Oil"], ["water","Water"], ["brake","Brake fluid"]];
const CHECK_NAMES = Object.fromEntries([...OLD_CHECKS, ...CHECKS]);
const vstate = new Map();      // itemId -> state
const openTrips = new Map();   // journey id -> journey still out
let tripDraft = null;          // take-out or return form while it's open
let releaseOffer = null;       // after an early return: the rest of the driver's booking
let itemTrips = {id:"", list:[], loaded:false, unsub:null};
let tripRange = null;          // dates chosen for the journey export, kept across redraws

// AM until 11:59, PM 12:00–17:29, EVE from 17:30 (PM extended to 17:30 in 4.6.5).
function slotNow(){ const d = new Date(), m = d.getHours()*60 + d.getMinutes(); return m < 12*60 ? "AM" : m < 17*60+30 ? "PM" : "EVE"; }
function nowISO(){ return new Date().toISOString(); }
function fmtWhen(iso){ const d = new Date(iso); if(isNaN(d)) return ""; const t = d.toLocaleTimeString("en-GB",{hour:"2-digit",minute:"2-digit"}); return ymd(d)===todayStr() ? t : `${dayLabel(ymd(d))} ${t}`; }
function miles(n){ return Number(n).toLocaleString("en-GB"); }
function whoName(email){ const p = staff.get(String(email||"").toLowerCase()); return p && p.name ? p.name : String(email||"").split("@")[0]; }
function stateOf(id){ return vstate.get(id) || {}; }
function lastMiles(id){ const s = stateOf(id); return filled(s.mileage) ? Number(s.mileage) : null; }
function parseMiles(v){ const t = String(v||"").replace(/[,\s]/g,""); return /^\d{1,7}$/.test(t) ? Number(t) : null; }
function tripsOut(itemId){ return [...openTrips.values()].filter(j=>j.itemId===itemId).sort((a,b)=>String(a.startAt).localeCompare(String(b.startAt))); }
function myTrips(){ return [...openTrips.values()].filter(j=>j.by===me()); }
function openProblems(id){ return Array.isArray(stateOf(id).problems) ? stateOf(id).problems : []; }
function writeState(id, fields){
  const FB = H.FB;
  saved(FB.setDoc(FB.doc(H.db(),"vehState",id), {...fields, updatedAt:FB.serverTimestamp(), updatedBy:me()}, {merge:true}), "the vehicle's mileage");
  H.logSave("vehState", id, fields, "update");
  vstate.set(id, {...stateOf(id), ...fields, id});
}
function writeTrip(id, fields, isNew){
  const FB = H.FB;
  saved(isNew ? FB.setDoc(FB.doc(H.db(),"journeys",id), {...fields, createdAt:FB.serverTimestamp()}) : FB.updateDoc(FB.doc(H.db(),"journeys",id), {...fields, updatedAt:FB.serverTimestamp()}), "the journey");
  H.logSave("journeys", id, fields, isNew ? "create" : "update");
}
function problemPills(id){
  const ps = openProblems(id); if(!ps.length) return "";
  const unsafe = ps.filter(p=>p.safe===false);
  return unsafe.length ? `<span class="pill warn-p">Reported not safe to drive</span>`
    : `<span class="pill mute-p">Reported: ${esc([...new Set(ps.map(p=>CHECK_NAMES[p.check]||p.check))].join(", "))}</span>`;
}
function watchItemTrips(id){
  if(itemTrips.id===id && itemTrips.unsub) return;
  stopItemTrips(); itemTrips = {id, list:[], loaded:false, unsub:null};
  const FB = H.FB;
  itemTrips.unsub = FB.onSnapshot(FB.query(FB.collection(H.db(),"journeys"), FB.where("itemId","==",id)), snap => {
    const l = []; snap.forEach(d => l.push({...d.data(), id:d.id}));
    itemTrips.list = l.sort((a,b)=>String(b.startAt).localeCompare(String(a.startAt))); itemTrips.loaded = true; refresh();
  }, () => { itemTrips.loaded = true; refresh(); });
}
function stopItemTrips(){ if(itemTrips.unsub) try{ itemTrips.unsub(); }catch(e){} itemTrips = {id:"", list:[], loaded:false, unsub:null}; }

/* Vehicle page extras: take out / return, problems, mileage and recent trips. */
function tripBlockHTML(it){
  const out = tripsOut(it.id);
  let h = "";
  if(out.length){
    h += out.map(j => `<div class="panel" style="margin-top:12px;border-color:var(--hv)"><p style="margin:0 0 8px"><b>Out with ${esc(j.initials||whoName(j.by))}</b> since ${esc(fmtWhen(j.startAt))}${j.ref?` · ${esc(j.ref)}`:""}<br><span class="muted small">Start mileage ${esc(miles(j.startMiles))}</span></p>
      <a class="btn hv block" href="#/veh/ret/${esc(j.id)}">${j.by===me() ? "Return it" : `Return it for ${esc(j.initials||whoName(j.by))}`}</a></div>`).join("");
    if(out.length>1) h += `<p class="notice err-notice small">This vehicle has been taken out twice (probably by two phones without signal). Return the trip that has finished.</p>`;
  } else if(it.active!==false){ // Workboard vehicles too: they aren't booked here, but every trip is recorded
    h += `<div style="margin-top:12px"><a class="btn hv block" href="#/veh/out/${esc(it.id)}">Take out</a></div>`;
  }
  const ps = openProblems(it.id);
  if(ps.length) h += `<h2>Reported problems</h2><div class="list">${ps.map(p => `<div class="panel"><p style="margin:0"><b>${esc(CHECK_NAMES[p.check]||p.check)}</b> · ${p.safe===false ? `<span class="pill warn-p">Not safe to drive</span>` : `<span class="pill mute-p">Safe to drive</span>`}</p>
      <p style="margin:6px 0">${esc(p.note||"")}</p><p class="muted small" style="margin:0">${esc(p.initials||whoName(p.by))} · ${esc(fmtWhen(p.at))}</p>
      <div class="row" style="margin-top:8px"><button class="btn small-btn" data-vact="dm-from-problem" data-item="${esc(it.id)}" data-pid="${esc(p.id)}">Report as damage</button><a class="btn small-btn" href="${esc(problemMail(it.id, p))}">Email problem</a>${isAdmin() ? `<button class="btn small-btn" data-vact="fix-problem" data-item="${esc(it.id)}" data-pid="${esc(p.id)}">Mark fixed</button>` : ""}</div></div>`).join("")}</div>`;
  h += damageBlockHTML(it);
  if(itemTrips.id===it.id){
    h += `<h2>Recent trips</h2>`;
    if(!itemTrips.loaded) h += `<p class="muted small">Loading…</p>`;
    else if(!itemTrips.list.length) h += `<p class="muted small">No trips recorded in the app yet.</p>`;
    else h += `<div class="list">${itemTrips.list.slice(0,10).map(j => {
      const gap = (filled(j.gap) && j.gap!==0 ? `<div class="sub" style="color:var(--warn-text,#b3261e)">${j.gap>0 ? `${esc(miles(j.gap))} miles not recorded before this trip` : `Started ${esc(miles(-j.gap))} miles lower than the last return`}</div>` : "")
        + (j.endLow ? `<div class="sub" style="color:var(--warn-text,#b3261e)">Returned ${esc(miles(j.endLow))} miles lower than it started: check the readings</div>` : "")
        + (filled(j.returnNote) ? `<div class="sub">Return note: ${esc(j.returnNote)}</div>` : "");
      const probs = (j.problems||[]).length ? `<div class="sub">Checks: problem with ${esc(j.problems.map(p=>CHECK_NAMES[p.check]||p.check).join(", "))}</div>` : "";
      return `<div class="item" style="min-height:52px"><div class="main"><div class="title" style="font-size:15px">${esc(fmtWhen(j.startAt))} · ${esc(j.initials||whoName(j.by))}${j.ref?` · ${esc(j.ref)}`:""}</div>
        <div class="sub">${esc(miles(j.startMiles))} → ${j.status==="out" ? "still out" : `${esc(miles(j.endMiles))}${j.endLow ? "" : ` (${esc(miles(j.miles))} miles)`}`}${j.returnedBy && j.returnedBy!==j.by ? ` · returned by ${esc(whoName(j.returnedBy))}` : ""}</div>${gap}${probs}</div></div>`; }).join("")}</div>`;
  }
  return h;
}

/* Take out */
function blankTrip(id){ const last = lastMiles(id); return {kind:"out", itemId:id, startMiles:last!==null ? String(last) : "", confirmed:false, ref:"", checks:{}, notes:{}, safe:{}}; }
function readTrip(){
  if(!tripDraft) return null;
  document.querySelectorAll("main [data-tk]").forEach(el => {
    const k = el.dataset.tk, m = k.match(/^note:(.+)$/);
    if(m) tripDraft.notes[m[1]] = el.value; else tripDraft[k] = el.value;
  });
  return tripDraft;
}
function renderOut(id){
  const v = items.get(id);
  H.bar("Take out", `#/veh/v/${id}`, "veh", "Cancel");
  const app = document.getElementById("app");
  if(!loaded.items || !loaded.state || !loaded.trips){ app.innerHTML = errHTML() + waitHTML(); return; }
  if(!v){ app.innerHTML = `<div class="panel empty"><p class="muted">This vehicle isn't on the list.</p></div>`; return; }
  if(!tripDraft || tripDraft.kind!=="out" || tripDraft.itemId!==id) tripDraft = blankTrip(id);
  const d = tripDraft, last = lastMiles(id), st = stateOf(id), t = todayStr(), sl = slotNow();
  const bk = bookFor(v, t);   // whose bookings apply: a replacement uses those of the vehicle it stands in for
  const mine = myInitials(), ppl = bk ? peopleOf(getSlot(bk.id, t, sl)) : [], out = tripsOut(id);
  let h = errHTML() + `<div class="panel" style="margin-bottom:10px"><b>${carTitleHTML(v, t)}</b>${filled(v.notes)?`<div class="muted small">${esc(v.notes)}</div>`:""}</div>` + lastReturnHTML(id, true);
  const rp = v.type==="Replacement" ? null : repOn(v, t);
  if(rp && rp.car) h += `<p class="notice err-notice"><b>${esc(v.name)} is off the road.</b> ${esc(rp.car.name)} ${esc(rp.car.reg||"")} is standing in for it until ${esc(shortDay(rp.to))}. <a href="#/veh/out/${esc(rp.car.id)}">Take out the ${esc(rp.car.name)}</a> instead.</p>`;
  const orp = offRoadOn(v, t);
  if(orp) h += `<p class="notice err-notice"><b>Off road until ${esc(shortDay(orp.to))}.</b> ${esc(orp.note||"An admin has marked it off road.")}</p>`;
  if(v.type==="Replacement" && !bk) h += `<p class="muted small" style="margin:0 2px 10px">Temporary replacement, not standing in for a vehicle today. The trip and mileage are still recorded.</p>`;
  if(out.length) h += `<p class="notice err-notice">Already out with ${esc(out.map(j=>j.initials||whoName(j.by)).join(", "))} since ${esc(fmtWhen(out[0].startAt))}. If it's back, <a href="#/veh/ret/${esc(out[0].id)}">return it for them</a> first.</p>`;
  const dmg = damageAlert(id);
  if(dmg.length) h += `<p class="notice${dmg.some(x=>x.safe===false)?" err-notice":""}"><b>${dmg.some(x=>x.safe===false) ? "Damage reported: not safe to drive." : "Damage already reported (safe to drive)."}</b> ${esc(dmg.map(x=>x.description).join("; ").slice(0,200))} <a href="#/veh/v/${esc(id)}">Details</a></p>`;
  if(v.offRoad) h += `<p class="notice err-notice"><b>Off road.</b> ${esc(v.offRoadNote||"An admin has made this vehicle unbookable for now.")}</p>`;
  const unsafe = openProblems(id).filter(p=>p.safe===false);
  if(unsafe.length) h += `<p class="notice err-notice"><b>Reported not safe to drive:</b> ${esc(unsafe.map(p=>`${CHECK_NAMES[p.check]||p.check}: ${p.note}`).join("; "))}</p>`;
  if(ppl.length && !ppl.includes(mine)) h += `<p class="notice">Booked by <b>${esc(ppl.join("/"))}</b> this ${esc(SLOT_NAMES[sl].toLowerCase())}. Check with them before taking it.</p>`;
  else if(v.type==="Workboard") h += `<p class="muted small" style="margin:0 2px 10px">Workboard vehicle: book it on the Workboard as usual. The trip and mileage are recorded here.</p>`;
  else if(!ppl.length && bk && bookable(bk, t)) h += `<p class="muted small" style="margin:0 2px 10px">Not booked this ${esc(SLOT_NAMES[sl].toLowerCase())}: taking it out books it for you (${esc(mine)}${sl==="AM" && !peopleOf(getSlot(bk.id, t, "PM")).length ? ", morning and afternoon" : ""})${bk.id!==id ? ` on the ${esc(bk.name)}'s row` : ""}.</p>`;
  const projOpts = (H.projects()||[]).filter(p=>p && p.fullNo).slice(0,400).map(p=>`<option value="${esc(p.fullNo)}${p.site?` ${esc(p.site)}`:""}"></option>`).join("");
  h += `<div class="panel"><div class="grid">
    <div class="field wide"><label for="t_start">Start mileage <span class="unit">from the dashboard</span></label>
      <div style="display:flex;gap:8px"><input type="text" id="t_start" data-tk="startMiles" inputmode="numeric" autocomplete="off" value="${esc(d.startMiles)}" style="flex:1;font-size:20px">
      ${last!==null ? `<button type="button" class="btn${d.confirmed?" hv":""}" data-vact="trip-ok" aria-pressed="${d.confirmed}" style="flex:0 0 auto">${d.confirmed ? "✓ Matches" : "Matches the dashboard"}</button>` : ""}</div>
      <p class="muted small" style="margin:4px 0 0">${last!==null ? `Last recorded: ${esc(miles(last))} (${esc(fmtWhen(st.mileageAt))}, ${esc(whoName(st.mileageBy))}). Check it against the dashboard.` : "First trip in the app: this sets the vehicle's mileage."}</p></div>
    <div class="field wide"><label for="t_ref">Project or reference <span class="unit">optional</span></label>
      <input type="text" id="t_ref" data-tk="ref" list="vrefs" autocomplete="off" value="${esc(d.ref)}" placeholder="e.g. 10757 Meadway Farm, or Office errand"><datalist id="vrefs">${projOpts}</datalist></div>
    <div class="field wide"><label>Checks</label><div class="row" style="margin:0 0 6px"><button type="button" class="btn small-btn" data-vact="trip-allok">All OK</button></div>
      ${CHECKS.map(([k, label]) => `<div class="chkrow"><span class="chkname">${label}</span>${segHTML("chk:"+k, [["ok","OK"],["problem","Problem"]], d.checks[k]||"")}</div>
        ${d.checks[k]==="problem" ? `<div class="chkprob"><textarea data-tk="note:${k}" rows="2" placeholder="What's wrong with the ${label.toLowerCase()}?">${esc(d.notes[k]||"")}</textarea>
          ${segHTML("safe:"+k, [["yes","Safe to drive"],["no","Not safe to drive"]], d.safe[k]||"")}</div>` : ""}`).join("")}</div>
    <div class="field wide"><button class="btn primary block" data-vact="trip-out">Take out</button><p class="warn" id="t_err"></p>
      <p class="small" style="margin:8px 0 0">Found damage? <a href="#/veh/damage/new/${esc(id)}">Report damage</a></p></div>
  </div></div>`;
  app.innerHTML = h;
}
function autoSlots(sl){ return sl==="AM" ? ["AM","PM"] : [sl]; }
function saveOut(){
  const d = readTrip(), id = d.itemId, v = items.get(id), err = document.getElementById("t_err");
  const fail = m => { if(err){ err.textContent = m; err.scrollIntoView({block:"nearest"}); } };
  const last = lastMiles(id), start = parseMiles(d.startMiles);
  if(start===null) return fail("Enter the start mileage from the dashboard (whole miles).");
  if(last!==null && start===last && !d.confirmed) return fail("Check the dashboard: tap \"Matches the dashboard\", or type the reading if it's different.");
  const missing = CHECKS.filter(([k]) => !d.checks[k]);
  if(missing.length) return fail(`Answer every check (${missing.map(([,l])=>l).join(", ")}), or tap All OK.`);
  const probs = CHECKS.filter(([k]) => d.checks[k]==="problem").map(([k]) => k);
  for(const k of probs){
    if(!filled(d.notes[k])) return fail(`Say what's wrong with the ${CHECK_NAMES[k].toLowerCase()}.`);
    if(!d.safe[k]) return fail(`Is it safe to drive with the ${CHECK_NAMES[k].toLowerCase()} problem?`);
  }
  if(last!==null && start<last && !confirm(`${miles(start)} is lower than the last recorded mileage (${miles(last)}).\n\nIf the dashboard really says ${miles(start)} (e.g. the last reading was mistyped), tap OK. It will be flagged for an admin to check.`)) return;
  const out = tripsOut(id);
  if(out.length && !confirm(`It's already out with ${out.map(j=>j.initials||whoName(j.by)).join(", ")}. Take it out anyway? Their trip stays open until someone returns it.`)) return;
  const jid = "j_" + H.uid(), at = nowISO(), mine = myInitials(), t = todayStr(), sl = slotNow(), bk = bookFor(v, t);
  const problems = probs.map(k => ({id:"p_"+H.uid(), check:k, note:String(d.notes[k]).trim(), safe:d.safe[k]==="yes", at, by:me(), initials:mine, journeyId:jid}));
  const ref = String(d.ref||"").trim().slice(0,120);
  const trip = {itemId:id, name:v.name, reg:v.reg||"", date:t, slot:sl, by:me(), initials:mine, startAt:at, startMiles:start,
    prevMiles:last, gap:last===null ? null : start-last, ref, checks:Object.fromEntries(CHECKS.map(([k])=>[k, d.checks[k]])), problems, status:"out",
    ...(bk && bk.id!==id ? {forItem:bk.id, forName:bk.name||"", forReg:bk.reg||""} : {})};   // a replacement: the vehicle it stood in for
  writeTrip(jid, trip, true); openTrips.set(jid, {...trip, id:jid});
  writeState(id, {mileage:start, mileageAt:at, mileageBy:me(), mileageSource:"start", out:{journeyId:jid, by:me(), initials:mine, since:at, ref},
    problems:[...openProblems(id), ...problems],
    ...(last!==null && start<last ? {mileageCheck:{text:`Taken out at ${miles(start)}, ${miles(last - start)} less than the last recorded mileage (${miles(last)})`, at, by:me(), journeyId:jid}} : {})});
  // Not booked this half-day: book it for the driver, so the board shows it's in use.
  // Taken out in the morning: book AM and PM (4.6.4), as it's usually out until the afternoon; returning early offers
  // to free the rest. Only free slots are booked.
  if(mine && bk && bookable(bk, t) && !peopleOf(getSlot(bk.id, t, sl)).length)
    writeSlots(autoSlots(sl).filter(s => !peopleOf(getSlot(bk.id, t, s)).length).map(s => ({itemId:bk.id, date:t, slot:s, people:[mine], note:""})));
  tripDraft = null;
  H.toast("Taken out");
  damagePrompt = problems.length ? {itemId:id, problems} : null;
  location.hash = `#/veh/v/${id}`;
}

/* Return */
function renderRet(jid){
  const app = document.getElementById("app");
  H.bar("Return", "#/veh", "veh", "Cancel");
  if(releaseOffer && releaseOffer.jid===jid){ app.innerHTML = releaseHTML(); return; }
  if(!loaded.items || !loaded.trips){ app.innerHTML = errHTML() + waitHTML(); return; }
  const j = openTrips.get(jid);
  if(!j){ app.innerHTML = `<div class="panel empty"><p class="muted">This trip has already been returned.</p><a class="btn block" href="#/veh">Vehicles</a></div>`; return; }
  const v = items.get(j.itemId) || {name:j.name, reg:j.reg};
  H.bar("Return", `#/veh/v/${j.itemId}`, "veh", "Cancel");
  if(!tripDraft || tripDraft.kind!=="ret" || tripDraft.jid!==jid) tripDraft = {kind:"ret", jid, endMiles:"", note:""};
  const d = tripDraft;
  let h = errHTML() + `<div class="panel" style="margin-bottom:10px"><b>${esc(v.name)}</b> <span class="vreg">${esc(v.reg||"")}</span>${j.forName ? ` <span class="vfor">(for ${esc(j.forName)})</span>` : ""}
    <div class="muted small">Taken out by ${esc(j.initials||whoName(j.by))} · ${esc(fmtWhen(j.startAt))} · start mileage ${esc(miles(j.startMiles))}${j.ref?` · ${esc(j.ref)}`:""}</div></div>`;
  if(j.by!==me()) h += `<p class="notice">You're returning this for <b>${esc(whoName(j.by))}</b>.</p>`;
  h += `<div class="panel"><div class="grid">
    <div class="field wide"><label for="t_end">End mileage <span class="unit">from the dashboard</span></label><input type="text" id="t_end" data-tk="endMiles" inputmode="numeric" autocomplete="off" value="${esc(d.endMiles)}" style="font-size:20px"></div>
    <div class="field wide"><label for="t_note">Note <span class="unit">optional</span></label><input type="text" id="t_note" data-tk="note" autocomplete="off" value="${esc(d.note)}" placeholder="e.g. Parked at the back, low on fuel"><p class="muted small" style="margin:4px 0 0">Shown to the next person who takes it out.</p></div>
    <div class="field wide"><button class="btn primary block" data-vact="trip-ret">Return</button><p class="warn" id="t_err"></p>
      <p class="small" style="margin:8px 0 0">Any damage? <a href="#/veh/damage/new/${esc(j.itemId)}">Report damage</a></p></div></div></div>`;
  app.innerHTML = h;
  const el = document.getElementById("t_end"); if(el && !coarse()) el.focus({preventScroll:true});
}
function saveRet(){
  const d = readTrip(), j = openTrips.get(d.jid), err = document.getElementById("t_err");
  const fail = m => { if(err) err.textContent = m; };
  if(!j) return;
  const end = parseMiles(d.endMiles);
  if(end===null) return fail("Enter the end mileage from the dashboard (whole miles).");
  // Lower than the start (usually a mistyped start reading): allowed after a check, and flagged for an admin (4.6.3).
  const low = end < j.startMiles;
  if(low && !confirm(`${miles(end)} is less than the start mileage (${miles(j.startMiles)}).\n\nIf the dashboard really says ${miles(end)} (e.g. the start was mistyped), tap OK to return it with this reading. It will be flagged for an admin to check.`)) return;
  if(end - j.startMiles > 1000 && !confirm(`That's a ${miles(end - j.startMiles)} mile trip. Is that right?`)) return;
  const at = nowISO();
  writeTrip(j.id, {status:"returned", endAt:at, endMiles:end, miles:low ? null : end - j.startMiles, endLow:low ? j.startMiles - end : null, returnedBy:me(), returnNote:String(d.note||"").trim().slice(0,200)}, false);
  openTrips.delete(j.id);
  const still = tripsOut(j.itemId)[0];
  const rnote = String(d.note||"").trim().slice(0,200);
  writeState(j.itemId, {mileage:end, mileageAt:at, mileageBy:me(), mileageSource:"return",
    lastReturn:{note:rnote, at, by:me(), initials:myInitials()||""},   // shown to the next driver (4.6.4)
    out: still ? {journeyId:still.id, by:still.by, initials:still.initials, since:still.startAt, ref:still.ref||""} : null,
    ...(low ? {mileageCheck:{text:`Returned at ${miles(end)}, ${miles(j.startMiles - end)} less than the start mileage (${miles(j.startMiles)})`, at, by:me(), journeyId:j.id}} : {})});
  tripDraft = null;
  H.toast("Returned");
  // The driver brought it back early: offer to free the rest of their booking.
  const car = items.get(j.itemId), bk = car ? bookFor(car, todayStr()) : null, bkId = bk ? bk.id : j.itemId;
  const run = j.initials && j.initials===myInitials() ? bookingRun(bkId, j.initials) : {today:[], later:[]};
  if(run.today.length || run.later.length){ releaseOffer = {jid:j.id, itemId:bkId, carId:j.itemId, ini:j.initials, ...run}; render(false); return; }
  location.hash = `#/veh/v/${j.itemId}`;
}
// The rest of today's slots booked by this person (from now), and the following days booked by them without a break.
function bookingRun(itemId, ini){
  const t = todayStr(), today = [], later = [];
  for(const s of SLOTS.slice(SLOTS.indexOf(slotNow()))) if(peopleOf(getSlot(itemId, t, s)).includes(ini)) today.push({itemId, date:t, slot:s});
  for(let d = addDays(t,1), n = 0; n < 13; d = addDays(d,1), n++){
    const mine = SLOTS.filter(s => peopleOf(getSlot(itemId, d, s)).includes(ini));
    if(!mine.length) break;
    mine.forEach(s => later.push({itemId, date:d, slot:s}));
  }
  return {today, later};
}
function slotsText(list){
  const byDay = new Map(); list.forEach(x => { if(!byDay.has(x.date)) byDay.set(x.date, []); byDay.get(x.date).push(x.slot); });
  return [...byDay.entries()].map(([d, s]) => `${d===todayStr() ? "today" : dayLabel(d,{weekday:"short", day:"numeric", month:"short"})} ${s.join(", ")}`).join("; ");
}
function releaseHTML(){
  const r = releaseOffer, v = items.get(r.itemId) || {};
  const all = [...r.today, ...r.later];
  let h = `<div class="panel"><p style="margin:0 0 6px"><b>Returned.</b> Your booking of the ${esc(v.name||"vehicle")} continues:</p><p style="margin:0 0 12px">${esc(slotsText(all))}</p>`;
  if(r.today.length){
    h += `<button class="btn primary block" data-vact="rel-today">Free the rest of today (${esc(r.today.map(x=>x.slot).join(", "))})</button>`;
    if(r.later.length) h += `<button class="btn block" style="margin-top:8px" data-vact="rel-all">Free all of it</button>`;
    h += `<button class="btn block" style="margin-top:8px" data-vact="rel-keep">Keep the booking</button>`;
  } else {
    h += `<p style="margin:0 0 8px">Free ${esc(slotsText(r.later))} as well?</p><button class="btn primary block" data-vact="rel-keep">Keep the booking</button>
      <button class="btn block" style="margin-top:8px" data-vact="rel-all">Free it</button>`;
  }
  return h + `</div>`;
}
function release(which){
  const r = releaseOffer; if(!r) return;
  const list = which==="today" ? r.today : which==="all" ? [...r.today, ...r.later] : [];
  if(list.length){
    const n = writeSlots(list.map(x => { const s = getSlot(x.itemId, x.date, x.slot), left = peopleOf(s).filter(p => p!==r.ini); return {...x, people:left, note:left.length ? noteOf(s) : ""}; }));
    H.toast(`Freed ${n} slot${n===1?"":"s"}`);
  }
  releaseOffer = null; location.hash = `#/veh/v/${r.carId || r.itemId}`;
}
function fixProblem(itemId, pid){
  if(!isAdmin()) return;
  const p = openProblems(itemId).find(x=>x.id===pid); if(!p) return;
  if(!confirm(`Mark the ${(CHECK_NAMES[p.check]||p.check).toLowerCase()} problem as fixed?`)) return;
  writeState(itemId, {problems: openProblems(itemId).filter(x=>x.id!==pid)});
  H.logSave("vehState", itemId, {fixedProblem:{...p, fixedAt:nowISO(), fixedBy:me()}}, "update");
  H.toast("Marked fixed"); refresh();
}

/* Mileage export: the latest mileage of each vehicle, as a spreadsheet (the list is also in the email text). */
function mileageHTML(){
  return `<h2>Mileage and journeys <span class="muted small" style="font-weight:600">(admins)</span></h2><div class="panel"><p style="margin:0 0 4px"><b>Latest mileage</b></p><p class="muted small" style="margin:0 0 8px">The latest mileage of every vehicle (pool and Workboard), as recorded in the app, for the monthly mileage return.</p>
    <div class="row"><button class="btn small-btn" data-vact="export-miles" data-mode="download">Download mileage</button><button class="btn small-btn" data-vact="export-miles" data-mode="email">Email mileage</button></div>
  </div>
    <div class="panel" style="margin-top:10px"><p style="margin:0 0 4px"><b>Journey records</b></p><p class="muted small" style="margin:0 0 8px">Every trip that started between two dates, with drivers, references, mileages, gaps and the four vehicle checks.</p>
    <div class="rgdates"><div class="field"><label for="vj_from">From</label><input type="date" id="vj_from" value="${esc(tripRange ? tripRange.from : todayStr().slice(0,8)+"01")}"></div>
      <div class="field"><label for="vj_to">To</label><input type="date" id="vj_to" value="${esc(tripRange ? tripRange.to : todayStr())}"></div></div>
    <div class="row" style="margin-top:8px"><button class="btn small-btn" data-vact="export-trips" data-mode="download">Download journeys</button><button class="btn small-btn" data-vact="export-trips" data-mode="email">Email journeys</button></div><p class="warn" id="vj_err"></p></div>
    <div class="emailstep" id="emailStep" hidden><p><strong>Saved to Downloads.</strong> Open the email, tap the paperclip and attach <strong id="emailFile"></strong>.</p><a class="btn hv block" href="#">Open email</a></div>`;
}
/* Journey records for a date range (by the day the trip started). Loaded on demand, not kept listening. */
function fetchTrips(from, to){
  return new Promise(resolve => {
    const FB = H.FB; let done = false, un = null;
    const finish = v => { if(done) return; done = true; setTimeout(()=>{ try{ un && un(); }catch(e){} }, 0); resolve(v); };
    un = FB.onSnapshot(FB.query(FB.collection(H.db(),"journeys"), FB.where("date",">=",from), FB.where("date","<=",to)),
      snap => { const l = []; snap.forEach(d => l.push({...d.data(), id:d.id})); finish({list:l, cached:!!(snap.metadata && snap.metadata.fromCache)}); }, () => finish(null));
    setTimeout(() => finish(null), 10000);
  });
}
async function exportTrips(mode, btn){
  const err = document.getElementById("vj_err"), fail = m => { if(err) err.textContent = m; };
  if(!window.XLSX) return fail("Spreadsheet export isn't loaded. Open the app once with signal.");
  const from = (document.getElementById("vj_from")||{}).value, to = (document.getElementById("vj_to")||{}).value, re = /^\d{4}-\d{2}-\d{2}$/;
  if(!re.test(from||"") || !re.test(to||"")) return fail("Pick the first and last day.");
  if(to < from) return fail("The last day is before the first.");
  fail(""); const label = btn ? btn.textContent : ""; if(btn){ btn.disabled = true; btn.textContent = "Loading…"; }
  const r = await fetchTrips(from, to);
  if(btn){ btn.disabled = false; btn.textContent = label; }
  if(!r) return fail("Couldn't load the journeys. Try again with signal.");
  const trips = r.list.sort((a,b) => String(a.startAt).localeCompare(String(b.startAt)));
  if(!trips.length) return fail(`No journeys started between ${fmtDay(from)} and ${fmtDay(to)}.`);
  const dt = iso => { const d = iso ? new Date(iso) : null; return d && !isNaN(d) ? d : ""; };
  const head = ["Taken out", "Vehicle", "Registration", "Driver", "Initials", "Project / reference", "Start mileage", "End mileage", "Miles",
    "Miles not recorded before this trip", "Mileage check", "Returned", "Returned by", "Return note", ...CHECKS.map(([,l]) => `Check: ${l}`), "Check problem details"];
  const rows = trips.map(j => [dt(j.startAt), (j.name||"") + (j.forName ? ` (for ${j.forName} ${j.forReg||""})`.replace(/ \)$/, ")") : ""), j.reg||"", whoName(j.by), j.initials||"", j.ref||"", j.startMiles ?? "",
    j.status==="returned" ? (j.endMiles ?? "") : "Still out", j.status==="returned" ? (j.miles ?? "") : "",
    filled(j.gap) && j.gap!==0 ? j.gap : "",
    [filled(j.gap) && j.gap<0 ? `Started ${miles(-j.gap)} lower than the last return` : "", j.endLow ? `Returned ${miles(j.endLow)} lower than the start` : ""].filter(Boolean).join("; "), dt(j.endAt), j.returnedBy ? whoName(j.returnedBy) : "", j.returnNote||"",
    ...CHECKS.map(([k]) => { const c = (j.checks||{})[k], p = (j.problems||[]).find(x => x.check===k);
      return c==="problem" ? (p && p.safe===false ? "Problem (NOT safe)" : "Problem") : c==="ok" ? "OK" : ""; }),
    (j.problems||[]).map(p => `${CHECK_NAMES[p.check]||p.check}: ${p.note}${p.safe===false ? " (NOT safe to drive)" : ""}`).join("; ")]);
  const ws = XLSX.utils.aoa_to_sheet([head, ...rows], {cellDates:true, dateNF:"dd/mm/yyyy hh:mm"});
  ws["!cols"] = [{wch:17},{wch:22},{wch:11},{wch:18},{wch:8},{wch:28},{wch:12},{wch:12},{wch:8},{wch:14},{wch:17},{wch:18},{wch:28}, ...CHECKS.map(() => ({wch:12})), {wch:40}];
  ws["!autofilter"] = {ref: XLSX.utils.encode_range({s:{r:0,c:0}, e:{r:rows.length, c:head.length-1}})};
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, "Journeys");
  const out = XLSX.write(wb, {bookType:"xlsx", type:"array", cellDates:true});
  const name = `vehicle-journeys_${from}_to_${to}.xlsx`;
  const total = trips.reduce((t, j) => t + (j.status==="returned" && filled(j.miles) ? Number(j.miles) : 0), 0);
  if(r.cached) H.toast("No signal: this may not include the latest journeys.", 5000);
  H.exportFile(new File([out], name, {type:H.xlsxType}), mode, `Vehicle journeys – ${fmtDay(from)} to ${fmtDay(to)}`,
    [`Vehicle journeys from ${fmtDay(from)} to ${fmtDay(to)} attached: ${name}`, "", `Journeys: ${trips.length}`, `Miles (returned trips): ${miles(total)}`,
     `Still out: ${trips.filter(j=>j.status!=="returned").length}`, `Trips with a check problem: ${trips.filter(j=>(j.problems||[]).length).length}`]);
}
function exportMileage(mode){
  if(!window.XLSX){ H.toast("Spreadsheet export isn't loaded. Open the app once with signal."); return; }
  const vs = vehicles().filter(v => v.active!==false);
  const head = ["Vehicle", "Registration", "Latest mileage", "Reading taken", "Recorded by", "Lease limit", "Miles left on lease"];
  const rows = vs.map(v => { const s = stateOf(v.id), d = s.mileageAt ? new Date(s.mileageAt) : null;
    return [(v.name||"") + (v.type==="Replacement" ? " (temporary replacement)" : ""), v.reg||"", filled(s.mileage) ? Number(s.mileage) : "Not recorded yet", d && !isNaN(d) ? d : "", s.mileageBy ? whoName(s.mileageBy) : "", filled(v.leaseMiles) ? Number(v.leaseMiles) : "", leaseLeft(v)!==null ? leaseLeft(v) : ""]; });
  const ws = XLSX.utils.aoa_to_sheet([head, ...rows], {cellDates:true, dateNF:"dd/mm/yyyy hh:mm"});
  ws["!cols"] = [{wch:24},{wch:12},{wch:15},{wch:17},{wch:20},{wch:12},{wch:18}];
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, "Mileage");
  const out = XLSX.write(wb, {bookType:"xlsx", type:"array", cellDates:true});
  const name = `vehicle-mileage_${todayStr()}.xlsx`;
  H.exportFile(new File([out], name, {type:H.xlsxType}), mode, `Vehicle mileage – ${fmtDay(todayStr())}`,
    [`Vehicle mileage on ${fmtDay(todayStr())} (also attached: ${name})`, "", ...vs.map(v => { const s = stateOf(v.id);
      return `${v.name} ${v.reg||""}: ${filled(s.mileage) ? miles(s.mileage) : "not recorded yet"}`; })]);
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
    if(key==="dsafe" && dmgDraft){ readDamage(); dmgDraft.safe = val; return; }
    const t = key.match(/^(chk|safe):(.+)$/);
    if(t && tripDraft){ readTrip(); (t[1]==="chk" ? tripDraft.checks : tripDraft.safe)[t[2]] = val; render(true); return; }
    if(draft){ readDraft(); draft[key] = val; }
    return;
  }
  const b = e.target.closest("[data-vact]");
  if(!b){
    // Board: on a phone or tablet, tapping a cell opens it straight away.
    const td = e.target.closest("#vboard td.c");
    if(td && lastPointer!=="mouse" && !editor){
      // Phone or tablet: the same panel as the day view, with AM / PM / EVE and Several days.
      const r=+td.dataset.r, c=+td.dataset.c, col = boardCols[c], d = boardDays[r];
      sel = {a:{r,c}, f:{r,c}}; paintSel();
      if(col && d && bookable(col.v, d)) openRange(col.v.id, d, td, {tap:col.slot});
      else if(col && d) clearOffRoad([{itemId:col.v.id, date:d, slot:col.slot}], col.v);
    }
    else if(editor && !e.target.closest("#veditor") && !e.target.closest("#vboard td.c")) closeEditor();
    return;
  }
  const act = b.dataset.vact;
  if(act==="save") saveDraft();
  else if(act==="seed") seedFleet();
  else if(act==="day-slot"){ const d = screen[1] && /^\d{4}-/.test(screen[1]) ? screen[1] : todayStr(); openEditor([{itemId:b.dataset.item, date:d, slot:b.dataset.slot}], b); }
  else if(act==="day-all"){ const d = screen[1] && /^\d{4}-/.test(screen[1]) ? screen[1] : todayStr(); openEditor(SLOTS.map(s=>({itemId:b.dataset.item, date:d, slot:s})), b); }
  else if(act==="trip-ok"){ readTrip(); tripDraft.confirmed = !tripDraft.confirmed; render(true); }
  else if(act==="trip-allok"){ readTrip(); CHECKS.forEach(([k]) => { if(!tripDraft.checks[k]) tripDraft.checks[k] = "ok"; }); render(true); }
  else if(act==="trip-out") saveOut();
  else if(act==="trip-ret") saveRet();
  else if(act==="rel-today") release("today");
  else if(act==="rel-all") release("all");
  else if(act==="rel-keep") release("keep");
  else if(act==="fix-problem") fixProblem(b.dataset.item, b.dataset.pid);
  else if(act==="per-add") addPeriod(b.dataset.item);
  else if(act==="mc-clear"){ if(isAdmin()){ writeState(b.dataset.item, {mileageCheck:null}); H.toast("Marked checked"); render(true); } }
  else if(act==="dm-from-problems") damageFromProblems(b.dataset.item, damagePrompt ? damagePrompt.problems : []);
  else if(act==="dm-from-problem") damageFromProblems(b.dataset.item, openProblems(b.dataset.item).filter(p => p.id===b.dataset.pid));
  else if(act==="dm-prompt-no"){ damagePrompt = null; render(true); }
  else if(act==="per-del") delPeriod(b.dataset.item, b.dataset.pid);
  else if(act==="rep-add") addReplacement(b.dataset.item);
  else if(act==="rep-del") delReplacement(b.dataset.item, b.dataset.rid);
  else if(act==="export-miles") exportMileage(b.dataset.mode);
  else if(act==="dm-save") saveDamage();
  else if(act==="dm-del"){ readDamage(); dmgDraft.photos.splice(+b.dataset.i, 1); render(true); }
  else if(act==="dm-zoom") b.classList.toggle("big");
  else if(act==="dm-fixed") markDamageFixed();
  else if(act==="vc-save") saveDamageSettings();
  else if(act==="adm-add") addAdmin();
  else if(act==="adm-del") removeAdmin(b.dataset.email);
  else if(act==="dm-mail"){ /* the link opens the email app */ }
  else if(act==="export-trips") exportTrips(b.dataset.mode, b);
  else if(act==="day-range"){ const d = screen[1] && /^\d{4}-/.test(screen[1]) ? screen[1] : todayStr(); openRange(b.dataset.item, d, b); }
  else if(act==="rng-multi"){ const on = b.getAttribute("aria-pressed")!=="true"; b.setAttribute("aria-pressed", String(on)); editor.several = on;
    // Turning Several days on selects AM, PM and EVE (4.6.2); you can still untick any of them.
    if(on) document.querySelectorAll('#veditor [data-vact="rng-slot"]').forEach(x => x.setAttribute("aria-pressed", "true"));
    updateRange(); }
  else if(act==="rng-slot" || act==="rng-wk"){ b.setAttribute("aria-pressed", String(b.getAttribute("aria-pressed")!=="true")); updateRange(); }
  else if(act==="rng-save") rangeSave();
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
document.addEventListener("change", e => { if(e.target && (e.target.id==="dm_cam" || e.target.id==="dm_lib") && e.target.files && e.target.files.length){ addPhotos(e.target.files); } });
document.addEventListener("input", e => { if(e.target && (e.target.id==="vr_from" || e.target.id==="vr_to")) updateRange(); });
document.addEventListener("input", e => { if(onScreen() && e.target && e.target.dataset && e.target.dataset.pf) perForm[e.target.dataset.pf] = e.target.value; });
document.addEventListener("change", e => { if(onScreen() && e.target && e.target.dataset && e.target.dataset.pf) perForm[e.target.dataset.pf] = e.target.value; });
document.addEventListener("change", e => { if(e.target && (e.target.id==="vj_from" || e.target.id==="vj_to")) tripRange = {from:(document.getElementById("vj_from")||{}).value||"", to:(document.getElementById("vj_to")||{}).value||""}; });
document.addEventListener("change", e => { if(e.target && (e.target.id==="vr_from" || e.target.id==="vr_to")){ const f = document.getElementById("vr_from"), t = document.getElementById("vr_to"); if(e.target.id==="vr_from" && f && t && t.value < f.value) t.value = f.value; updateRange(); } });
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
  else if(e.target.matches && e.target.matches("input[data-tk]")){ e.preventDefault(); if(screen[0]==="ret") saveRet(); else e.target.blur(); }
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
