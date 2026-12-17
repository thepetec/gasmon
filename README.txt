GAS MONITORING FIELD SHEET - VERSION 2 SETUP

FILES TO UPLOAD TO GITHUB (all together, same folder):
  index.html, sw.js, firebase.js, xlsx.full.min.js, jszip.min.js, ggt012.js, weather.js, GGT012.xltx,
  drit.js, DRIT_template.xlsx, permxl.js, PERM_FH_template.xlsx, PERM_CH_template.xlsx, manifest.webmanifest,
  icon-192.png, icon-512.png, apple-touch-icon.png
Do NOT upload firestore.rules or this README (harmless if you do, but not needed).

FIREBASE RULES (publish again after this update)
Firebase console > Firestore Database > Rules: replace everything with the contents of
firestore.rules and Publish. These stop records ever being permanently deleted.
When moving to a company account, delete the line with the test gmail address, both here
and in EXTRA_ALLOWED_EMAILS near the top of the script in index.html.

FIRST USE ON EACH PHONE (needs signal)
  1. Open https://thepetec.github.io/gasmon/ and add it to the home screen.
  2. Create an account with a work email, then confirm it from the email link.
  3. After that, sign-in is remembered and the app works without signal.

HOW SYNC WORKS
Everything is saved on the phone first, then synced when there is signal. The top bar
shows "Synced", "Syncing..." or "On phone - will sync". Other phones see changes once
both have had signal.

RELEASING AN UPDATE
Change APP_VERSION near the top of the script in index.html and CACHE in sw.js to the same
new number, then upload both.

UPDATING THE GGT012 TEMPLATE
If the return visits template is revised, save it as GGT012.xltx (same name), upload it
over the old one and bump the version numbers as above. The new template must keep the
same layout: tabs Hole 1-10, visit rows 9-14 in columns C-Q, instruments in E15,
remarks in E16/E17.

SHARED WITH OTHER GEOSPHERE TOOLS (from version 2.8)
Projects (number, letter codes, site name) are shared by all field tools that use this Firebase
project, e.g. the planned DRITs tool. Each tool keeps its own records (visits, dritTests) and its
own "completed" flag (gasCompleted for this tool). Any tool hosted under thepetec.github.io
shares the same sign-in automatically. Use a different cache name prefix and storage key prefix
in each tool (this one uses "gasfield-" and "gasfield.").

VERSION 3.0 CHANGES
- Tool launcher (Gas monitoring / Infiltration tests) for DRIT users; gas-only users go straight to gas as before.
  The app reopens in the tool used last; "< Tools" goes back to the launcher.
- Each tool has its own project list. New projects record which tool they were started in (modules field);
  older projects count as gas projects. Searching also shows matching projects from other tools.
- Project fields: holePlanUrl, myMapsUrl (shared by all tools), gasVisitsPlanned (gas), dritCompleted (DRIT).
- DRIT: "Run" is now "Fill" on screen and on the sheet; spreadsheet times start at 0:00 at the start of fill 1.
No Firestore rule changes are needed for this version.

VERSION 3.1 CHANGES
- DRIT tests open to all users (marked WIP on the launcher, DRIT home and test pages). DRIT_USERS is no longer used.
- Wording: "Infiltration tests" renamed "DRIT tests" (to avoid confusion with BRE 365 soakaway testing).

VERSION 3.2 CHANGES
- DRIT tests: one level box at the top beside the timer. Its label changes with the next step (level after filling,
  level before refill, level after refilling). Tapping the button records the time and puts the level into the fill
  card below, then returns to the top. Fill cards can still be edited as before. Stored data is unchanged.

VERSION 3.3 CHANGES
- Gas: limit-of-detection buttons. Flow <0.1 l/hr; H2S and CO <1 ppm; VOCs <0.1 ppm with the green PID,
  <1 ppm with the yellow (both offered if no instrument or Other is chosen). The "0" buttons are replaced.

