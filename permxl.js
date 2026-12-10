/* Falling and constant head test spreadsheets.
   Fills PERM_FH_template.xlsx (one "Model" tab, copied for every falling head run) and
   PERM_CH_template.xlsx (a Summary tab and one "Model" tab, copied for every constant head run).
   The templates were made from the South Saxmundham 10934 workbooks: same layout, formulas and graphs.
   Everything recalculates when the file is opened in Excel; the values the app writes into formula cells
   are only there so phone viewers that don't recalculate still show the right numbers.

   Exposes: permFHCalc, permCHCalc, permSheetName, fillPermFH, fillPermCH, PERM_FH_MAX_ROWS. */
(function(root){
"use strict";

/* ---------- Calculations (mirror the template formulas) ---------- */
const FH_FIRST = 12, FH_MAX_ROWS = 29; // rows 12-40: the start reading plus 28 readings
// rows: [{t (s from start), e (depth to water, m bgl)}] starting with the start level at t = 0.
// base: H = 0 level (m bgl). dia: casing internal diameter (m).
function permFHCalc(rows, base, dia){
  const out = {rows:rows.length};
  if(!rows.length || !isFinite(base) || !isFinite(dia)) return out;
  const e0 = rows[0].e;
  out.h75 = (base - e0)*0.75 + e0; out.h25 = (base - e0)*0.25 + e0; out.hd = out.h75 - out.h25;
  // Time the water first reaches a depth, by straight-line interpolation between readings.
  const timeAt = h => { for(let i=1;i<rows.length;i++){ const a = rows[i-1], b = rows[i];
      if(b.e >= h){ if(b.e === a.e) return b.t; return a.t + (b.t - a.t)*(h - a.e)/(b.e - a.e); } } return null; };
  out.t75 = timeAt(out.h75); out.t25 = timeAt(out.h25);
  if(out.t75!==null) out.t75 = Math.round(out.t75); if(out.t25!==null) out.t25 = Math.round(out.t25);
  out.tdiff = out.t75!==null && out.t25!==null ? out.t75 - out.t25 : null;
  out.vol = Math.PI*(dia/2)*(dia/2)*out.hd*0.3;
  out.ap50 = Math.PI*dia*out.hd + Math.PI*(dia/2)*(dia/2);
  out.f = out.tdiff ? out.vol/(out.ap50*out.tdiff) : null;
  // Hvorslev window: first reading past h25 to first reading past h75 (1-based reading numbers).
  const n = Math.min(rows.length, FH_MAX_ROWS);
  if(n >= 2){
    let from = rows.findIndex((x,i)=>i>0 && i<n && x.e >= out.h25), to = rows.findIndex((x,i)=>i>0 && i<n && x.e >= out.h75);
    if(from < 1) from = 1; if(to < 1) to = n - 1;
    while(to > from && base - rows[to].e <= 0) to--;            // the head must still be above the base
    if(to <= from) to = Math.min(from + 1, n - 1);
    if(to > from){
      out.from = from + 1; out.to = to + 1;
      const a = rows[from], b = rows[to], H1 = base - a.e, H2 = base - b.e;
      out.r = dia/2; out.A = Math.PI*out.r*out.r; out.F = 5.5*out.r; out.t1 = a.t; out.t2 = b.t; out.d1 = a.e; out.d2 = b.e; out.H1 = H1; out.H2 = H2;
      out.T0 = H1 > 0 && H2 > 0 && H1 !== H2 ? (b.t - a.t)/Math.log(H1/H2) : null;
      out.k = out.T0 ? out.A/(out.F*out.T0) : null;
    }
  }
  return out;
}
// rows: [{t (s), v (cumulative L), part}] starting with {t:0, v:0}. H: head above the H = 0 level (m).
function permCHCalc(rows, dia, H){
  const out = {};
  const full = rows.map((x,i)=>({...x, i})).filter(x=>!x.part);
  const to = full.length ? full[full.length-1].i : 0, from = Math.max(0, to - 4);
  out.from = from + 1; out.to = to + 1;
  const a = rows[from], b = rows[to], mid = rows[Math.round((from + to)/2)];
  out.vol = b.v - a.v; out.time = b.t - a.t;
  out.q = out.time > 0 ? out.vol/out.time : null;
  out.q1 = mid && mid.t > a.t ? (mid.v - a.v)/(mid.t - a.t) : null;
  out.q2 = mid && b.t > mid.t ? (b.v - mid.v)/(b.t - mid.t) : null;
  out.change = out.q1 && out.q2!==null ? (out.q2 - out.q1)/out.q1 : null;
  out.r = dia/2; out.F = 5.5*out.r; out.H = H;
  out.k = out.q!==null && out.F && H > 0 ? (out.q/1000)/(out.F*H) : null;
  return out;
}

/* ---------- Sheet XML helpers (same approach as drit.js) ---------- */
const colNum = c => c.split("").reduce((a,ch)=>a*26+ch.charCodeAt(0)-64, 0);
const xmlEsc = s => String(s ?? "").replace(/[&<>"]/g, c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
const fmtNum = v => (v===null || v===undefined || !isFinite(v)) ? null : String(v);
const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function parseSheet(xml){
  const sdStart = xml.indexOf("<sheetData>"), sdEnd = xml.indexOf("</sheetData>");
  const head = xml.slice(0, sdStart), tail = xml.slice(sdEnd + "</sheetData>".length), body = xml.slice(sdStart+11, sdEnd);
  const rows = new Map();
  const rowRe = /<row r="(\d+)"([^>]*?)(\/>|>([\s\S]*?)<\/row>)/g; let m;
  while((m = rowRe.exec(body))){
    const cells = new Map(), cellRe = /<c r="([A-Z]+)(\d+)"((?:\s+[\w:]+="[^"]*")*)\s*(\/>|>([\s\S]*?)<\/c>)/g; let c;
    const inner = m[4] || "";
    while((c = cellRe.exec(inner))){ const s = (c[3].match(/\ss="(\d+)"/)||[])[1], t = (c[3].match(/\st="(\w+)"/)||[])[1]; cells.set(c[1], {attrs:c[3], s, t, inner:c[5]||""}); }
    rows.set(+m[1], {attrs:m[2], cells});
  }
  return {head, tail, rows};
}
function sheetXml(sh){
  const rows = [...sh.rows.entries()].sort((a,b)=>a[0]-b[0]).map(([r, row])=>{
    const cells = [...row.cells.entries()].sort((a,b)=>colNum(a[0])-colNum(b[0])).map(([col, c])=>{
      const attrs = c.attrs.replace(/\s(s|t)="[^"]*"/g, "") + (c.s!==undefined ? ` s="${c.s}"` : "") + (c.t ? ` t="${c.t}"` : "");
      return c.inner ? `<c r="${col}${r}"${attrs}>${c.inner}</c>` : `<c r="${col}${r}"${attrs}/>`;
    }).join("");
    return `<row r="${r}"${row.attrs.replace(/\sspans="[^"]*"/, "")}>${cells}</row>`;
  }).join("");
  return sh.head + "<sheetData>" + rows + "</sheetData>" + sh.tail;
}
function cell(sh, ref){
  const [, col, r] = ref.match(/^([A-Z]+)(\d+)$/);
  if(!sh.rows.has(+r)) sh.rows.set(+r, {attrs:"", cells:new Map()});
  const row = sh.rows.get(+r);
  if(!row.cells.has(col)) row.cells.set(col, {attrs:"", s:undefined, inner:""});
  const c = row.cells.get(col); c.t = undefined; c.attrs = c.attrs.replace(/\st="[^"]*"/g, ""); return c;
}
const styleOf = (sh, ref) => { const [, col, r] = ref.match(/^([A-Z]+)(\d+)$/), row = sh.rows.get(+r), c = row && row.cells.get(col); return c ? c.s : undefined; };
function setStr(sh, ref, text){ const c = cell(sh, ref); if(text===null || text===undefined || text===""){ c.inner=""; return; } c.t = "inlineStr"; c.inner = `<is><t xml:space="preserve">${xmlEsc(text)}</t></is>`; }
function setNum(sh, ref, v){ const c = cell(sh, ref); const s = fmtNum(v); c.inner = s===null ? "" : `<v>${s}</v>`; }
function setFormula(sh, ref, f, v){ const c = cell(sh, ref); const s = fmtNum(v);
  if(s===null){ c.t = "e"; c.inner = `<f>${xmlEsc(f)}</f><v>#N/A</v>`; } else c.inner = `<f>${xmlEsc(f)}</f><v>${s}</v>`; }
// Keeps a template formula (optionally rewritten) and replaces its stored value.
function setCached(sh, ref, v, rewrite){
  const c = cell(sh, ref); const m = c.inner.match(/<f>([\s\S]*?)<\/f>/); if(!m) return;
  let f = m[1].replace(/&amp;/g,"&").replace(/&lt;/g,"<").replace(/&gt;/g,">").replace(/&quot;/g,'"'); if(rewrite) f = rewrite(f);
  setFormula(sh, ref, f, v);
}
function clearCell(sh, ref){ const c = cell(sh, ref); c.inner = ""; }
function excelDay(s){ const m = String(s||"").match(/^(\d{4})-(\d{2})-(\d{2})$/); if(!m) return null; return Math.round((Date.UTC(+m[1], +m[2]-1, +m[3]) - Date.UTC(1899,11,30))/86400000); }
function todaySerial(){ const d = new Date(); return Math.round((Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) - Date.UTC(1899,11,30))/86400000); }
function numCache(vals, fmt){
  const pts = vals.map((v,i)=>fmtNum(v)===null ? "" : `<c:pt idx="${i}"><c:v>${fmtNum(v)}</c:v></c:pt>`).join("");
  return `<c:numCache><c:formatCode>${fmt}</c:formatCode><c:ptCount val="${vals.length}"/>${pts}</c:numCache>`;
}
// Rewrites each series' cell ranges (rangeFor) and stored points (valueAt) in a chart.
function fixChart(xml, sheetName, rangeFor, valueAt){
  const q = "'" + xmlEsc(sheetName.replace(/'/g, "''")) + "'!";
  return xml.replace(/<c:numRef><c:f>([^<]*)<\/c:f><c:numCache><c:formatCode>([^<]*)<\/c:formatCode>[\s\S]*?<\/c:numCache><\/c:numRef>/g, (all, f, fmt) => {
    const m = f.match(/^(.*!)\$([A-Z]+)\$(\d+):\$([A-Z]+)\$(\d+)$/); if(!m) return all;
    const col = m[2], [r1, r2] = rangeFor(col, +m[3], +m[5]);
    const vals = []; for(let r=r1; r<=r2; r++) vals.push(valueAt(col, r));
    return `<c:numRef><c:f>${q}$${col}$${r1}:$${col}$${r2}</c:f>${numCache(vals, fmt)}</c:numRef>`;
  });
}
function setAxis(xml, pos, min, max){
  return xml.replace(new RegExp(`<c:valAx>((?:(?!</c:valAx>)[\\s\\S])*?)<c:axPos val="${pos}"/>`), (all) => all.replace(/<c:scaling>[\s\S]*?<\/c:scaling>/, sc => {
    let s = sc.replace(/<c:max val="[^"]*"\/>/, "").replace(/<c:min val="[^"]*"\/>/, "");
    return s.replace("</c:scaling>", (max!==null ? `<c:max val="${max}"/>` : "") + (min!==null ? `<c:min val="${min}"/>` : "") + "</c:scaling>");
  }));
}

/* ---------- Package helpers: copying a tab with its drawings and charts ---------- */
const relsPathOf = p => { const i = p.lastIndexOf("/"); return p.slice(0, i) + "/_rels/" + p.slice(i+1) + ".rels"; };
const resolveTarget = (from, t) => { const parts = from.split("/").slice(0, -1); for(const seg of t.split("/")){ if(seg==="..") parts.pop(); else if(seg!==".") parts.push(seg); } return parts.join("/"); };
const isText = p => /\.(xml|rels|vml)$/i.test(p);
function freePath(zip, p){ const m = p.match(/^(.*?)(\d*)(\.\w+)$/); let n = 1; while(zip.file(`${m[1]}${n}${m[3]}`)) n++; return `${m[1]}${n}${m[3]}`; }
async function clonePart(zip, part, pk){
  const np = freePath(zip, part);
  let data = await zip.file(part).async(isText(part) ? "string" : "uint8array");
  if(/\.vml$/i.test(part)){ // header logo: each copy needs its own shape ids
    const id = pk.nextIdmap++;
    data = data.replace(/(<o:idmap v:ext="edit" data=")\d+(")/, `$1${id}$2`).replace(/_x0000_s\d+/g, `_x0000_s${id*1024+2}`);
  }
  zip.file(np, data);
  const ov = pk.ct.match(new RegExp(`<Override PartName="/${escRe(part)}" ContentType="([^"]+)"/>`));
  if(ov) pk.ct = pk.ct.replace("</Types>", `<Override PartName="/${np}" ContentType="${ov[1]}"/></Types>`);
  const rp = relsPathOf(part);
  if(zip.file(rp)){
    let rels = await zip.file(rp).async("string");
    for(const rel of rels.match(/<Relationship [^>]*?\/>/g) || []){
      const type = (rel.match(/Type="([^"]+)"/)||[])[1] || "", tgt = (rel.match(/Target="([^"]+)"/)||[])[1];
      if(!tgt || /TargetMode="External"/.test(rel) || /\/image$/.test(type)) continue; // the logo picture is shared
      const nc = await clonePart(zip, resolveTarget(part, tgt), pk);
      rels = rels.replace(rel, rel.replace(`Target="${tgt}"`, `Target="${tgt.replace(/[^/]+$/, nc.split("/").pop())}"`));
    }
    zip.file(relsPathOf(np), rels);
  }
  return np;
}
async function openPackage(buf){
  const zip = await JSZip.loadAsync(buf);
  const pk = {zip, ct: await zip.file("[Content_Types].xml").async("string"), wb: await zip.file("xl/workbook.xml").async("string"),
    rels: await zip.file("xl/_rels/workbook.xml.rels").async("string"), nextIdmap: 20};
  return pk;
}
function sheetPathByName(pk, name){
  const m = pk.wb.match(new RegExp(`<sheet name="${escRe(xmlEsc(name))}" sheetId="\\d+" r:id="(rId\\d+)"/>`));
  const rel = pk.rels.match(new RegExp(`<Relationship [^>]*Id="${m[1]}"[^>]*/>`))[0];
  return "xl/" + rel.match(/Target="([^"]+)"/)[1].replace(/^\/?xl\//, "");
}
// Copies the "Model" tab (as it is in the template) to the end of the workbook under a new name.
async function copyModel(pk, modelPath, name){
  const np = await clonePart(pk.zip, modelPath, pk);
  const ids = [...pk.rels.matchAll(/Id="rId(\d+)"/g)].map(m=>+m[1]), rid = "rId" + (Math.max(0, ...ids) + 1);
  pk.rels = pk.rels.replace("</Relationships>", `<Relationship Id="${rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="${np.replace(/^xl\//, "")}"/></Relationships>`);
  const sids = [...pk.wb.matchAll(/sheetId="(\d+)"/g)].map(m=>+m[1]);
  const index = (pk.wb.match(/<sheet /g) || []).length;
  pk.wb = pk.wb.replace("</sheets>", `<sheet name="${xmlEsc(name)}" sheetId="${Math.max(0, ...sids) + 1}" r:id="${rid}"/></sheets>`);
  const pa = pk.wb.match(/<definedName name="_xlnm\.Print_Area" localSheetId="\d+">'Model'!([^<]*)<\/definedName>/);
  if(pa) pk.wb = pk.wb.replace("</definedNames>", `<definedName name="_xlnm.Print_Area" localSheetId="${index}">'${xmlEsc(name.replace(/'/g,"''"))}'!${pa[1]}</definedName></definedNames>`);
  return np;
}
function renameModel(pk, name){
  pk.wb = pk.wb.replace('<sheet name="Model"', `<sheet name="${xmlEsc(name)}"`).replace(/'Model'!/g, `'${xmlEsc(name.replace(/'/g,"''"))}'!`);
}
// The drawing and chart parts that belong to a tab.
async function sheetParts(zip, sheetPath){
  const out = {drawing:null, charts:[]};
  const rp = relsPathOf(sheetPath); if(!zip.file(rp)) return out;
  const rels = await zip.file(rp).async("string"), d = rels.match(/Type="[^"]*\/drawing" Target="([^"]+)"/);
  if(!d) return out;
  out.drawing = resolveTarget(sheetPath, d[1]);
  const dr = relsPathOf(out.drawing);
  if(zip.file(dr)){ const x = await zip.file(dr).async("string");
    out.charts = [...x.matchAll(/<Relationship [^>]*?\/>/g)].map(m=>m[0]).filter(r=>/\/chart"/.test(r))
      .map(r=>({id:r.match(/Id="([^"]+)"/)[1], path:resolveTarget(out.drawing, r.match(/Target="([^"]+)"/)[1])}))
      .sort((a,b)=>a.id.localeCompare(b.id, undefined, {numeric:true})); }
  return out;
}
async function finish(pk){
  const {zip} = pk;
  zip.file("[Content_Types].xml", pk.ct); zip.file("xl/workbook.xml", pk.wb); zip.file("xl/_rels/workbook.xml.rels", pk.rels);
  return zip.generateAsync({type:"arraybuffer", compression:"DEFLATE"});
}
// Excel tab names: 31 characters, none of []:*?/\ and unique in the workbook.
function permSheetName(base, used){
  let s = String(base||"Test").replace(/[\[\]:*?\/\\']/g, "").replace(/\s+/g, " ").trim().slice(0, 31) || "Test";
  let name = s, i = 2; while(used.has(name.toLowerCase())){ const suf = ` (${i++})`; name = s.slice(0, 31 - suf.length) + suf; }
  used.add(name.toLowerCase()); return name;
}

/* ---------- Falling head workbook ---------- */
/* tabs: [{name, fullNo, site, hole (label), runLabel, dateSerial, groundwater, remarks, by, dia (m), base (m bgl),
           rows:[{t, e}] (start first)}] */
async function fillPermFH(buf, tabs){
  const pk = await openPackage(buf), {zip} = pk, model = sheetPathByName(pk, "Model");
  const paths = [model];
  for(let i=1; i<tabs.length; i++) paths.push(await copyModel(pk, model, tabs[i].name));
  renameModel(pk, tabs[0].name);
  const warnings = [];
  for(let i=0; i<tabs.length; i++){
    const tab = tabs[i], path = paths[i], sh = parseSheet(await zip.file(path).async("string"));
    const rows = tab.rows.slice(0, FH_MAX_ROWS), last = FH_FIRST + rows.length - 1, c = permFHCalc(rows, tab.base, tab.dia);
    if(tab.rows.length > FH_MAX_ROWS) warnings.push(`${tab.name}: only the first ${FH_MAX_ROWS-1} readings fit the sheet.`);
    setStr(sh, "G5", tab.fullNo); setNum(sh, "N5", todaySerial()); setStr(sh, "G7", tab.site);
    setStr(sh, "O12", tab.hole); setStr(sh, "O14", tab.runLabel);
    if(tab.dateSerial!==null) setNum(sh, "O16", tab.dateSerial); else clearCell(sh, "O16");
    setStr(sh, "O18", tab.groundwater); setStr(sh, "N20", tab.remarks);
    setNum(sh, "H12", tab.dia); setNum(sh, "J12", tab.base);
    for(let r=FH_FIRST, j=0; r<=40; r++, j++){
      if(j < rows.length){ const x = rows[j];
        setNum(sh, "D"+r, x.t); setNum(sh, "E"+r, x.e);
        setFormula(sh, "C"+r, `ROUND(D${r}/60,2)`, Math.round(x.t/60*100)/100);
        setFormula(sh, "F"+r, `$J$12-E${r}`, isFinite(tab.base) ? Math.round((tab.base - x.e)*1000)/1000 : null);
      } else ["C","D","E","F"].forEach(col=>clearCell(sh, col+r));
    }
    // Soakage-style block (t75 and t25 are worked out from the readings).
    setCached(sh, "J17", c.h75); setCached(sh, "J18", c.h25); setCached(sh, "J19", c.hd);
    if(c.t75!==null && c.t75!==undefined) setNum(sh, "J22", c.t75); else clearCell(sh, "J22");
    if(c.t25!==null && c.t25!==undefined) setNum(sh, "J23", c.t25); else clearCell(sh, "J23");
    setCached(sh, "J24", c.tdiff); setCached(sh, "J27", c.vol); setCached(sh, "J30", c.ap50); setCached(sh, "J33", c.f);
    if(c.t75===null || c.t25===null) warnings.push(`${tab.name}: the water didn't reach ${c.t75===null?"h75":"h25"}, so t75 – t25 is blank.`);
    // Hvorslev block, window picked by the app (change U15/U16 to re-pick).
    if(c.from){ setNum(sh, "U15", c.from); setNum(sh, "U16", c.to); } else { clearCell(sh, "U15"); clearCell(sh, "U16"); }
    setCached(sh, "U11", tab.dia/2); setCached(sh, "U12", Math.PI*(tab.dia/2)**2); setCached(sh, "U13", 5.5*tab.dia/2); setCached(sh, "U14", tab.base);
    const rng = f => f.replace(/\$([DE])\$12:\$\1\$\d+/g, (m, col) => `$${col}$12:$${col}$40`);
    setCached(sh, "U17", c.t1, rng); setCached(sh, "U18", c.t2, rng); setCached(sh, "U19", c.d1, rng); setCached(sh, "U20", c.d2, rng);
    setCached(sh, "U21", c.H1); setCached(sh, "U22", c.H2); setCached(sh, "U23", c.T0); setCached(sh, "U24", c.k);
    setStr(sh, "S27", "Window: first reading past h25 to first past h75 (picked by the app; change U15 and U16 to re-pick).");
    for(let r=47; r<=78; r++){ setCached(sh, "C"+r, c.h75); if(r<=67) setCached(sh, "E"+r, c.h25); }
    setStr(sh, "E42", tab.by); clearCell(sh, "I42");
    zip.file(path, sheetXml(sh));
    // Graph: points from the readings, time axis to fit the test, depth axis from the start level to the base.
    const parts = await sheetParts(zip, path);
    for(const ch of parts.charts){
      let x = await zip.file(ch.path).async("string");
      const valueAt = (col, r) => { const j = r - FH_FIRST;
        if(r <= 40){ if(j >= rows.length) return null; return col==="C" ? Math.round(rows[j].t/60*100)/100 : col==="E" ? rows[j].e : null; }
        if(r >= 47) return col==="C" ? c.h75 : col==="E" ? c.h25 : null; return null; };
      x = fixChart(x, tab.name, (col, r1, r2) => [r1, r2], valueAt);
      const mins = rows.length ? rows[rows.length-1].t/60 : 30, step = mins <= 30 ? 5 : mins <= 60 ? 10 : 15;
      x = setAxis(x, "t", 0, Math.max(step, Math.ceil(mins/step)*step));
      const top = rows.length ? Math.min(0, Math.floor(Math.min(...rows.map(y=>y.e))*2)/2) : 0;
      if(isFinite(tab.base)) x = setAxis(x, "l", top, Math.ceil(tab.base*2)/2);
      zip.file(ch.path, x);
    }
  }
  return {buf: await finish(pk), warnings};
}

/* ---------- Constant head workbook ---------- */
/* summary: {fullNo, site, notes:[...]}
   tabs: [{name, label (summary "Test"), fullNo, site, hole, runLabel, dateSerial, dia, stickUp, base, headDip, headText,
           rows:[{t, v, part, note}] (starting {t:0, v:0}), remarks:[...], fhRange}] */
async function fillPermCH(buf, summary, tabs){
  const pk = await openPackage(buf), {zip} = pk, model = sheetPathByName(pk, "Model");
  const paths = [model];
  for(let i=1; i<tabs.length; i++) paths.push(await copyModel(pk, model, tabs[i].name));
  renameModel(pk, tabs[0].name);
  const warnings = [], results = [];
  for(let i=0; i<tabs.length; i++){
    const tab = tabs[i], path = paths[i], sh = parseSheet(await zip.file(path).async("string"));
    const rows = tab.rows, m = rows.length, last = 11 + m;
    const H = tab.base + tab.stickUp - (tab.headDip || 0), c = permCHCalc(rows, tab.dia, H); results.push(c);
    setStr(sh, "D4", tab.fullNo); setStr(sh, "D5", tab.site); setStr(sh, "D6", tab.hole); setStr(sh, "D7", tab.runLabel);
    if(tab.dateSerial!==null) setNum(sh, "D8", tab.dateSerial); else clearCell(sh, "D8");
    const st12 = {}, st13 = {}; for(const col of "BCDEFGHIJ"){ st12[col] = styleOf(sh, col+"12"); st13[col] = styleOf(sh, col+"13"); }
    for(let r=12, j=0; r<=Math.max(20, last); r++, j++){
      const used = j < m, st = r===12 ? st12 : st13;
      for(const col of "BCDEFGHIJ"){ const cc = cell(sh, col+r); if(cc.s===undefined) cc.s = st[col]; }
      if(!used){ for(const col of "BCDEFGHIJ") clearCell(sh, col+r); continue; }
      const x = rows[j], p = rows[j-1];
      setNum(sh, "B"+r, j+1); setNum(sh, "C"+r, x.v); setNum(sh, "D"+r, x.t);
      setFormula(sh, "E"+r, `D${r}/60`, x.t/60);
      if(r > 12){ const dv = x.v - p.v, dt = x.t - p.t;
        setFormula(sh, "F"+r, `C${r}-C${r-1}`, dv); setFormula(sh, "G"+r, `D${r}-D${r-1}`, dt);
        setFormula(sh, "H"+r, `F${r}/G${r}`, dt ? dv/dt : null); setFormula(sh, "I"+r, `H${r}*60`, dt ? dv/dt*60 : null);
      } else ["F","G","H","I"].forEach(col=>clearCell(sh, col+r));
      setStr(sh, "J"+r, x.note || "");
    }
    // Calculation block
    setNum(sh, "N13", tab.dia); setCached(sh, "N14", tab.dia/2); setCached(sh, "N15", 5.5*tab.dia/2);
    setNum(sh, "N16", tab.stickUp); setNum(sh, "N17", tab.base);
    setStr(sh, "L18", tab.headDip ? `H = head above base (water held ${tab.headDip.toFixed(2)} m below top of casing)` : "H = head above base (water at top of casing)");
    setFormula(sh, "N18", tab.headDip ? `N16+N17-${tab.headDip}` : "N16+N17", H);
    setNum(sh, "N19", c.from); setNum(sh, "N20", c.to);
    const rng = f => f.replace(/\$([CD])\$12:\$\1\$\d+/g, (mm, col) => `$${col}$12:$${col}$${last}`);
    setCached(sh, "N21", c.vol, rng); setCached(sh, "N22", c.time, rng); setCached(sh, "N23", c.q); setCached(sh, "N24", c.q!==null ? c.q*60 : null);
    setCached(sh, "N25", c.q1, rng); setCached(sh, "N26", c.q2, rng); setCached(sh, "N27", c.change); setCached(sh, "N28", c.k);
    if(m < 5) warnings.push(`${tab.name}: fewer than 4 full intervals, so the steady window is short.`);
    // Remarks
    const stRem = styleOf(sh, "L31"); let rr = 31;
    for(let r=31; r<=40; r++) if(sh.rows.has(r) && sh.rows.get(r).cells.has("L")) clearCell(sh, "L"+r);
    for(const line of tab.remarks){ const cc = cell(sh, "L"+rr); if(cc.s===undefined) cc.s = stRem; setStr(sh, "L"+rr, line); rr++; }
    // Graphs below the table: moved down when the table or remarks run long.
    const chartRow = Math.max(35, last + 3, rr + 2), shift = chartRow - 35;
    zip.file(path, sheetXml(sh));
    const parts = await sheetParts(zip, path);
    if(parts.drawing && shift > 0){ let d = await zip.file(parts.drawing).async("string");
      d = d.replace(/<xdr:row>(\d+)<\/xdr:row>/g, (a, r) => `<xdr:row>${+r + shift}</xdr:row>`); zip.file(parts.drawing, d); }
    if(shift > 0){ const q = `'${xmlEsc(tab.name.replace(/'/g,"''"))}'!`;
      pk.wb = pk.wb.replace(new RegExp(`(${escRe(q)}\\$A\\$1:\\$O\\$)(\\d+)`), (a, p1, r) => p1 + (+r + shift)); }
    for(const ch of parts.charts){
      let x = await zip.file(ch.path).async("string");
      const valueAt = (col, r) => { const j = r - 12; if(j < 0 || j >= m) return null; const y = rows[j], p = rows[j-1];
        if(col==="E") return y.t/60; if(col==="C") return y.v; if(col==="I") return p && y.t > p.t ? (y.v - p.v)/(y.t - p.t)*60 : null; return null; };
      x = fixChart(x, tab.name, (col, r1) => [r1, Math.max(r1, last)], valueAt);
      zip.file(ch.path, x);
    }
  }
  // Summary: one row per tab, linked to the tab's results; falling head range copied in.
  const sumPath = sheetPathByName(pk, "Summary"), s = parseSheet(await zip.file(sumPath).async("string"));
  setStr(s, "B3", [summary.site, summary.fullNo].filter(Boolean).join(" - "));
  const st6 = {}; for(const col of "BCDEFGH") st6[col] = styleOf(s, col+"6");
  tabs.forEach((tab, i) => { const r = 6 + i, c = results[i], q = `'${tab.name.replace(/'/g,"''")}'!`;
    for(const col of "BCDEFGH"){ const cc = cell(s, col+r); if(cc.s===undefined) cc.s = st6[col]; }
    setStr(s, "B"+r, tab.label); setStr(s, "C"+r, tab.hole);
    setFormula(s, "D"+r, q+"N17", tab.base); setFormula(s, "E"+r, q+"N18", c.H); setFormula(s, "F"+r, q+"N23", c.q); setFormula(s, "G"+r, q+"N28", c.k);
    setStr(s, "H"+r, tab.fhRange || "–"); });
  const noteRow = 6 + tabs.length + 1;
  summary.notes.forEach((t, i) => setStr(s, "B"+(noteRow + i), t));
  s.head = s.head.replace(/<dimension ref="[^"]*"\/>/, `<dimension ref="B2:H${noteRow + summary.notes.length}"/>`);
  zip.file(sumPath, sheetXml(s));
  return {buf: await finish(pk), warnings};
}

Object.assign(root, {permFHCalc, permCHCalc, permSheetName, fillPermFH, fillPermCH, PERM_FH_MAX_ROWS: FH_MAX_ROWS});
})(typeof window !== "undefined" ? window : globalThis);