VERSION 3.4 CHANGES
- Instrument colours corrected: GFM436 / MiniRAE (Green), GFM436 / MultiRAE (Yellow). Visits saved earlier keep
  the same instrument and simply show the corrected colour.

VERSION 3.5 CHANGES
- Gas: tapping <0.1 or nm on a Flow, Methane or CO2 Peak also fills the Steady box with the same value.
- Readings tidied when you leave a box: ".1" becomes "0.1" (and "<.1" becomes "<0.1").
- A zero becomes the limit of detection for that reading (flow, CH4, CO2 <0.1; H2S, CO <1; VOCs <0.1 green PID /
  <1 yellow PID), or "0.0" for readings without one (pressure, O2, and VOCs with no instrument or Other chosen).
  The same tidy-up is applied when exporting, so visits saved before this version come out the same way.

VERSION 3.6 CHANGES
- Save log. Every save (gas visits, DRIT tests, projects) is also written to a new "saveLog" collection with who,
  when (database time and phone time), phone type, app version and exactly what changed. Entries can never be
  changed or deleted. The app doesn't read the log, so it doesn't slow anything down.
- FIRESTORE RULES CHANGED: publish the new firestore.rules BEFORE uploading this version. Until the rules are
  published, log entries are refused (quietly; the readings themselves still save as normal).
- To look something up: Firebase console > Firestore Database > saveLog > filter on docId = the test's or visit's id.

VERSION 3.7 CHANGES
- DRIT project page: "New DRIT test" button moved to the top; tests listed newest first.
- Finished tests are hidden under a "Show finished tests (N)" button, in the same way as completed projects on the
  home screen. Tests still in progress are always shown. No Firestore rule changes are needed for this version.
- DRIT test page: while a fill is running, the target level (level after filling + 10 cm) is shown beside the
  estimated time, e.g. "Target level 34.5 cm (24.5 + 10). At fill 1's rate, about 10 cm will have gone by 17:04."
  On fill 1, with no earlier rate to estimate from, the target level is shown on its own.
- DRIT test page: the estimate now reads "At fill N's rate, [target] cm will be reached by HH:MM", where the target
  is the level after filling plus 10 cm. Before a rate is known (fill 1), the target level is shown on its own.

VERSION 3.8 CHANGES
- New tool: Field records (third tile on the launcher). A simple list for any project: each record has a location,
  a grid reference (Get button, as in DRIT tests), date/time and initials, plus the project's own fields.
- Fields are set per project on its Field records page: quick-add pH, conductivity, temperature or notes, or add
  your own with a unit, as a number or text field. Fields can be added at any time; removing one hides it but keeps
  any values already recorded (adding a field with the same name brings them back).
- "Next record" on a record page starts the next one, numbering the location on (S1 -> S2).
- Export: one Excel sheet, one row per record, with a filter on the header row.
- FIRESTORE RULES CHANGED: publish the new firestore.rules BEFORE uploading this version (adds the records collection).
  Until then the Field records tool shows a sync problem; gas and DRIT tests are unaffected.
- Links at the bottom of each project page now go to both of the other tools.


VERSION 4.4 CHANGES
- New tool: Falling/Constant Head tests (SI tools on the launcher, marked WIP). One test per borehole and depth,
  started as falling head or constant head; a run of the other type can be added if needed.
- Test details: borehole, depth of borehole (m bgl), casing internal diameter (default 80 mm), stick-up, groundwater,
  date, initials, grid reference (Get button, as in DRIT tests), what3words and remarks.
- Falling head run: Start when the casing is full (start level defaults to 0.00 m below top of casing). "Dip now"
  holds the time while the depth is typed. Suggested reading times (30 s, 1, 1.5, 2, 3, 4, 5, 6, 8, 10, 15, 20, 25,
  30, 40, 50, 60 min, then every 15 min) with a beep and vibration when one is due. Water column shown live.
- Constant head run: volume per tap (default 50 L, remembers the last used), level held at top of casing or lower,
  optional volume run in before timing. Start once the head is steady, then one tap per IBC mark. Undo last tap.
  A second tap within 2 seconds is ignored. Live L/min and a steady check (last 4 intervals within +/-10%).
  "Stop run" records the time, then asks for any water added since the last tap.
- Depths in the readings can be corrected and any reading removed. The screen stays on while a run is open.
- No spreadsheet export yet.
- FIRESTORE RULES CHANGED: publish the new firestore.rules BEFORE uploading this version (adds the permTests
  collection). Until then the new tool shows a sync problem; the other tools are unaffected.
- Files changed: index.html, sw.js, firestore.rules, README.txt.

VERSION 4.5 CHANGES
- Falling/Constant Head tests: spreadsheet export from the project page (Email or Download spreadsheet).
  Two workbooks per project, in the South Saxmundham 10934 layout with formulas and graphs:
  * <Site>_<number>_Falling_Head_Tests.xlsx: one tab per ended falling head run ("BH101 5m Run 1").
    Depths converted to m bgl using the stick-up. t75 and t25 are worked out from the readings. The Hvorslev
    window (U15/U16) is picked by the app: first reading past h25 to first past h75. The sheet holds the start
    level plus 28 readings; the app warns on site when a run reaches that.
  * <Site>_<number>_Constant_Head_Tests.xlsx: a Summary tab plus one tab per ended constant head run
    ("BH101 5m CH"). Steady window (N19/N20) picked by the app: the last 4 full intervals. H allows for the
    water being held below the top of casing. The summary links to each tab and copies in the falling head k
    range for the same borehole and depth. Graphs move down when a test has a long table.
  * Change any window cell in Excel and everything recalculates. "Checked by" is left blank.
- Ended runs show the k value in the app (Hvorslev for falling head; Q / 5.5r·H for constant head).
- New files: permxl.js (fills the templates), PERM_FH_template.xlsx, PERM_CH_template.xlsx.
  The templates were made from the South Saxmundham workbooks with the data cleared. To change the layout,
  edit the "Model" tab in a template (keep the cell positions the same) and upload it over the old one.
- Files changed: index.html, sw.js, README.txt. No Firestore rule changes are needed for this version.

VERSION 4.5.1 CHANGES
- Vehicles month board on phones: the "Dec 2026" box in the top-left corner could slide over the top bar
  (and the Back button) when scrolling. The board now always stays underneath the top bar.
- Vehicle checks at take-out are now Glass, Screenwash, Tyres and Lights (GPS, Oil, Water and Brake fluid removed).
  The Journey records export has a column for each of the four. Older trips keep their old check names in
  "Check problem details".
- No Firestore rules change. Upload index.html, sw.js and vehicles.js together.

VERSION 4.5.2 CHANGES
- Vehicles month board on a phone or tablet: tapping a cell opens the same panel as the day view's "Several days":
  initials, AM / PM / EVE buttons and a "Several days" switch (From, To, skip weekends and bank holidays).
  A free cell starts with AM and PM selected (plus EVE if EVE was tapped); a booked cell starts with just that slot,
  so it can be changed or cleared. Other people's bookings in the other chosen slots are left alone and listed.
- Laptops (mouse) are unchanged: click, type, drag to select several, Delete, Ctrl+Z.
- No Firestore rules change. Upload index.html, sw.js and vehicles.js together.


VERSION 4.6 CHANGES
- Main page: Vehicles ("Tools for all staff") is now at the top for everyone, above the team's own tools.
- Off-road periods: on a vehicle's page, admins add an off-road period (from, to, optional reason). The vehicle
  can't be booked on those days (hatched on the month board, listed under "Not bookable here" in the day view).
  Anyone already booked in that period is listed straight away so the admin can tell them; their bookings stay on
  the board with a red outline, and their home screen says to book another vehicle. A stranded booking can be
  cleared (Delete on a laptop, tap on a phone). The "off road for now" switch in Edit vehicle still works as before.
- Temporary replacements: on a vehicle's page, admins add a replacement (name, registration, from, to) when the
  vehicle is in for repair and another one stands in. Bookings stay where they are and show as e.g.
  "Ford Fiesta AB12 CDE (for Kia Ceed)" on the board, day view and "Your bookings". The replacement is added as a
  vehicle of type "Replacement": it is taken out and returned in the app as usual, keeps its own mileage, and is in
  both exports (journeys say which vehicle it stood in for). It has no column of its own on the board.
  A replacement overrides an off-road period on the days it covers: those days stay bookable, and bookings on them
  get an amber outline ("will use the replacement") instead of red.
- Service due by miles: "Service in 300 miles" (from 500 miles before) and "Service overdue" now use the
  "Service due at" mileage as well as the date. The vehicle page shows the miles to go.
- No Firestore rules change. Upload index.html, sw.js and vehicles.js together.

VERSION 4.6.1 CHANGES
- Lease mileage limit: Edit vehicle has an optional "Lease mileage limit" (e.g. 80000). When the vehicle's latest
  mileage is within 5,000 miles of it, a "Lease limit: N miles left" notice shows on the Vehicles list and the
  vehicle page; past it, "Over lease limit by N miles". The vehicle page shows the limit and miles to go, and the
  Latest mileage export has "Lease limit" and "Miles left on lease" columns.
- No Firestore rules change. Upload index.html, sw.js, vehicles.js and README.txt together.

VERSION 4.6.2 CHANGES
- Vehicle checks: if any check is marked Problem when taking a vehicle out, the vehicle's page opens with a prompt
  to send a damage report (Report damage / Not now). The report is filled in from the check (what and the note,
  and whether it's safe to drive) so the driver only needs to add photos and save.
- Each reported problem on a vehicle's page now also has a "Report as damage" button.
- Double bookings: if someone's initials are on more than one vehicle for the same day and slot, the cells get a
  purple dashed outline on the month board and in the day view (with "PC is also booked on the …"), and "Your
  bookings" says "Also booked on another vehicle at the same time … Free one of them". Workboard vehicles are ignored.
- Several days now starts with AM, PM and EVE ticked (day view), and turning on Several days in the phone board's
  panel ticks all three. A single tapped day still starts with AM and PM.
- Admin section: the Admins list is now at the bottom, collapsed (tap "Admins (N)" to open it), like "Other
  teams' tools" on the main page.
- No Firestore rules change. Upload index.html, sw.js, vehicles.js and README.txt together.

VERSION 4.6.3 CHANGES
- Returning a vehicle with an end mileage LOWER than its start mileage is now allowed after a check ("If the
  dashboard really says…"), instead of being refused. This stops a mistyped start reading (e.g. an extra digit)
  blocking the return. The trip shows "Returned N miles lower than it started", its Miles is left blank, and the
  latest mileage becomes the reading entered, so the next trip starts from the right figure.
- Taking out at a mileage lower than the last recorded one still asks first, now with clearer wording.
- Either case flags the vehicle for admins: a "Mileage check" tag on the Vehicles list and a box on the vehicle's
  page with the details and a "Mark checked" button. The Journey records export has a new "Mileage check" column.
- No Firestore rules change. Upload index.html, sw.js, vehicles.js and README.txt together.

VERSION 4.6.4 CHANGES
- Taking out a vehicle that isn't booked, in the morning, now books it for the driver for AM and PM (only slots
  that are free), so the board shows it's out until the afternoon. Returning early still offers to free the rest.
  Taken out in the afternoon or evening: just that half-day, as before.
- The vehicle status says which slots are booked today, e.g. "Booked PM+EVE" (was "Booked today"). Unbooked
  vehicles still say "Available".
- Return notes (e.g. "Parked round the back") are now shown to the next driver: on the take-out screen ("Note from
  the last return") and as "Return note" on the vehicle's page, as well as in each trip and the Journey records
  export as before. The return screen says the note will be shown to the next person.
- No Firestore rules change. Upload index.html, sw.js, vehicles.js and README.txt together.

VERSION 4.6.5 CHANGES
- PM now runs until 17:30 (was 17:00) for the app's own timing: which half-day an unbooked take-out books, and
  what "the rest of today" means on an early return. AM is until 12:00; EVE from 17:30.
- "Your bookings": once you've taken out a vehicle booked for today, its "Take out" button becomes "Return".
- Only vehicles.js, index.html and sw.js (version) changed. No Firestore rules change.

VERSION 4.6.6 CHANGES
- Rolled back the 4.6.5 "Return" button in "Your bookings": it duplicated the Return button in the "You have out"
  box (which shows vehicles out with the signed-in account). The 4.6.5 PM-until-17:30 timing stays.
- Only vehicles.js, index.html and sw.js (version) changed. No Firestore rules change.

VERSION 4.7 CHANGES
- Gas monitoring: "Groundwater only" option. Shows just pipe height, depth to water, depth to base of well and notes;
  the other readings are tucked under "Gas readings (not needed)" (still editable) and are exported as nm.
- Set it on the project (Edit project > Readings at every hole), on a hole (its reading page > Readings at <hole>,
  every visit) or on a visit (Visit details > Readings this visit, every hole). Groundwater only applies if the visit
  or the hole says so; "Full gas" on a visit or hole overrides a groundwater-only project. Tap a choice again to clear it.
- Groundwater-only holes count as complete with the three well readings, show "GW only" in the visit list, and say
  "Groundwater only" in the spreadsheet comments (no pressure rise/fall note). Fresh air is marked not needed, and
  exported as nm, when every hole on the visit is groundwater only.
- New fields: projects.gasMode, projects.locations.<id>.readingMode, visits.readingMode. No Firestore rule changes.

VERSION 4.7.1 CHANGES
- Vehicle servicing: Edit vehicle's "Service due" date and "Service due at" miles are replaced by "Last service"
  (date), "Last service mileage" and "Service interval" (miles). The next service is due 12 months after the last
  service, or at last service mileage + interval, whichever comes first. "Service due …" shows from 2 weeks before
  that date or within 500 miles of that mileage; "Service overdue" after either. The vehicle page shows Last service,
  Service interval and Next service (with miles to go). Vehicles that still have the older "Service due" values keep
  using them until the new fields are filled in (the form shows what was set).
- Only vehicles.js, index.html and sw.js (version) changed. No Firestore rules change.

VERSION 4.7.2 CHANGES
- Vehicle page (admins): a collapsed "Past off-road periods and replacements (N)" list under Temporary replacements,
  each with Remove. Before, only current and future ones were listed, so past (e.g. test) ones stayed on the month
  board with no way to remove them in the app.
- A temporary replacement whose vehicle has been deleted from the database is now ignored on the board, day view,
  bookings and lists (it only appears in that admin list, to remove).
- Month board (and day view) order now matches the old Vehicle Board: Peugeot Expert MH74 JYV, MH74 JZA, Kia Ceed,
  Kia Sportage NBK, Kia Sportage LHM, Skoda Kodiaq, then any others by name. Admins can change it with the new
  optional "Month board position" in Edit vehicle (1 = first column).
- Vehicles home: the Workboard vehicles (Movanos, Hilux) are listed first; vehicles not in use stay at the bottom.
- Only vehicles.js, index.html and sw.js (version) changed. No Firestore rules change.

VERSION 4.7.3 CHANGES
- Vehicle servicing: new optional "Service interval (months)" in Edit vehicle (blank = 12). The next service is due
  that many months after the last service, or at last service mileage + interval miles, whichever comes first
  (e.g. 24 months for the two Movanos).
- Main page: new "Misc tools" section for everyone, with Field records moved into it from SI tools. Order: Tools for
  all staff (Vehicles), then the team's own tools, then Misc tools ("Other teams' tools" stays collapsed below).
- Files: index.html, sw.js, vehicles.js, README.txt. No Firestore rules change.
