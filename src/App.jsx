import { useState, useEffect, useCallback, useRef, useMemo, createContext, useContext } from "react";
import { MapContainer, TileLayer, CircleMarker, Popup, Tooltip, useMap, useMapEvents } from "react-leaflet";
import "leaflet/dist/leaflet.css";

const API = (import.meta.env.VITE_API_URL || "https://sitescan-backend-production-423e.up.railway.app") + "/api/v1";

// ─── BRAND COLORS ────────────────────────────────────────────────────────────
const C = {
  bg:        "#080f1a",   // near-black navy
  surface:   "#0c1524",  // card background
  surfaceHi: "#101d30",  // elevated card
  border:    "#1a2f50",  // subtle border
  borderHi:  "#1e3a64",  // hover border
  navy:      "#1e3a6e",  // deep navy
  blue:      "#4a9fd4",  // mid blue
  sky:       "#7ec8e3",  // sky blue (logo highlight)
  orange:    "#f0a030",  // orange accent (logo)
  orangeHi:  "#f7b84b",  // orange hover
  text:      "#e8f0fa",  // primary text
  textSub:   "#6b8aaa",  // secondary text
  textMuted: "#3d5a7a",  // muted
};

// ─── HELPERS ────────────────────────────────────────────────────────────────

const fmt$ = (v) => {
  if (!v) return "—";
  if (v >= 1e9) return `$${(v / 1e9).toFixed(1)}B`;
  if (v >= 1e6) return `$${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `$${(v / 1e3).toFixed(0)}K`;
  return `$${v.toLocaleString()}`;
};

// Returns { label, color } for how old a posted_date is, or null if unknown
function postedAge(dateStr) {
  if (!dateStr) return null;
  const days = Math.floor((Date.now() - new Date(dateStr)) / (1000 * 60 * 60 * 24));
  if (isNaN(days) || days < 0) return null;
  if (days === 0) return { label: "Today",          color: "#22c55e" };
  if (days === 1) return { label: "Yesterday",       color: "#22c55e" };
  if (days <= 7)  return { label: `${days}d ago`,    color: "#22c55e" };
  if (days <= 30) return { label: `${Math.ceil(days/7)}w ago`,  color: C.textSub };
  if (days <= 90) return { label: `${Math.ceil(days/30)}mo ago`, color: C.textMuted };
  return           { label: `${Math.ceil(days/30)}mo ago`,       color: "#3d4f5e" }; // very old, dim
}

const fmtEst = (v) => {
  if (!v) return null;
  if (v >= 1e6) return `~$${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `~$${(v / 1e3).toFixed(0)}K`;
  return `~$${v.toLocaleString()}`;
};

function buildValueMedians(projects) {
  const buckets = {};
  for (const p of projects) {
    if (!p.value || p.value <= 0) continue;
    const key = `${p.category || "unknown"}__${p.work_class || "unknown"}`;
    if (!buckets[key]) buckets[key] = [];
    buckets[key].push(p.value);
  }
  const medians = {};
  for (const [key, vals] of Object.entries(buckets)) {
    const sorted = [...vals].sort((a, b) => a - b);
    medians[key] = sorted[Math.floor(sorted.length / 2)];
  }
  return medians;
}

const fmtDate = (d) => {
  if (!d) return "—";
  return new Date(d).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
};

const matchColor = (s) => {
  if (s >= 90) return C.orange;
  if (s >= 75) return C.blue;
  if (s >= 60) return C.sky;
  if (s >= 45) return "#5b8fa8";
  return C.textMuted;
};

// Return a neighbourhood name from lat/lng using Charleston bounding boxes
function getNeighborhood(lat, lng) {
  if (!lat || !lng) return null;
  if (lat >= 32.755 && lat <= 32.810 && lng >= -79.975 && lng <= -79.900) return "Downtown";
  if (lat >= 32.730 && lat <= 32.790 && lng >= -80.075 && lng <= -79.970) return "West Ashley";
  if (lat >= 32.700 && lat <= 32.762 && lng >= -80.005 && lng <= -79.910) return "James Island";
  if (lat >= 32.830 && lat <= 32.960 && lng >= -80.110 && lng <= -79.870) return "North Charleston";
  if (lat >= 32.775 && lat <= 32.920 && lng >= -79.910 && lng <= -79.730) return "Mt Pleasant";
  if (lat >= 32.620 && lat <= 32.740 && lng >= -80.130 && lng <= -79.940) return "Johns Island";
  if (lat >= 32.835 && lat <= 32.880 && lng >= -79.935 && lng <= -79.865) return "Daniel Island";
  if (lat >= 32.640 && lat <= 32.680 && lng >= -79.975 && lng <= -79.920) return "Folly Beach";
  return null;
}

// Strip trailing city/state from a raw address string
function cleanAddress(address) {
  if (!address) return null;
  return address
    .replace(/,?\s*charleston,?\s*sc\b.*$/i, "")
    .replace(/,?\s*south carolina\b.*$/i, "")
    .trim() || null;
}

// Group a sorted project list by normalised address.
// Returns an array of { address, displayAddress, lat, lng, projects[] } objects.
// Single-project "groups" are included — callers decide how to render them.
// Charleston permit helpers
function isSubpermit(project) {
  if (project.source_id !== "charleston-permits") return false;
  const text = `${project.title} ${project.description}`.toLowerCase();
  return text.includes("subpermit") || text.includes("sub-permit") || text.includes("sub permit");
}

function getWorkClass(project) {
  if (project.source_id !== "charleston-permits") return null;
  // Description format: "description | work_class | permit_type"
  const parts = (project.description || "").split(" | ");
  if (parts.length >= 2) {
    const wc = parts[1].trim();
    if (wc) return wc;
  }
  return null;
}

// Generic permit descriptions that carry no useful info beyond the category
const _GENERIC_TITLE = /^(new construction|building permit|commercial|residential|renovation|tenant improvement|addition|alteration|remodel|repair|demolition|interior|exterior|miscellaneous|other)[\s.]*$/i;

function getDisplayTitle(project) {
  if (!project.title) return project.title;

  // For permit sources, strip the " — address" suffix the backend appends
  // (address is already shown in the location tag)
  const permitSources = new Set([
    "charleston-permits","north-charleston-permits","mt-pleasant-permits",
    "charlotte-permits","charlotte-land-dev",
  ]);
  let title = project.title;
  if (permitSources.has(project.source_id)) {
    title = title.split(" — ")[0].trim();
    // Strip internal permit-office prefixes that precede the real project description
    title = title.replace(/^(WILL\s+REQUIRE\s+GC\s+(INFO(?:RMATION)?)\s+BEFORE\s+ISSUANCE\s*[-=*]+\s*)/i, "").trim();
    title = title.replace(/^NEED\s+(CONTRACTOR\s+)?INFORMATION\s*:\s*/i, "").trim();
    title = title.replace(/^BAR\s+APP\s+REQUESTED\s*[–-]+\s*/i, "").trim();
    title = title.replace(/^\(still\s+need\s+to\s+create[^)]*\)\s*/i, "").trim();
    title = title.replace(/^BUILDING\s+\d+\s+/i, "").trim();
    title = title.replace(/^MASTER:\s*/i, "").trim();
    // Strip TRC/zoning/conditions boilerplate appended to the real project description
    title = title.replace(/[.*]?\s*(ZONING CONDITIONS|TRC CONDITIONS|TRC CONDITION|CONDITIONS:)[^]*/i, "").trim();
    title = title.replace(/\.\s*TRC[^]*$/i, "").trim();
    // Strip administrative suffixes
    title = title.replace(/\s*[.\s]*Fire\s+District\s*[-–]\s*ALT[\w-]+/i, "").trim();
    title = title.replace(/\s*\(Replaced\s+CA\w+\)/i, "").trim();
  }

  // Fall back to category+workclass only if the description is truly generic
  if (_GENERIC_TITLE.test(title)) {
    const wc = getWorkClass(project);
    const cat = project.category;
    if (cat && cat !== "residential") {
      const catLabel = cat.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
      return wc ? `${catLabel} — ${wc}` : catLabel;
    }
  }

  return title;
}

// Procurement boilerplate openers that add no useful info for a GC
const _BID_BOILERPLATE = /^(this is (a |an )?(combined synopsis|sources sought|pre-?solicitation|request for (proposal|quote|information)|rfp|rfq|rfi|notice of intent|amendment)|the (government|department|agency|city|county|state) is (requesting|seeking|issuing|soliciting)|synopsis\/solicitation|pre-solicitation notice|combined synopsis\/solicitation|notice type:|set-aside:|naics code:|product service code:|response date:|solicitation number:)/i;

function getDescText(project) {
  if (!project.description) return null;

  if (project.source_id === "charleston-permits") {
    const text = project.description.split(" | ")[0].trim();
    return text && text.length > 4 ? text : null;
  }

  // For bid sources: skip boilerplate opener sentences, show first meaningful content
  const BID_SOURCES = new Set(["sam-gov", "scbo", "charleston-city-bids", "charlotte-cip", "charlotte-ncdot"]);
  if (BID_SOURCES.has(project.source_id)) {
    // Split on sentence boundaries and skip boilerplate openers
    const sentences = project.description.split(/(?<=[.!?])\s+/);
    const meaningful = sentences.find(s => s.length > 20 && !_BID_BOILERPLATE.test(s.trim()));
    if (meaningful) {
      // Return first ~300 chars of useful content
      return meaningful.length > 300 ? meaningful.slice(0, 297) + "…" : meaningful;
    }
    // Fall back to first 300 chars if no clean sentence found
    return project.description.slice(0, 300) + (project.description.length > 300 ? "…" : "");
  }

  return project.description.length > 4 ? project.description : null;
}

// Category priority for picking the most informative permit from a group
const _CAT_PRIORITY = [
  "office", "hotel", "multi-family", "restaurant", "industrial",
  "institutional", "retail", "mixed-use", "commercial",
  "structural", "masonry", "historic-restoration", "government",
];

function getPrimaryPermit(projects) {
  const withValue = [...projects].sort((a, b) => (b.value || 0) - (a.value || 0));
  if (withValue[0]?.value) return withValue[0];
  return [...projects].sort((a, b) => {
    const ai = _CAT_PRIORITY.indexOf(a.category);
    const bi = _CAT_PRIORITY.indexOf(b.category);
    return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
  })[0];
}

function groupByAddress(projects) {
  const order = [];
  const map = new Map();

  for (const p of projects) {
    const raw = (p.address || "").trim();
    const key = raw.toUpperCase().replace(/\s+/g, " ");
    if (key.length > 3) {
      if (map.has(key)) {
        map.get(key).projects.push(p);
      } else {
        const grp = { address: key, displayAddress: raw, lat: p.latitude, lng: p.longitude, projects: [p] };
        map.set(key, grp);
        order.push(grp);
      }
    } else {
      // No usable address — treat as its own group with null address
      order.push({ address: null, displayAddress: null, lat: p.latitude, lng: p.longitude, projects: [p] });
    }
  }
  return order;
}

// Group address-groups that share the same normalized title + source into one
// card, so multi-building phased permits don't flood the feed.
function groupByTitle(addressGroups) {
  const order = [];
  const map = new Map();
  for (const grp of addressGroups) {
    const primary = getPrimaryPermit(grp.projects);
    const title = (getDisplayTitle(primary) || primary.title || "").toLowerCase().trim().replace(/\s+/g, " ");
    const key = `${primary.source_id}||${title}`;
    if (map.has(key)) {
      const existing = map.get(key);
      existing.projects = [...existing.projects, ...grp.projects];
      existing.phaseCount += 1;
    } else {
      const sg = { ...grp, phaseCount: 1 };
      map.set(key, sg);
      order.push(sg);
    }
  }
  return order;
}

// ─── PARCEL OPPORTUNITY HELPERS ───────────────────────────────────────────────

// Score 0–100: how underimproved is this parcel relative to its land value?
// Vacant land = 100 (max opportunity), full build = ~5. Mirrors backend opportunity_score.
function parcelOppScore(props) {
  const genuse = (props.GENUSE || "").toLowerCase();
  if (genuse.includes("undevelopable")) return 3;

  const land = parseFloat(props.LAND_APPR) || 0;
  const imp  = parseFloat(props.IMP_APPR)  || 0;

  if (land === 0 && imp === 0) return props.EXEMPT ? 100 : 50;   // exempt lot: nothing built, just not assessed
  if (imp === 0)  return 100;               // vacant land → maximum opportunity
  if (land === 0) return 15;               // improvements only, no land value recorded

  const impRatio = imp / (land + imp);
  return Math.max(3, Math.round((1 - impRatio) * 100));
}

// v3 analyses: zoning fit per scenario, the assumptions behind each pro forma, and City zoning.
const ZONING_FIT_LABELS = {
  by_right:       { label: "By right",       color: "#4caf7a" },
  needs_approval: { label: "Needs approval", color: "#f0a030" },
  not_allowed:    { label: "Not allowed",    color: "#e0605a" },
};

function assumptionsLine(a) {
  if (!a || !a.gross_sf) return null;
  const parts = [`${Number(a.gross_sf).toLocaleString()} GSF`];
  if (a.units) parts.push(`${a.units} ${a.unit_label || "units"}`);
  if (a.hard_cost_psf) parts.push(`$${Number(a.hard_cost_psf).toLocaleString()}/SF hard`);
  if (a.soft_cost_pct != null) {
    const pct = Number(a.soft_cost_pct) > 1 ? Number(a.soft_cost_pct) : Number(a.soft_cost_pct) * 100;
    parts.push(`${Math.round(pct)}% soft`);
  }
  if (a.build_months) parts.push(`${a.build_months}-mo build`);
  if (String(a.exit).toLowerCase() === "sell" && a.sale_price_psf) {
    parts.push(`${Number(a.saleable_sf || 0).toLocaleString()} SF sold at $${Number(a.sale_price_psf).toLocaleString()}/SF`);
  }
  return parts.join(" · ");
}

// "Pencils if …": what each key input would have to be for profit on cost to reach the threshold.
function breakevenLines(pf, threshold = 0.15) {
  const be = pf?.breakeven;
  if (!be) return [];
  const pct = (x) => `${x > 0 ? "+" : ""}${Math.round(x * 100)}%`;
  const out = [];
  if (pf.exit === "sell" && be.sale_price_psf) {
    out.push(`sale price reaches $${be.sale_price_psf.toLocaleString()}/SF (${pct(be.sale_price_change_pct)})`);
  }
  if (pf.exit !== "sell" && be.stabilized_noi) {
    out.push(`NOI reaches ${fmt$(be.stabilized_noi)} (${pct(be.noi_change_pct)})`);
    if (be.exit_cap_rate >= 3) out.push(`exit cap rate is ${be.exit_cap_rate}% or lower`);   // below 3% isn't a real market
  }
  if (be.max_land_cost) out.push(`land costs ${fmt$(be.max_land_cost)} or less`);
  else out.push("no land price works on its own");
  if (be.max_hard_cost_psf) out.push(`hard cost is $${be.max_hard_cost_psf}/SF or less`);
  const lead = pf.pencils ? `Clears ${Math.round(threshold * 100)}% as long as` : `Reaches ${Math.round(threshold * 100)}% profit on cost if`;
  return [`${lead} ${out.join("; or ")}.`,
    be.rate_plus_1pt_profit_on_cost != null
      ? `Each +1 point on the construction loan rate moves profit on cost to ${Math.round(be.rate_plus_1pt_profit_on_cost * 100)}%.`
      : null].filter(Boolean);
}

function zoningSummary(z) {
  if (!z) return null;
  const parts = [];
  if (z.base_zoning) parts.push(z.base_zoning);
  if (z.height_district) parts.push(/^stor/i.test(z.height_type || "") ? `${z.height_district}-story height district` : `height district ${z.height_district}`);
  parts.push(z.accommodations_overlay ? `Accommodations Overlay ${z.accommodations_overlay}` : "no Accommodations Overlay");
  if (z.old_and_historic) parts.push("Old & Historic District (BAR)");
  return parts.join(" · ");
}

// Analyses made with the parcel's public records (city board items, research notes) carry
// `filings`, and may price the project as filed in one scenario marked `as_proposed`.
const AS_PROPOSED_COLOR = "#2dd4bf";

// Filing dates are calendar days ("2026-04-08"). new Date() reads that as UTC midnight,
// which shows as the day before in US time zones, so build the date from its parts.
function fmtCalendarDay(day) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(day || "");
  if (!m) return "—";
  return new Date(+m[1], +m[2] - 1, +m[3]).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

// Why a stored estimate should be re-run, most important reason first; null if it's current.
function analysisRerunReason(data) {
  if (Number(data.version) < 4) {
    return "This estimate was made before build-to-sell and “if rezoned” scenarios were added; its numbers now include financing.";
  }
  if (data.filings_changed) {
    return data.filings
      ? "New public records have been added for the project on this parcel since this estimate was made."
      : "A project is on file with the city for this parcel, and this estimate was made without it, so none of the scenarios below is the project as filed.";
  }
  if (!data.rezoning_checked) return "This estimate was made before “if rezoned” scenarios were added.";
  return null;
}

function FiledProject({ filings }) {
  const [showAll, setShowAll] = useState(false);
  const project = filings?.project;
  if (!project) return null;
  const items = filings.items || [];
  const shown = showAll ? items : items.slice(0, 3);
  const count = filings.count || items.length;
  return (
    <div style={{ marginBottom: 14, background: C.surfaceHi, border: `1px solid ${AS_PROPOSED_COLOR}55`, borderRadius: 10, padding: "12px 16px" }}>
      <div style={{ fontSize: 13, color: C.text, lineHeight: 1.5 }}>
        <span style={{ fontWeight: 700 }}>📋 On file with the city: {project.title || "a project on this parcel"}</span>
        <span style={{ color: C.textSub }}>
          {" "}· {GC_STAGE_LABELS[project.stage] || "In review"} · {count} public record{count === 1 ? "" : "s"}
        </span>
      </div>
      {filings.multi_parcel && (
        <div style={{ marginTop: 4, fontSize: 12, color: C.textSub, lineHeight: 1.5 }}>
          The city filings cover {filings.parcels?.length || "several"} parcels, so the project isn’t priced as a scenario on this parcel alone.
        </div>
      )}
      <div style={{ marginTop: 6 }}>
        {shown.map((f, i) => (
          <div key={i} style={{ display: "flex", gap: 10, fontSize: 12, padding: "2px 0", flexWrap: "wrap" }}>
            <span style={{ color: C.textMuted, width: 92, flexShrink: 0 }}>{fmtCalendarDay(f.date)}</span>
            <span style={{ color: C.textSub, flex: 1, minWidth: 160 }}>
              {f.url
                ? <a href={f.url} target="_blank" rel="noopener noreferrer" style={{ color: C.textSub }}>{f.title || f.label}</a>
                : (f.title || f.label)}
              <span style={{ color: C.textMuted }}> · {f.label}</span>
            </span>
          </div>
        ))}
      </div>
      {items.length > 3 && (
        <button style={{ ...homeLinkBtn, fontSize: 11 }} onClick={() => setShowAll((v) => !v)}>
          {showAll ? "Show fewer" : `Show all ${items.length} records`}
        </button>
      )}
    </div>
  );
}

function parcelColor(score) {
  if (score >= 80) return "#f0a030";  // orange — vacant/underbuilt
  if (score >= 55) return "#7ec8e3";  // sky   — mixed
  if (score >= 30) return "#4a90d9";  // blue  — moderate build
  return "#3a5f85";                   // slate — fully developed (visible on dark map)
}


function getPolygonCentroid(geometry) {
  if (geometry?.type === "Point") return geometry.coordinates;
  const rings = geometry.type === "Polygon" ? geometry.coordinates :
    geometry.type === "MultiPolygon" ? geometry.coordinates[0] : [];
  const coords = (rings[0] || []);
  if (!coords.length) return [0, 0];
  const sum = coords.reduce((a, c) => [a[0] + c[0], a[1] + c[1]], [0, 0]);
  return [sum[0] / coords.length, sum[1] / coords.length];
}

function parcelToProject(feat) {
  const p = feat.properties;
  const [lng, lat] = getPolygonCentroid(feat.geometry);
  const addr = [p.HOUSE, p.STREET].filter(Boolean).join(" ");
  const score = parcelOppScore(p);
  const imp = parseFloat(p.IMP_APPR) || 0;
  // County class codes: 952 vacant commercial lot, 910 commercial development acreage,
  // 460 parking lot, 905 vacant residential lot (fetched only for tax-exempt owners).
  const base = p.CLASS_CODE === "910" ? "Commercial development acreage"
    : p.CLASS_CODE === "460" ? "Surface parking lot"
    : p.CLASS_CODE === "905" ? "Vacant lot"
    : p.CLASS_CODE === "952" || imp === 0 ? "Vacant commercial lot"
    : "Underimproved commercial parcel";
  const title = p.UNASSESSED ? `${base} · not yet assessed` : p.EXEMPT ? `${base} · tax-exempt owner` : base;
  return {
    id: `parcel-${p.TMS || p.PARCELID}`,
    source_id: "parcel-opportunity",
    external_id: p.TMS,
    title,
    description: title,
    address: addr,
    latitude: lat,
    longitude: lng,
    value: p.LAND_APPR || p.APPRVAL || p.LAND_EST || null,
    exempt: !!p.EXEMPT,
    land_est: parseFloat(p.LAND_EST) || null,
    category: "commercial",
    // Rounding can reach 100% even with a small building on the lot.
    opp_score: imp > 0 ? Math.min(score, 99) : score,
    land_value: parseFloat(p.LAND_APPR) || null,
    imp_value: imp,
    city: p.CITY || "",
    acres: parseFloat(p.GISACRES) || null,
    parcel_props: p,
    status: "Opportunities",
    posted_date: null,
    is_active: true,
    work_class: null,
    contractor: p.OWNER || "",
    owner_label: p.OWNER_LABEL || "",
    owner_type_label: p.OWNER_TYPE_LABEL || "",
    notes: p.NOTES || "",
    permit_number: p.TMS || "",
    source_url: "",
    agency: "",
  };
}

const catIcons = {
  "historic-restoration": "🏛️",
  masonry: "🧱",
  structural: "🏗️",
  government: "⚖️",
  commercial: "🏢",
  hotel: "🏨",
  "multi-family": "🏘️",
  "mixed-use": "🏙️",
  office: "🖥️",
  restaurant: "🍽️",
  retail: "🛍️",
  industrial: "🏭",
  institutional: "🏫",
};

const sourceLabels = {
  "sam-gov": "SAM.gov",
  "charleston-permits": "CHS Permits",
  "north-charleston-permits": "N. Charleston",
  "mt-pleasant-permits": "Mt. Pleasant",
  scbo: "SCBO",
  "charleston-city-bids": "CHS Bids",
  "charlotte-permits": "Charlotte",
  "charlotte-land-dev": "CLT Land Dev",
  "charlotte-cip": "CLT CIP",
  "charlotte-ncdot": "CLT NCDOT",
  "parcel-opportunity": "Opportunity",
};

const sourceColors = {
  "charleston-permits":        C.orange,
  "north-charleston-permits":  C.orange,
  "mt-pleasant-permits":       C.orange,
  "charlotte-permits":         C.orange,
  "charlotte-land-dev":        C.orange,
  "sam-gov":                   C.blue,
  "scbo":                      C.blue,
  "charleston-city-bids":      C.blue,
  "charlotte-cip":             C.sky,
  "charlotte-ncdot":           C.sky,
  "parcel-opportunity":        "#22c55e",
};

const statusColors = {
  Open: C.orange,
  Active: C.orange,
  "Accepting Bids": C.sky,
  Closed: C.textMuted,
  Issued: C.blue,
  Finaled: C.textMuted,
  "In Review": "#c9943a",
  Opportunities: "#22c55e",
};

// Sign-in token. Falls back to memory when the browser blocks storage
// (private modes, strict settings), so the app still works for that visit.
let memoryToken = null;
function getToken() {
  try { return localStorage.getItem("sitescan_token"); } catch { return memoryToken; }
}
function setToken(token) {
  memoryToken = token;
  try { localStorage.setItem("sitescan_token", token); } catch { /* memory only */ }
}
function clearToken() {
  memoryToken = null;
  try { localStorage.removeItem("sitescan_token"); } catch { /* nothing stored */ }
}

async function api(path, opts = {}) {
  const token = getToken();
  const headers = { "Content-Type": "application/json", ...opts.headers };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  const res = await fetch(`${API}${path}`, { ...opts, headers });
  if (res.status === 401) {
    clearToken();
    window.location.reload();
  }
  return res.json();
}

// For writes that need the error message (and DELETEs that return no body).
async function apiSend(path, method, body) {
  const token = getToken();
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) {
    const d = data?.detail;
    throw new Error(typeof d === "string" ? d : Array.isArray(d) ? d.map((x) => x.msg).join("; ") : "Couldn't save. Try again.");
  }
  return data;
}

// True for admins (ADMIN_EMAILS); turns on the edit controls on contractor pages.
const AdminContext = createContext(false);

// ─── AUTH SCREEN ────────────────────────────────────────────────────────────

function AuthScreen({ onAuth }) {
  const [mode, setMode] = useState("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const submit = async (e) => {
    e.preventDefault();
    setError("");
    setLoading(true);
    try {
      const body = mode === "register"
        ? { email, password, full_name: name, company: "" }
        : { email, password };
      const data = await api(`/auth/${mode}`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      if (data.access_token) {
        setToken(data.access_token);
        onAuth(data.access_token);
      } else {
        setError(data.detail || "Auth failed");
      }
    } catch (err) {
      setError("Connection failed — is the server running?");
    }
    setLoading(false);
  };

  return (
    <div style={styles.authWrap}>
      <style>{`
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body { background: ${C.bg}; }
        @import url('https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;600;700;800&display=swap');
      `}</style>
      <div style={styles.authCard}>
        <div style={styles.authLogo}>
          <span style={{ fontSize: 32, fontWeight: 800, color: C.text, fontFamily: "'DM Sans', sans-serif", letterSpacing: -1 }}>
            Ya
          </span>
          <span style={{ fontSize: 32, fontWeight: 800, color: C.orange, fontFamily: "'DM Sans', sans-serif", letterSpacing: -1 }}>
            bodle
          </span>
        </div>
        <p style={{ color: C.textSub, fontSize: 12, marginBottom: 28, textAlign: "center", letterSpacing: "0.05em", textTransform: "uppercase" }}>
          development opportunity intelligence
        </p>
        <div style={styles.authTabs}>
          <button
            style={{ ...styles.authTab, ...(mode === "login" ? styles.authTabActive : {}) }}
            onClick={() => setMode("login")}
          >
            Sign In
          </button>
          <button
            style={{ ...styles.authTab, ...(mode === "register" ? styles.authTabActive : {}) }}
            onClick={() => setMode("register")}
          >
            Register
          </button>
        </div>
        {error && <div style={styles.authError}>{error}</div>}
        <div>
          {mode === "register" && (
            <input
              style={styles.input}
              placeholder="Full name"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          )}
          <input
            style={styles.input}
            placeholder="Email"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          <input
            style={styles.input}
            placeholder="Password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && submit(e)}
          />
          <button style={styles.authBtn} onClick={submit} disabled={loading}>
            {loading ? "..." : mode === "login" ? "Sign In" : "Create Account"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── STATUS PILL ────────────────────────────────────────────────────────────

function StatusPill({ status }) {
  const c = statusColors[status] || "#6b7280";
  return (
    <span
      style={{
        fontSize: 10,
        fontWeight: 700,
        textTransform: "uppercase",
        letterSpacing: "0.06em",
        color: c,
        background: `${c}15`,
        border: `1px solid ${c}30`,
        borderRadius: 4,
        padding: "2px 8px",
      }}
    >
      {status}
    </span>
  );
}

// ─── PROJECT ROW ────────────────────────────────────────────────────────────

// Hide-card button. Shown on hover/focus with a mouse; always visible on touch
// screens (see .card-dismiss rules in the app stylesheet).
function DismissButton({ onDismiss, label = "Hide this project" }) {
  return (
    <button
      className="card-dismiss"
      onClick={(e) => { e.stopPropagation(); onDismiss(); }}
      title={label}
      aria-label={label}
    >
      ✕
    </button>
  );
}

// ─── PROJECT CARD ─────────────────────────────────────────────────────────────
// One card per project (address group). Shows the most informative permit.

function ProjectCard({ group, onSave, savedIds, animDelay, onDismiss, valueMedians = {}, footer = null, missingValueLabel = null }) {
  const { lat, lng, projects } = group;
  const [expanded, setExpanded] = useState(false);

  const primary = getPrimaryPermit(projects);
  const displayTitle = getDisplayTitle(primary);
  const workClass = getWorkClass(primary);
  const hood = getNeighborhood(lat, lng);
  const maxValue = Math.max(...projects.map((p) => p.value || 0)) || null;
  const estValue = !maxValue
    ? valueMedians[`${primary.category || "unknown"}__${primary.work_class || "unknown"}`] || null
    : null;
  const isSaved = savedIds.has(primary.id);
  const descText = getDescText(primary);

  // Location: neighborhood for CHS permits, else agency/location
  const locationTag = primary.source_id === "charleston-permits"
    ? hood
    : primary.location || hood;

  // Deadline urgency
  const deadlineTag = (() => {
    if (!primary.deadline) return null;
    const days = Math.ceil((new Date(primary.deadline) - Date.now()) / (1000 * 60 * 60 * 24));
    if (days < 0) return null; // already passed
    if (days <= 7)  return { label: days === 0 ? "Due today" : `Due in ${days}d`, color: "#ef4444" };
    if (days <= 30) return { label: `Due in ${days}d`, color: "#f59e0b" };
    return null; // far out, not urgent enough to surface
  })();

  return (
    <div style={{ marginBottom: 6, animation: `fadeIn 0.3s ease ${animDelay}s both` }}>
      <div
        className="card-row"
        onClick={() => setExpanded(!expanded)}
        style={{ ...styles.projectRow, borderLeft: `3px solid ${(maxValue || estValue) ? (sourceColors[primary.source_id] || C.border) : C.border}`, position: "relative", opacity: (maxValue || estValue) ? 1 : 0.65 }}
      >
        <DismissButton onDismiss={() => onDismiss(primary.id)} />
        <div className="project-header" style={styles.projectHeader}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={styles.projectTitle}>
              <span style={{ marginRight: 8 }}>{catIcons[primary.category] || "📋"}</span>
              {displayTitle}
            </div>
            <div style={styles.projectMeta}>
              {primary.category && (
                <span style={{
                  fontSize: 10, fontWeight: 700, padding: "1px 7px", borderRadius: 3,
                  background: `${C.blue}18`, color: C.blue, textTransform: "capitalize",
                  letterSpacing: "0.03em", flexShrink: 0,
                }}>
                  {primary.category.replace(/-/g, " ")}
                </span>
              )}
              {workClass && (
                <span style={{
                  marginLeft: 5, fontSize: 10, fontWeight: 700, padding: "1px 7px", borderRadius: 3,
                  background: "#ffffff0a", color: C.textMuted, textTransform: "capitalize",
                  letterSpacing: "0.03em", flexShrink: 0,
                }}>
                  {workClass}
                </span>
              )}
              {locationTag && (
                <span style={{ marginLeft: 10, color: C.textSub }}>{locationTag}</span>
              )}
              {primary.contractor && (() => {
                const names = primary.contractor.split("|").map(s => s.trim()).filter(Boolean);
                const shown = names.slice(0, 2);
                const extra = names.length - shown.length;
                return (
                  <span style={{ marginLeft: 12, color: C.textMuted }}>
                    👷 {shown.join(", ")}{extra > 0 ? ` +${extra} more` : ""}
                  </span>
                );
              })()}
              {primary.agency && (
                <span style={{ marginLeft: locationTag ? 12 : 0, color: C.textSub }}>
                  🏢 {primary.agency.split("|")[0]}
                </span>
              )}
              <span style={{ marginLeft: 8 }}>
                <span style={{
                  fontSize: 10, padding: "1px 7px", borderRadius: 3,
                  background: `${sourceColors[primary.source_id] || "#ffffff"}0f`,
                  color: sourceColors[primary.source_id] || "#666",
                  fontWeight: 600, letterSpacing: "0.02em",
                }}>
                  {sourceLabels[primary.source_id] || primary.source_id}
                </span>
              </span>
              {(() => { const age = postedAge(primary.posted_date); return age ? (
                <span style={{ marginLeft: 8, fontSize: 11, color: age.color, whiteSpace: "nowrap" }}>
                  {age.label}
                </span>
              ) : null; })()}
            </div>
          </div>
          <div className="project-header-side" style={{ display: "flex", alignItems: "center", gap: 12, flexShrink: 0 }}>
            {deadlineTag && (
              <span style={{
                fontSize: 11, fontWeight: 700, padding: "2px 8px", borderRadius: 4,
                background: `${deadlineTag.color}20`, color: deadlineTag.color,
                border: `1px solid ${deadlineTag.color}40`, whiteSpace: "nowrap",
              }}>
                ⏱ {deadlineTag.label}
              </span>
            )}
            <div style={{ textAlign: "right" }}>
              {maxValue ? (
                <div style={{ color: C.orange, fontWeight: 700, fontSize: 14, fontFamily: "'JetBrains Mono', monospace", whiteSpace: "nowrap" }}>
                  {fmt$(maxValue)}
                </div>
              ) : estValue ? (
                <div style={{ color: C.textMuted, fontWeight: 400, fontSize: 13, fontFamily: "'JetBrains Mono', monospace", whiteSpace: "nowrap" }}
                  title="Estimated from similar projects">
                  {fmtEst(estValue)}
                </div>
              ) : missingValueLabel ? (
                <div style={{ color: C.textMuted, fontWeight: 400, fontSize: 12, whiteSpace: "nowrap" }}
                  title="The solicitation does not list a contract value">
                  {missingValueLabel}
                </div>
              ) : (
                <div style={{ color: C.textMuted, fontWeight: 400, fontSize: 14, fontFamily: "'JetBrains Mono', monospace" }}>—</div>
              )}
            </div>
            <div style={{ width: 110, display: "flex", justifyContent: "flex-end" }}>
              <StatusPill status={primary.status} />
            </div>
          </div>
        </div>
        {footer}

        {expanded && (
          <div style={styles.projectExpanded}>
            {descText && (
              <div style={{ marginBottom: 16 }}>
                <div style={styles.detailLabel}>Description</div>
                <div style={{ color: "#aaa", fontSize: 13, lineHeight: 1.6 }}>{descText}</div>
              </div>
            )}
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 16, marginBottom: 16 }}>
              <div>
                <div style={styles.detailLabel}>Posted</div>
                <div style={styles.detailValue}>{fmtDate(primary.posted_date)}</div>
              </div>
              {primary.deadline && (
                <div>
                  <div style={styles.detailLabel}>Deadline</div>
                  <div style={styles.detailValue}>{fmtDate(primary.deadline)}</div>
                </div>
              )}
              {primary.permit_number && (
                <div>
                  <div style={styles.detailLabel}>Permit #</div>
                  <div style={styles.detailValue}>{primary.permit_number}</div>
                </div>
              )}
              {primary.solicitation_number && (
                <div>
                  <div style={styles.detailLabel}>Solicitation #</div>
                  <div style={styles.detailValue}>{primary.solicitation_number}</div>
                </div>
              )}
              {primary.contractor && (
                <div>
                  <div style={styles.detailLabel}>Contractor</div>
                  <div style={styles.detailValue}>{primary.contractor}</div>
                </div>
              )}
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              {primary.source_url && (
                <a href={primary.source_url} target="_blank" rel="noopener"
                  style={styles.linkBtn} onClick={(e) => e.stopPropagation()}>
                  View Source →
                </a>
              )}
              {!isSaved && (
                <button style={styles.saveBtn}
                  onClick={(e) => { e.stopPropagation(); onSave(primary.id); }}>
                  ★ Save
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}


// ─── STATS BAR ──────────────────────────────────────────────────────────────

function StatsBar({ stats }) {
  if (!stats) return null;
  return (
    <div className="stats-grid">
      <div style={{ ...styles.statBox, borderLeft: `3px solid ${C.blue}` }}>
        <div style={styles.statNumber}>{stats.total_projects}</div>
        <div style={styles.statLabel}>Active Permits</div>
      </div>
      <div style={{ ...styles.statBox, borderLeft: `3px solid ${C.orange}` }}>
        <div style={{ ...styles.statNumber, color: C.orange }}>{fmt$(stats.total_pipeline_value)}</div>
        <div style={styles.statLabel}>Pipeline Value</div>
      </div>
      <div style={{ ...styles.statBox, borderLeft: `3px solid ${C.sky}` }}>
        <div style={{ ...styles.statNumber, color: C.sky }}>{stats.new_this_week}</div>
        <div style={styles.statLabel}>New This Week</div>
      </div>
    </div>
  );
}

// ─── PROFILE TAB ────────────────────────────────────────────────────────────

const ALL_CATEGORIES = [
  { id: "healthcare", label: "Healthcare" },
  { id: "education", label: "Education" },
  { id: "government", label: "Government" },
  { id: "institutional", label: "Institutional" },
  { id: "office", label: "Office" },
  { id: "retail", label: "Retail" },
  { id: "restaurant", label: "Restaurant" },
  { id: "hotel", label: "Hotel" },
  { id: "multi-family", label: "Multi-Family" },
  { id: "mixed-use", label: "Mixed Use" },
  { id: "industrial", label: "Industrial" },
  { id: "renovation", label: "Renovation" },
  { id: "historic-restoration", label: "Historic Restoration" },
  { id: "commercial", label: "Commercial" },
  { id: "other", label: "Other" },
];
const ALL_STATUSES = ["Applied", "Open", "Active", "Accepting Bids", "Issued", "In Review", "Under Review", "Finaled", "Opportunities"];
const ALL_SOURCES = [
  { id: "sam-gov", label: "SAM.gov" },
  { id: "charleston-permits", label: "CHS Permits" },
  { id: "north-charleston-permits", label: "N. Charleston" },
  { id: "mt-pleasant-permits", label: "Mt. Pleasant" },
  { id: "scbo", label: "SCBO" },
  { id: "charleston-city-bids", label: "CHS City Bids" },
  { id: "charlotte-permits", label: "Charlotte" },
  { id: "charlotte-land-dev", label: "CLT Land Dev" },
  { id: "charlotte-cip", label: "CLT CIP" },
  { id: "charlotte-ncdot", label: "CLT NCDOT" },
];
const CLIENT_TYPES = [
  { id: "developer",    label: "Developer" },
  { id: "government",   label: "Government" },
  { id: "higher-ed",    label: "Higher Ed" },
  { id: "broker",       label: "Broker" },
  { id: "multi-family", label: "Multi Family" },
];
const CLIENT_TYPE_SOURCES = {
  developer:  new Set(["charleston-permits","north-charleston-permits","mt-pleasant-permits","charlotte-permits","charlotte-land-dev","parcel-opportunity"]),
  government: new Set(["sam-gov","scbo","charleston-city-bids","charlotte-cip","charlotte-ncdot"]),
};
const CLIENT_TYPE_CATEGORIES = {
  "higher-ed":    new Set(["institutional","healthcare","education"]),
  broker:         new Set(["commercial","office","retail","renovation"]),
  "multi-family": new Set(["multi-family","mixed-use"]),
};
function projectMatchesClientTypes(project, clientTypes) {
  if (!clientTypes.length) return true;
  return clientTypes.some(ct =>
    CLIENT_TYPE_SOURCES[ct]?.has(project.source_id) ||
    CLIENT_TYPE_CATEGORIES[ct]?.has(project.category)
  );
}

// Trade-only permit categories — subcontractor pulls, not GC-level projects.
// Excluded from the default feed; shown only when explicitly filtered for.
const TRADE_CATEGORIES = new Set([
  "fire-sprinkler", "electrical", "plumbing", "mechanical", "painting", "roofing", "structural",
]);

// Civil/infrastructure and sub-permit titles to exclude from the default GC feed.
const CIVIL_INFRA_RE = /\b(culvert|resurfacing|road\s+(resurface|widening|repair|improvement)|highway\s+construction|roundabout|bridge\s+(repair|replacement|construction|project)|pavement\s+(marking|replacement)|traffic\s+signal|water\s+main|sewer\s+main|utility\s+(relocation|undergrounding))\b|^(phasing\s+permit|phased\s+permit|phasing\s+floor\s+\d+|level\s+\d+[-–\s]|parking\s+garage\s+for\s|roof\s+permit\s+for\s|overall\s+master\s+permit|master\s+permit\s+for\s|retail\s+floor\s+[\d.]+|leasing\s+office\b|an?\s+internal\s+parking\s+garage|hotel\s+rooms\s+level\s+\d+|pool\s+area\s+and\s|test\s+permit|this\s+permit\s+to\s+serve\s+for|mockup\s+panel\s+for|site\s+i?o?mprovements?\s*[-–])/i;

// Lowcountry region filtering
const LOWCOUNTRY_RE = /\b(charleston|mt\.?\s*pleasant|mount\s+pleasant|goose\s+creek|summerville|hanahan|isle\s+of\s+palms|sullivan'?s\s+island|james\s+island|johns\s+island|daniel\s+island|folly\s+beach|ladson|moncks\s+corner|berkeley\s+county|dorchester\s+county|north\s+charleston|seabrook|kiawah)\b/i;
const LOWCOUNTRY_PERMIT_SOURCES = new Set([
  "charleston-permits", "north-charleston-permits", "mt-pleasant-permits", "charleston-city-bids",
]);
const PERMIT_SOURCES = new Set([
  "charleston-permits", "north-charleston-permits", "mt-pleasant-permits",
  "charlotte-permits", "charlotte-land-dev",
]);
const THREE_YEARS_MS = 3 * 365 * 24 * 60 * 60 * 1000;
const CHARLOTTE_SOURCES = new Set([
  "charlotte-permits", "charlotte-land-dev", "charlotte-cip", "charlotte-ncdot",
]);
function projectInLowcountry(project) {
  if (LOWCOUNTRY_PERMIT_SOURCES.has(project.source_id)) return true;
  if (CHARLOTTE_SOURCES.has(project.source_id)) return false;
  const text = `${project.title || ""} ${project.description || ""}`;
  return LOWCOUNTRY_RE.test(text);
}

function ProfileTab({ lastScanAt, onScan }) {
  const [defaults, setDefaults] = useState({ clientTypes: [], minValue: 0, categories: [], statuses: [] });
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState("");
  const [scanning, setScanning] = useState(false);
  const [scanMsg, setScanMsg] = useState("");
  const [connTesting, setConnTesting] = useState(false);
  const [connResult, setConnResult] = useState(null);
  const [dbResult, setDbResult] = useState(null);

  useEffect(() => {
    api("/auth/me").then((data) => setDefaults({
      clientTypes: data.criteria_client_types || [],
      minValue: data.criteria_min_value || 0,
      categories: data.criteria_categories || [],
      statuses: data.criteria_statuses || [],
    }));
  }, []);

  const toggle = (key, id) =>
    setDefaults((d) => {
      const arr = d[key] || [];
      return { ...d, [key]: arr.includes(id) ? arr.filter(x => x !== id) : [...arr, id] };
    });

  const saveDefaults = async () => {
    setSaving(true);
    await api("/auth/me", { method: "PATCH", body: JSON.stringify({
      criteria_client_types: defaults.clientTypes,
      criteria_min_value: defaults.minValue || null,
      criteria_categories: defaults.categories,
      criteria_statuses: defaults.statuses,
    }) });
    setSaving(false);
    setSavedMsg("✓ Saved as defaults");
    setTimeout(() => setSavedMsg(""), 4000);
  };

  const chip = (active, color) => ({
    padding: "7px 14px", borderRadius: 8,
    border: `1px solid ${active ? color : C.border}`,
    background: active ? `${color}20` : "transparent",
    color: active ? color : C.textSub,
    fontSize: 12, fontWeight: 600, cursor: "pointer",
    fontFamily: "'DM Sans', sans-serif", transition: "all 0.15s",
  });
  const sectionLabel = { fontSize: 11, fontWeight: 700, color: C.textMuted, textTransform: "uppercase",
    letterSpacing: "0.08em", marginBottom: 10, display: "block" };

  const doScan = async () => {
    setScanning(true);
    setScanMsg("");
    try {
      const data = await api("/scan/trigger", { method: "POST" });
      setScanMsg(data.message);
      onScan();
    } catch {
      setScanMsg("Scan failed");
    }
    setScanning(false);
    setTimeout(() => setScanMsg(""), 6000);
  };

  const doConnTest = async () => {
    setConnTesting(true);
    setConnResult(null);
    setDbResult(null);
    try {
      const data = await api("/scan/connectivity");
      setConnResult(data);
    } catch (e) {
      setConnResult({ error: e.message });
    }
    setConnTesting(false);
  };

  return (
    <div style={{ maxWidth: 620 }}>
      <h2 style={{ fontSize: 18, fontWeight: 700, color: C.text, marginBottom: 8 }}>Settings</h2>

      {/* Default filters */}
      <div style={{ marginBottom: 36 }}>
        <h3 style={{ fontSize: 15, fontWeight: 700, color: C.text, marginBottom: 6 }}>Default Filters</h3>
        <p style={{ color: C.textSub, fontSize: 13, marginBottom: 20, lineHeight: 1.6 }}>
          Applied automatically when you log in. Override any time in the filter bar.
        </p>

        <span style={sectionLabel}>Client Type</span>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 20 }}>
          {CLIENT_TYPES.map(({ id, label }) => (
            <button key={id} onClick={() => toggle("clientTypes", id)} style={chip(defaults.clientTypes.includes(id), C.orange)}>
              {label}
            </button>
          ))}
        </div>

        <span style={sectionLabel}>Minimum Value</span>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 20 }}>
          {[0, 100000, 500000, 1000000, 5000000].map((v) => (
            <button key={v} onClick={() => setDefaults(d => ({ ...d, minValue: v }))} style={chip(defaults.minValue === v, C.sky)}>
              {v === 0 ? "Any" : v >= 1000000 ? `$${v / 1000000}M+` : `$${v / 1000}K+`}
            </button>
          ))}
        </div>

        <span style={sectionLabel}>Project Type</span>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 20 }}>
          {ALL_CATEGORIES.map(({ id, label }) => (
            <button key={id} onClick={() => toggle("categories", id)} style={chip(defaults.categories.includes(id), C.blue)}>
              {label}
            </button>
          ))}
        </div>

        <span style={sectionLabel}>Status</span>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 20 }}>
          {ALL_STATUSES.map((s) => (
            <button key={s} onClick={() => toggle("statuses", s)} style={chip(defaults.statuses.includes(s), C.sky)}>
              {s}
            </button>
          ))}
        </div>

        <button onClick={saveDefaults} disabled={saving} style={styles.authBtn}>
          {saving ? "Saving..." : "Save Defaults"}
        </button>
        {savedMsg && <span style={{ color: C.orange, fontSize: 13, marginLeft: 16 }}>{savedMsg}</span>}
      </div>

      <div style={{ borderTop: `1px solid ${C.border}`, margin: "0 0 32px" }} />

      {/* Manual scan */}
      <h3 style={{ fontSize: 15, fontWeight: 700, color: C.text, marginBottom: 8 }}>Data Refresh</h3>
      <p style={{ color: C.textSub, fontSize: 13, marginBottom: 16, lineHeight: 1.6 }}>
        Scans run automatically every 24 hours.
        {lastScanAt && <span> Last scan: <strong style={{ color: C.text }}>{fmtDate(lastScanAt)}</strong></span>}
      </p>
      <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
        <button onClick={doScan} disabled={scanning} style={{ ...styles.authBtn, background: C.navy, maxWidth: 180 }}>
          {scanning ? "Scanning..." : "⚡ Run Scan Now"}
        </button>
        <button onClick={doConnTest} disabled={connTesting} style={{ ...styles.authBtn, background: "transparent", border: `1px solid ${C.border}`, color: C.textSub, maxWidth: 180 }}>
          {connTesting ? "Testing..." : "Test Connectivity"}
        </button>
      </div>
      {scanMsg && <div style={{ color: C.orange, fontSize: 12, marginTop: 12 }}>{scanMsg}</div>}
      {connResult && (
        <div style={{ marginTop: 16, padding: 14, background: C.surface, borderRadius: 8, border: `1px solid ${C.border}`, fontSize: 12, fontFamily: "monospace" }}>
          {connResult.error ? (
            <div style={{ color: "#e05" }}>Error: {connResult.error}</div>
          ) : (
            <>
              <div style={{ marginBottom: 8, color: C.textSub, fontFamily: "'DM Sans', sans-serif", fontWeight: 600, fontSize: 11, textTransform: "uppercase", letterSpacing: 1 }}>Connectivity Test</div>
              {connResult.scbo && (
                <div style={{ marginBottom: 10 }}>
                  <span style={{ color: connResult.scbo.parsed_project_count > 0 ? "#4c4" : "#e44" }}>
                    {connResult.scbo.parsed_project_count > 0 ? "✓" : "✗"} SCBO
                  </span>
                  {connResult.scbo.error
                    ? <span style={{ color: "#e44" }}> Error: {connResult.scbo.error}</span>
                    : <span>
                        {" — "}{connResult.scbo.response_bytes?.toLocaleString()} bytes
                        {connResult.scbo.raw_marker_count != null && `, ${connResult.scbo.raw_marker_count} raw / ${connResult.scbo.parsed_project_count ?? "?"} parsed`}
                      </span>
                  }
                  {" "}<span style={{ color: connResult.scbo.via_zenrows ? "#4c4" : "#e44" }}>(via: {connResult.scbo.via_zenrows ? "ZenRows ✓" : "direct — no key!"})</span>
                </div>
              )}
              {connResult.arcgis && (
                <div style={{ marginBottom: 6 }}>
                  <span style={{ color: connResult.arcgis.error || connResult.arcgis.layer20_error ? "#e44" : "#4c4" }}>
                    {connResult.arcgis.error || connResult.arcgis.layer20_error ? "✗" : "✓"} ArcGIS
                  </span>
                  {connResult.arcgis.error
                    ? <span style={{ color: "#e44" }}> Error: {connResult.arcgis.error}</span>
                    : <span>
                        {" "}L20: {connResult.arcgis.layer20_features ?? "?"} feats
                        {connResult.arcgis.layer20_error && <span style={{ color: "#e44" }}> ({JSON.stringify(connResult.arcgis.layer20_error)})</span>}
                        {" "}| L21: {connResult.arcgis.layer21_features ?? "?"} feats
                        {connResult.arcgis.layer21_error && <span style={{ color: "#e44" }}> ({JSON.stringify(connResult.arcgis.layer21_error)})</span>}
                        {connResult.arcgis.layer21_sample_statuses?.length > 0 && <span style={{ color: C.textMuted }}> [{connResult.arcgis.layer21_sample_statuses.join(", ")}]</span>}
                      </span>
                  }
                </div>
              )}
              {connResult.energov && (
                <div>
                  <span style={{ color: connResult.energov.contractors?.length > 0 ? "#4c4" : "#e44" }}>
                    {connResult.energov.contractors?.length > 0 ? "✓" : "✗"} EnerGov
                  </span>
                  {connResult.energov.error
                    ? <span style={{ color: "#e44" }}> Error: {connResult.energov.error}</span>
                    : <span> — {connResult.energov.contacts_found} contacts, contractors: [{connResult.energov.contractors?.join(", ") || "none"}]</span>
                  }
                </div>
              )}
            </>
          )}
        </div>
      )}
      <button onClick={async () => { const d = await api("/scan/debug-permits?address=CALHOUN"); setDbResult(d); }} style={{ marginTop: 10, background: "transparent", border: `1px solid ${C.border}`, color: C.textMuted, fontSize: 11, padding: "4px 10px", borderRadius: 6, cursor: "pointer", fontFamily: "'DM Sans', sans-serif" }}>
        Check Emanuel DB State
      </button>
      {dbResult && (
        <div style={{ marginTop: 10, padding: 12, background: C.surface, borderRadius: 8, border: `1px solid ${C.border}`, fontSize: 11, fontFamily: "monospace", maxHeight: 220, overflowY: "auto" }}>
          {dbResult.map((p, i) => (
            <div key={i} style={{ marginBottom: 6, borderBottom: `1px solid ${C.border}`, paddingBottom: 4 }}>
              <span style={{ color: p.contractor !== "(empty)" ? "#4c4" : "#e44" }}>{p.contractor !== "(empty)" ? "✓" : "✗"}</span>
              {" "}<span style={{ color: C.text }}>{p.address}</span>
              {" "}<span style={{ color: C.textMuted }}>contractor: {p.contractor}</span>
              {" "}<span style={{ color: C.textMuted }}>[active:{String(p.is_active)}, cat:{p.category}]</span>
            </div>
          ))}
          {dbResult.length === 0 && <span style={{ color: "#e44" }}>No Calhoun permits found in DB</span>}
        </div>
      )}
    </div>
  );
}

// ─── CITY SELECTOR ──────────────────────────────────────────────────────────

const CITIES = [
  // Southeast
  { id: "charleston-sc",  label: "Charleston, SC",   icon: "🌊", active: true },
  { id: "columbia-sc",    label: "Columbia, SC",     icon: "🏛️" },
  { id: "greenville-sc",  label: "Greenville, SC",   icon: "🌿" },
  { id: "charlotte-nc",   label: "Charlotte, NC",    icon: "🏙️", active: true },
  { id: "raleigh-nc",     label: "Raleigh, NC",      icon: "🔬" },
  { id: "atlanta-ga",     label: "Atlanta, GA",      icon: "🍑" },
  { id: "savannah-ga",    label: "Savannah, GA",     icon: "🌳" },
  { id: "jacksonville-fl",label: "Jacksonville, FL", icon: "🌞" },
  { id: "orlando-fl",     label: "Orlando, FL",      icon: "🎡" },
  { id: "tampa-fl",       label: "Tampa, FL",        icon: "⚡" },
  { id: "miami-fl",       label: "Miami, FL",        icon: "🌴" },
  { id: "nashville-tn",   label: "Nashville, TN",    icon: "🎸" },
  { id: "memphis-tn",     label: "Memphis, TN",      icon: "🎵" },
  { id: "birmingham-al",  label: "Birmingham, AL",   icon: "🔩" },
  { id: "new-orleans-la", label: "New Orleans, LA",  icon: "🎷" },
  // Northeast
  { id: "new-york-ny",    label: "New York, NY",     icon: "🗽" },
  { id: "boston-ma",      label: "Boston, MA",       icon: "🦞" },
  { id: "philadelphia-pa",label: "Philadelphia, PA", icon: "🔔" },
  { id: "washington-dc",  label: "Washington, DC",   icon: "🏛️" },
  { id: "baltimore-md",   label: "Baltimore, MD",    icon: "🦀" },
  // Midwest
  { id: "chicago-il",     label: "Chicago, IL",      icon: "🌬️" },
  { id: "detroit-mi",     label: "Detroit, MI",      icon: "🚗" },
  { id: "columbus-oh",    label: "Columbus, OH",     icon: "🌰" },
  { id: "indianapolis-in",label: "Indianapolis, IN", icon: "🏎️" },
  { id: "minneapolis-mn", label: "Minneapolis, MN",  icon: "❄️" },
  { id: "kansas-city-mo", label: "Kansas City, MO",  icon: "🥩" },
  { id: "st-louis-mo",    label: "St. Louis, MO",    icon: "⚾" },
  // South / Southwest
  { id: "dallas-tx",      label: "Dallas, TX",       icon: "🤠" },
  { id: "houston-tx",     label: "Houston, TX",      icon: "⭐" },
  { id: "san-antonio-tx", label: "San Antonio, TX",  icon: "🌵" },
  { id: "austin-tx",      label: "Austin, TX",       icon: "🎶" },
  { id: "oklahoma-city-ok",label:"Oklahoma City, OK",icon: "🌪️" },
  { id: "phoenix-az",     label: "Phoenix, AZ",      icon: "☀️" },
  { id: "tucson-az",      label: "Tucson, AZ",       icon: "🌵" },
  { id: "las-vegas-nv",   label: "Las Vegas, NV",    icon: "🎰" },
  { id: "albuquerque-nm", label: "Albuquerque, NM",  icon: "🎈" },
  // West
  { id: "los-angeles-ca", label: "Los Angeles, CA",  icon: "🎬" },
  { id: "san-diego-ca",   label: "San Diego, CA",    icon: "🌮" },
  { id: "san-francisco-ca",label:"San Francisco, CA",icon: "🌉" },
  { id: "sacramento-ca",  label: "Sacramento, CA",   icon: "🌾" },
  { id: "portland-or",    label: "Portland, OR",     icon: "🌲" },
  { id: "seattle-wa",     label: "Seattle, WA",      icon: "☕" },
  { id: "denver-co",      label: "Denver, CO",       icon: "⛰️" },
  { id: "salt-lake-city-ut",label:"Salt Lake City, UT",icon:"⛷️" },
];

function CitySelector() {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);

  useEffect(() => {
    const close = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, []);

  return (
    <div ref={ref} style={{ position: "relative" }}>
      <button
        onClick={() => setOpen(!open)}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 6,
          padding: "5px 11px",
          background: open ? C.surfaceHi : "transparent",
          border: `1px solid ${open ? C.borderHi : C.border}`,
          borderRadius: 8,
          color: C.text,
          fontSize: 12,
          fontWeight: 600,
          cursor: "pointer",
          fontFamily: "'DM Sans', sans-serif",
          transition: "all 0.15s",
          whiteSpace: "nowrap",
        }}
      >
        <span style={{ fontSize: 13 }}>🌊</span>
        Charleston, SC
        <span style={{ color: C.textMuted, fontSize: 9, marginLeft: 2 }}>▾</span>
      </button>

      {open && (
        <div style={{
          position: "absolute",
          top: "calc(100% + 6px)",
          right: 0,
          background: C.surface,
          border: `1px solid ${C.border}`,
          borderRadius: 10,
          padding: "6px",
          zIndex: 300,
          minWidth: 220,
          maxHeight: 360,
          overflowY: "auto",
          boxShadow: "0 12px 40px rgba(0,0,0,0.6)",
        }}>
          <div style={{ padding: "4px 10px 8px", fontSize: 10, color: C.textMuted, textTransform: "uppercase", letterSpacing: "0.08em", fontWeight: 600, borderBottom: `1px solid ${C.border}`, marginBottom: 4 }}>
            Select Market
          </div>
          {CITIES.map((city) => (
            <div
              key={city.id}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                padding: "7px 10px",
                borderRadius: 6,
                background: city.active ? `${C.blue}12` : "transparent",
                cursor: city.active ? "default" : "not-allowed",
              }}
            >
              <span style={{ fontSize: 13, color: city.active ? C.text : C.textSub, fontWeight: city.active ? 600 : 400 }}>
                {city.icon} {city.label}
              </span>
              {city.active ? (
                <span style={{ fontSize: 9, fontWeight: 700, color: C.blue, textTransform: "uppercase", letterSpacing: "0.06em" }}>
                  Active
                </span>
              ) : (
                <span style={{
                  fontSize: 9, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.06em",
                  color: C.textMuted, background: `${C.textMuted}15`,
                  border: `1px solid ${C.textMuted}25`, padding: "2px 6px", borderRadius: 4,
                }}>
                  Soon
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── SCAN BUTTON ────────────────────────────────────────────────────────────

function ScanButton({ onScan }) {
  const [scanning, setScanning] = useState(false);
  const [result, setResult] = useState(null);

  const doScan = async () => {
    setScanning(true);
    setResult(null);
    try {
      const data = await api("/scan/trigger", { method: "POST" });
      setResult(data.message);
      onScan();
    } catch (err) {
      setResult("Scan failed");
    }
    setScanning(false);
    setTimeout(() => setResult(null), 5000);
  };

  return (
    <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
      <button style={styles.scanBtn} onClick={doScan} disabled={scanning}>
        {scanning ? (
          <span>
            <span style={styles.spinner} /> Scanning...
          </span>
        ) : (
          "⚡ Run Scan"
        )}
      </button>
      {result && <span style={{ color: C.orange, fontSize: 12 }}>{result}</span>}
    </div>
  );
}

// ─── FILTER BAR ─────────────────────────────────────────────────────────────

function FilterBar({ filters, setFilters }) {
  const [showMore, setShowMore] = useState(false);

  const toggleDir = () =>
    setFilters((f) => ({ ...f, sortDir: f.sortDir === "desc" ? "asc" : "desc" }));
  const toggle = (key, id) =>
    setFilters((f) => {
      const arr = f[key] || [];
      return { ...f, [key]: arr.includes(id) ? arr.filter(x => x !== id) : [...arr, id] };
    });

  const btnBase = {
    padding: "9px 11px", background: C.surface, border: `1px solid ${C.border}`,
    borderRadius: 8, color: C.textSub, fontSize: 16, cursor: "pointer",
    fontFamily: "'DM Sans', sans-serif", minWidth: 38, textAlign: "center",
    transition: "border-color 0.15s, color 0.15s",
  };
  const chip = (active, color) => ({
    padding: "6px 13px", borderRadius: 8,
    border: `1px solid ${active ? color : C.border}`,
    background: active ? `${color}20` : "transparent",
    color: active ? color : C.textSub,
    fontSize: 12, fontWeight: 600, cursor: "pointer",
    fontFamily: "'DM Sans', sans-serif", transition: "all 0.15s",
  });
  const rowLabel = { fontSize: 10, fontWeight: 700, color: C.textMuted, textTransform: "uppercase",
    letterSpacing: "0.08em", marginRight: 8, alignSelf: "center", whiteSpace: "nowrap" };

  const moreCount = (filters.categories || []).length + (filters.statuses || []).length;

  return (
    <div style={{ ...styles.filterBar, flexWrap: "wrap", gap: 6 }}>
      {/* Client type + region */}
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", flex: "1 1 100%", alignItems: "center" }}>
        <span style={rowLabel}>Client</span>
        {CLIENT_TYPES.filter((t) => t.id !== "government").map(({ id, label }) => (
          <button key={id} onClick={() => toggle("clientTypes", id)} style={chip((filters.clientTypes || []).includes(id), C.orange)}>
            {label}
          </button>
        ))}
        <span style={{ color: C.textMuted, alignSelf: "center", margin: "0 2px" }}>·</span>
        <button onClick={() => setFilters(f => ({ ...f, lowcountry: !f.lowcountry }))}
          style={chip(!!filters.lowcountry, C.sky)}>
          Lowcountry
        </button>
      </div>
      {/* Min value + More filters toggle on same row */}
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", flex: "1 1 100%", alignItems: "center" }}>
        <span style={rowLabel}>Min Value</span>
        {[0, 100000, 500000, 1000000, 5000000].map((v) => (
          <button key={v} onClick={() => setFilters(f => ({ ...f, minValue: v }))}
            style={chip((filters.minValue || 0) === v, C.sky)}>
            {v === 0 ? "Any" : v >= 1000000 ? `$${v / 1000000}M+` : `$${v / 1000}K+`}
          </button>
        ))}
        <button
          onClick={() => setShowMore(v => !v)}
          style={{
            marginLeft: "auto", padding: "6px 13px", borderRadius: 8, cursor: "pointer",
            border: `1px solid ${showMore || moreCount > 0 ? C.blue : C.border}`,
            background: showMore ? `${C.blue}20` : "transparent",
            color: showMore || moreCount > 0 ? C.blue : C.textSub,
            fontSize: 12, fontWeight: 600, fontFamily: "'DM Sans', sans-serif",
            transition: "all 0.15s", whiteSpace: "nowrap",
          }}
        >
          {showMore ? "▲ Less" : "▼ More"}{moreCount > 0 ? ` (${moreCount})` : ""}
        </button>
      </div>
      {/* Project type + Status — collapsed by default */}
      {showMore && (
        <>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", flex: "1 1 100%", alignItems: "center" }}>
            <span style={rowLabel}>Type</span>
            {ALL_CATEGORIES.map(({ id, label }) => (
              <button key={id} onClick={() => toggle("categories", id)} style={chip((filters.categories || []).includes(id), C.blue)}>
                {label}
              </button>
            ))}
          </div>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", flex: "1 1 100%", alignItems: "center" }}>
            <span style={rowLabel}>Hide Status</span>
            {ALL_STATUSES.map((s) => (
              <button key={s} onClick={() => toggle("statuses", s)} style={chip((filters.statuses || []).includes(s), "#e44")}>
                {s}
              </button>
            ))}
          </div>
        </>
      )}
      {/* Search + sort */}
      <input
        style={{ ...styles.searchInput, flex: "1 1 200px" }}
        placeholder="Search projects..."
        value={filters.search || ""}
        onChange={(e) => setFilters({ ...filters, search: e.target.value })}
      />
      <select
        style={styles.select}
        value={filters.sortBy || "value"}
        onChange={(e) => setFilters({ ...filters, sortBy: e.target.value })}
      >
        <option value="value">Sort: Value</option>
        <option value="posted_date">Sort: Recent</option>
      </select>
      <button
        onClick={toggleDir}
        title={filters.sortDir === "desc" ? "High → Low" : "Low → High"}
        style={btnBase}
        onMouseEnter={(e) => { e.currentTarget.style.borderColor = C.borderHi; e.currentTarget.style.color = C.text; }}
        onMouseLeave={(e) => { e.currentTarget.style.borderColor = C.border; e.currentTarget.style.color = C.textSub; }}
      >
        {filters.sortDir === "desc" ? "↓" : "↑"}
      </button>
    </div>
  );
}

// ─── SAVED PROJECTS TAB ─────────────────────────────────────────────────────

// ─── CALENDAR ────────────────────────────────────────────────────────────────
// Bid deadlines, pipeline solicitation deadlines and City board meetings by date.

const CAL_KINDS = {
  bid: { label: "Bid deadlines", color: "#f0a030" },
  solicitation: { label: "Solicitation deadlines", color: "#7ec8e3" },
  hearing: { label: "Board meetings", color: "#22c55e" },
};
const calIso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const calDate = (iso) => new Date(`${iso}T12:00:00`);
const calTime = (hm) => {
  if (!hm) return "";
  const [h, m] = hm.split(":").map(Number);
  return `${h % 12 || 12}${m ? `:${String(m).padStart(2, "0")}` : ""} ${h < 12 ? "AM" : "PM"}`;
};

function CalendarEvent({ ev }) {
  const [open, setOpen] = useState(false);
  const kind = CAL_KINDS[ev.kind] || CAL_KINDS.bid;
  const items = ev.items || [];
  return (
    <div style={{ borderLeft: `3px solid ${kind.color}`, padding: "8px 12px", marginBottom: 6, background: C.surface, border: `1px solid ${C.border}`, borderLeftWidth: 3, borderLeftColor: kind.color, borderRadius: 8 }}>
      <div style={{ display: "flex", gap: 8, alignItems: "baseline", flexWrap: "wrap" }}>
        <span style={{ color: C.text, fontWeight: 600, fontSize: 13 }}>{ev.title}</span>
        {ev.time && <span style={{ color: kind.color, fontSize: 12 }}>{ev.kind === "hearing" ? "" : "due "}{calTime(ev.time)}</span>}
        {ev.value ? <span style={{ color: C.textSub, fontSize: 12, fontFamily: "'JetBrains Mono', monospace" }}>{fmt$(ev.value)}</span> : null}
        {ev.url && <a href={ev.url} target="_blank" rel="noopener noreferrer" style={{ color: C.blue, fontSize: 12, marginLeft: "auto" }}>
          {ev.kind === "hearing" ? "Agenda" : "Source"}</a>}
      </div>
      <div style={{ color: C.textMuted, fontSize: 12, marginTop: 2 }}>
        {[kind.label.replace(/s$/, ""), ev.subtitle, ev.location].filter(Boolean).join(" · ")}
      </div>
      {items.length > 0 && (
        <>
          <button style={{ ...homeLinkBtn, fontSize: 12, marginTop: 4 }} aria-expanded={open} onClick={() => setOpen((o) => !o)}>
            {open ? "Hide agenda items" : `Show ${items.length} agenda item${items.length === 1 ? "" : "s"}`}
          </button>
          {open && items.map((it, i) => (
            <div key={i} style={{ borderTop: `1px solid ${C.border}`, marginTop: 6, paddingTop: 6, fontSize: 12 }}>
              <div style={{ color: C.text }}>
                {it.address || "No address"}
                {it.stage ? <span style={{ color: kind.color }}> · {it.stage}</span> : null}
                {it.case_number ? <span style={{ color: C.textMuted }}> · {it.case_number}</span> : null}
              </div>
              {it.request && <div style={{ color: C.textSub }}>{it.request}</div>}
              {it.applicant && <div style={{ color: C.textMuted }}>{it.applicant}</div>}
            </div>
          ))}
        </>
      )}
    </div>
  );
}

function CalendarTab() {
  const today = calIso(new Date());
  const [month, setMonth] = useState(() => { const d = new Date(); return { y: d.getFullYear(), m: d.getMonth() }; });
  const [kinds, setKinds] = useState(() => new Set(Object.keys(CAL_KINDS)));
  const [selected, setSelected] = useState(null);     // a day (ISO) picked in the grid

  // The weeks the grid shows: from the Sunday on or before the 1st, six rows.
  const first = new Date(month.y, month.m, 1);
  const gridStart = new Date(month.y, month.m, 1 - first.getDay());
  const days = Array.from({ length: 42 }, (_, i) => new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + i));
  const { data, loading, failed } = useApiGet(`/calendar?start=${calIso(days[0])}&end=${calIso(days[41])}`, (d) => Array.isArray(d?.events));

  const events = (data?.events || []).filter((e) => kinds.has(e.kind));
  const byDay = {};
  events.forEach((e) => { (byDay[e.date] = byDay[e.date] || []).push(e); });
  const inMonth = (iso) => calDate(iso).getMonth() === month.m;
  const listDays = Object.keys(byDay).filter((d) => (selected ? d === selected : inMonth(d))).sort();
  const move = (n) => { setSelected(null); setMonth(({ y, m }) => { const d = new Date(y, m + n, 1); return { y: d.getFullYear(), m: d.getMonth() }; }); };
  const toggle = (k) => setKinds((s) => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const title = first.toLocaleDateString("en-US", { month: "long", year: "numeric" });
  const navBtn = { background: C.surface, color: C.text, border: `1px solid ${C.border}`, borderRadius: 8, padding: "5px 12px", cursor: "pointer", fontSize: 13, fontFamily: "'DM Sans', sans-serif" };

  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
        <button style={navBtn} onClick={() => move(-1)} aria-label="Previous month">‹</button>
        <div style={{ color: C.text, fontWeight: 700, fontSize: 18, minWidth: 170, textAlign: "center" }}>{title}</div>
        <button style={navBtn} onClick={() => move(1)} aria-label="Next month">›</button>
        <button style={navBtn} onClick={() => { const d = new Date(); setMonth({ y: d.getFullYear(), m: d.getMonth() }); setSelected(today); }}>Today</button>
        <div role="group" aria-label="Show" style={{ display: "flex", gap: 6, flexWrap: "wrap", marginLeft: "auto" }}>
          {Object.entries(CAL_KINDS).map(([k, v]) => (
            <button key={k} style={chipStyle(kinds.has(k), v.color)} aria-pressed={kinds.has(k)} onClick={() => toggle(k)}>
              {v.label}{data?.counts?.[k] ? ` (${data.counts[k]})` : ""}
            </button>
          ))}
        </div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(7, minmax(0, 1fr))", gap: 1, background: C.border, border: `1px solid ${C.border}`, borderRadius: 10, overflow: "hidden", marginBottom: 16 }}>
        {["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((d) => (
          <div key={d} style={{ background: C.surface, color: C.textMuted, fontSize: 10, textTransform: "uppercase", letterSpacing: 1, padding: "5px 6px", fontFamily: "'Space Mono', monospace" }}>{d}</div>
        ))}
        {days.map((d) => {
          const iso = calIso(d);
          const evs = byDay[iso] || [];
          const dim = d.getMonth() !== month.m;
          const isSel = selected === iso;
          return (
            <button key={iso} type="button" onClick={() => setSelected(isSel ? null : iso)}
              aria-pressed={isSel} aria-label={`${d.toLocaleDateString("en-US", { month: "long", day: "numeric" })}: ${evs.length} event${evs.length === 1 ? "" : "s"}`}
              style={{
                background: isSel ? `${C.navy}70` : C.bg, border: "none", outline: isSel ? `1px solid ${C.sky}` : "none", outlineOffset: -1,
                minHeight: 78, padding: "4px 5px", textAlign: "left", cursor: "pointer", fontFamily: "inherit", overflow: "hidden",
                display: "flex", flexDirection: "column", alignItems: "flex-start", justifyContent: "flex-start", minWidth: 0,
              }}>
              <div style={{
                fontSize: 11, fontWeight: iso === today ? 700 : 400, marginBottom: 3,
                color: iso === today ? "#000" : dim ? C.textMuted : C.textSub,
                ...(iso === today ? { background: C.orange, borderRadius: 10, display: "inline-block", padding: "0 6px" } : {}),
              }}>{d.getDate()}</div>
              {evs.slice(0, 3).map((e) => (
                <div key={e.id} title={e.title} style={{
                  fontSize: 10, lineHeight: 1.35, color: C.text, opacity: dim ? 0.55 : 1, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
                  maxWidth: "100%", boxSizing: "border-box",
                  borderLeft: `2px solid ${CAL_KINDS[e.kind]?.color || C.border}`, paddingLeft: 4, marginBottom: 2,
                }}>{e.kind === "hearing" ? e.title.replace(/ meeting$/, "") : e.title}</div>
              ))}
              {evs.length > 3 && <div style={{ fontSize: 10, color: C.textMuted }}>+{evs.length - 3} more</div>}
            </button>
          );
        })}
      </div>

      {loading && !data ? <div style={{ textAlign: "center", padding: 30 }}><div style={styles.spinner} /></div>
        : failed ? <div style={{ color: C.textMuted, padding: 20, textAlign: "center" }}>Couldn't load the calendar. Try again shortly.</div>
        : listDays.length === 0 ? (
          <div style={{ color: C.textMuted, fontSize: 13, padding: 20, textAlign: "center", border: `1px dashed ${C.border}`, borderRadius: 10 }}>
            {selected ? `Nothing on ${calDate(selected).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" })}.` : `Nothing scheduled in ${title} yet.`}
          </div>
        ) : listDays.map((d) => (
          <div key={d} style={{ marginBottom: 14 }}>
            <div style={{ color: d === today ? C.orange : C.textSub, fontSize: 12, fontWeight: 700, textTransform: "uppercase", letterSpacing: ".06em", marginBottom: 6 }}>
              {calDate(d).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" })}{d === today ? " · today" : d < today ? " · past" : ""}
            </div>
            {byDay[d].map((e) => <CalendarEvent key={e.id} ev={e} />)}
          </div>
        ))}
      {selected && <button style={{ ...homeLinkBtn, fontSize: 12 }} onClick={() => setSelected(null)}>Show all of {title}</button>}
      <div style={{ color: C.textMuted, fontSize: 11, marginTop: 14 }}>
        Board meetings appear once the City posts the agenda, usually about a week ahead. Deadlines come from open bids and from
        solicitations in the GC pipeline.
      </div>
    </div>
  );
}

function SavedTab({ saved, onUnsave }) {
  if (!saved.length) {
    return (
      <div style={{ textAlign: "center", padding: 60, color: "#555" }}>
        <div style={{ fontSize: 40, marginBottom: 12 }}>★</div>
        <div>No saved projects yet. Click "★ Save" on any project to track it.</div>
      </div>
    );
  }
  return (
    <div>
      {saved.map((s) => (
        <div key={s.id} style={styles.projectRow}>
          <div style={styles.projectHeader}>
            <div style={{ flex: 1 }}>
              <div style={styles.projectTitle}>
                {catIcons[s.project.category] || "📋"} {s.project.title}
              </div>
              <div style={styles.projectMeta}>
                📍 {s.project.location} · Saved {fmtDate(s.saved_at)}
              </div>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
              <div style={{ color: C.orange, fontWeight: 700, fontFamily: "'JetBrains Mono', monospace" }}>
                {fmt$(s.project.value)}
              </div>
              <button
                style={{ ...styles.saveBtn, background: "#dc2626" }}
                onClick={() => onUnsave(s.id)}
              >
                Remove
              </button>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

// ─── PERMIT CONTRACTOR DATA ──────────────────────────────────────────────────

// Trade display sequence (maps backend trade IDs to construction order)
const TRADE_SEQUENCE = [
  "general", "demolition", "grading-sitework", "framing", "masonry",
  "concrete", "roofing", "siding-exterior", "windows-doors", "doors-hardware",
  "drywall-finishes", "millwork", "casework", "insulation", "plumbing", "hvac", "electrical",
  "fire-protection", "vendor",
];

const TRADE_ICONS = {
  "roofing": "\u{1F3E0}",
  "masonry": "\u{1F9F1}",
  "concrete": "\u{1FAA8}",
  "framing": "\u{1FAB5}",
  "electrical": "\u26A1",
  "plumbing": "\u{1F527}",
  "hvac": "\u{1F4A8}",
  "grading-sitework": "\u{1F69C}",
  "windows-doors": "\u{1FA9F}",
  "doors-hardware": "\u{1F6AA}",
  "millwork": "\u{1FA9A}",
  "casework": "\u{1F5C4}\uFE0F",
  "drywall-finishes": "\u{1F529}",
  "siding-exterior": "\u{1F3D8}\uFE0F",
  "demolition": "\u{1F4A5}",
  "fire-protection": "\u{1F525}",
  "insulation": "\u{1F9E4}",
  "general": "\u{1F3D7}\uFE0F",
  "vendor": "\u{1F4E6}",
};

const MIN_VALUE_THRESHOLDS = [
  { label: "Any size",       value: 0 },
  { label: "> $50K total",   value: 50000 },
  { label: "> $100K total",  value: 100000 },
  { label: "> $250K total",  value: 250000 },
  { label: "> $500K total",  value: 500000 },
  { label: "> $1M total",    value: 1000000 },
];

function LicensedBadge({ licenses }) {
  if (!licenses || licenses.length === 0) return null;
  const tip = licenses.map((l) => [l.trade_label || l.classification, l.license_number && `#${l.license_number}`, l.license_status]
    .filter(Boolean).join(" ")).join("; ");
  return (
    <span title={`SC contractor license: ${tip}`} style={{
      fontSize: 9, fontWeight: 700, color: C.blue,
      background: `${C.blue}18`, border: `1px solid ${C.blue}30`,
      borderRadius: 6, padding: "1px 5px", marginLeft: 8, verticalAlign: "middle", whiteSpace: "nowrap",
    }}>
      Licensed
    </span>
  );
}

function TradeContractorCard({ contractor, tradeLabel, onOpen }) {
  const pct = contractor.market_share_pct || 0;
  const shareColor = pct >= 25 ? C.orange : pct >= 10 ? C.blue : C.textMuted;
  const hasAka = contractor.also_known_as && contractor.also_known_as.length > 0;
  return (
    <button
      type="button"
      className="card-row"
      onClick={() => onOpen(contractor)}
      aria-label={`${contractor.name}: show permits`}
      style={{
        padding: "13px 16px", display: "flex", alignItems: "center", gap: 12, borderTop: `1px solid ${C.border}`,
        width: "100%", textAlign: "left", background: "transparent", border: "none",
        borderTopStyle: "solid", borderTopWidth: 1, borderTopColor: C.border,
        cursor: "pointer", fontFamily: "inherit", color: "inherit",
      }}
    >
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontWeight: 700, fontSize: 13, color: C.text, marginBottom: 5 }}>
          {contractor.name}
          <LicensedBadge licenses={contractor.licenses} />
        </div>

        {/* Market share bar */}
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
          <div style={{ flex: 1, height: 4, background: `${C.border}`, borderRadius: 2, overflow: "hidden" }}>
            <div style={{ width: `${Math.min(pct, 100)}%`, height: "100%", background: shareColor, borderRadius: 2, transition: "width 0.4s ease" }} />
          </div>
          <span
            title={`Share of all ${tradeLabel || "trade"} permit value`}
            style={{ fontSize: 11, fontWeight: 700, color: shareColor, fontFamily: "'JetBrains Mono', monospace", minWidth: 38, textAlign: "right" }}
          >
            {pct.toFixed(1)}%
          </span>
        </div>

        {/* Stats row */}
        <div style={{ display: "flex", flexWrap: "wrap", gap: "2px 16px", fontSize: 12 }}>
          <span style={{ color: C.textMuted }}>
            {contractor.job_count ?? contractor.permit_count} job{(contractor.job_count ?? contractor.permit_count) !== 1 ? "s" : ""}
          </span>
          {contractor.open_jobs > 0 && (
            <span style={{ color: C.sky }} title="Jobs with a permit still open (issued, in review) in the last 3 years">
              {contractor.open_jobs} active now
            </span>
          )}
          {contractor.total_permit_value > 0 && (
            <span style={{ color: C.text, fontFamily: "'JetBrains Mono', monospace", fontWeight: 600 }}>
              {fmt$(contractor.total_permit_value)}
            </span>
          )}
          {contractor.last_permit_date && (
            <span style={{ color: C.textMuted, fontSize: 11 }}>
              Last: {fmtDate(contractor.last_permit_date)}
            </span>
          )}
        </div>

        {/* Also known as */}
        {hasAka && (
          <div style={{ fontSize: 11, color: C.textMuted, marginTop: 4, fontStyle: "italic" }}>
            aka {contractor.also_known_as.join(", ")}
          </div>
        )}
      </div>
      <span aria-hidden="true" style={{ color: C.textMuted, fontSize: 14 }}>›</span>
    </button>
  );
}

function PermitContractorsSection() {
  const [tradeData, setTradeData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [search, setSearch] = useState("");
  const [sortBy, setSortBy] = useState("total_permit_value");
  const [minValue, setMinValue] = useState(0);
  const [openTrades, setOpenTrades] = useState(new Set());
  const [selected, setSelected] = useState(null);

  const toggleTrade = (trade) => setOpenTrades((prev) => {
    const next = new Set(prev);
    if (next.has(trade)) next.delete(trade);
    else next.add(trade);
    return next;
  });

  // Fetch trade roster from backend (re-fetch when minValue changes)
  useEffect(() => {
    setLoading(true);
    const params = new URLSearchParams();
    if (minValue > 0) params.set("min_value", minValue);
    const qs = params.toString();
    api(`/directory/trades${qs ? `?${qs}` : ""}`)
      .then((d) => setTradeData(d))
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [minValue]);

  // Sort + filter trade groups for display
  const tradeGroups = useMemo(() => {
    if (!tradeData || !tradeData.trades) return [];

    const entries = Object.entries(tradeData.trades).map(([tradeId, group]) => {
      let contractors = group.contractors || [];

      // Apply search filter
      if (search) {
        const q = search.toLowerCase();
        contractors = contractors.filter((c) =>
          c.name.toLowerCase().includes(q) ||
          (c.also_known_as || []).some((aka) => aka.toLowerCase().includes(q))
        );
      }

      // Sort contractors within trade
      contractors = [...contractors].sort((a, b) => {
        if (sortBy === "name") return a.name.localeCompare(b.name);
        if (sortBy === "permit_count") return b.permit_count - a.permit_count;
        return (b.total_permit_value || 0) - (a.total_permit_value || 0);
      });

      return { tradeId, label: group.label, contractors, totalValue: group.total_permit_value };
    });

    // Filter out empty groups after search
    const nonEmpty = entries.filter((e) => e.contractors.length > 0);

    // Sort by construction sequence
    return nonEmpty.sort((a, b) => {
      const ai = TRADE_SEQUENCE.indexOf(a.tradeId);
      const bi = TRADE_SEQUENCE.indexOf(b.tradeId);
      if (ai === -1 && bi === -1) return a.tradeId.localeCompare(b.tradeId);
      if (ai === -1) return 1;
      if (bi === -1) return -1;
      return ai - bi;
    });
  }, [tradeData, search, sortBy]);

  const inputStyle = {
    padding: "7px 12px",
    background: C.surface,
    border: `1px solid ${C.border}`,
    borderRadius: 7,
    color: C.text,
    fontSize: 13,
    outline: "none",
    fontFamily: "'DM Sans', sans-serif",
    minWidth: 200,
  };

  const selectStyle = {
    ...inputStyle,
    minWidth: 160,
    cursor: "pointer",
  };

  return (
    <div>
      <ContractorDetail contractor={selected} onClose={() => setSelected(null)} />
      {/* Summary bar */}
      {tradeData && (
        <div style={{
          display: "flex", alignItems: "center", gap: 10,
          padding: "8px 14px", marginBottom: 14,
          background: `${C.navy}30`, border: `1px solid ${C.border}`, borderRadius: 8,
          fontSize: 12, color: C.textSub,
        }}>
          <span style={{ flex: 1 }}>
            {tradeData.total_contractors} contractors across {tradeData.total_trades} trades, from building permits.
            {" "}Percentages are each company's share of its trade's permit value.
          </span>
        </div>
      )}

      {/* Search + sort + min value filter */}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginBottom: 20 }}>
        <input
          placeholder="Search contractors…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          style={inputStyle}
        />
        <select value={minValue} onChange={(e) => setMinValue(Number(e.target.value))} style={selectStyle}>
          {MIN_VALUE_THRESHOLDS.map(({ label, value }) => (
            <option key={value} value={value}>{label}</option>
          ))}
        </select>
        <select value={sortBy} onChange={(e) => setSortBy(e.target.value)} style={selectStyle}>
          <option value="total_permit_value">Sort: Total Value</option>
          <option value="permit_count">Sort: Permit Count</option>
          <option value="name">Sort: Name A–Z</option>
        </select>
      </div>

      {loading && (
        <div style={{ textAlign: "center", padding: 40, color: C.textMuted }}>Loading…</div>
      )}

      {!loading && tradeData && tradeGroups.length === 0 && (
        search ? (
          <div style={{ textAlign: "center", padding: 32, color: C.textMuted, fontSize: 13 }}>
            No contractors matching "{search}"
          </div>
        ) : (
          <div style={{ textAlign: "center", padding: 32, color: C.textMuted, border: `1px dashed ${C.border}`, borderRadius: 10, fontSize: 13 }}>
            No contractor data found.
          </div>
        )
      )}

      {!loading && tradeGroups.length > 0 && (
        <div style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fill, minmax(min(460px, 100%), 1fr))",
          gap: 24,
          alignItems: "start",
        }}>
          {tradeGroups.map(({ tradeId, label, contractors, totalValue }) => {
            // While searching, groups with a match open on their own.
            const isOpen = openTrades.has(tradeId) || !!search;
            return (
              <div key={tradeId} style={{
                background: C.surface,
                border: `1px solid ${C.border}`,
                borderRadius: 12,
                overflow: "hidden",
              }}>
                <button
                  type="button"
                  onClick={() => toggleTrade(tradeId)}
                  aria-expanded={isOpen}
                  disabled={!!search}
                  style={{
                    display: "flex", alignItems: "center", gap: 8, width: "100%",
                    padding: "12px 16px", border: "none", textAlign: "left", fontFamily: "inherit",
                    cursor: search ? "default" : "pointer",
                    borderBottom: isOpen ? `1px solid ${C.border}` : "none",
                    background: isOpen ? `${C.navy}40` : "transparent",
                    userSelect: "none",
                  }}
                >
                  <span style={{ fontSize: 16 }}>{TRADE_ICONS[tradeId] || "\u{1F4CB}"}</span>
                  <span style={{ fontSize: 14, fontWeight: 700, color: C.text, flex: 1 }}>
                    {label}
                  </span>
                  {totalValue > 0 && (
                    <span style={{ fontSize: 11, color: C.orange, fontFamily: "'JetBrains Mono', monospace", marginRight: 4 }}>
                      {fmt$(totalValue)}
                    </span>
                  )}
                  <span style={{
                    fontSize: 11, fontWeight: 700, color: C.blue,
                    background: `${C.blue}18`, border: `1px solid ${C.blue}30`,
                    borderRadius: 10, padding: "2px 8px",
                  }}>
                    {contractors.length}
                  </span>
                  <span style={{ color: C.textMuted, fontSize: 11, marginLeft: 4 }}>
                    {isOpen ? "\u25B2" : "\u25BC"}
                  </span>
                </button>
                {isOpen && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 0 }}>
                    {contractors.map((c) => (
                      <TradeContractorCard key={c.key || c.name} contractor={c} tradeLabel={label}
                        onOpen={(x) => setSelected({ ...x, kind: tradeId === "general" ? "gc" : "sub", specialty: tradeId === "general" ? "" : label })} />
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}


// ─── CONTRACTORS TAB ────────────────────────────────────────────────────────

const BLANK_FORM = { name: "", specialty: "", phone: "", email: "", website: "", notes: "" };

function ContractorCard({ c, onEdit, onDelete }) {
  return (
    <div style={{
      background: C.surface,
      border: `1px solid ${C.border}`,
      borderRadius: 10,
      padding: "14px 18px",
      display: "flex",
      alignItems: "flex-start",
      justifyContent: "space-between",
      gap: 12,
    }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontWeight: 700, fontSize: 14, color: C.text, marginBottom: 3 }}>{c.name}</div>
        {c.specialty && (
          <div style={{ fontSize: 11, color: C.blue, fontWeight: 600, marginBottom: 4 }}>
            {c.specialty}
          </div>
        )}
        <div style={{ fontSize: 12, color: C.textSub, display: "flex", flexWrap: "wrap", gap: "4px 16px" }}>
          {c.phone && <span>📞 {c.phone}</span>}
          {c.email && <span>✉ {c.email}</span>}
          {c.website && (
            <a href={c.website.startsWith("http") ? c.website : `https://${c.website}`}
              target="_blank" rel="noopener"
              style={{ color: C.sky, textDecoration: "none" }}
              onClick={(e) => e.stopPropagation()}
            >
              🌐 {c.website.replace(/^https?:\/\//, "")}
            </a>
          )}
        </div>
        {c.notes && (
          <div style={{ fontSize: 12, color: C.textMuted, marginTop: 6, fontStyle: "italic" }}>
            {c.notes}
          </div>
        )}
      </div>
      <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
        <button onClick={() => onEdit(c)} style={{
          padding: "4px 10px", background: "transparent",
          border: `1px solid ${C.border}`, borderRadius: 6,
          color: C.textSub, fontSize: 11, cursor: "pointer",
          fontFamily: "'DM Sans', sans-serif",
        }}>Edit</button>
        <button onClick={() => onDelete(c.id)} style={{
          padding: "4px 10px", background: "transparent",
          border: `1px solid #dc262640`, borderRadius: 6,
          color: "#f87171", fontSize: 11, cursor: "pointer",
          fontFamily: "'DM Sans', sans-serif",
        }}>✕</button>
      </div>
    </div>
  );
}

function ContractorForm({ initial, type, onSave, onCancel }) {
  const [form, setForm] = useState(initial || BLANK_FORM);
  const [saving, setSaving] = useState(false);

  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));

  const submit = async () => {
    if (!form.name.trim()) return;
    setSaving(true);
    await onSave({ ...form, type });
    setSaving(false);
  };

  const inputStyle = {
    width: "100%", padding: "9px 12px",
    background: C.bg, border: `1px solid ${C.border}`,
    borderRadius: 7, color: C.text, fontSize: 13,
    outline: "none", fontFamily: "'DM Sans', sans-serif",
    marginBottom: 8,
  };

  return (
    <div style={{
      background: C.surfaceHi, border: `1px solid ${C.borderHi}`,
      borderRadius: 10, padding: "16px 18px", marginBottom: 10,
    }}>
      <input style={inputStyle} placeholder="Name *" value={form.name} onChange={(e) => set("name", e.target.value)} />
      <input style={inputStyle} placeholder="Specialty / trade (e.g. masonry, MEP, roofing)" value={form.specialty} onChange={(e) => set("specialty", e.target.value)} />
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
        <input style={{ ...inputStyle, marginBottom: 0 }} placeholder="Phone" value={form.phone} onChange={(e) => set("phone", e.target.value)} />
        <input style={{ ...inputStyle, marginBottom: 0 }} placeholder="Email" value={form.email} onChange={(e) => set("email", e.target.value)} />
      </div>
      <input style={{ ...inputStyle, marginTop: 8 }} placeholder="Website" value={form.website} onChange={(e) => set("website", e.target.value)} />
      <textarea
        style={{ ...inputStyle, resize: "vertical", minHeight: 56 }}
        placeholder="Notes"
        value={form.notes}
        onChange={(e) => set("notes", e.target.value)}
      />
      <div style={{ display: "flex", gap: 8 }}>
        <button
          onClick={submit}
          disabled={saving || !form.name.trim()}
          style={{
            padding: "8px 18px", background: `linear-gradient(135deg, ${C.orange}, ${C.orangeHi})`,
            border: "none", borderRadius: 7, color: "#fff",
            fontSize: 13, fontWeight: 700, cursor: "pointer",
            fontFamily: "'DM Sans', sans-serif", opacity: form.name.trim() ? 1 : 0.5,
          }}
        >
          {saving ? "Saving…" : initial ? "Save Changes" : "Add"}
        </button>
        <button onClick={onCancel} style={{
          padding: "8px 14px", background: "transparent",
          border: `1px solid ${C.border}`, borderRadius: 7,
          color: C.textSub, fontSize: 13, cursor: "pointer",
          fontFamily: "'DM Sans', sans-serif",
        }}>Cancel</button>
      </div>
    </div>
  );
}

function ContractorSection({ type, label, contractors, onAdd, onEdit, onDelete }) {
  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const list = contractors.filter((c) => c.type === type);

  const handleAdd = async (data) => {
    await onAdd(data);
    setAdding(false);
  };

  const handleEdit = async (data) => {
    await onEdit(editingId, data);
    setEditingId(null);
  };

  return (
    <div style={{ flex: 1, minWidth: 300 }}>
      {/* Section header */}
      <div style={{
        display: "flex", alignItems: "center", justifyContent: "space-between",
        marginBottom: 12,
      }}>
        <div>
          <span style={{ fontSize: 16, fontWeight: 700, color: C.text }}>{label}</span>
          <span style={{
            marginLeft: 10, fontSize: 11, fontWeight: 700, color: C.blue,
            background: `${C.blue}18`, border: `1px solid ${C.blue}30`,
            borderRadius: 10, padding: "2px 8px",
          }}>
            {list.length}
          </span>
        </div>
        <button
          onClick={() => { setAdding(true); setEditingId(null); }}
          style={{
            padding: "6px 14px",
            background: `${C.orange}18`, border: `1px solid ${C.orange}40`,
            borderRadius: 7, color: C.orange, fontSize: 12,
            fontWeight: 700, cursor: "pointer", fontFamily: "'DM Sans', sans-serif",
          }}
        >
          + Add
        </button>
      </div>

      {/* Add form */}
      {adding && (
        <ContractorForm
          type={type}
          onSave={handleAdd}
          onCancel={() => setAdding(false)}
        />
      )}

      {/* List */}
      {list.length === 0 && !adding ? (
        <div style={{
          textAlign: "center", padding: "32px 20px",
          color: C.textMuted, fontSize: 13,
          border: `1px dashed ${C.border}`, borderRadius: 10,
        }}>
          No {label.toLowerCase()} yet. Click + Add to get started.
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {list.map((c) => (
            editingId === c.id ? (
              <ContractorForm
                key={c.id}
                initial={c}
                type={type}
                onSave={handleEdit}
                onCancel={() => setEditingId(null)}
              />
            ) : (
              <ContractorCard
                key={c.id}
                c={c}
                onEdit={(c) => { setEditingId(c.id); setAdding(false); }}
                onDelete={onDelete}
              />
            )
          ))}
        </div>
      )}
    </div>
  );
}

// GET `path` (null = nothing to load). The result is tied to the path it came from,
// so a stale response never shows under a newer request.
function useApiGet(path, isValid = () => true) {
  const [res, setRes] = useState({ path: null });
  useEffect(() => {
    if (!path) return undefined;
    let live = true;
    api(path)
      .then((d) => { if (live) setRes({ path, data: isValid(d) ? d : null, failed: !isValid(d) }); })
      .catch(() => { if (live) setRes({ path, data: null, failed: true }); });
    return () => { live = false; };
  }, [path]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!path || res.path !== path) return { loading: !!path, data: null, failed: false };
  return { loading: false, data: res.data, failed: res.failed };
}

const CONTRACTOR_VIEWS = [["trades", "By trade"], ["gcs", "GC leaderboard"], ["awards", "State awards"], ["subs", "Proven subs"], ["mine", "My list"]];

// The user's saved GCs and subs (the /contractors list), shared by every view in the tab.
const MyContractorsContext = createContext(null);
const nameKey = (n) => String(n || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

function useMyContractorsState() {
  const [list, setList] = useState([]);
  useEffect(() => {
    api("/contractors").then((d) => setList(Array.isArray(d) ? d : [])).catch(() => {});
  }, []);
  const add = async (data) => {
    const created = await api("/contractors", { method: "POST", body: JSON.stringify(data) });
    if (created?.id) setList((prev) => [...prev, created].sort((a, b) => a.name.localeCompare(b.name)));
    return created;
  };
  const edit = async (id, data) => {
    const updated = await api(`/contractors/${id}`, { method: "PATCH", body: JSON.stringify(data) });
    if (updated?.id) setList((prev) => prev.map((c) => (c.id === id ? updated : c)));
  };
  const remove = async (id) => {
    await api(`/contractors/${id}`, { method: "DELETE" });
    setList((prev) => prev.filter((c) => c.id !== id));
  };
  const savedNames = useMemo(() => new Set(list.map((c) => nameKey(c.name))), [list]);
  return { list, add, edit, remove, savedNames };
}

function ContractorsTab() {
  const mine = useMyContractorsState();
  const [view, setView] = useState(() => {
    try {
      const v = localStorage.getItem("contractors_view");
      return CONTRACTOR_VIEWS.some(([id]) => id === v) ? v : "trades";
    } catch { return "trades"; }
  });
  const choose = (v) => {
    setView(v);
    try { localStorage.setItem("contractors_view", v); } catch { /* storage unavailable */ }
  };
  return (
    <MyContractorsContext.Provider value={mine}>
      <div role="group" aria-label="Contractors view" style={{ display: "flex", gap: 6, marginBottom: 14, flexWrap: "wrap" }}>
        {CONTRACTOR_VIEWS.map(([id, label]) => (
          <button key={id} aria-pressed={view === id} style={chipStyle(view === id, C.sky)} onClick={() => choose(id)}>
            {label}{id === "mine" && mine.list.length ? ` (${mine.list.length})` : ""}
          </button>
        ))}
      </div>
      {view === "gcs" ? <GcLeaderboard />
        : view === "awards" ? <StateAwards />
        : view === "subs" ? <ProvenSubs />
        : view === "mine" ? <MyContractorList />
        : <PermitContractorsSection />}
    </MyContractorsContext.Provider>
  );
}

function csvCell(v) {
  const t = String(v ?? "");
  return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
}

function MyContractorList() {
  const mine = useContext(MyContractorsContext);
  const exportCsv = () => {
    const cols = ["name", "type", "specialty", "phone", "email", "website", "notes"];
    const rows = [cols.join(","), ...mine.list.map((c) => cols.map((k) => csvCell(k === "type" ? (c.type === "gc" ? "GC" : "Sub") : c[k])).join(","))];
    const url = URL.createObjectURL(new Blob([rows.join("\n")], { type: "text/csv" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "yabodle-contractors.csv";
    a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <div>
      <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap", marginBottom: 14 }}>
        <div style={{ color: C.textSub, fontSize: 12, flex: 1, minWidth: 240 }}>
          Your bid list. Add companies here or with ☆ Save on any contractor's page, then export for bid invitations.
        </div>
        {mine.list.length > 0 && <button style={chipStyle(false, C.sky)} onClick={exportCsv}>⬇ Export CSV</button>}
      </div>
      <div style={{ display: "flex", gap: 24, flexWrap: "wrap" }}>
        <ContractorSection type="sub" label="Subcontractors" contractors={mine.list} onAdd={mine.add} onEdit={mine.edit} onDelete={mine.remove} />
        <ContractorSection type="gc" label="General contractors" contractors={mine.list} onAdd={mine.add} onEdit={mine.edit} onDelete={mine.remove} />
      </div>
    </div>
  );
}

const AWARD_TYPE_LABELS = { award: "Awarded", selection: "Selected", shortlist: "Shortlisted", prequalified: "Prequalified" };
const AWARD_DELIVERY_LABELS = {
  "design-bid-build": "Hard bid", cmr: "CM at Risk", "design-build": "Design-build",
  professional: "A/E", idq: "IDQ", "task-order": "Task order", other: "",
};

// Who's winning and who's being shortlisted on state jobs (CofC, The Citadel, Trident Tech),
// from the award notices agencies post. Collected daily from Oct 2026 on.
function StateAwards() {
  const [role, setRole] = useState("construction");
  const [open, setOpen] = useState(null);
  const { data, loading, failed } = useApiGet(`/awards?role=${role}`, (d) => Array.isArray(d?.firms));
  const firms = data?.firms || [];
  const noticeLine = (n) => [
    AWARD_TYPE_LABELS[n.notice_type] || n.notice_type,
    AWARD_DELIVERY_LABELS[n.delivery],
    n.amount ? fmt$(n.amount) : "",
  ].filter(Boolean).join(" · ");
  return (
    <div>
      <div style={{ color: C.textSub, fontSize: 12, marginBottom: 12 }}>
        Firms shortlisted and awarded on state jobs, read from the notices {data?.agencies?.join(", ") || "local agencies"} post.
        Agencies take notices down after a few weeks, so this builds up from October 2026. MUSC posts only on paper and isn't included.
      </div>
      <div role="group" aria-label="Firm type" style={{ display: "flex", gap: 6, marginBottom: 14, flexWrap: "wrap" }}>
        {[["construction", "GCs, CMs & design-builders"], ["design", "Architects & engineers"], ["all", "All"]].map(([id, label]) => (
          <button key={id} aria-pressed={role === id} style={chipStyle(role === id, C.orange)} onClick={() => setRole(id)}>{label}</button>
        ))}
        {data && <span style={{ color: C.textMuted, fontSize: 12, alignSelf: "center" }}>{data.total_notices} notices · {firms.length} firms</span>}
      </div>
      {loading ? (
        <div style={{ textAlign: "center", padding: 40 }}><div style={styles.spinner} /></div>
      ) : failed ? (
        <div style={{ color: C.textMuted, fontSize: 13, padding: 24, textAlign: "center" }}>Couldn't load awards. Try again shortly.</div>
      ) : firms.length === 0 ? (
        <div style={{ color: C.textMuted, fontSize: 13, padding: 24, textAlign: "center", border: `1px dashed ${C.border}`, borderRadius: 10 }}>
          No notices collected yet. The first run happens shortly after each deploy, then daily.
        </div>
      ) : (
        <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, overflow: "hidden" }}>
          {firms.map((f, i) => {
            const isOpen = open === f.key;
            return (
              <div key={f.key} style={{ borderTop: i ? `1px solid ${C.border}` : "none" }}>
                <button type="button" className="card-row" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : f.key)} style={{
                  display: "block", width: "100%", textAlign: "left", padding: "11px 16px", background: "transparent",
                  border: "none", cursor: "pointer", fontFamily: "inherit", color: "inherit",
                }}>
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 10, alignItems: "baseline" }}>
                    <span style={{ fontWeight: 700, fontSize: 14, color: C.text }}>{f.name}</span>
                    {f.awarded_value > 0 && <span style={{ color: C.orange, fontFamily: "'JetBrains Mono', monospace", fontSize: 13 }}>{fmt$(f.awarded_value)}</span>}
                  </div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: "2px 14px", fontSize: 12, color: C.textSub, marginTop: 3 }}>
                    {f.awards > 0 && <span style={{ color: "#22c55e" }}>{f.awards} award{f.awards === 1 ? "" : "s"}</span>}
                    {f.shortlists > 0 && <span>{f.shortlists} shortlist{f.shortlists === 1 ? "" : "s"}</span>}
                    {f.prequalified > 0 && <span>{f.prequalified} prequalified</span>}
                    <span style={{ color: C.textMuted }}>{f.agencies.join(", ")}</span>
                    {f.last_date && <span style={{ color: C.textMuted }}>Last {fmtDate(f.last_date)}</span>}
                  </div>
                </button>
                {isOpen && (
                  <div style={{ padding: "0 16px 12px 16px" }}>
                    {f.notices.map((n, j) => (
                      <div key={j} style={{ fontSize: 12, padding: "5px 0", borderTop: `1px dashed ${C.border}` }}>
                        <span style={{ color: C.textMuted, marginRight: 8 }}>{n.posted_date ? fmtDate(n.posted_date) : "—"}</span>
                        <span style={{ color: C.text }}>{n.project_name || n.project_number}</span>
                        <span style={{ color: C.textMuted }}> · {n.agency} · {noticeLine(n)}</span>
                        {n.source_url && <> · <a href={n.source_url} target="_blank" rel="noopener noreferrer" style={{ color: C.blue }}>Notice</a></>}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

const PROVEN_MIN_VALUES = [[1000000, "$1M+"], [5000000, "$5M+"], [10000000, "$10M+"], [25000000, "$25M+"]];

// Trade contractors with permits on large commercial jobs: subs proven at that scale.
const SUBS_SHOWN_PER_TRADE = 15;

function ProvenSubs() {
  const [minValue, setMinValue] = useState(5000000);
  const [days, setDays] = useState(1825);
  const [showResidential, setShowResidential] = useState(false);
  const [localOnly, setLocalOnly] = useState(false);
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState({});   // trade -> show every sub
  const [selected, setSelected] = useState(null);
  const { data, loading, failed } = useApiGet(
    `/directory/subs?min_value=${minValue}&days=${days}&per_trade=1000${showResidential ? "&include_residential=true" : ""}`,
    (d) => !!d?.trades);

  const selectStyle = {
    background: C.surface, color: C.text, border: `1px solid ${C.border}`, borderRadius: 8,
    padding: "6px 10px", fontSize: 13, fontFamily: "'DM Sans', sans-serif",
  };
  const q = query.trim().toLowerCase();
  const matches = (sub) => (!localOnly || sub.local === true) && (!q || [
    sub.name, sub.contact?.listing_name, sub.contact?.city, ...(sub.gcs || []),
  ].some((v) => (v || "").toLowerCase().includes(q)));
  const trades = Object.entries(data?.trades || {})
    .map(([trade, t]) => [trade, t, t.subs.filter(matches)])
    .filter(([, , subs]) => subs.length > 0 || !q);
  const hiddenResidential = Object.values(data?.trades || {}).reduce((n, t) => n + (t.hidden_residential || 0), 0);

  return (
    <div>
      <ContractorDetail contractor={selected} onClose={() => setSelected(null)} />
      <div style={{ color: C.textSub, fontSize: 12, marginBottom: 12 }}>
        Electrical, plumbing, mechanical, fire and roofing contractors who pulled permits on large commercial jobs,
        matched to the job by parcel and date. City of Charleston permits only.
      </div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 16, alignItems: "center" }}>
        <input type="search" aria-label="Search subs" placeholder="Search subs, GCs or towns" value={query}
          onChange={(e) => setQuery(e.target.value)}
          style={{ ...selectStyle, flex: "1 1 220px", minWidth: 0 }} />
        <select aria-label="Smallest job" value={minValue} onChange={(e) => setMinValue(Number(e.target.value))} style={selectStyle}>
          {PROVEN_MIN_VALUES.map(([v, l]) => <option key={v} value={v}>Jobs {l}</option>)}
        </select>
        <select aria-label="Time window" value={days} onChange={(e) => setDays(Number(e.target.value))} style={selectStyle}>
          {GC_WINDOWS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
        <label style={{ color: C.textSub, fontSize: 12, display: "flex", gap: 5, alignItems: "center", cursor: "pointer" }}>
          <input type="checkbox" checked={localOnly} onChange={(e) => setLocalOnly(e.target.checked)} /> Local only
        </label>
        <label style={{ color: C.textSub, fontSize: 12, display: "flex", gap: 5, alignItems: "center", cursor: "pointer" }}>
          <input type="checkbox" checked={showResidential} onChange={(e) => setShowResidential(e.target.checked)} />
          Show residential subs{!showResidential && hiddenResidential ? ` (${hiddenResidential} hidden)` : ""}
        </label>
        {data && !loading && <span style={{ color: C.textMuted, fontSize: 12 }}>{data.jobs_checked} jobs checked</span>}
      </div>
      {loading ? (
        <div style={{ textAlign: "center", padding: 40 }}><div style={styles.spinner} /></div>
      ) : failed ? (
        <div style={{ color: C.textMuted, fontSize: 13, padding: 24, textAlign: "center" }}>Couldn't load subs. Try again shortly.</div>
      ) : trades.length === 0 ? (
        <div style={{ color: C.textMuted, fontSize: 13, padding: 24, textAlign: "center", border: `1px dashed ${C.border}`, borderRadius: 10 }}>
          {q || localOnly ? "No subs match." : "No trade permits matched to jobs that size yet."}
        </div>
      ) : (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(360px, 100%), 1fr))", gap: 16, alignItems: "start" }}>
          {trades.map(([trade, t, subs]) => {
            const all = q || expanded[trade];
            const shown = all ? subs : subs.slice(0, SUBS_SHOWN_PER_TRADE);
            return (
              <div key={trade} style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, overflow: "hidden" }}>
                <div style={{ padding: "10px 14px", fontWeight: 700, color: C.text, fontSize: 14, borderBottom: `1px solid ${C.border}` }}>
                  {t.label} <span style={{ color: C.textMuted, fontWeight: 400, fontSize: 12 }}>· {q || localOnly ? `${subs.length} of ${t.total}` : t.total}</span>
                </div>
                {shown.length === 0 && (
                  <div style={{ padding: "9px 14px", color: C.textMuted, fontSize: 12 }}>
                    {t.hidden_residential ? `${t.hidden_residential} residential sub${t.hidden_residential === 1 ? "" : "s"} hidden` : "None"}
                  </div>
                )}
                {shown.map((sub) => (
                  <SubRow key={sub.key} sub={sub} onOpen={() => setSelected({ key: sub.key, name: sub.name, kind: "sub", specialty: t.label })} />
                ))}
                {!all && subs.length > SUBS_SHOWN_PER_TRADE && (
                  <button type="button" onClick={() => setExpanded((m) => ({ ...m, [trade]: true }))}
                    style={{ ...homeLinkBtn, display: "block", width: "100%", padding: "8px 14px", fontSize: 12, borderTop: `1px solid ${C.border}`, textAlign: "left" }}>
                    Show all {subs.length}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// "Local" when the sub's business address is in the job's metro counties.
function LocalBadge({ sub }) {
  if (sub.local == null) return null;
  const where = [sub.contact?.city, sub.contact?.state].filter(Boolean).join(", ");
  return sub.local ? (
    <span style={{ color: "#22c55e", fontSize: 11, whiteSpace: "nowrap" }} title={where}>● Local</span>
  ) : (
    <span style={{ color: C.orange, fontSize: 11, whiteSpace: "nowrap" }}>● Out of area{where ? `: ${where}` : ""}</span>
  );
}

function SubContact({ contact }) {
  if (!contact) return null;
  const link = { color: C.sky, textDecoration: "none" };
  const site = contact.website ? contact.website.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "") : "";
  return (
    <div style={{ display: "flex", gap: 10, flexWrap: "wrap", fontSize: 12, marginTop: 3 }}>
      {contact.phone && <a href={`tel:${contact.phone.replace(/[^\d+]/g, "")}`} style={link}>{contact.phone}</a>}
      {contact.email && <a href={`mailto:${contact.email}`} style={link}>{contact.email}</a>}
      {site && <a href={contact.website} target="_blank" rel="noopener noreferrer" style={link}>{site}</a>}
      {contact.address && <span style={{ color: C.textMuted }}>{contact.address.replace(/, USA$/, "")}</span>}
    </div>
  );
}

function SubRow({ sub, onOpen }) {
  return (
    <div style={{ padding: "9px 14px", borderTop: `1px solid ${C.border}` }}>
      <button type="button" className="card-row" onClick={onOpen} aria-label={`${sub.name}: show permits`} style={{
        display: "block", width: "100%", textAlign: "left", padding: 0, background: "transparent",
        border: "none", cursor: "pointer", fontFamily: "inherit", color: "inherit",
      }}>
        <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
          <span style={{ color: C.text, fontWeight: 600, fontSize: 13 }}>{sub.name}</span>
          <span style={{ color: C.orange, fontSize: 12, whiteSpace: "nowrap" }}>{sub.job_count} job{sub.job_count === 1 ? "" : "s"}</span>
        </div>
        <div style={{ color: C.textMuted, fontSize: 11, marginTop: 2 }}>
          {sub.gcs?.length ? `For ${sub.gcs.slice(0, 3).join(", ")}${sub.gcs.length > 3 ? "…" : ""}` : ""}
          {sub.job_value ? ` · ${fmt$(sub.job_value)} of jobs` : ""}
          {sub.last_date ? ` · last ${fmtDate(sub.last_date)}` : ""}
          {sub.primarily_residential ? ` · ${Math.round(sub.residential_share * 100)}% residential` : ""}
        </div>
      </button>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "baseline" }}>
        <SubContact contact={sub.contact} />
        <LocalBadge sub={sub} />
      </div>
      {sub.notes && (
        <div title={sub.notes} style={{ color: C.textSub, fontSize: 11, marginTop: 3, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          📝 {sub.notes}
        </div>
      )}
    </div>
  );
}

const catName = (id) => (ALL_CATEGORIES.find((c) => c.id === id)?.label
  || String(id || "other").replace(/-/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase()));

const LEADER_MIN_VALUES = [[1000000, "$1M+"], [5000000, "$5M+"], [10000000, "$10M+"], [25000000, "$25M+"]];
const GC_WINDOWS = [[365, "Last 12 months"], [730, "Last 2 years"], [1825, "Last 5 years"], [0, "All time"]];

// General contractors winning large commercial permits: who you're competing with.
function GcLeaderboard() {
  const [minValue, setMinValue] = useState(1000000);
  const [days, setDays] = useState(730);
  const [selected, setSelected] = useState(null);
  const { data, loading, failed } = useApiGet(`/directory/gc-leaders?min_value=${minValue}&days=${days}`,
    (d) => Array.isArray(d?.contractors));

  const selectStyle = {
    background: C.surface, color: C.text, border: `1px solid ${C.border}`, borderRadius: 8,
    padding: "6px 10px", fontSize: 13, fontFamily: "'DM Sans', sans-serif",
  };
  const rows = data?.contractors || [];
  const top = rows[0]?.total_value || 1;

  return (
    <div>
      <ContractorDetail contractor={selected} onClose={() => setSelected(null)} />
      <div style={{ color: C.textSub, fontSize: 12, marginBottom: 12 }}>
        General contractors on commercial building permits (City of Charleston, North Charleston, Mount Pleasant),
        ranked by total permit value. Residential permits and specialty trades are left out.
      </div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 16 }}>
        <select aria-label="Smallest permit" value={minValue} onChange={(e) => setMinValue(Number(e.target.value))} style={selectStyle}>
          {LEADER_MIN_VALUES.map(([v, l]) => <option key={v} value={v}>Permits {l}</option>)}
        </select>
        <select aria-label="Time window" value={days} onChange={(e) => setDays(Number(e.target.value))} style={selectStyle}>
          {GC_WINDOWS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
        {data && !loading && <span style={{ color: C.textMuted, fontSize: 12, alignSelf: "center" }}>{data.total} contractors</span>}
      </div>
      {loading ? (
        <div style={{ textAlign: "center", padding: 40 }}><div style={styles.spinner} /></div>
      ) : failed ? (
        <div style={{ color: C.textMuted, fontSize: 13, padding: 24, textAlign: "center" }}>Couldn't load the leaderboard. Try again shortly.</div>
      ) : rows.length === 0 ? (
        <div style={{ color: C.textMuted, fontSize: 13, padding: 24, textAlign: "center", border: `1px dashed ${C.border}`, borderRadius: 10 }}>
          No commercial permits that size in this window.
        </div>
      ) : (
        <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, overflow: "hidden" }}>
          {rows.map((c, i) => (
            <button
              key={c.key}
              type="button"
              className="card-row"
              onClick={() => setSelected({ ...c, kind: "gc" })}
              aria-label={`${c.name}: show permits`}
              style={{
                display: "flex", gap: 12, alignItems: "flex-start", width: "100%", textAlign: "left",
                padding: "12px 16px", background: "transparent", border: "none", fontFamily: "inherit", color: "inherit",
                borderTop: i ? `1px solid ${C.border}` : "none", cursor: "pointer",
              }}
            >
              <span style={{ color: C.textMuted, fontFamily: "'JetBrains Mono', monospace", fontSize: 12, minWidth: 22, paddingTop: 1 }}>{i + 1}</span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 10, alignItems: "baseline" }}>
                  <span style={{ fontWeight: 700, fontSize: 14, color: C.text, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{c.name}</span>
                  <span style={{ color: C.orange, fontWeight: 700, fontFamily: "'JetBrains Mono', monospace", fontSize: 13, whiteSpace: "nowrap" }}>{fmt$(c.total_value)}</span>
                </div>
                <div style={{ height: 4, background: C.border, borderRadius: 2, margin: "6px 0", overflow: "hidden" }}>
                  <div style={{ width: `${Math.max(2, (c.total_value / top) * 100)}%`, height: "100%", background: C.orange }} />
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "2px 14px", fontSize: 12, color: C.textSub }}>
                  <span>{c.job_count} job{c.job_count === 1 ? "" : "s"}</span>
                  <span>Typical {fmt$(c.median_value)}</span>
                  <span>Largest {fmt$(c.largest_value)}</span>
                  {c.last_date && <span style={{ color: C.textMuted }}>Last {fmtDate(c.last_date)}</span>}
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginTop: 6 }}>
                  {Object.entries(c.categories || {}).slice(0, 4).map(([cat, n]) => (
                    <span key={cat} style={{ fontSize: 10, color: C.textSub, border: `1px solid ${C.border}`, borderRadius: 4, padding: "1px 6px" }}>
                      {catName(cat)} · {n}
                    </span>
                  ))}
                </div>
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function SaveContractorButton({ contractor }) {
  const mine = useContext(MyContractorsContext);
  const [busy, setBusy] = useState(false);
  if (!mine) return null;
  const saved = mine.savedNames.has(nameKey(contractor.name));
  const save = async () => {
    setBusy(true);
    try {
      await mine.add({ name: contractor.name, type: contractor.kind === "sub" ? "sub" : "gc", specialty: contractor.specialty || "", phone: "", email: "", website: "", notes: "" });
    } finally { setBusy(false); }
  };
  return saved ? (
    <span style={{ fontSize: 12, color: "#22c55e" }}>★ In your list</span>
  ) : (
    <button style={chipStyle(false, C.orange)} onClick={save} disabled={busy}>☆ Save to my list</button>
  );
}

// Trade contractors who've pulled permits on this GC's jobs, grouped by trade.
function GcSubs({ gcKey, onOpen }) {
  const { data, failed } = useApiGet(gcKey ? `/directory/trades/contractor/subs?key=${encodeURIComponent(gcKey)}` : null,
    (d) => !!d?.trades);
  const trades = Object.entries(data?.trades || {});
  return (
    <div style={{ marginTop: 18, borderTop: `1px solid ${C.border}`, paddingTop: 12 }}>
      <div style={{ fontWeight: 700, color: C.text, fontSize: 14, marginBottom: 4 }}>Subs on their jobs</div>
      <div style={{ color: C.textMuted, fontSize: 11, marginBottom: 8 }}>
        Trade permits on the same parcel within two years of their building permits. City of Charleston only.
      </div>
      {failed ? (
        <div style={{ color: C.textMuted, fontSize: 12 }}>Couldn't load subs.</div>
      ) : !data ? (
        <div style={{ color: C.textMuted, fontSize: 12 }}>Finding subs…</div>
      ) : trades.length === 0 ? (
        <div style={{ color: C.textMuted, fontSize: 12 }}>No trade permits matched to their jobs.</div>
      ) : (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(220px, 100%), 1fr))", gap: 12 }}>
          {trades.map(([trade, t]) => (
            <div key={trade}>
              <div style={{ fontSize: 10, letterSpacing: 1, textTransform: "uppercase", color: C.textMuted, fontFamily: "'Space Mono', monospace", marginBottom: 4 }}>{t.label}</div>
              {t.subs.slice(0, 5).map((sub) => (
                <div key={sub.key} style={{ marginBottom: 5 }}>
                  <button style={{ ...homeLinkBtn, display: "block", fontSize: 12, textAlign: "left" }}
                    onClick={() => onOpen({ key: sub.key, name: sub.name, kind: "sub", specialty: t.label })}>
                    {sub.name} <span style={{ color: C.textMuted }}>· {sub.job_count} job{sub.job_count === 1 ? "" : "s"}</span>
                  </button>
                  {(sub.contact?.phone || sub.local != null) && (
                    <div style={{ display: "flex", gap: 8, fontSize: 11 }}>
                      {sub.contact?.phone && <a href={`tel:${sub.contact.phone.replace(/[^\d+]/g, "")}`} style={{ color: C.sky, textDecoration: "none" }}>{sub.contact.phone}</a>}
                      <LocalBadge sub={sub} />
                    </div>
                  )}
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── USAGE (admins only) ─────────────────────────────────────────────────────

const USAGE_WINDOWS = [[7, "Last 7 days"], [30, "Last 30 days"], [90, "Last 90 days"], [180, "Last 180 days"]];
const USAGE_BAR = "#4596cc";   // validated against C.surface (dark lightness band, 3:1 contrast)

function StatTile({ label, value, note }) {
  return (
    <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 10, padding: "12px 14px", minWidth: 0 }}>
      <div style={{ color: C.textSub, fontSize: 11, textTransform: "uppercase", letterSpacing: 1, fontFamily: "'Space Mono', monospace" }}>{label}</div>
      <div style={{ color: C.text, fontSize: 26, fontWeight: 700, marginTop: 4 }}>{value}</div>
      {note && <div style={{ color: C.textSub, fontSize: 12, marginTop: 2 }}>{note}</div>}
    </div>
  );
}

// Daily active users as bars; hover a day for its numbers.
function DailyUsersChart({ daily }) {
  const [hover, setHover] = useState(null);
  const [W, setW] = useState(720);   // drawn at the container's real width so text stays 11px
  const boxRef = useRef(null);
  useEffect(() => {
    const el = boxRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(240, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const max = Math.max(1, ...daily.map((d) => d.active_users));
  const H = 180, padL = 28, padB = 22, plotW = W - padL, plotH = H - padB - 6;
  const shortDate = (iso) => new Date(iso + "T12:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric" });
  const step = plotW / daily.length;
  const bw = Math.max(2, step - 2);   // 2px gap between bars
  const ticks = [0, Math.ceil(max / 2), max].filter((v, i, a) => a.indexOf(v) === i);
  const y = (v) => 6 + plotH - (v / max) * plotH;
  const h = hover != null ? daily[hover] : null;
  return (
    <div ref={boxRef} style={{ position: "relative" }}>
      <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} style={{ display: "block", maxWidth: "100%" }} role="img"
        aria-label="Daily active users" onMouseLeave={() => setHover(null)}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={padL} x2={W} y1={y(t)} y2={y(t)} stroke={C.border} strokeWidth="1" />
            <text x={padL - 6} y={y(t) + 4} textAnchor="end" fontSize="11" fill={C.textSub}>{t}</text>
          </g>
        ))}
        {daily.map((d, i) => {
          const x = padL + i * step + 1;
          const bh = (d.active_users / max) * plotH;
          return (
            <g key={d.date} onMouseEnter={() => setHover(i)}>
              <rect x={padL + i * step} y={6} width={step} height={plotH} fill="transparent" />
              {bh > 0 && <path d={`M${x},${6 + plotH} v${-Math.max(0, bh - 4)} q0,-4 4,-4 h${Math.max(0, bw - 8)} q4,0 4,4 v${Math.max(0, bh - 4)} z`}
                fill={USAGE_BAR} opacity={hover == null || hover === i ? 1 : 0.55} />}
            </g>
          );
        })}
        {[0, Math.floor(daily.length / 2), daily.length - 1].map((i, k) => (
          <text key={i} x={k === 0 ? padL : k === 2 ? W : padL + i * step + step / 2} y={H - 4}
            textAnchor={k === 0 ? "start" : k === 2 ? "end" : "middle"} fontSize="11" fill={C.textSub}>
            {shortDate(daily[i].date)}
          </text>
        ))}
      </svg>
      {h && (
        <div style={{
          position: "absolute", top: 0, left: `${Math.min(80, ((padL + hover * step) / W) * 100)}%`, pointerEvents: "none",
          background: C.surfaceHi, border: `1px solid ${C.borderHi}`, borderRadius: 8, padding: "6px 10px", fontSize: 12, color: C.text, whiteSpace: "nowrap",
        }}>
          <div style={{ fontWeight: 700 }}>{shortDate(h.date)}</div>
          <div>{h.active_users} active user{h.active_users === 1 ? "" : "s"}</div>
          <div style={{ color: C.textSub }}>{h.logins} sign-in{h.logins === 1 ? "" : "s"} · {h.requests.toLocaleString()} requests{h.errors ? ` · ${h.errors} errors` : ""}</div>
        </div>
      )}
    </div>
  );
}

function UsageTable({ cols, rows, empty }) {
  const th = { textAlign: "left", color: C.textSub, fontWeight: 600, fontSize: 11, padding: "6px 8px", borderBottom: `1px solid ${C.border}`, whiteSpace: "nowrap" };
  const td = { padding: "7px 8px", borderBottom: `1px solid ${C.border}`, color: C.text, fontSize: 13, verticalAlign: "top" };
  if (!rows.length) return <div style={{ color: C.textMuted, fontSize: 13, padding: 8 }}>{empty}</div>;
  return (
    <div style={{ overflowX: "auto" }}>
      <table style={{ width: "100%", borderCollapse: "collapse" }}>
        <thead><tr>{cols.map(([label, , align]) => <th key={label} style={{ ...th, textAlign: align || "left" }}>{label}</th>)}</tr></thead>
        <tbody>{rows.map((r, i) => (
          <tr key={i}>{cols.map(([label, get, align]) => <td key={label} style={{ ...td, textAlign: align || "left", whiteSpace: align ? "nowrap" : undefined }}>{get(r)}</td>)}</tr>
        ))}</tbody>
      </table>
    </div>
  );
}

const ago = (iso) => {
  if (!iso) return "—";
  const mins = Math.round((Date.now() - new Date(iso + "Z").getTime()) / 60000);
  if (mins < 60) return `${Math.max(1, mins)} min ago`;
  if (mins < 48 * 60) return `${Math.round(mins / 60)} h ago`;
  return `${Math.round(mins / 1440)} days ago`;
};

function UsageTab() {
  const [days, setDays] = useState(30);
  const { data, loading, failed } = useApiGet(`/admin/usage?days=${days}`, (d) => !!d?.totals);
  const card = { background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, padding: 14, marginBottom: 16 };
  const h2 = { color: C.text, fontWeight: 700, fontSize: 15, margin: "0 0 10px" };
  const t = data?.totals;
  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 14 }}>
        <div>
          <div style={{ color: C.text, fontWeight: 700, fontSize: 18 }}>Usage</div>
          <div style={{ color: C.textSub, fontSize: 12 }}>Signed-in activity from the API. Visible to admins only.</div>
        </div>
        <select aria-label="Time window" value={days} onChange={(e) => setDays(Number(e.target.value))} style={{
          background: C.surface, color: C.text, border: `1px solid ${C.border}`, borderRadius: 8, padding: "6px 10px", fontSize: 13,
        }}>
          {USAGE_WINDOWS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
      </div>
      {loading && !data ? <div style={{ textAlign: "center", padding: 40 }}><div style={styles.spinner} /></div>
        : failed ? <div style={{ color: C.textMuted, padding: 24, textAlign: "center" }}>Couldn't load usage.</div>
        : data && (
        <>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(170px, 100%), 1fr))", gap: 12, marginBottom: 16 }}>
            <StatTile label="Active users" value={t.active_users} note={`${t.active_users_7d} in the last 7 days`} />
            <StatTile label="Registered" value={t.registered_users} note={`${t.new_users} new in this window`} />
            <StatTile label="Requests" value={t.requests.toLocaleString()} note={`p95 ${t.p95_ms.toLocaleString()} ms`} />
            <StatTile label="Server errors" value={t.errors.toLocaleString()} note={`${(t.error_rate * 100).toFixed(2)}% of requests`} />
          </div>
          <div style={card}>
            <h2 style={h2}>Daily active users</h2>
            <DailyUsersChart daily={data.daily} />
          </div>
          <div style={card}>
            <h2 style={h2}>People</h2>
            <UsageTable empty="No signed-in activity yet." rows={data.users} cols={[
              ["User", (r) => <><div>{r.name || r.email}</div>{r.name && <div style={{ color: C.textSub, fontSize: 12 }}>{r.email}</div>}{r.company && <div style={{ color: C.textSub, fontSize: 12 }}>{r.company}</div>}</>],
              ["Last seen", (r) => ago(r.last_seen)],
              ["Days active", (r) => r.active_days, "right"],
              ["Requests", (r) => r.requests.toLocaleString(), "right"],
              ["Uses most", (r) => <span style={{ color: C.textSub }}>{r.top_features.join(", ")}</span>],
            ]} />
            {data.never_active.length > 0 && (
              <div style={{ color: C.textSub, fontSize: 12, marginTop: 10 }}>
                Not active in this window: {data.never_active.join(", ")}
              </div>
            )}
          </div>
          {data.visitors && (
            <div style={card}>
              <h2 style={h2}>Visitors</h2>
              <div style={{ color: C.textSub, fontSize: 12, margin: "-4px 0 10px" }}>
                Every device that called the app, signed in or not. Location and network are approximate (by IP);
                most show an internet provider rather than a company. IPs are erased after {data.ip_retention_days} days.
              </div>
              <UsageTable empty="No visitors recorded yet." rows={data.visitors} cols={[
                ["Where", (r) => <><div>{r.location || <span style={{ color: C.textMuted }}>Looking up…</span>}</div><div style={{ color: C.textSub, fontSize: 12 }}>{r.network}</div></>],
                ["IP", (r) => <code style={{ fontSize: 12 }}>{r.ip}</code>],
                ["Accounts", (r) => r.accounts.length ? r.accounts.join(", ") : <span style={{ color: C.textMuted }}>not signed in</span>],
                ["Last seen", (r) => ago(r.last_seen)],
                ["Requests", (r) => r.requests.toLocaleString(), "right"],
                ["Sign-ins", (r) => [r.signups ? `${r.signups} sign-up${r.signups === 1 ? "" : "s"}` : "",
                  r.failed_logins ? `${r.failed_logins} failed` : ""].filter(Boolean).join(" · ") || "—", "right"],
              ]} />
            </div>
          )}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(420px, 100%), 1fr))", gap: 16 }}>
            <div style={card}>
              <h2 style={h2}>Features</h2>
              <UsageTable empty="Nothing yet." rows={data.features} cols={[
                ["Feature", (r) => r.feature],
                ["Users", (r) => r.users, "right"],
                ["Requests", (r) => r.requests.toLocaleString(), "right"],
              ]} />
            </div>
            <div style={card}>
              <h2 style={h2}>Errors &amp; slow endpoints</h2>
              <UsageTable empty="No server errors or slow endpoints." rows={data.problem_routes} cols={[
                ["Endpoint", (r) => <code style={{ fontSize: 12 }}>{r.route}</code>],
                ["Errors", (r) => r.errors, "right"],
                ["p95", (r) => `${(r.p95_ms / 1000).toFixed(1)} s`, "right"],
              ]} />
            </div>
          </div>
        </>
      )}
    </div>
  );
}

// One contractor's permits: totals, a map and the list. `contractor` needs `key` and `name`.
function ContractorDetail({ contractor: initial, onClose }) {
  // Subs opened from this page, newest last; tied to the contractor the page was opened for.
  const [nav, setNav] = useState({ root: null, stack: [] });
  const stack = nav.root === initial ? nav.stack : [];
  const setStack = (f) => setNav({ root: initial, stack: f(stack) });
  const contractor = stack.length ? stack[stack.length - 1] : initial;
  const key = contractor?.key;
  const isAdmin = useContext(AdminContext);
  const [version, setVersion] = useState(0);        // bumped after an admin edit, to reload
  const [editing, setEditing] = useState(null);     // key being edited
  const { data, failed } = useApiGet(key ? `/directory/trades/contractor?key=${encodeURIComponent(key)}${version ? `&v=${version}` : ""}` : null,
    (d) => Array.isArray(d?.permits));
  const { data: tradeList } = useApiGet(key ? "/directory/trades/list" : null, Array.isArray);
  const tradeLabel = (id) => tradeList?.find((t) => t.id === id)?.label || id;

  useEffect(() => {
    if (!contractor) return undefined;
    const onKey = (e) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [contractor, onClose]);

  if (!contractor) return null;
  const permits = data?.permits || [];
  const located = permits.filter((p) => p.latitude && p.longitude);
  const bounds = located.length > 1 ? located.map((p) => [p.latitude, p.longitude]) : null;

  return (
    <div
      onClick={(e) => e.target === e.currentTarget && onClose()}
      style={{ position: "fixed", inset: 0, zIndex: 9999, background: "rgba(0,0,0,0.75)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}
    >
      <div role="dialog" aria-modal="true" aria-label={contractor.name} style={{
        background: C.surface, borderRadius: 16, border: `1px solid ${C.border}`, width: "100%", maxWidth: 780,
        maxHeight: "90vh", overflowY: "auto", padding: 24, position: "relative",
      }}>
        <button onClick={onClose} aria-label="Close" style={{ position: "absolute", top: 14, right: 14, background: "transparent", border: "none", color: C.textSub, fontSize: 20, cursor: "pointer" }}>✕</button>
        {stack.length > 0 && (
          <button style={{ ...homeLinkBtn, fontSize: 12, marginBottom: 6 }} onClick={() => setStack((st) => st.slice(0, -1))}>
            ← Back to {(stack.length > 1 ? stack[stack.length - 2] : initial).name}
          </button>
        )}
        <div style={{ fontSize: 11, color: C.textMuted, textTransform: "uppercase", letterSpacing: ".07em", marginBottom: 4 }}>
          {data?.trades?.length
            ? (data.trades.length === 1 && data.trades[0] === "vendor" ? "Vendor / supplier"
              : data.trades.length === 1 && data.trades[0] === "general" ? (contractor.kind === "sub" ? "Subcontractor" : "General contractor")
              : `${contractor.kind === "gc" ? "Contractor" : "Subcontractor"} · ${data.trades.map(tradeLabel).join(", ")}`)
            : contractor.kind === "sub" ? `Subcontractor${contractor.specialty ? ` · ${contractor.specialty}` : ""}` : contractor.kind === "gc" ? "General contractor" : "Contractor"}
          {data?.edit?.hidden && <span style={{ color: C.orange, marginLeft: 8 }}>· Hidden from lists</span>}
        </div>
        <h2 style={{ margin: "0 32px 4px 0", color: C.text, fontSize: 20 }}>
          {data?.name || contractor.name}<LicensedBadge licenses={contractor.licenses} />
        </h2>
        <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          <SaveContractorButton contractor={contractor} />
          {isAdmin && data && editing !== key && (
            <button style={chipStyle(false, C.sky)} onClick={() => setEditing(key)}>✎ Edit (admin)</button>
          )}
        </div>
        {data && <SubContact contact={data.contact} />}
        {data?.notes && (
          <div style={{ margin: "10px 0 4px", padding: "10px 12px", background: `${C.navy}40`, border: `1px solid ${C.border}`, borderRadius: 8, color: C.text, fontSize: 13, whiteSpace: "pre-wrap" }}>
            <div style={{ fontSize: 10, color: C.textMuted, textTransform: "uppercase", letterSpacing: ".07em", marginBottom: 4 }}>Notes</div>
            {data.notes}
          </div>
        )}
        {isAdmin && data && editing === key && (
          <ContractorEditForm contractorKey={key} data={data} tradeList={tradeList || []}
            onDone={(changed) => { setEditing(null); if (changed) setVersion((v) => v + 1); }} />
        )}
        {contractor.also_known_as?.length > 0 && (
          <div style={{ fontSize: 11, color: C.textMuted, fontStyle: "italic", marginBottom: 6 }}>aka {contractor.also_known_as.join(", ")}</div>
        )}
        {failed ? (
          <div style={{ color: C.textMuted, padding: "30px 0", textAlign: "center" }}>Couldn't load this contractor's permits.</div>
        ) : !data ? (
          <div style={{ textAlign: "center", padding: 40 }}><div style={styles.spinner} /></div>
        ) : (
          <>
            <div style={{ display: "flex", gap: 20, flexWrap: "wrap", margin: "10px 0 14px", fontSize: 13, color: C.textSub }}>
              <span title={`${data.permit_count} permits; phase permits on one site count as one job`}>
                <strong style={{ color: C.text }}>{data.job_count ?? data.permit_count}</strong> jobs
              </span>
              <span><strong style={{ color: C.orange }}>{fmt$(data.total_value)}</strong> total</span>
              {data.open_jobs > 0 && (
                <span title="Jobs with a permit still open (issued, in review) in the last 3 years">
                  <strong style={{ color: C.sky }}>{data.open_jobs}</strong> active now
                </span>
              )}
              {(permits[0]?.last_date || permits[0]?.date) && <span>Most recent {fmtDate(permits[0].last_date || permits[0].date)}</span>}
            </div>
            {located.length > 0 && (
              <div style={{ height: 240, borderRadius: 10, overflow: "hidden", border: `1px solid ${C.border}`, marginBottom: 14 }}>
                <MapContainer
                  {...(bounds ? { bounds, boundsOptions: { padding: [24, 24], maxZoom: 15 } } : { center: [located[0].latitude, located[0].longitude], zoom: 15 })}
                  style={{ height: "100%", width: "100%" }}
                  scrollWheelZoom={false}
                >
                  <DarkBasemap />
                  {located.map((p) => (
                    <CircleMarker key={p.id} center={[p.latitude, p.longitude]} radius={6}
                      pathOptions={{ color: C.orange, fillColor: C.orange, fillOpacity: 0.7, weight: 1 }}>
                      <Tooltip>{p.address || p.title}{p.value ? ` · ${fmt$(p.value)}` : ""}</Tooltip>
                    </CircleMarker>
                  ))}
                </MapContainer>
              </div>
            )}
            {permits.length === 0 ? (
              <div style={{ color: C.textMuted, fontSize: 13 }}>No permits found under this name.</div>
            ) : (
              <div>
                {permits.map((p) => (
                  <div key={p.id} style={{ display: "flex", gap: 12, padding: "9px 0", borderTop: `1px solid ${C.border}`, fontSize: 13 }}>
                    <span style={{ color: C.textMuted, fontSize: 12, minWidth: 92, whiteSpace: "nowrap" }}>{fmtDate(p.date)}</span>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ color: C.text }}>{p.address || p.title}</div>
                      <div style={{ color: C.textMuted, fontSize: 11 }}>
                        {[catName(p.category), p.city, p.permit_count > 1 ? `${p.permit_count} permits` : p.permit_number,
                          p.open ? "active" : ""].filter(Boolean).join(" · ")}
                        {p.source_url && <> · <a href={p.source_url} target="_blank" rel="noopener noreferrer" style={{ color: C.blue }}>Source</a></>}
                      </div>
                    </div>
                    <span style={{ color: C.text, fontFamily: "'JetBrains Mono', monospace", fontSize: 12, whiteSpace: "nowrap" }}>{p.value ? fmt$(p.value) : "—"}</span>
                  </div>
                ))}
                {(data.job_count ?? data.permit_count) > permits.length && (
                  <div style={{ color: C.textMuted, fontSize: 12, paddingTop: 8 }}>Showing the {permits.length} most recent of {data.job_count ?? data.permit_count} jobs.</div>
                )}
              </div>
            )}
            {contractor.kind !== "sub" && (
              <GcSubs gcKey={key} onOpen={(sub) => setStack((st) => [...st, sub])} />
            )}
          </>
        )}
      </div>
    </div>
  );
}


// ─── CONTRACTOR EDITS (admins only) ─────────────────────────────────────────

const CONTACT_FIELDS = [["phone", "Phone"], ["email", "Email"], ["website", "Website"], ["address", "Address"]];
const adminInput = {
  background: C.bg, color: C.text, border: `1px solid ${C.border}`, borderRadius: 7, padding: "7px 10px",
  fontSize: 13, fontFamily: "'DM Sans', sans-serif", width: "100%", boxSizing: "border-box",
};
const adminLabel = { display: "block", fontSize: 11, color: C.textMuted, marginBottom: 3 };
const adminBtn = (primary) => ({
  padding: "7px 16px", background: primary ? C.orange : "none", color: primary ? "#000" : C.textSub,
  border: primary ? "none" : `1px solid ${C.border}`, borderRadius: 8, fontWeight: primary ? 700 : 400,
  fontSize: 13, cursor: "pointer", fontFamily: "'DM Sans', sans-serif",
});

function TradePicker({ tradeList, value, onChange }) {
  const toggle = (id) => onChange(value.includes(id) ? value.filter((t) => t !== id) : [...value, id]);
  return (
    <div role="group" aria-label="Trades" style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
      {tradeList.map((t) => (
        <button key={t.id} type="button" aria-pressed={value.includes(t.id)} style={chipStyle(value.includes(t.id), C.sky)} onClick={() => toggle(t.id)}>
          {TRADE_ICONS[t.id] || ""} {t.label}
        </button>
      ))}
    </div>
  );
}

// Admin form on a contractor's page: name, trade, contact details, notes, hidden.
// Contact fields start from what's shown; a field left at the looked-up value stays automatic,
// and a cleared field hides the looked-up value.
function ContractorEditForm({ contractorKey, data, tradeList, onDone }) {
  const edit = data.edit || {};
  const auto = data.auto_contact || {};
  const [form, setForm] = useState(() => ({
    name: edit.name || "",
    trades: edit.trades || [],
    notes: edit.notes || "",
    hidden: !!edit.hidden,
    ...Object.fromEntries(CONTACT_FIELDS.map(([f]) => [f, edit[f] ?? auto[f] ?? ""])),
  }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  const autoLabel = (data.auto_trades || []).map((t) => tradeList.find((x) => x.id === t)?.label || t).join(", ");

  const save = async () => {
    setBusy(true); setError("");
    try {
      const body = { name: form.name.trim(), label: data.permit_name || "", trades: form.trades, notes: form.notes, hidden: form.hidden };
      for (const [f] of CONTACT_FIELDS) {
        const v = form[f].trim();
        body[f] = v === (auto[f] || "") ? null : v;
      }
      await apiSend(`/admin/contractors/${encodeURIComponent(contractorKey)}`, "PUT", body);
      onDone(true);
    } catch (e) { setError(e.message); } finally { setBusy(false); }
  };
  const reset = async () => {
    if (!window.confirm(edit.added
      ? "Remove this company? It was added by hand, so it will disappear from every list."
      : "Undo every change to this contractor (name, trade, contact details, notes, hidden)?")) return;
    setBusy(true); setError("");
    try {
      await apiSend(`/admin/contractors/${encodeURIComponent(contractorKey)}`, "DELETE");
      onDone(true);
    } catch (e) { setError(e.message); } finally { setBusy(false); }
  };

  return (
    <div style={{ margin: "12px 0", padding: 14, border: `1px solid ${C.sky}55`, borderRadius: 10, background: `${C.sky}0a` }}>
      <div style={{ fontWeight: 700, color: C.text, fontSize: 14, marginBottom: 2 }}>Edit contractor</div>
      <div style={{ color: C.textMuted, fontSize: 11, marginBottom: 12 }}>
        Every user sees these changes.{edit.updated_by ? ` Last changed by ${edit.updated_by}${edit.updated_at ? ` on ${fmtDate(edit.updated_at)}` : ""}.` : ""}
      </div>
      <label style={adminLabel} htmlFor="ce-name">Display name (blank = name on permits)</label>
      <input id="ce-name" style={{ ...adminInput, marginBottom: 12 }} value={form.name} placeholder={data.permit_name || ""} onChange={(e) => set("name", e.target.value)} />

      <div style={adminLabel}>
        Category {form.trades.length === 0 ? `(automatic${autoLabel ? `: ${autoLabel}` : ""})` : ""}
        {form.trades.length > 0 && (
          <button type="button" style={{ ...homeLinkBtn, fontSize: 11, marginLeft: 8 }} onClick={() => set("trades", [])}>Use automatic</button>
        )}
      </div>
      <div style={{ marginBottom: 12 }}><TradePicker tradeList={tradeList} value={form.trades} onChange={(v) => set("trades", v)} /></div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(220px, 100%), 1fr))", gap: 10, marginBottom: 12 }}>
        {CONTACT_FIELDS.map(([f, label]) => (
          <div key={f}>
            <label style={adminLabel} htmlFor={`ce-${f}`}>
              {label}{auto[f] && form[f].trim() !== auto[f] ? " (changed)" : ""}
            </label>
            <input id={`ce-${f}`} style={adminInput} value={form[f]} onChange={(e) => set(f, e.target.value)}
              placeholder={auto[f] ? `Hidden (was ${auto[f]})` : ""} />
          </div>
        ))}
      </div>

      <label style={adminLabel} htmlFor="ce-notes">Notes</label>
      <textarea id="ce-notes" rows={4} style={{ ...adminInput, resize: "vertical", marginBottom: 10 }} value={form.notes}
        onChange={(e) => set("notes", e.target.value)} placeholder="Shown on this contractor's page to everyone" />

      <label style={{ color: C.textSub, fontSize: 12, display: "flex", gap: 6, alignItems: "center", cursor: "pointer", marginBottom: 12 }}>
        <input type="checkbox" checked={form.hidden} onChange={(e) => set("hidden", e.target.checked)} />
        Hide from all contractor lists
      </label>

      {error && <div role="alert" style={{ color: "#ef4444", fontSize: 12, marginBottom: 8 }}>{error}</div>}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button style={adminBtn(true)} onClick={save} disabled={busy}>{busy ? "Saving…" : "Save"}</button>
        <button style={adminBtn(false)} onClick={() => onDone(false)} disabled={busy}>Cancel</button>
        {data.edit && (
          <button style={{ ...adminBtn(false), marginLeft: "auto", color: C.orange }} onClick={reset} disabled={busy}>
            {edit.added ? "Remove company" : "Undo all changes"}
          </button>
        )}
      </div>
    </div>
  );
}

// Add a company that doesn't pull permits, e.g. a vendor or supplier.
function AddCompanyForm({ tradeList, onAdded }) {
  const blank = { name: "", trades: ["vendor"], phone: "", email: "", website: "", address: "", notes: "" };
  const [form, setForm] = useState(blank);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  const add = async () => {
    setBusy(true); setError("");
    try {
      const body = { ...form, name: form.name.trim() };
      for (const [f] of CONTACT_FIELDS) body[f] = form[f].trim() || null;
      const created = await apiSend("/admin/contractors", "POST", body);
      setForm(blank);
      onAdded(created);
    } catch (e) { setError(e.message); } finally { setBusy(false); }
  };
  return (
    <div style={{ padding: 14, border: `1px solid ${C.border}`, borderRadius: 12, background: C.surface, marginBottom: 16 }}>
      <div style={{ fontWeight: 700, color: C.text, fontSize: 15, marginBottom: 2 }}>Add a company</div>
      <div style={{ color: C.textMuted, fontSize: 12, marginBottom: 12 }}>For vendors, suppliers and others who don't show up in permits. They appear under their category in Contractors → By trade.</div>
      <label style={adminLabel} htmlFor="ac-name">Company name</label>
      <input id="ac-name" style={{ ...adminInput, marginBottom: 12 }} value={form.name} onChange={(e) => set("name", e.target.value)} />
      <div style={adminLabel}>Category</div>
      <div style={{ marginBottom: 12 }}><TradePicker tradeList={tradeList} value={form.trades} onChange={(v) => set("trades", v)} /></div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(220px, 100%), 1fr))", gap: 10, marginBottom: 12 }}>
        {CONTACT_FIELDS.map(([f, label]) => (
          <div key={f}>
            <label style={adminLabel} htmlFor={`ac-${f}`}>{label}</label>
            <input id={`ac-${f}`} style={adminInput} value={form[f]} onChange={(e) => set(f, e.target.value)} />
          </div>
        ))}
      </div>
      <label style={adminLabel} htmlFor="ac-notes">Notes</label>
      <textarea id="ac-notes" rows={3} style={{ ...adminInput, resize: "vertical", marginBottom: 10 }} value={form.notes} onChange={(e) => set("notes", e.target.value)} />
      {error && <div role="alert" style={{ color: "#ef4444", fontSize: 12, marginBottom: 8 }}>{error}</div>}
      <button style={adminBtn(true)} onClick={add} disabled={busy || !form.name.trim() || form.trades.length === 0}>
        {busy ? "Adding…" : "Add company"}
      </button>
    </div>
  );
}

function ContractorEditsAdmin() {
  const [version, setVersion] = useState(0);
  const [selected, setSelected] = useState(null);
  const [query, setQuery] = useState("");
  const { data: edits, loading, failed } = useApiGet(`/admin/contractors${version ? `?v=${version}` : ""}`, Array.isArray);
  const { data: tradeList } = useApiGet("/directory/trades/list", Array.isArray);
  const label = (id) => tradeList?.find((t) => t.id === id)?.label || id;
  const q = query.trim().toLowerCase();
  const shown = (edits || []).filter((e) => !q || [e.label, e.key, e.notes].some((v) => (v || "").toLowerCase().includes(q)));
  const close = () => { setSelected(null); setVersion((v) => v + 1); };
  return (
    <div>
      <ContractorDetail contractor={selected} onClose={close} />
      <AddCompanyForm tradeList={tradeList || []} onAdded={(c) => { setVersion((v) => v + 1); setSelected({ key: c.key, name: c.name, kind: "sub" }); }} />
      <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, overflow: "hidden" }}>
        <div style={{ padding: "12px 14px", display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", borderBottom: `1px solid ${C.border}` }}>
          <div style={{ flex: "1 1 200px" }}>
            <div style={{ fontWeight: 700, color: C.text, fontSize: 15 }}>Edited and added contractors</div>
            <div style={{ color: C.textMuted, fontSize: 12 }}>To edit any other contractor, open it from the Contractors tab and choose Edit.</div>
          </div>
          <input type="search" aria-label="Search edited contractors" placeholder="Search" value={query} onChange={(e) => setQuery(e.target.value)}
            style={{ ...adminInput, width: 200 }} />
        </div>
        {loading && !edits ? <div style={{ textAlign: "center", padding: 30 }}><div style={styles.spinner} /></div>
          : failed ? <div style={{ color: C.textMuted, padding: 20, textAlign: "center" }}>Couldn't load edits.</div>
          : shown.length === 0 ? <div style={{ color: C.textMuted, padding: 20, textAlign: "center", fontSize: 13 }}>{q ? "No matches." : "No contractors edited yet."}</div>
          : shown.map((e) => (
            <button key={e.key} type="button" className="card-row" onClick={() => setSelected({ key: e.key, name: e.label, kind: "sub" })} style={{
              display: "block", width: "100%", textAlign: "left", padding: "10px 14px", background: "transparent", border: "none",
              borderTop: `1px solid ${C.border}`, cursor: "pointer", fontFamily: "inherit", color: "inherit",
            }}>
              <div style={{ display: "flex", gap: 8, alignItems: "baseline", flexWrap: "wrap" }}>
                <span style={{ color: C.text, fontWeight: 600, fontSize: 13 }}>{e.label}</span>
                {e.added && <span style={{ fontSize: 10, color: C.sky }}>ADDED</span>}
                {e.hidden && <span style={{ fontSize: 10, color: C.orange }}>HIDDEN</span>}
                <span style={{ color: C.textMuted, fontSize: 11, marginLeft: "auto" }}>{e.updated_by}{e.updated_at ? ` · ${fmtDate(e.updated_at)}` : ""}</span>
              </div>
              <div style={{ color: C.textMuted, fontSize: 11, marginTop: 2 }}>
                {e.trades.length ? e.trades.map(label).join(", ") : "Automatic category"}
                {e.notes ? ` · 📝 ${e.notes.length > 80 ? `${e.notes.slice(0, 80)}…` : e.notes}` : ""}
              </div>
            </button>
          ))}
      </div>
    </div>
  );
}

const ADMIN_VIEWS = [["usage", "Usage"], ["contractors", "Contractors"], ["parcels", "Parcels"]];

function AdminTab() {
  const [view, setView] = useState(() => {
    try {
      const v = localStorage.getItem("admin_view");
      return ADMIN_VIEWS.some(([id]) => id === v) ? v : "usage";
    } catch { return "usage"; }
  });
  const choose = (v) => {
    setView(v);
    try { localStorage.setItem("admin_view", v); } catch { /* storage unavailable */ }
  };
  return (
    <div>
      <div role="group" aria-label="Admin view" style={{ display: "flex", gap: 6, marginBottom: 14 }}>
        {ADMIN_VIEWS.map(([id, label]) => (
          <button key={id} aria-pressed={view === id} style={chipStyle(view === id, C.sky)} onClick={() => choose(id)}>{label}</button>
        ))}
      </div>
      {view === "contractors" ? <ContractorEditsAdmin /> : view === "parcels" ? <ParcelNotesAdmin /> : <UsageTab />}
    </div>
  );
}


// ─── COMPANY PROFILE TAB ─────────────────────────────────────────────────────

function OrgInfoForm({ org, onSaved }) {
  const [form, setForm] = useState({
    legal_name: org.legal_name || "",
    entity_type: org.entity_type || "",
    address_street: org.address_street || "",
    address_city: org.address_city || "",
    address_state: org.address_state || "SC",
    address_zip: org.address_zip || "",
    phone: org.phone || "",
    fax: org.fax || "",
    email: org.email || "",
    website: org.website || "",
    contractor_license_number: org.contractor_license_number || "",
    license_classifications: (org.license_classifications || []).join(", "),
    insurance_company: org.insurance_company || "",
    insurance_agent_name: org.insurance_agent_name || "",
    insurance_agent_phone: org.insurance_agent_phone || "",
    bonding_company: org.bonding_company || "",
    bonding_agent_name: org.bonding_agent_name || "",
    bonding_agent_phone: org.bonding_agent_phone || "",
    bonding_capacity: org.bonding_capacity || "",
    emr: org.emr || "",
    safety_meeting_frequency: org.safety_meeting_frequency || "",
  });
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState("");

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const save = async () => {
    setSaving(true);
    const payload = { ...form, license_classifications: form.license_classifications.split(",").map((s) => s.trim()).filter(Boolean) };
    await api("/profile/org", { method: "PUT", body: JSON.stringify(payload) });
    setSaving(false);
    setMsg("✓ Saved");
    setTimeout(() => setMsg(""), 3000);
    onSaved();
  };

  const inp = { width: "100%", padding: "10px 12px", background: C.bg, border: `1px solid ${C.border}`, borderRadius: 8, color: C.text, fontSize: 14, outline: "none", fontFamily: "'DM Sans', sans-serif", boxSizing: "border-box" };
  const lbl = { fontSize: 12, color: C.textSub, marginBottom: 4, display: "block" };
  const grp = { marginBottom: 14 };
  const g2 = { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 };
  const g3 = { display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 12 };
  const g4 = { display: "grid", gridTemplateColumns: "1fr 1fr 1fr 1fr", gap: 12 };
  const divider = { borderTop: `1px solid ${C.border}`, marginTop: 4, paddingTop: 14, marginBottom: 14 };
  const sectionLabel = { fontSize: 12, color: C.textMuted, fontWeight: 600, textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 10 };

  return (
    <div>
      <div style={g2}>
        <div style={grp}><label style={lbl}>Legal Business Name</label><input style={inp} value={form.legal_name} onChange={set("legal_name")} /></div>
        <div style={grp}><label style={lbl}>Entity Type</label><input style={inp} value={form.entity_type} onChange={set("entity_type")} placeholder="Corporation, LLC, etc." /></div>
      </div>
      <div style={grp}><label style={lbl}>Street Address</label><input style={inp} value={form.address_street} onChange={set("address_street")} /></div>
      <div style={g3}>
        <div style={grp}><label style={lbl}>City</label><input style={inp} value={form.address_city} onChange={set("address_city")} /></div>
        <div style={grp}><label style={lbl}>State</label><input style={inp} value={form.address_state} onChange={set("address_state")} /></div>
        <div style={grp}><label style={lbl}>ZIP</label><input style={inp} value={form.address_zip} onChange={set("address_zip")} /></div>
      </div>
      <div style={g2}>
        <div style={grp}><label style={lbl}>Phone</label><input style={inp} value={form.phone} onChange={set("phone")} /></div>
        <div style={grp}><label style={lbl}>Fax</label><input style={inp} value={form.fax} onChange={set("fax")} /></div>
      </div>
      <div style={g2}>
        <div style={grp}><label style={lbl}>Email</label><input style={inp} value={form.email} onChange={set("email")} /></div>
        <div style={grp}><label style={lbl}>Website</label><input style={inp} value={form.website} onChange={set("website")} /></div>
      </div>
      <div style={g2}>
        <div style={grp}><label style={lbl}>SC License Number</label><input style={inp} value={form.contractor_license_number} onChange={set("contractor_license_number")} /></div>
        <div style={grp}><label style={lbl}>Classifications (comma-separated)</label><input style={inp} value={form.license_classifications} onChange={set("license_classifications")} placeholder="General, Mechanical, etc." /></div>
      </div>
      <div style={divider}>
        <div style={sectionLabel}>Insurance</div>
        <div style={g3}>
          <div style={grp}><label style={lbl}>Company</label><input style={inp} value={form.insurance_company} onChange={set("insurance_company")} /></div>
          <div style={grp}><label style={lbl}>Agent Name</label><input style={inp} value={form.insurance_agent_name} onChange={set("insurance_agent_name")} /></div>
          <div style={grp}><label style={lbl}>Agent Phone</label><input style={inp} value={form.insurance_agent_phone} onChange={set("insurance_agent_phone")} /></div>
        </div>
      </div>
      <div style={divider}>
        <div style={sectionLabel}>Bonding</div>
        <div style={g4}>
          <div style={grp}><label style={lbl}>Company</label><input style={inp} value={form.bonding_company} onChange={set("bonding_company")} /></div>
          <div style={grp}><label style={lbl}>Agent Name</label><input style={inp} value={form.bonding_agent_name} onChange={set("bonding_agent_name")} /></div>
          <div style={grp}><label style={lbl}>Agent Phone</label><input style={inp} value={form.bonding_agent_phone} onChange={set("bonding_agent_phone")} /></div>
          <div style={grp}><label style={lbl}>Capacity</label><input style={inp} value={form.bonding_capacity} onChange={set("bonding_capacity")} placeholder="$5,000,000" /></div>
        </div>
      </div>
      <div style={g2}>
        <div style={grp}><label style={lbl}>EMR</label><input style={inp} value={form.emr} onChange={set("emr")} placeholder="0.85" /></div>
        <div style={grp}><label style={lbl}>Safety Meeting Frequency</label><input style={inp} value={form.safety_meeting_frequency} onChange={set("safety_meeting_frequency")} placeholder="Weekly" /></div>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 12, marginTop: 4 }}>
        <button onClick={save} disabled={saving} style={{ padding: "10px 24px", background: C.orange, color: "#000", border: "none", borderRadius: 8, fontWeight: 700, fontSize: 14, cursor: "pointer", fontFamily: "'DM Sans', sans-serif" }}>
          {saving ? "Saving…" : "Save"}
        </button>
        {msg && <span style={{ color: C.sky, fontSize: 14 }}>{msg}</span>}
      </div>
    </div>
  );
}

function PrincipalsSection({ org, onChanged }) {
  const blank = { name: "", title: "", other_businesses: "", order: 0 };
  const [form, setForm] = useState(null);
  const [saving, setSaving] = useState(false);
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const save = async () => {
    setSaving(true);
    if (form.id) await api(`/profile/org/principals/${form.id}`, { method: "PATCH", body: JSON.stringify(form) });
    else await api("/profile/org/principals", { method: "POST", body: JSON.stringify(form) });
    setSaving(false); setForm(null); onChanged();
  };

  const del = async (id) => { await api(`/profile/org/principals/${id}`, { method: "DELETE" }); onChanged(); };

  const inp = { width: "100%", padding: "9px 11px", background: C.bg, border: `1px solid ${C.border}`, borderRadius: 8, color: C.text, fontSize: 14, outline: "none", fontFamily: "'DM Sans', sans-serif", boxSizing: "border-box" };
  const lbl = { fontSize: 12, color: C.textSub, marginBottom: 4, display: "block" };
  const btn = (primary) => ({ padding: "8px 20px", background: primary ? C.orange : "none", color: primary ? "#000" : C.textSub, border: primary ? "none" : `1px solid ${C.border}`, borderRadius: 8, fontWeight: primary ? 700 : 400, fontSize: 14, cursor: "pointer", fontFamily: "'DM Sans', sans-serif" });

  return (
    <div>
      {!(org.principals || []).length && !form && <div style={{ color: C.textMuted, fontSize: 14, marginBottom: 12 }}>No principals added yet.</div>}
      {(org.principals || []).map((p) => (
        <div key={p.id} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "10px 14px", background: C.bg, borderRadius: 8, marginBottom: 8 }}>
          <div>
            <div style={{ fontWeight: 600, fontSize: 14, color: C.text }}>{p.name || "(no name)"}</div>
            <div style={{ fontSize: 12, color: C.textSub }}>{p.title}</div>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button onClick={() => setForm({ ...p })} style={{ background: "none", border: "none", color: C.textSub, cursor: "pointer", fontSize: 16 }}>✏️</button>
            <button onClick={() => del(p.id)} style={{ background: "none", border: "none", color: C.textMuted, cursor: "pointer", fontSize: 16 }}>🗑️</button>
          </div>
        </div>
      ))}
      {form !== null ? (
        <div style={{ background: C.bg, border: `1px solid ${C.borderHi}`, borderRadius: 8, padding: 16, marginBottom: 12 }}>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, marginBottom: 12 }}>
            <div><label style={lbl}>Name</label><input style={inp} value={form.name} onChange={set("name")} /></div>
            <div><label style={lbl}>Title</label><input style={inp} value={form.title} onChange={set("title")} /></div>
          </div>
          <div style={{ marginBottom: 12 }}><label style={lbl}>Other Businesses</label><textarea style={{ ...inp, resize: "vertical", minHeight: 60 }} value={form.other_businesses} onChange={set("other_businesses")} /></div>
          <div style={{ display: "flex", gap: 8 }}>
            <button onClick={save} disabled={saving} style={btn(true)}>{saving ? "Saving…" : form.id ? "Update" : "Add"}</button>
            <button onClick={() => setForm(null)} style={btn(false)}>Cancel</button>
          </div>
        </div>
      ) : (
        <button onClick={() => setForm({ ...blank })} style={{ padding: "8px 16px", background: "none", border: `1px solid ${C.border}`, borderRadius: 8, color: C.sky, cursor: "pointer", fontSize: 13, fontFamily: "'DM Sans', sans-serif" }}>+ Add Principal</button>
      )}
    </div>
  );
}

function ProjectRefsSection({ org, onChanged }) {
  const blank = { project_name: "", owner_name: "", owner_contact: "", owner_phone: "", contract_value: "", completion_date: "", scope_of_work: "", description: "", your_role: "", ref_type: "general" };
  const [form, setForm] = useState(null);
  const [saving, setSaving] = useState(false);
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const save = async () => {
    setSaving(true);
    const payload = { ...form, contract_value: form.contract_value ? parseFloat(form.contract_value) : null };
    if (form.id) await api(`/profile/org/projects/${form.id}`, { method: "PATCH", body: JSON.stringify(payload) });
    else await api("/profile/org/projects", { method: "POST", body: JSON.stringify(payload) });
    setSaving(false); setForm(null); onChanged();
  };

  const del = async (id) => { await api(`/profile/org/projects/${id}`, { method: "DELETE" }); onChanged(); };

  const inp = { width: "100%", padding: "9px 11px", background: C.bg, border: `1px solid ${C.border}`, borderRadius: 8, color: C.text, fontSize: 14, outline: "none", fontFamily: "'DM Sans', sans-serif", boxSizing: "border-box" };
  const lbl = { fontSize: 12, color: C.textSub, marginBottom: 4, display: "block" };
  const btn = (primary) => ({ padding: "8px 20px", background: primary ? C.orange : "none", color: primary ? "#000" : C.textSub, border: primary ? "none" : `1px solid ${C.border}`, borderRadius: 8, fontWeight: primary ? 700 : 400, fontSize: 14, cursor: "pointer", fontFamily: "'DM Sans', sans-serif" });

  const RefList = ({ type, label }) => {
    const items = (org.project_refs || []).filter((r) => r.ref_type === type);
    return (
      <div style={{ marginBottom: 20 }}>
        <div style={{ fontSize: 12, color: C.textMuted, fontWeight: 600, textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 8 }}>{label}</div>
        {!items.length && <div style={{ color: C.textMuted, fontSize: 14, marginBottom: 8 }}>None added yet.</div>}
        {items.map((r) => (
          <div key={r.id} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "10px 14px", background: C.bg, borderRadius: 8, marginBottom: 8 }}>
            <div>
              <div style={{ fontWeight: 600, fontSize: 14, color: C.text }}>{r.project_name || "(no name)"}</div>
              <div style={{ fontSize: 12, color: C.textSub }}>{r.owner_name}{r.contract_value ? ` · $${Number(r.contract_value).toLocaleString()}` : ""}{r.completion_date ? ` · ${r.completion_date}` : ""}</div>
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <button onClick={() => setForm({ ...r, contract_value: r.contract_value || "" })} style={{ background: "none", border: "none", color: C.textSub, cursor: "pointer", fontSize: 16 }}>✏️</button>
              <button onClick={() => del(r.id)} style={{ background: "none", border: "none", color: C.textMuted, cursor: "pointer", fontSize: 16 }}>🗑️</button>
            </div>
          </div>
        ))}
        {!form && <button onClick={() => setForm({ ...blank, ref_type: type })} style={{ padding: "8px 16px", background: "none", border: `1px solid ${C.border}`, borderRadius: 8, color: C.sky, cursor: "pointer", fontSize: 13, fontFamily: "'DM Sans', sans-serif" }}>+ Add {type === "state" ? "State" : "General"} Project</button>}
      </div>
    );
  };

  return (
    <div>
      <RefList type="general" label="General Projects" />
      <RefList type="state" label="State Agency Projects" />
      {form !== null && (
        <div style={{ background: C.bg, border: `1px solid ${C.borderHi}`, borderRadius: 8, padding: 16, marginBottom: 12 }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: C.sky, marginBottom: 12 }}>{form.id ? "Edit" : "Add"} {form.ref_type === "state" ? "State Agency" : "General"} Project</div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, marginBottom: 12 }}>
            <div><label style={lbl}>Project Name</label><input style={inp} value={form.project_name} onChange={set("project_name")} /></div>
            <div><label style={lbl}>Owner Name</label><input style={inp} value={form.owner_name} onChange={set("owner_name")} /></div>
            <div><label style={lbl}>Owner Contact</label><input style={inp} value={form.owner_contact} onChange={set("owner_contact")} /></div>
            <div><label style={lbl}>Owner Phone</label><input style={inp} value={form.owner_phone} onChange={set("owner_phone")} /></div>
            <div><label style={lbl}>Contract Value ($)</label><input style={inp} type="number" value={form.contract_value} onChange={set("contract_value")} /></div>
            <div><label style={lbl}>Completion Date</label><input style={inp} value={form.completion_date} onChange={set("completion_date")} placeholder="March 2024" /></div>
            <div><label style={lbl}>Your Role</label><input style={inp} value={form.your_role} onChange={set("your_role")} placeholder="GC, Prime, Sub" /></div>
          </div>
          <div style={{ marginBottom: 12 }}><label style={lbl}>Scope of Work</label><textarea style={{ ...inp, resize: "vertical", minHeight: 60 }} value={form.scope_of_work} onChange={set("scope_of_work")} /></div>
          <div style={{ marginBottom: 12 }}><label style={lbl}>Description</label><textarea style={{ ...inp, resize: "vertical", minHeight: 60 }} value={form.description} onChange={set("description")} /></div>
          <div style={{ display: "flex", gap: 8 }}>
            <button onClick={save} disabled={saving} style={btn(true)}>{saving ? "Saving…" : form.id ? "Update" : "Add"}</button>
            <button onClick={() => setForm(null)} style={btn(false)}>Cancel</button>
          </div>
        </div>
      )}
    </div>
  );
}

function PersonnelSection({ org, onChanged }) {
  const blank = { name: "", role: "pm", resume_summary: "", projects: [] };
  const [editing, setEditing] = useState(null);
  const [saving, setSaving] = useState(false);
  const set = (k) => (e) => setEditing((f) => ({ ...f, [k]: e.target.value }));

  const save = async () => {
    setSaving(true);
    if (editing.id) await api(`/profile/org/personnel/${editing.id}`, { method: "PATCH", body: JSON.stringify(editing) });
    else await api("/profile/org/personnel", { method: "POST", body: JSON.stringify(editing) });
    setSaving(false); setEditing(null); onChanged();
  };

  const del = async (id) => { await api(`/profile/org/personnel/${id}`, { method: "DELETE" }); onChanged(); };

  const inp = { width: "100%", padding: "9px 11px", background: C.bg, border: `1px solid ${C.border}`, borderRadius: 8, color: C.text, fontSize: 14, outline: "none", fontFamily: "'DM Sans', sans-serif", boxSizing: "border-box" };
  const lbl = { fontSize: 12, color: C.textSub, marginBottom: 4, display: "block" };
  const btn = (primary) => ({ padding: "8px 20px", background: primary ? C.orange : "none", color: primary ? "#000" : C.textSub, border: primary ? "none" : `1px solid ${C.border}`, borderRadius: 8, fontWeight: primary ? 700 : 400, fontSize: 14, cursor: "pointer", fontFamily: "'DM Sans', sans-serif" });

  const RoleCard = ({ role, roleLabel }) => {
    const people = (org.personnel || []).filter((p) => p.role === role);
    return (
      <div style={{ flex: 1 }}>
        <div style={{ fontSize: 12, color: C.textMuted, fontWeight: 600, textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 8 }}>{roleLabel}</div>
        {!people.length && <div style={{ color: C.textMuted, fontSize: 14, marginBottom: 8 }}>Not added yet.</div>}
        {people.map((p) => (
          <div key={p.id} style={{ background: C.bg, borderRadius: 8, padding: "12px 14px", marginBottom: 8 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
              <div>
                <div style={{ fontWeight: 600, fontSize: 14, color: C.text }}>{p.name || "(no name)"}</div>
                {p.resume_summary && <div style={{ fontSize: 12, color: C.textSub, marginTop: 4, maxWidth: 280, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.resume_summary}</div>}
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                <button onClick={() => setEditing({ ...p })} style={{ background: "none", border: "none", color: C.textSub, cursor: "pointer", fontSize: 16 }}>✏️</button>
                <button onClick={() => del(p.id)} style={{ background: "none", border: "none", color: C.textMuted, cursor: "pointer", fontSize: 16 }}>🗑️</button>
              </div>
            </div>
          </div>
        ))}
        {!editing && <button onClick={() => setEditing({ ...blank, role })} style={{ padding: "8px 16px", background: "none", border: `1px solid ${C.border}`, borderRadius: 8, color: C.sky, cursor: "pointer", fontSize: 13, fontFamily: "'DM Sans', sans-serif" }}>+ Add {roleLabel}</button>}
      </div>
    );
  };

  return (
    <div>
      <div style={{ display: "flex", gap: 24, flexWrap: "wrap", marginBottom: editing ? 16 : 0 }}>
        <RoleCard role="pm" roleLabel="Project Manager" />
        <RoleCard role="super" roleLabel="Superintendent" />
      </div>
      {editing !== null && (
        <div style={{ background: C.bg, border: `1px solid ${C.borderHi}`, borderRadius: 8, padding: 16 }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: C.sky, marginBottom: 12 }}>{editing.id ? "Edit" : "Add"} {editing.role === "pm" ? "Project Manager" : "Superintendent"}</div>
          <div style={{ marginBottom: 12 }}><label style={lbl}>Name</label><input style={inp} value={editing.name} onChange={set("name")} /></div>
          <div style={{ marginBottom: 12 }}><label style={lbl}>Resume Summary</label><textarea style={{ ...inp, resize: "vertical", minHeight: 80 }} value={editing.resume_summary} onChange={set("resume_summary")} /></div>
          <div style={{ display: "flex", gap: 8 }}>
            <button onClick={save} disabled={saving} style={btn(true)}>{saving ? "Saving…" : editing.id ? "Update" : "Add"}</button>
            <button onClick={() => setEditing(null)} style={btn(false)}>Cancel</button>
          </div>
        </div>
      )}
    </div>
  );
}

function SOQSection({ org }) {
  const pms    = (org.personnel || []).filter((p) => p.role === "pm");
  const supers = (org.personnel || []).filter((p) => p.role === "super");
  const genProjects   = (org.project_refs || []).filter((r) => r.ref_type === "general");
  const stateProjects = (org.project_refs || []).filter((r) => r.ref_type === "state");

  const [pmId,      setPmId]      = useState(pms[0]?.id    || "");
  const [superId,   setSuperId]   = useState(supers[0]?.id || "");
  const [genIds,    setGenIds]    = useState([]);
  const [stateIds,  setStateIds]  = useState([]);
  const [generating, setGenerating] = useState(false);
  const [err, setErr] = useState("");

  const toggleCheck = (list, setList, id, max) => setList((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : prev.length < max ? [...prev, id] : prev);

  const generate = async () => {
    if (!pmId || !superId) { setErr("Select a Project Manager and Superintendent first."); return; }
    setGenerating(true); setErr("");
    try {
      const token = getToken();
      const res = await fetch(`${API}/profile/soq/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ pm_id: Number(pmId), super_id: Number(superId), general_project_ids: genIds, state_project_ids: stateIds }),
      });
      if (!res.ok) { const j = await res.json(); throw new Error(j.detail || "Generation failed"); }
      const blob = await res.blob();
      const url  = URL.createObjectURL(blob);
      const a    = document.createElement("a");
      a.href = url; a.download = `SOQ_${(org.legal_name || "Company").replace(/\s+/g, "_")}.docx`; a.click();
      URL.revokeObjectURL(url);
    } catch (e) { setErr(e.message); }
    setGenerating(false);
  };

  const sel = { padding: "10px 12px", background: C.bg, border: `1px solid ${C.border}`, borderRadius: 8, color: C.text, fontSize: 14, width: "100%", fontFamily: "'DM Sans', sans-serif" };
  const lbl = { fontSize: 12, color: C.textSub, marginBottom: 4, display: "block" };
  const sectionLbl = { fontSize: 12, color: C.textMuted, fontWeight: 600, textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 8 };

  const CheckList = ({ items, selected, onToggle, max, label }) => (
    <div style={{ marginBottom: 20 }}>
      <div style={sectionLbl}>{label} <span style={{ fontWeight: 400, textTransform: "none", letterSpacing: 0 }}>(select up to {max})</span></div>
      {!items.length && <div style={{ color: C.textMuted, fontSize: 13 }}>No project references added yet.</div>}
      {items.map((r) => (
        <label key={r.id} style={{ display: "flex", alignItems: "center", gap: 10, padding: "9px 12px", background: selected.includes(r.id) ? C.surfaceHi : C.bg, borderRadius: 8, marginBottom: 6, cursor: "pointer", border: `1px solid ${selected.includes(r.id) ? C.borderHi : C.border}` }}>
          <input type="checkbox" checked={selected.includes(r.id)} onChange={() => onToggle(r.id)} style={{ accentColor: C.orange }} disabled={!selected.includes(r.id) && selected.length >= max} />
          <div>
            <div style={{ fontSize: 14, color: C.text, fontWeight: 600 }}>{r.project_name || "(no name)"}</div>
            <div style={{ fontSize: 12, color: C.textSub }}>{r.owner_name}{r.contract_value ? ` · $${Number(r.contract_value).toLocaleString()}` : ""}</div>
          </div>
        </label>
      ))}
    </div>
  );

  return (
    <div>
      {(!pms.length || !supers.length) && (
        <div style={{ background: C.surfaceHi, border: `1px solid ${C.border}`, borderRadius: 8, padding: "12px 16px", marginBottom: 16, fontSize: 13, color: C.textSub }}>
          Add a Project Manager and Superintendent under Key Personnel before generating.
        </div>
      )}
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16, marginBottom: 20 }}>
        <div><label style={lbl}>Project Manager</label><select style={sel} value={pmId} onChange={(e) => setPmId(e.target.value)}><option value="">— Select PM —</option>{pms.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></div>
        <div><label style={lbl}>Superintendent</label><select style={sel} value={superId} onChange={(e) => setSuperId(e.target.value)}><option value="">— Select Superintendent —</option>{supers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></div>
      </div>
      <CheckList items={genProjects}   selected={genIds}   onToggle={(id) => toggleCheck(genIds,   setGenIds,   id, 3)} max={3} label="General Projects" />
      <CheckList items={stateProjects} selected={stateIds} onToggle={(id) => toggleCheck(stateIds, setStateIds, id, 3)} max={3} label="State Agency Projects" />
      {err && <div style={{ color: "#e05050", fontSize: 13, marginBottom: 12 }}>{err}</div>}
      <button onClick={generate} disabled={generating} style={{ padding: "11px 28px", background: C.orange, color: "#000", border: "none", borderRadius: 8, fontWeight: 700, fontSize: 15, cursor: "pointer", fontFamily: "'DM Sans', sans-serif" }}>
        {generating ? "Generating…" : "⬇ Download SOQ .docx"}
      </button>
    </div>
  );
}

function ProfileSection({ id, openSection, onToggle, title, icon, children }) {
  return (
    <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 10, marginBottom: 16, overflow: "hidden" }}>
      <div style={{ padding: "14px 18px", cursor: "pointer", display: "flex", justifyContent: "space-between", alignItems: "center", borderBottom: openSection === id ? `1px solid ${C.border}` : "none" }} onClick={() => onToggle(id)}>
        <span style={{ fontWeight: 700, fontSize: 15, color: C.text }}>{icon} {title}</span>
        <span style={{ color: C.textMuted, fontSize: 12 }}>{openSection === id ? "▲" : "▼"}</span>
      </div>
      <div style={{ padding: 18, display: openSection === id ? "block" : "none" }}>{children}</div>
    </div>
  );
}

function BidAssistSection() {
  const [rfqText,   setRfqText]   = useState("");
  const [narrative, setNarrative] = useState("");
  const [loading,   setLoading]   = useState(false);
  const [parsing,   setParsing]   = useState(false);
  const [err,       setErr]       = useState("");
  const [copied,    setCopied]    = useState(false);
  const fileRef = useRef(null);

  const uploadPdf = async (fileList) => {
    setParsing(true); setErr("");
    try {
      const token = getToken();
      const form = new FormData();
      Array.from(fileList).forEach((f) => form.append("files", f));
      const res = await fetch(`${API}/profile/bid-assist/parse-pdf`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || "PDF parsing failed");
      setRfqText(data.text);
    } catch (e) { setErr(e.message || "PDF parsing failed"); }
    setParsing(false);
  };

  const generate = async () => {
    if (!rfqText.trim()) { setErr("Paste an RFQ or upload a PDF first."); return; }
    setLoading(true); setErr(""); setNarrative("");
    try {
      const data = await api("/profile/bid-assist", {
        method: "POST",
        body: JSON.stringify({ rfq_text: rfqText }),
      });
      if (data.detail) throw new Error(data.detail);
      setNarrative(data.narrative);
    } catch (e) { setErr(e.message || "Generation failed"); }
    setLoading(false);
  };

  const copy = () => {
    navigator.clipboard.writeText(narrative);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const ta  = { padding: "10px 12px", background: C.bg, border: `1px solid ${C.border}`, borderRadius: 8, color: C.text, fontSize: 14, width: "100%", fontFamily: "'DM Sans', sans-serif", boxSizing: "border-box", resize: "vertical" };
  const ghostBtn = (extra) => ({ padding: "9px 18px", background: C.surface, border: `1px solid ${C.border}`, borderRadius: 8, fontWeight: 600, fontSize: 14, cursor: "pointer", fontFamily: "'DM Sans', sans-serif", color: C.text, ...extra });

  return (
    <div>
      <div style={{ fontSize: 13, color: C.textSub, marginBottom: 12 }}>
        Paste an RFQ or upload a PDF — Claude will write a tailored bid narrative using your company profile.
      </div>
      <div style={{ display: "flex", gap: 8, marginBottom: 10 }}>
        <button onClick={() => fileRef.current?.click()} disabled={parsing} style={ghostBtn({ opacity: parsing ? 0.7 : 1 })}>
          {parsing ? "Parsing PDFs…" : "📎 Upload PDF(s)"}
        </button>
        <input ref={fileRef} type="file" accept=".pdf" multiple style={{ display: "none" }}
          onChange={(e) => { if (e.target.files?.length) uploadPdf(e.target.files); e.target.value = ""; }} />
        {rfqText && <button onClick={() => { setRfqText(""); setNarrative(""); }} style={ghostBtn({ color: C.textMuted })}>Clear</button>}
      </div>
      <textarea
        style={{ ...ta, minHeight: 160 }}
        placeholder="Paste RFQ text, project scope, or solicitation description here…"
        value={rfqText}
        onChange={(e) => setRfqText(e.target.value)}
      />
      {err && <div style={{ color: "#e05050", fontSize: 13, margin: "8px 0" }}>{err}</div>}
      <button
        onClick={generate}
        disabled={loading || parsing}
        style={{ marginTop: 12, padding: "11px 28px", background: C.orange, color: "#000", border: "none", borderRadius: 8, fontWeight: 700, fontSize: 15, cursor: "pointer", fontFamily: "'DM Sans', sans-serif", opacity: (loading || parsing) ? 0.7 : 1 }}
      >
        {loading ? "Generating…" : "✨ Generate Narrative"}
      </button>
      {narrative && (
        <div style={{ marginTop: 20 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
            <span style={{ fontSize: 13, fontWeight: 700, color: C.text }}>Generated Narrative</span>
            <button onClick={copy} style={{ padding: "5px 14px", background: "transparent", border: `1px solid ${C.border}`, borderRadius: 6, color: copied ? "#4caf50" : C.textSub, fontSize: 12, cursor: "pointer", fontFamily: "'DM Sans', sans-serif" }}>
              {copied ? "✓ Copied" : "Copy"}
            </button>
          </div>
          <div style={{ background: C.bg, border: `1px solid ${C.border}`, borderRadius: 8, padding: "16px 18px", fontSize: 14, color: C.text, lineHeight: 1.75, whiteSpace: "pre-wrap" }}>
            {narrative}
          </div>
        </div>
      )}
    </div>
  );
}

function CompanyTab() {
  const [org, setOrg] = useState(null);
  const [loading, setLoading] = useState(true);
  const [openSection, setOpenSection] = useState("info");

  const loadOrg = async () => {
    try { const data = await api("/profile/org"); setOrg(data); } catch (e) { /* ignore */ }
    setLoading(false);
  };

  useEffect(() => { loadOrg(); }, []);

  if (loading) return <div style={{ textAlign: "center", padding: 60, color: C.textMuted }}>Loading…</div>;
  if (!org || org.detail) return <div style={{ textAlign: "center", padding: 60, color: C.textMuted }}>Could not load company profile. Please refresh.</div>;

  const toggle = (id) => setOpenSection((s) => s === id ? null : id);

  return (
    <div style={{ maxWidth: 860, margin: "0 auto", padding: "24px 16px" }}>
      <ProfileSection id="info"       openSection={openSection} onToggle={toggle} title="Company Info"        icon="🏢"><OrgInfoForm       org={org} onSaved={loadOrg}   /></ProfileSection>
      <ProfileSection id="principals" openSection={openSection} onToggle={toggle} title="Principals"          icon="👤"><PrincipalsSection org={org} onChanged={loadOrg} /></ProfileSection>
      <ProfileSection id="projects"   openSection={openSection} onToggle={toggle} title="Project References"  icon="📋"><ProjectRefsSection org={org} onChanged={loadOrg} /></ProfileSection>
      <ProfileSection id="personnel"  openSection={openSection} onToggle={toggle} title="Key Personnel"       icon="🧑‍💼"><PersonnelSection  org={org} onChanged={loadOrg} /></ProfileSection>
      <ProfileSection id="soq"        openSection={openSection} onToggle={toggle} title="Generate SOQ"        icon="📄"><SOQSection         org={org} /></ProfileSection>
      <ProfileSection id="bid-assist" openSection={openSection} onToggle={toggle} title="Bid Assist"          icon="✨"><BidAssistSection /></ProfileSection>
    </div>
  );
}


// ─── SCAN HISTORY TAB ───────────────────────────────────────────────────────

function HistoryTab({ history, onRefresh }) {
  const hasRunning = history.some((h) => !h.finished_at || h.status === "running");

  // Poll every 15s while any scan is in-progress
  useEffect(() => {
    if (!hasRunning) return;
    const t = setInterval(onRefresh, 15000);
    return () => clearInterval(t);
  }, [hasRunning, onRefresh]);

  if (!history.length) {
    return (
      <div style={{ textAlign: "center", padding: 60, color: "#555" }}>
        No scan history yet. Run your first scan!
      </div>
    );
  }
  return (
    <div style={{ overflow: "auto" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12 }}>
        {hasRunning && (
          <span style={{ fontSize: 12, color: "#eab308" }}>⟳ Scan in progress…</span>
        )}
        <button
          onClick={onRefresh}
          style={{ marginLeft: "auto", fontSize: 11, padding: "4px 10px", background: "transparent", border: "1px solid #333", borderRadius: 4, color: "#aaa", cursor: "pointer" }}
        >
          Refresh
        </button>
      </div>
      <table style={{ width: "100%", borderCollapse: "collapse" }}>
        <thead>
          <tr>
            {["Source", "Status", "Found", "New", "Started", "Duration"].map((h) => (
              <th key={h} style={styles.th}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {history.map((h) => (
            <tr key={h.id} style={styles.tr}>
              <td style={styles.td}>{sourceLabels[h.source_id] || h.source_id}</td>
              <td style={styles.td}>
                <span style={{ color: h.status === "success" ? "#22c55e" : h.status === "error" ? "#ef4444" : "#eab308" }}>
                  {h.status}
                </span>
              </td>
              <td style={styles.td}>{h.projects_found}</td>
              <td style={styles.td}>{h.projects_new}</td>
              <td style={styles.td}>{fmtDate(h.started_at)}</td>
              <td style={styles.td}>
                {h.finished_at
                  ? `${((new Date(h.finished_at) - new Date(h.started_at)) / 1000).toFixed(1)}s`
                  : "running…"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ─── PARCEL LAYER ─────────────────────────────────────────────────────────────

// ─── PARCEL MAP DOTS ────────────────────────────────────────────────────────

// CARTO's dark basemap now requires an API key (it serves "API KEY REQUIRED"
// tiles), so use Esri's keyless Dark Gray Canvas: base + labels layers.
const DARK_TILES = {
  url: "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}",
  labelsUrl: "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}",
  attribution: 'Tiles &copy; <a href="https://www.esri.com">Esri</a> &mdash; Esri, HERE, Garmin, &copy; <a href="https://openstreetmap.org/copyright">OpenStreetMap</a> contributors',
};

function DarkBasemap() {
  return (
    <>
      <TileLayer url={DARK_TILES.url} attribution={DARK_TILES.attribution} maxZoom={19} maxNativeZoom={16} />
      <TileLayer url={DARK_TILES.labelsUrl} maxZoom={19} maxNativeZoom={16} zIndex={650} />
    </>
  );
}

// Underutilized parcels as dots colored like the cards' badge. Drawn on canvas
// (MapContainer preferCanvas) so thousands of parcels stay responsive.
function ParcelDots({ parcels, analyses, selectedId, onSelect, renderPopup }) {
  const map = useMap();
  const [zoom, setZoom] = useState(map.getZoom());
  useMapEvents({ zoomend: () => setZoom(map.getZoom()) });
  const radius = zoom >= 16 ? 8 : zoom >= 14 ? 6 : zoom >= 12 ? 4 : 3;
  return parcels.filter((p) => p.latitude && p.longitude).map((p) => {
    const selected = p.id === selectedId;
    const summary = analyses?.[p.external_id] ? summarizeAnalysis(analyses[p.external_id]) : null;
    return (
      <CircleMarker
        key={p.id}
        center={[p.latitude, p.longitude]}
        radius={selected ? radius + 4 : radius}
        pathOptions={{
          fillColor: parcelColor(p.opp_score), fillOpacity: 0.85,
          color: selected ? "#ffffff" : "#0b1220", weight: selected ? 2.5 : 0.8,
        }}
        eventHandlers={onSelect ? { click: () => onSelect(p) } : undefined}
      >
        <Tooltip direction="top" offset={[0, -4]}>
          <div style={{ fontFamily: "'DM Sans', sans-serif", fontSize: 12 }}>
            <div style={{ fontWeight: 700 }}>{p.address || p.title}</div>
            <div>{p.title}{p.hood ? ` · ${p.hood}` : ""}</div>
            <div>Land {p.land_value ? fmt$(p.land_value) : p.land_est ? `not assessed (~${fmt$(p.land_est)} est.)` : "—"} · {p.opp_score}% underutilized</div>
            {summary && (
              <div>{summary.use}{summary.profitOnCost != null ? ` · ${fmtPct(summary.profitOnCost)} profit on cost` : ""}</div>
            )}
          </div>
        </Tooltip>
        {renderPopup && <Popup>{renderPopup(p)}</Popup>}
      </CircleMarker>
    );
  });
}

function FlyToParcel({ parcel }) {
  const map = useMap();
  const id = parcel?.id, lat = parcel?.latitude, lng = parcel?.longitude;
  useEffect(() => {
    if (id && lat && lng) map.flyTo([lat, lng], Math.max(map.getZoom(), 16), { duration: 0.8 });
  }, [map, id, lat, lng]);
  return null;
}

function ParcelLegend() {
  return (
    <div style={{ display: "flex", gap: 14, flexWrap: "wrap", fontSize: 11, color: C.textSub }}>
      {[
        { label: "80%+ underutilized", color: parcelColor(80) },
        { label: "55–79%", color: parcelColor(55) },
      ].map(({ label, color }) => (
        <span key={label} style={{ display: "flex", alignItems: "center", gap: 5 }}>
          <span style={{ display: "inline-block", width: 10, height: 10, borderRadius: "50%", background: color }} />
          {label}
        </span>
      ))}
    </div>
  );
}

// Developers → Map: the same filtered parcels as the list; clicking a dot shows its card.
function ParcelMapView({ parcels, analyses, selected, onSelect, renderCard }) {
  return (
    <div>
      <div style={{ borderRadius: 12, overflow: "hidden", border: `1px solid ${C.border}`, marginBottom: 8 }}>
        <MapContainer center={CHARLESTON_CENTER} zoom={11} preferCanvas style={{ height: "min(60vh, 560px)", width: "100%" }}>
          <DarkBasemap />
          <ParcelDots parcels={parcels} analyses={analyses} selectedId={selected?.id} onSelect={onSelect} />
          <FlyToParcel parcel={selected} />
        </MapContainer>
      </div>
      <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 8, marginBottom: 12 }}>
        <ParcelLegend />
        <span style={{ fontSize: 11, color: C.textMuted }}>
          {parcels.length.toLocaleString()} parcels on the map · hover for details, click to open
        </span>
      </div>
      {selected
        ? renderCard(selected)
        : <div style={{ color: C.textMuted, fontSize: 13, textAlign: "center", padding: "12px 0" }}>Click a dot to see that parcel.</div>}
    </div>
  );
}

// ─── ANALYSIS MODAL ─────────────────────────────────────────────────────────

// Hard and soft costs by line item (construction estimate, architecture & engineering, ...).
function CostDetail({ pf, defaultOpen = false }) {
  const d = pf?.cost_detail;
  if (!d || (!d.hard?.length && !d.soft?.length)) return null;
  const typical = d.hard_basis === "typical" || d.soft_basis === "typical";
  const row = { display: "grid", gridTemplateColumns: "1fr auto auto", gap: "2px 14px", fontSize: 12, alignItems: "baseline" };
  const num = { fontFamily: "'Space Mono', monospace", textAlign: "right", whiteSpace: "nowrap" };
  const head = (label, total, unit) => (
    <div style={{ ...row, marginTop: 8, paddingBottom: 3, borderBottom: `1px solid ${C.border}`, color: C.text, fontWeight: 700 }}>
      <span>{label}</span><span style={{ ...num, color: C.textSub, fontWeight: 400 }}>{unit}</span><span style={num}>{fmt$(total)}</span>
    </div>
  );
  return (
    <details open={defaultOpen} style={{ marginTop: 8 }}>
      <summary style={{ cursor: "pointer", fontSize: 12, color: C.sky }}>Cost detail: construction estimate and soft costs by line item</summary>
      <div style={{ background: C.bg, borderRadius: 8, padding: "4px 12px 10px", marginTop: 6 }}>
        {head("Construction estimate (hard costs)", pf.estimated_hard_cost, pf.hard_cost_psf ? `$${Math.round(pf.hard_cost_psf)}/SF${pf.gross_sf ? ` × ${pf.gross_sf.toLocaleString()} SF` : ""}` : "")}
        {d.hard.map((i) => (
          <div key={i.key} style={{ ...row, color: C.textSub, paddingTop: 3 }}>
            <span>{i.label}</span><span style={num}>${Math.round(i.psf)}/SF</span><span style={{ ...num, color: C.text }}>{fmt$(i.amount)}</span>
          </div>
        ))}
        {head("Soft costs", pf.soft_costs, pf.soft_cost_pct != null ? `${Math.round(pf.soft_cost_pct * 1000) / 10}% of hard` : "")}
        {d.soft.map((i) => (
          <div key={i.key} style={{ ...row, color: C.textSub, paddingTop: 3 }}>
            <span>{i.label}</span><span style={num}>{Math.round(i.pct * 1000) / 10}%</span><span style={{ ...num, color: C.text }}>{fmt$(i.amount)}</span>
          </div>
        ))}
        {typical && (
          <div style={{ marginTop: 8, fontSize: 11, color: C.textMuted }}>
            {d.hard_basis === "typical" && d.soft_basis === "typical" ? "Both totals are" : d.hard_basis === "typical" ? "The construction total is" : "The soft-cost total is"}
            {" "}split by typical shares, not estimated line by line for this project. Open it as a pro forma to set each line.
          </div>
        )}
      </div>
    </details>
  );
}

// Step by step, with this scenario's numbers: cost, value, profit, profit on cost.
function ProfitMath({ pf, threshold = 0.15, landLabel = "Land" }) {
  if (!pf || pf.profit_on_cost == null) return null;
  const f = pf.financing || {};
  const pct = (x, d = 1) => `${Math.round(x * 100 * 10 ** d) / 10 ** d}%`;
  const money = (v) => (v < 0 ? `-${fmt$(-v)}` : fmt$(v));
  const row = { display: "grid", gridTemplateColumns: "minmax(0, 1fr) auto", gap: "0 14px", padding: "4px 0", fontSize: 12, alignItems: "baseline" };
  const num = { fontFamily: "'Space Mono', monospace", textAlign: "right", whiteSpace: "nowrap", color: C.text };
  const line = (label, how, value, opts = {}) => (
    <div style={{ ...row, ...(opts.total ? { borderTop: `1px solid ${C.border}`, marginTop: 3, paddingTop: 6, fontWeight: 700 } : {}) }}>
      <span style={{ color: opts.total ? C.text : C.textSub }}>
        {label}{how ? <span style={{ color: C.textMuted, fontWeight: 400 }}> · {how}</span> : null}
      </span>
      <span style={{ ...num, ...(opts.color ? { color: opts.color } : {}) }}>{value}</span>
    </div>
  );
  const step = (n, title) => (
    <div style={{ fontSize: 10, letterSpacing: ".07em", textTransform: "uppercase", color: C.textMuted, margin: "10px 0 2px" }}>{n}. {title}</div>
  );
  const sell = pf.exit === "sell";
  const hardHow = pf.gross_sf && pf.hard_cost_psf ? `${pf.gross_sf.toLocaleString()} SF × $${Math.round(pf.hard_cost_psf)}/SF` : "gross SF × hard cost per SF";
  const softHow = pf.soft_cost_pct != null ? `${pct(pf.soft_cost_pct)} of hard costs` : "soft % × hard costs";
  const draw = f.avg_draw ?? 0.55;
  const fee = f.loan_fee_pct ?? 0.01;
  return (
    <details style={{ marginTop: 8 }}>
      <summary style={{ cursor: "pointer", fontSize: 12, color: C.sky }}>How profit on cost is calculated</summary>
      <div style={{ background: C.bg, borderRadius: 8, padding: "2px 12px 12px", marginTop: 6 }}>
        {step(1, "Total cost: everything spent to buy and build")}
        {line(landLabel, null, fmt$(pf.land_cost))}
        {line("Hard costs", hardHow, fmt$(pf.estimated_hard_cost))}
        {line("Soft costs", softHow, fmt$(pf.soft_costs))}
        {line("Financing", "construction loan interest and fee, see step 4", fmt$(pf.financing_cost))}
        {line("Total cost", null, fmt$(pf.total_development_cost), { total: true })}

        {step(2, sell ? "Net sales: what the finished units bring in" : "Value at exit: what the finished building is worth")}
        {sell ? (
          <>
            {line("Gross sales", pf.saleable_sf && pf.sale_price_psf ? `${pf.saleable_sf.toLocaleString()} saleable SF × $${pf.sale_price_psf.toLocaleString()}/SF` : null, fmt$(pf.gross_sales))}
            {line("Less selling costs", pf.selling_cost_pct != null ? `${pct(pf.selling_cost_pct)} for commissions and closing` : null, `-${fmt$(pf.gross_sales - pf.projected_value)}`)}
            {line("Net sales", null, fmt$(pf.projected_value), { total: true })}
          </>
        ) : (
          <>
            {line("Stabilized NOI", "yearly income after operating expenses, once leased up", fmt$(pf.stabilized_noi))}
            {line("Divided by exit cap rate", "the yield a buyer would accept", `${pf.cap_rate}%`)}
            {line("Value at exit", `${fmt$(pf.stabilized_noi)} ÷ ${pf.cap_rate}%`, fmt$(pf.projected_value), { total: true })}
          </>
        )}

        {step(3, "Profit and profit on cost")}
        {line("Profit", `${sell ? "net sales" : "value"} − total cost = ${fmt$(pf.projected_value)} − ${fmt$(pf.total_development_cost)}`, money(pf.profit))}
        {line("Profit on cost", `profit ÷ total cost = ${money(pf.profit)} ÷ ${fmt$(pf.total_development_cost)}`, pct(pf.profit_on_cost),
          { total: true, color: pf.pencils ? "#22c55e" : "#ef4444" })}
        <div style={{ fontSize: 12, color: C.textSub, marginTop: 6, lineHeight: 1.5 }}>
          {pf.pencils ? "Clears" : "Falls short of"} the {pct(threshold, 0)} target used here: the margin a developer typically needs
          for the risk of a ground-up project. It is a one-time margin on everything spent, not a yearly return, and it doesn't
          depend on how much of the cost is borrowed beyond the interest in step 4.
          {!sell && pf.yield_on_cost != null ? ` Yield on cost (NOI ÷ total cost) is ${pf.yield_on_cost}%, against a ${pf.cap_rate}% exit cap rate; the gap between the two is where the profit comes from.` : ""}
        </div>

        {step(4, "How financing is estimated")}
        <div style={{ fontSize: 12, color: C.textSub, lineHeight: 1.6 }}>
          A construction loan covers {pct(f.loan_to_cost ?? 0.65, 0)} of cost at {pct(f.interest_rate ?? 0.075, 2)} interest.
          Over the {f.build_months}-month build about {pct(draw, 0)} of it is outstanding on average, plus a {pct(fee, 1)} loan fee.
          The land share is borrowed from day one, so it also carries interest through the {f.entitlement_months} months of
          approvals before construction starts.
          {f.on_construction != null && f.on_land != null
            ? ` Here that is ${fmt$(f.on_construction)} on hard and soft costs and ${fmt$(f.on_land)} on the land.` : ""}
          {" "}The equity share of cost isn't charged a return.
        </div>
      </div>
    </details>
  );
}

// Reloads the Home parcel list after an admin changes a parcel's notes.
const ParcelListContext = createContext(null);

// Owner and notes on a parcel (everyone), with an edit form for admins.
function ParcelNotes({ parcel }) {
  const isAdmin = useContext(AdminContext);
  const reloadList = useContext(ParcelListContext);
  const tms = parcel?.TMS || "";
  const [saved, setSaved] = useState(null);       // what this session saved, until the list reloads
  const [editing, setEditing] = useState(false);
  const shown = saved && saved.tms === tms ? saved : {
    owner_label: parcel?.OWNER_LABEL || "", owner_type: parcel?.OWNER_TYPE || "",
    owner_type_label: parcel?.OWNER_TYPE_LABEL || "", notes: parcel?.NOTES || "", hidden: false,
  };
  if (!tms) return null;
  return (
    <div style={{ marginTop: 8 }}>
      <div style={{ fontSize: 12, color: C.textSub, display: "flex", gap: 10, flexWrap: "wrap", alignItems: "baseline" }}>
        <span>
          Owner: {shown.owner_label ? <strong style={{ color: C.text }}>{shown.owner_label}</strong> : (parcel?.OWNER || "—")}
          {shown.owner_type_label ? ` · ${shown.owner_type_label}` : ""}
          {shown.owner_label && parcel?.OWNER ? <span style={{ color: C.textMuted }}> (county: {parcel.OWNER})</span> : null}
        </span>
        {shown.hidden && <span style={{ color: C.orange }}>Hidden from the list</span>}
        {isAdmin && !editing && (
          <button style={{ ...homeLinkBtn, fontSize: 12 }} onClick={() => setEditing(true)}>✎ Owner & notes (admin)</button>
        )}
      </div>
      {shown.notes && !editing && (
        <div style={{ marginTop: 6, padding: "8px 10px", background: `${C.navy}40`, border: `1px solid ${C.border}`, borderRadius: 8, color: C.text, fontSize: 13, whiteSpace: "pre-wrap" }}>
          {shown.notes}
        </div>
      )}
      {isAdmin && editing && (
        <ParcelNotesForm tms={tms} initial={shown} onDone={(row) => {
          setEditing(false);
          if (row !== undefined) { setSaved(row ? { ...row, tms } : { tms, owner_label: "", owner_type: "", owner_type_label: "", notes: "", hidden: false }); reloadList?.(); }
        }} />
      )}
    </div>
  );
}

function ParcelNotesForm({ tms, initial, onDone }) {
  const { data: types } = useApiGet("/admin/parcels/owner-types", Array.isArray);
  const [form, setForm] = useState({ owner_label: initial.owner_label, owner_type: initial.owner_type, notes: initial.notes, hidden: !!initial.hidden });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  const save = async () => {
    setBusy(true); setError("");
    try {
      onDone(await apiSend(`/admin/parcels/${encodeURIComponent(tms)}`, "PUT", form));
    } catch (e) { setError(e.message); } finally { setBusy(false); }
  };
  const clear = async () => {
    if (!window.confirm("Remove the owner, notes and hidden setting from this parcel?")) return;
    setBusy(true); setError("");
    try {
      await apiSend(`/admin/parcels/${encodeURIComponent(tms)}`, "DELETE");
      onDone(null);
    } catch (e) { setError(e.message); } finally { setBusy(false); }
  };
  return (
    <div style={{ margin: "10px 0 4px", padding: 14, border: `1px solid ${C.sky}55`, borderRadius: 10, background: `${C.sky}0a` }}>
      <div style={{ color: C.textMuted, fontSize: 11, marginBottom: 10 }}>Every user sees these, and the estimate is redone with them.</div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(220px, 100%), 1fr))", gap: 10, marginBottom: 10 }}>
        <div>
          <label style={adminLabel} htmlFor="pn-owner">Owner (who it really is)</label>
          <input id="pn-owner" style={adminInput} value={form.owner_label} placeholder="e.g. Greystar" onChange={(e) => set("owner_label", e.target.value)} />
        </div>
        <div>
          <label style={adminLabel} htmlFor="pn-type">Owner type</label>
          <select id="pn-type" style={adminInput} value={form.owner_type} onChange={(e) => set("owner_type", e.target.value)}>
            <option value="">—</option>
            {(types || []).map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
          </select>
        </div>
      </div>
      <label style={adminLabel} htmlFor="pn-notes">Notes</label>
      <textarea id="pn-notes" rows={4} style={{ ...adminInput, resize: "vertical", marginBottom: 10 }} value={form.notes}
        onChange={(e) => set("notes", e.target.value)} placeholder="Plans, contacts, lease or sale status…" />
      <label style={{ color: C.textSub, fontSize: 12, display: "flex", gap: 6, alignItems: "center", cursor: "pointer", marginBottom: 12 }}>
        <input type="checkbox" checked={form.hidden} onChange={(e) => set("hidden", e.target.checked)} />
        Hide from the development opportunities
      </label>
      {error && <div role="alert" style={{ color: "#ef4444", fontSize: 12, marginBottom: 8 }}>{error}</div>}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button style={adminBtn(true)} onClick={save} disabled={busy}>{busy ? "Saving…" : "Save"}</button>
        <button style={adminBtn(false)} onClick={() => onDone(undefined)} disabled={busy}>Cancel</button>
        <button style={{ ...adminBtn(false), marginLeft: "auto", color: C.orange }} onClick={clear} disabled={busy}>Remove notes</button>
      </div>
    </div>
  );
}

function ParcelNotesAdmin() {
  const [version, setVersion] = useState(0);
  const { data, loading, failed } = useApiGet(`/admin/parcels${version ? `?v=${version}` : ""}`, Array.isArray);
  const reloadList = useContext(ParcelListContext);
  const clear = async (row) => {
    if (!window.confirm(`Remove the notes on ${row.owner_label || row.tms}${row.hidden ? " and put it back on the list" : ""}?`)) return;
    await apiSend(`/admin/parcels/${encodeURIComponent(row.tms)}`, "DELETE").catch(() => {});
    setVersion((v) => v + 1);
    reloadList?.();
  };
  return (
    <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, overflow: "hidden" }}>
      <div style={{ padding: "12px 14px", borderBottom: `1px solid ${C.border}` }}>
        <div style={{ fontWeight: 700, color: C.text, fontSize: 15 }}>Parcel owners & notes</div>
        <div style={{ color: C.textMuted, fontSize: 12 }}>To add notes, use “✎ Notes” on a parcel in the Home list, or “Owner & notes” in its analysis.</div>
      </div>
      {loading && !data ? <div style={{ textAlign: "center", padding: 30 }}><div style={styles.spinner} /></div>
        : failed ? <div style={{ color: C.textMuted, padding: 20, textAlign: "center" }}>Couldn't load parcel notes.</div>
        : !data?.length ? <div style={{ color: C.textMuted, padding: 20, textAlign: "center", fontSize: 13 }}>No parcel notes yet.</div>
        : data.map((r) => (
          <div key={r.tms} style={{ padding: "10px 14px", borderTop: `1px solid ${C.border}`, display: "flex", gap: 10, alignItems: "flex-start" }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: "flex", gap: 8, alignItems: "baseline", flexWrap: "wrap" }}>
                <span style={{ color: C.text, fontWeight: 600, fontSize: 13 }}>{r.owner_label || "Owner not set"}</span>
                {r.owner_type_label && <span style={{ color: C.textSub, fontSize: 11 }}>{r.owner_type_label}</span>}
                <span style={{ color: C.textMuted, fontSize: 11 }}>TMS {r.tms}</span>
                {r.hidden && <span style={{ fontSize: 10, color: C.orange }}>HIDDEN</span>}
                <span style={{ color: C.textMuted, fontSize: 11, marginLeft: "auto" }}>{r.updated_by}{r.updated_at ? ` · ${fmtDate(r.updated_at)}` : ""}</span>
              </div>
              {r.notes && <div style={{ color: C.textSub, fontSize: 12, marginTop: 2, whiteSpace: "pre-wrap" }}>{r.notes}</div>}
            </div>
            <button style={{ ...homeLinkBtn, fontSize: 12, color: C.orange }} onClick={() => clear(r)}>{r.hidden ? "Unhide" : "Remove"}</button>
          </div>
        ))}
    </div>
  );
}

function AnalysisModal({ state, parcel, onClose, onRerun, onProForma }) {
  if (!state) return null;
  const { loading, error, data } = state;
  const addr = [parcel?.HOUSE, parcel?.STREET].filter(Boolean).join(" ") || "Commercial Parcel";
  const tms = parcel?.TMS || "";

  return (
    <div
      onClick={(e) => e.target === e.currentTarget && onClose()}
      style={{
        position: "fixed", inset: 0, zIndex: 9999,
        background: "rgba(0,0,0,0.75)",
        display: "flex", alignItems: "center", justifyContent: "center", padding: 16,
      }}
    >
      <div style={{
        background: C.surface, borderRadius: 16, border: `1px solid ${C.border}`,
        width: "100%", maxWidth: 780, maxHeight: "90vh", overflowY: "auto",
        padding: 28, position: "relative",
      }}>
        {/* Header */}
        <button
          onClick={onClose}
          style={{
            position: "absolute", top: 16, right: 16,
            background: "transparent", border: "none", color: C.textSub,
            fontSize: 20, cursor: "pointer", lineHeight: 1,
          }}
        >✕</button>

        <div style={{ marginBottom: 20 }}>
          <div style={{ fontSize: 11, color: C.textMuted, textTransform: "uppercase", letterSpacing: ".07em", marginBottom: 4 }}>
            AI Development Analysis
          </div>
          <h2 style={{ margin: 0, color: C.text, fontSize: 20, fontWeight: 700 }}>{addr}</h2>
          {tms && <div style={{ fontSize: 11, color: C.textMuted, marginTop: 2 }}>TMS: {tms}</div>}
          <ParcelNotes parcel={parcel} />
        </div>

        {loading ? (
          <div style={{ textAlign: "center", padding: "50px 0", color: C.textSub }}>
            <div style={{ fontSize: 36, marginBottom: 12 }}>🔍</div>
            <div style={{ fontSize: 15, fontWeight: 600 }}>Generating analysis…</div>
            <div style={{ fontSize: 12, marginTop: 6, color: C.textMuted }}>This may take 10–20 seconds</div>
          </div>
        ) : error ? (
          <div style={{ color: "#ef4444", padding: "20px 0" }}>Error: {error}</div>
        ) : data ? (
          <>
            {/* Summary */}
            <div style={{
              background: `${C.blue}15`, border: `1px solid ${C.blue}40`,
              borderRadius: 10, padding: "14px 18px", marginBottom: 20,
            }}>
              <p style={{ margin: 0, color: C.text, fontSize: 14, lineHeight: 1.6 }}>{data.summary}</p>
              {data.location_context && (
                <p style={{ margin: "8px 0 0", color: C.textSub, fontSize: 13, lineHeight: 1.5 }}>
                  📍 {data.location_context}
                </p>
              )}
              {zoningSummary(data.zoning) && (
                <p style={{ margin: "8px 0 0", color: C.textSub, fontSize: 13, lineHeight: 1.5 }}>
                  🏛 {zoningSummary(data.zoning)}
                </p>
              )}
              {data.last_sale && (
                <p style={{ margin: "8px 0 0", color: C.textSub, fontSize: 13, lineHeight: 1.5 }}>
                  🧾 Bought for {fmt$(data.last_sale.price)} on {fmtDate(`${data.last_sale.date}T12:00:00`)}
                  {data.last_sale.deed ? ` (deed ${data.last_sale.deed})` : ""}. The pro formas use that price as the land cost.
                </p>
              )}
              {data.project_on_file && (
                <p style={{ margin: "8px 0 0", color: C.textSub, fontSize: 13, lineHeight: 1.5 }}>
                  📐 Project on file with the City: {data.project_on_file.title || "see the GC pipeline"}. The first scenario prices it as filed,
                  from the newest BAR, Planning or TRC filing and research notes.
                </p>
              )}
            </div>

            <FiledProject filings={data.filings} />

            {analysisRerunReason(data) && onRerun && (
              <div style={{
                marginBottom: 14, fontSize: 12, color: data.filings_changed ? C.text : C.textSub, background: C.surfaceHi,
                border: `1px solid ${data.filings_changed ? C.orange : C.border}`, borderRadius: 8, padding: "8px 12px",
              }}>
                {analysisRerunReason(data)}{" "}
                <button style={homeLinkBtn} onClick={onRerun}>Re-run estimate</button>
              </div>
            )}

            {/* Scenarios */}
            <div style={{ marginBottom: 20 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
                <div style={{ fontSize: 12, fontWeight: 700, color: C.textSub, textTransform: "uppercase", letterSpacing: ".07em" }}>
                  Development Scenarios
                </div>
                {onProForma && (
                  <button style={chipStyle(false, C.orange)} onClick={() => onProForma(data)}
                    title="Copy these scenarios into your own pro forma: change the price, loan terms and every cost line">
                    ✎ Edit as my pro forma
                  </button>
                )}
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                {(data.scenarios || []).map((s, i) => {
                  const isRec = s.name === data.recommended_scenario;
                  const pf = s.proforma || {};
                  return (
                    <div key={i} style={{
                      border: `1px ${s.if_rezoned ? "dashed" : "solid"} ${isRec ? C.orange : s.if_rezoned ? "#a78bfa" : s.as_proposed ? AS_PROPOSED_COLOR : C.border}`,
                      borderRadius: 10, padding: "16px 18px",
                      background: isRec ? `${C.orange}08` : C.surfaceHi,
                    }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8, flexWrap: "wrap" }}>
                        <span style={{ fontWeight: 700, fontSize: 15, color: C.text }}>{s.name}</span>
                        {s.as_proposed && (
                          <span title="The project as filed with the city: its program comes from the public records above"
                            style={{ fontSize: 10, fontWeight: 700, color: "#06241f", background: AS_PROPOSED_COLOR, borderRadius: 4, padding: "2px 7px", textTransform: "uppercase" }}>
                            As proposed
                          </span>
                        )}
                        {isRec && (
                          <span style={{
                            background: data.pencils === false ? "#b4413a" : C.orange, color: "#fff", fontSize: 10, fontWeight: 700,
                            borderRadius: 4, padding: "2px 7px", textTransform: "uppercase",
                          }}>{data.pencils === false ? "Best option · doesn't pencil" : "Recommended"}</span>
                        )}
                        {ZONING_FIT_LABELS[s.zoning_fit] && (
                          <span style={{
                            border: `1px solid ${ZONING_FIT_LABELS[s.zoning_fit].color}`, color: ZONING_FIT_LABELS[s.zoning_fit].color,
                            fontSize: 10, fontWeight: 700, borderRadius: 4, padding: "1px 6px", textTransform: "uppercase",
                          }}>{ZONING_FIT_LABELS[s.zoning_fit].label}</span>
                        )}
                        {s.as_proposed && (
                          <span title="The project filed with the City for this site, sized from its filings"
                            style={{ fontSize: 10, fontWeight: 700, color: "#22c55e", border: "1px solid #22c55e66", borderRadius: 4, padding: "1px 6px", textTransform: "uppercase" }}>
                            As filed
                          </span>
                        )}
                        {s.if_rezoned && (
                          <span title="Upside case: the current zoning doesn't allow this use; it needs the approvals listed below"
                            style={{ fontSize: 10, fontWeight: 700, color: "#a78bfa", border: "1px solid #a78bfa66", borderRadius: 4, padding: "1px 6px", textTransform: "uppercase" }}>
                            If rezoned
                          </span>
                        )}
                        {pf.exit && (
                          <span style={{ fontSize: 10, fontWeight: 700, color: C.sky, border: `1px solid ${C.sky}55`, borderRadius: 4, padding: "1px 6px", textTransform: "uppercase" }}>
                            {pf.exit === "sell" ? "Build to sell" : "Hold & lease"}
                          </span>
                        )}
                        <span style={{ fontSize: 11, color: C.textMuted, marginLeft: "auto" }}>{s.use_type}</span>
                      </div>
                      <p style={{ margin: "0 0 12px", color: C.textSub, fontSize: 13, lineHeight: 1.55 }}>{s.description}</p>
                      {s.zoning_notes && (
                        <p style={{ margin: "-6px 0 10px", color: C.textSub, fontSize: 12, lineHeight: 1.5 }}>🏛 {s.zoning_notes}</p>
                      )}
                      {s.if_rezoned && (
                        <p style={{ margin: "-4px 0 10px", color: "#a78bfa", fontSize: 12, lineHeight: 1.5 }}>
                          Upside only: shows what the site could be worth if every approval above were won. Never the recommendation;
                          the numbers carry 24 months of approvals, and approval is uncertain.
                        </p>
                      )}
                      {s.as_proposed && (
                        <p style={{ margin: "-4px 0 10px", color: AS_PROPOSED_COLOR, fontSize: 12, lineHeight: 1.5 }}>
                          The project as filed: the size and use come from the public records above. Costs, income and the land
                          price are this estimate’s assumptions, not the developer’s numbers.
                        </p>
                      )}
                      {assumptionsLine(s.assumptions) && (
                        <div style={{ margin: "-4px 0 10px", fontSize: 12, color: C.textSub, lineHeight: 1.5 }}>
                          <span style={{ fontFamily: "'Space Mono', monospace", color: C.text }}>{assumptionsLine(s.assumptions)}</span>
                          {s.as_proposed && s.assumptions?.program_basis && <div style={{ color: C.textMuted }}>Program: {s.assumptions.program_basis}</div>}
                          {pf.exit !== "sell" && s.assumptions?.noi_basis && <div style={{ color: C.textMuted }}>NOI: {s.assumptions.noi_basis}</div>}
                          {pf.exit === "sell" && s.assumptions?.sale_basis && <div style={{ color: C.textMuted }}>Sales: {s.assumptions.sale_basis}</div>}
                        </div>
                      )}
                      {/* Proforma grid */}
                      <div style={{
                        display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 8,
                        background: C.bg, borderRadius: 8, padding: "10px 12px",
                      }}>
                        {[
                          // v2 analyses fold land into total development cost; v1 did not.
                          [Number(data.version) >= 2 ? "Dev Cost (incl. land)" : "Dev Cost", pf.total_development_cost],
                          ...(pf.exit === "sell"
                            ? [["Gross Sales", pf.gross_sales], ["Net Sales", pf.projected_value]]
                            : [["Stabilized NOI", pf.stabilized_noi], ["Projected Value", pf.projected_value]]),
                          ...(pf.land_cost != null ? [[data.land_basis_source === "sale" ? "Land (price paid)" : "Land Cost", pf.land_cost]] : []),
                          ["Hard Costs", pf.estimated_hard_cost],
                          ["Soft Costs", pf.soft_costs],
                          ...(pf.financing_cost != null ? [["Financing", pf.financing_cost]] : []),
                          ["Profit on Cost", pf.profit_margin, true],
                        ].map(([label, val, isStr]) => (
                          <div key={label}>
                            <div style={{ fontSize: 10, color: C.textMuted, textTransform: "uppercase", letterSpacing: ".06em" }}>{label}</div>
                            <div style={{ fontWeight: 700, color: C.text, fontSize: 13, fontFamily: "'Space Mono', monospace" }}>
                              {isStr ? (val || "—") : fmt$(val)}
                            </div>
                          </div>
                        ))}
                        {pf.cap_rate && (
                          <div>
                            <div style={{ fontSize: 10, color: C.textMuted, textTransform: "uppercase", letterSpacing: ".06em" }}>Cap Rate</div>
                            <div style={{ fontWeight: 700, color: C.text, fontSize: 13, fontFamily: "'Space Mono', monospace" }}>
                              {pf.cap_rate}%
                            </div>
                          </div>
                        )}
                        {pf.yield_on_cost != null && (
                          <div>
                            <div style={{ fontSize: 10, color: C.textMuted, textTransform: "uppercase", letterSpacing: ".06em" }}>Yield on Cost</div>
                            <div style={{ fontWeight: 700, color: C.text, fontSize: 13, fontFamily: "'Space Mono', monospace" }}>
                              {pf.yield_on_cost}%
                            </div>
                          </div>
                        )}
                      </div>
                      <CostDetail pf={pf} />
                      <ProfitMath pf={pf} threshold={data.pencil_threshold} landLabel={data.land_basis_source === "sale" ? "Land (price paid)" : "Land"} />
                      {breakevenLines(pf, data.pencil_threshold).map((line, k) => (
                        <div key={k} style={{ marginTop: 8, fontSize: 12, color: k === 0 ? C.text : C.textMuted, lineHeight: 1.5 }}>
                          {k === 0 ? "⚖ " : ""}{line}
                        </div>
                      ))}
                      {pf.financing && (
                        <div style={{ marginTop: 4, fontSize: 11, color: C.textMuted }}>
                          Financing assumed: {Math.round(pf.financing.loan_to_cost * 100)}% loan-to-cost at {(pf.financing.interest_rate * 100).toFixed(1)}%,
                          {" "}{pf.financing.build_months}-month build, {pf.financing.entitlement_months} months of approvals before construction.
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Next Steps */}
            {(data.next_steps || []).length > 0 && (
              <div style={{
                background: C.surfaceHi, border: `1px solid ${C.border}`,
                borderRadius: 10, padding: "14px 18px",
              }}>
                <div style={{ fontSize: 12, fontWeight: 700, color: C.textSub, textTransform: "uppercase", letterSpacing: ".07em", marginBottom: 10 }}>
                  Next Steps
                </div>
                <ol style={{ margin: 0, padding: "0 0 0 18px" }}>
                  {data.next_steps.map((step, i) => (
                    <li key={i} style={{ color: C.text, fontSize: 13, lineHeight: 1.6, marginBottom: 4 }}>{step}</li>
                  ))}
                </ol>
              </div>
            )}
          </>
        ) : null}
      </div>
    </div>
  );
}

// ─── MAP TAB ────────────────────────────────────────────────────────────────

const CHARLESTON_CENTER = [32.7765, -79.9311];

function MapTab({ mapHeight = "calc(100vh - 230px)", parcels = [], analyses = {}, analysisStatus = {}, analysisErrors = {}, onAnalyze }) {
  const [points, setPoints] = useState([]);
  const [mapLoading, setMapLoading] = useState(true);
  const [showParcels, setShowParcels] = useState(false);
  const [modalParcel, setModalParcel] = useState(null);

  useEffect(() => {
    setMapLoading(true);
    api("/projects/map/points")
      .then((data) => setPoints(Array.isArray(data) ? data : []))
      .finally(() => setMapLoading(false));
  }, []);

  // Same estimates as the Home cards: open the stored one, or start one.
  const openParcelAnalysis = (p) => {
    setModalParcel(p);
    if (!analyses[p.external_id] && analysisStatus[p.external_id] !== "loading") onAnalyze?.(p);
  };
  const modalTms = modalParcel?.external_id;
  const modalAnalysis = modalTms ? analyses[modalTms] : null;
  const modalState = modalParcel
    ? {
        loading: !modalAnalysis && analysisStatus[modalTms] !== "error",
        error: !modalAnalysis && analysisStatus[modalTms] === "error" ? `Estimate unavailable: ${analysisErrors[modalTms] || "request failed"}. Try again from the parcel.` : null,
        data: modalAnalysis,
      }
    : null;

  const parcelPopup = (p) => {
    const summary = analyses[p.external_id] ? summarizeAnalysis(analyses[p.external_id]) : null;
    const color = parcelColor(p.opp_score);
    return (
      <div style={{ fontFamily: "'DM Sans', sans-serif", minWidth: 230, fontSize: 13 }}>
        <div style={{ fontWeight: 700, marginBottom: 2, color: "#111", fontSize: 14 }}>{p.address || "No address"}</div>
        <div style={{ color: "#777", fontSize: 11, marginBottom: 6 }}>{p.title}{p.hood ? ` · ${p.hood}` : ""}</div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6, fontSize: 12, marginBottom: 8 }}>
          <div><div style={{ color: "#999", fontSize: 10, textTransform: "uppercase" }}>Land value</div><strong>{p.land_value ? fmt$(p.land_value) : p.land_est ? `~${fmt$(p.land_est)} est.` : "—"}</strong></div>
          <div><div style={{ color: "#999", fontSize: 10, textTransform: "uppercase" }}>Improvements</div><strong>{p.imp_value ? fmt$(p.imp_value) : "None"}</strong></div>
          <div><div style={{ color: "#999", fontSize: 10, textTransform: "uppercase" }}>Lot size</div><strong>{p.acres ? `${p.acres.toFixed(2)} ac` : "—"}</strong></div>
          {summary && (
            <div><div style={{ color: "#999", fontSize: 10, textTransform: "uppercase" }}>Profit on cost</div><strong>{summary.profitOnCost != null ? fmtPct(summary.profitOnCost) : "—"}</strong></div>
          )}
        </div>
        <div style={{ background: `${color}20`, border: `1px solid ${color}50`, borderRadius: 6, padding: "5px 10px", textAlign: "center", fontWeight: 700, color, fontSize: 12, marginBottom: 6 }}>
          {p.opp_score}% underutilized{summary?.use ? ` · ${summary.use}` : ""}
        </div>
        <div style={{ color: "#aaa", fontSize: 10, marginBottom: 8 }}>
          Owner: {p.owner_label ? `${p.owner_label}${p.owner_type_label ? ` (${p.owner_type_label})` : ""}` : p.contractor || "—"} · TMS: {p.external_id || "—"}
          {p.notes && <div style={{ marginTop: 3, color: "#ccc" }}>📝 {p.notes.length > 140 ? `${p.notes.slice(0, 140)}…` : p.notes}</div>}
        </div>
        <button
          onClick={() => openParcelAnalysis(p)}
          style={{ width: "100%", padding: 7, background: "#f0a030", border: "none", borderRadius: 6, color: "#fff", fontWeight: 700, fontSize: 12, cursor: "pointer", fontFamily: "'DM Sans', sans-serif" }}
        >
          {summary ? "See full analysis" : analysisStatus[p.external_id] === "loading" ? "Estimating…" : "Estimate ideal use & profit on cost"}
        </button>
      </div>
    );
  };

  return (
    <div>
      <AnalysisModal
        state={modalState}
        parcel={modalParcel?.parcel_props}
        onClose={() => setModalParcel(null)}
        onRerun={modalParcel ? () => onAnalyze?.(modalParcel, { refresh: true }) : null}
      />
      {/* Toolbar */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12, flexWrap: "wrap", gap: 8 }}>
        {/* Left: counts */}
        <div style={{ display: "flex", alignItems: "center", gap: 16, fontSize: 13, color: C.textSub }}>
          <span>
            {mapLoading
              ? <span style={{ color: C.textMuted }}>Loading…</span>
              : <><strong style={{ color: C.text }}>{points.length}</strong> projects</>
            }
          </span>
          {showParcels && (
            <span style={{ fontSize: 12, color: C.textSub }}>
              <strong style={{ color: C.text }}>{parcels.length.toLocaleString()}</strong> underutilized parcels
            </span>
          )}
        </div>

        {/* Right: toggle + legend */}
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <button
            onClick={() => setShowParcels((v) => !v)}
            style={{
              padding: "5px 12px",
              background: showParcels ? `${C.orange}20` : "transparent",
              border: `1px solid ${showParcels ? C.orange : C.border}`,
              borderRadius: 6,
              color: showParcels ? C.orange : C.textSub,
              fontSize: 12, fontWeight: 600, cursor: "pointer",
              fontFamily: "'DM Sans', sans-serif",
              transition: "all 0.15s",
            }}
          >
            🏘️ Parcels {showParcels ? "on" : "off"}
          </button>

          {showParcels ? (
            <ParcelLegend />
          ) : (
            <div style={{ display: "flex", gap: 14, fontSize: 11, color: C.textSub }}>
              {[
                { label: "90%+", color: C.orange },
                { label: "75%+", color: C.blue },
                { label: "60%+", color: C.sky },
                { label: "<60%", color: C.textMuted },
              ].map(({ label, color }) => (
                <span key={label} style={{ display: "flex", alignItems: "center", gap: 5 }}>
                  <span style={{ display: "inline-block", width: 10, height: 10, borderRadius: "50%", background: color }} />
                  {label}
                </span>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Map */}
      <div style={{ borderRadius: 12, overflow: "hidden", border: `1px solid ${C.border}` }}>
        <MapContainer
          center={CHARLESTON_CENTER}
          zoom={12}
          preferCanvas
          style={{ height: mapHeight, width: "100%" }}
        >
          <DarkBasemap />
          {/* Underutilized parcels (same list as Home → Developers), below project dots */}
          {showParcels && <ParcelDots parcels={parcels} analyses={analyses} renderPopup={parcelPopup} />}
          {/* Project dots on top */}
          {points.map((p) => (
            <CircleMarker
              key={p.id}
              center={[p.latitude, p.longitude]}
              radius={9}
              pathOptions={{
                fillColor: matchColor(p.match_score),
                fillOpacity: 0.85,
                color: "#fff",
                weight: 1.5,
                opacity: 0.6,
              }}
            >
              <Popup>
                <div style={{ minWidth: 210, fontFamily: "'DM Sans', sans-serif", fontSize: 13 }}>
                  <div style={{ fontWeight: 700, marginBottom: 4, lineHeight: 1.3, color: "#111" }}>
                    {catIcons[p.category] || "📋"} {p.title}
                  </div>
                  <div style={{ fontSize: 11, color: "#777", marginBottom: 10 }}>
                    📍 {p.location}
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
                    <span style={{
                      background: matchColor(p.match_score),
                      color: "#fff",
                      borderRadius: 10,
                      padding: "2px 9px",
                      fontSize: 11,
                      fontWeight: 700,
                      fontFamily: "'Space Mono', monospace",
                    }}>
                      {p.match_score}%
                    </span>
                    <span style={{ color: "#c47d10", fontWeight: 700, fontSize: 12 }}>{fmt$(p.value)}</span>
                    <span style={{ fontSize: 10, color: "#888", background: "#f0f0f0", borderRadius: 4, padding: "1px 6px" }}>
                      {p.status}
                    </span>
                  </div>
                  {p.source_url && (
                    <a
                      href={p.source_url}
                      target="_blank"
                      rel="noopener noreferrer"
                      style={{ fontSize: 11, color: "#4a9fd4", textDecoration: "none", fontWeight: 600 }}
                    >
                      View Source →
                    </a>
                  )}
                </div>
              </Popup>
            </CircleMarker>
          ))}
        </MapContainer>
      </div>
    </div>
  );
}

// ─── HOME / LANDING ─────────────────────────────────────────────────────────

const GC_SOURCE_IDS = ["sam-gov", "scbo", "charleston-city-bids"];
const BID_OPEN_STATUSES = new Set(["Open", "Accepting Bids"]);
const LANDING_PREVIEW = 12;
const HOME_VIEW_KEY = "yabodle_home_view";
const HOME_PREFS_KEY = "yabodle_home_prefs";
const HOME_DISMISSED_KEY = "yabodle_home_dismissed";
const MAX_STORED_DISMISSED = 2000;

// localStorage can throw (private mode, blocked site data); Home must work without it.
function readStored(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw == null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}
function writeStored(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage unavailable */ }
}

function readHomeDismissed() {
  const ids = readStored(HOME_DISMISSED_KEY, []);
  return new Set(Array.isArray(ids) ? ids.filter((id) => typeof id === "string" || typeof id === "number") : []);
}
function writeHomeDismissed(ids) {
  writeStored(HOME_DISMISSED_KEY, [...ids].slice(-MAX_STORED_DISMISSED));
}

// Single-trade scopes go to subcontractors, not GCs. Matched against titles only,
// since GC solicitations often mention trades in their descriptions.
const TRADE_SCOPE_RE = /\b(re-?roof(ing)?|roof(ing)?\s+(replacement|repair|restoration|coating)|hvac|chillers?|boilers?|plumbing|electrical|lighting|generators?|fire\s+(alarm|sprinkler|suppression)|sprinklers?|elevators?|escalators?|painting|flooring|carpet|paving|asphalt|resurfacing|seal\s?coat(ing)?|striping|landscaping|irrigation|fenc(e|ing)|gutters?|window\s+replacement|glazing|waterproofing|caulking|abatement|asbestos|demolition|janitorial|custodial|pest\s+control|signage|insulation|drywall|tuckpointing|sidewalks?)\b/i;

function isCharlestonMetro(p) {
  if (p.source_id === "charleston-city-bids") return true;
  return LOWCOUNTRY_RE.test(`${p.location || ""} ${p.agency || ""} ${p.title || ""} ${p.description || ""}`);
}

// Why a solicitation is subcontractor (single-trade) work rather than a GC job; null if it's GC work.
function gcTradeReason(p) {
  if (TRADE_CATEGORIES.has(p.category)) return `Trade-only: ${p.category.replace(/-/g, " ")}`;
  const m = (p.title || "").match(TRADE_SCOPE_RE);
  if (m) return `Trade-only: ${m[0].toLowerCase()}`;
  if (p.source_id === "sam-gov") {
    // NAICS 236 = building GCs; 238 = specialty trade (subcontractor) work.
    const codes = (p.naics_code || "").split(",").map((c) => c.trim()).filter(Boolean);
    if (codes.length && !codes.some((c) => c.startsWith("236"))) return `Trade-only: NAICS ${codes.join(", ")}`;
  }
  return null;
}

// Why the GC list leaves a bid out, or null when it belongs in the list.
function gcHiddenReason(p) {
  const reasons = [];
  if (!isCharlestonMetro(p)) reasons.push("Outside Charleston area");
  const trade = gcTradeReason(p);
  if (trade) reasons.push(trade);
  return reasons.length ? reasons.join(" · ") : null;
}

// Open GC-source solicitations whose deadline hasn't passed, soonest first, split into
// Charleston-area GC bids and the ones the GC filter hides (tagged with hiddenReason).
function selectGcBids(projects) {
  const now = Date.now();
  const open = projects
    .filter((p) => GC_SOURCE_IDS.includes(p.source_id) && BID_OPEN_STATUSES.has(p.status))
    .filter((p) => !p.deadline || new Date(p.deadline).getTime() >= now)
    .sort((a, b) => {
      const da = a.deadline ? new Date(a.deadline).getTime() : Infinity;
      const db = b.deadline ? new Date(b.deadline).getTime() : Infinity;
      return da - db || (b.value || 0) - (a.value || 0);
    });
  const bids = [];
  const hidden = [];
  for (const p of open) {
    const reason = gcHiddenReason(p);
    if (reason) hidden.push({ ...p, hiddenReason: reason });
    else bids.push(p);
  }
  return { bids, hidden };
}

function countDueWithin(projects, days) {
  const cutoff = Date.now() + days * 864e5;
  return projects.filter((p) => p.deadline && new Date(p.deadline).getTime() <= cutoff).length;
}

// Area label for a parcel: the county's city, split into neighborhoods only within
// the City of Charleston (the neighborhood boxes overlap other towns).
const CHARLESTON_NEIGHBORHOODS = new Set(["Downtown", "West Ashley", "James Island", "Johns Island", "Daniel Island"]);
function parcelArea(p) {
  const hood = getNeighborhood(p.latitude, p.longitude);
  if (!p.city) return hood === "Mt Pleasant" ? "Mount Pleasant" : hood;
  if (p.city === "Charleston" && CHARLESTON_NEIGHBORHOODS.has(hood)) return hood;
  return p.city;
}

// Pull ideal use, project size and profit on cost out of the AI highest-and-best-use analysis.
// Profit on cost = (projected value - total development cost) / total development cost.
// Version 2 analyses include land in total_development_cost (and report land_cost);
// version 1 left land out, so its profit on cost runs high.
function summarizeAnalysis(analysis) {
  const scenarios = analysis?.scenarios || [];
  const best = scenarios.find((s) => s.name === analysis.recommended_scenario) || scenarios[0];
  if (!best) return null;
  const pf = best.proforma || {};
  const cost = Number(pf.total_development_cost) || null;
  const value = Number(pf.projected_value) || null;
  let profitOnCost = typeof pf.profit_on_cost === "number" ? pf.profit_on_cost
    : cost && value ? (value - cost) / cost : null;
  if (profitOnCost === null && pf.profit_margin) {
    const pct = parseFloat(String(pf.profit_margin));
    if (!isNaN(pct)) profitOnCost = pct / 100;
  }
  const landCost = pf.land_cost != null && !isNaN(Number(pf.land_cost)) ? Number(pf.land_cost) : null;
  return { use: best.use_type || best.name, cost, value, profitOnCost, landCost, includesLand: Number(analysis.version) >= 2 };
}

// Parse free-text money like "$5,000,000", "5M" or "$2.5 million" into dollars.
function parseMoney(text) {
  if (!text) return null;
  const m = String(text).replace(/,/g, "").match(/(\d+(?:\.\d+)?)\s*(m|mm|million|k|thousand)?\b/i);
  if (!m) return null;
  const n = parseFloat(m[1]);
  const unit = (m[2] || "").toLowerCase();
  const dollars = unit.startsWith("m") ? n * 1e6 : unit.startsWith("k") || unit === "thousand" ? n * 1e3 : n;
  return dollars > 0 ? dollars : null;
}

const USE_GROUPS = [
  { id: "mixed",       label: "Mixed-use",   re: /mixed/i },
  { id: "hotel",       label: "Hotel",       re: /hotel|hospitality|lodging|\binn\b/i },
  { id: "multifamily", label: "Multifamily", re: /multi-?family|apartment|residential|housing|condo|townhome/i },
  { id: "retail",      label: "Retail",      re: /retail|restaurant|shopping|food/i },
  { id: "office",      label: "Office",      re: /office|medical/i },
  { id: "industrial",  label: "Industrial",  re: /industrial|warehouse|flex|logistic|storage/i },
];
function groupForUse(use) {
  if (!use) return null;
  return (USE_GROUPS.find((g) => g.re.test(use)) || { id: "other" }).id;
}

const PARCEL_SORTS = [
  { id: "opportunity", label: "Most underutilized" },
  { id: "profit",      label: "Highest profit on cost" },
  { id: "size",        label: "Largest project" },
  { id: "lot",         label: "Largest lot" },
  { id: "perAcre",     label: "Cheapest land / acre" },
];
// Rank by the chosen metric; parcels missing it go last, ties fall back to opportunity.
function sortParcels(items, sortBy) {
  const key = {
    profit:  (p) => p.summary?.profitOnCost,
    size:    (p) => p.summary?.cost,
    lot:     (p) => p.acres,
    perAcre: (p) => (p.perAcre ? -p.perAcre : null),
  }[sortBy];
  return [...items].sort((a, b) => {
    if (key) {
      const ka = key(a), kb = key(b);
      if (ka != null || kb != null) {
        if (ka == null) return 1;
        if (kb == null) return -1;
        if (kb !== ka) return kb - ka;
      }
    }
    return (b.opp_score || 0) - (a.opp_score || 0) || (b.value || 0) - (a.value || 0);
  });
}

// Developer sort/filters and the GC bonding toggle, remembered per browser.
function readHomePrefs() {
  const raw = readStored(HOME_PREFS_KEY, {});
  const o = raw && typeof raw === "object" ? raw : {};
  return {
    sortBy: PARCEL_SORTS.some((s) => s.id === o.sortBy) ? o.sortBy : "opportunity",
    useFilter: typeof o.useFilter === "string" ? o.useFilter : "",
    hoodFilter: typeof o.hoodFilter === "string" ? o.hoodFilter : "",
    fitsBonding: o.fitsBonding === true,
    devLayout: o.devLayout === "map" ? "map" : "list",
    gcSub: o.gcSub === "bids" || o.gcSub === "renovations" ? o.gcSub : "pipeline",
    showBuilt: o.showBuilt === true,
  };
}

const chipStyle = (active, color = C.blue) => ({
  padding: "4px 11px", borderRadius: 8, cursor: "pointer", fontSize: 12, fontWeight: 600,
  border: `1px solid ${active ? color : C.border}`, background: active ? `${color}22` : "transparent",
  color: active ? color : C.textSub, fontFamily: "'DM Sans', sans-serif", transition: "all 0.15s",
});

const homeLinkBtn = {
  background: "none", border: "none", padding: 0, color: C.blue, fontSize: 12,
  cursor: "pointer", fontFamily: "'DM Sans', sans-serif", textDecoration: "underline",
};

const fmtPct = (r) => `${Math.round(r * 100)}%`;

function ParcelEconomics({ parcel, analysis, status, error, onAnalyze, onOpenAnalysis }) {
  const summary = analysis ? summarizeAnalysis(analysis) : null;
  const acres = parcel.acres;
  const perAcre = acres && parcel.land_value ? parcel.land_value / acres : null;
  const stat = (label, value, color = C.text, title) => (
    <div style={{ minWidth: 0 }} title={title}>
      <div style={{ fontSize: 9, letterSpacing: 1, textTransform: "uppercase", color: C.textMuted, fontFamily: "'Space Mono', monospace" }}>{label}</div>
      <div style={{ fontSize: 13, fontWeight: 700, color, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{value}</div>
    </div>
  );
  // Buttons stop propagation so the card's own click handler doesn't fire a second time.
  const act = (fn) => (e) => { e.stopPropagation(); fn(parcel); };
  const poc = summary?.profitOnCost;
  const pocTitle = summary
    ? `(projected value − total development cost) ÷ total development cost${summary.includesLand ? "; cost includes land" : "; this estimate's cost excludes land"}`
    : undefined;

  return (
    <div
      style={{
        display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(110px, 1fr))", gap: 12,
        marginTop: 10, paddingTop: 10, borderTop: `1px solid ${C.border}`, alignItems: "end",
      }}
    >
      {stat("Lot size", acres ? `${acres.toFixed(2)} ac` : "—")}
      {stat("Land / acre", perAcre ? fmt$(perAcre) : "—")}
      {summary ? (
        <>
          {stat("Ideal use", summary.use || "—", C.sky)}
          {stat("Project size", summary.cost ? fmt$(summary.cost) : "—", C.orange)}
          {stat("Profit on cost", poc != null ? fmtPct(poc) : "—",
            poc == null ? C.text : poc >= 0.15 ? "#22c55e" : poc >= 0 ? C.text : "#ef4444", pocTitle)}
          <div>
            <button style={homeLinkBtn} onClick={act(onOpenAnalysis)}>
              See {analysis.scenarios?.length > 1 ? `all ${analysis.scenarios.length} scenarios` : "full analysis"}
            </button>
          </div>
        </>
      ) : status === "loading" ? (
        <div style={{ gridColumn: "span 3", color: C.textSub, fontSize: 12 }}>Estimating ideal use, project size and profit on cost…</div>
      ) : status === "error" ? (
        <div style={{ gridColumn: "span 3", color: C.textMuted, fontSize: 12 }}>
          Estimate unavailable{error ? `: ${error}` : ""}. <button style={homeLinkBtn} onClick={act(onAnalyze)}>Retry</button>
        </div>
      ) : (
        <div style={{ gridColumn: "span 3" }}>
          <button style={homeLinkBtn} onClick={act(onAnalyze)}>Estimate ideal use &amp; profit on cost</button>
        </div>
      )}
    </div>
  );
}

// One underutilized parcel on the Developers list. Clicking opens the full AI analysis,
// or starts an estimate when the parcel doesn't have one yet.
// A City permit for new construction on the parcel: built or being built, so not an open opportunity.
function ConstructionBadge({ c }) {
  const done = c.status === "completed";
  const when = done ? (c.finaled ? `completed ${c.finaled}` : "completed") : `permitted ${c.issued || ""}`.trim();
  const tip = [c.permit && `Permit ${c.permit}`, c.description].filter(Boolean).join(": ");
  return (
    <div title={tip} style={{ marginTop: 6, fontSize: 11, color: "#f59e0b", lineHeight: 1.4 }}>
      <span style={{
        fontWeight: 700, padding: "1px 7px", borderRadius: 4, marginRight: 6,
        background: "#f59e0b1f", border: "1px solid #f59e0b55",
      }}>
        {done ? "Built" : "Under construction"}
      </span>
      New construction {when}{c.valuation ? ` · ${fmt$(c.valuation)}` : ""}
    </div>
  );
}

function ParcelCard({ parcel, analysis, status, error, onAnalyze, onOpenAnalysis, onDismiss, onShowOnMap, onProForma, animDelay }) {
  const isAdmin = useContext(AdminContext);
  const reloadList = useContext(ParcelListContext);
  const [notesOpen, setNotesOpen] = useState(false);
  const color = parcelColor(parcel.opp_score);
  const busy = status === "loading";
  const activate = () => {
    if (analysis) onOpenAnalysis(parcel);
    else if (!busy) onAnalyze(parcel);
  };
  const action = analysis ? "open full analysis" : busy ? "estimate in progress" : "estimate ideal use and profit on cost";
  return (
    <div style={{ marginBottom: 6, animation: `fadeIn 0.3s ease ${animDelay}s both` }}>
      <div
        className="card-row"
        role="button"
        tabIndex={0}
        aria-label={`${parcel.title}${parcel.address ? `, ${parcel.address}` : ""}: ${action}`}
        onClick={activate}
        onKeyDown={(e) => {
          if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); activate(); }
        }}
        style={{
          ...styles.projectRow, position: "relative", paddingRight: 36,
          borderLeft: `3px solid ${color}`, cursor: busy && !analysis ? "progress" : "pointer",
        }}
      >
        <DismissButton onDismiss={() => onDismiss(parcel.id)} label="Hide this parcel" />
        <div className="project-header" style={styles.projectHeader}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={styles.projectTitle}>{parcel.title}</div>
            <div style={{ ...styles.projectMeta, display: "flex", flexWrap: "wrap", columnGap: 12, rowGap: 2 }}>
              {parcel.address && <span style={{ color: C.text }}>{parcel.address}</span>}
              {parcel.hood && <span>{parcel.hood}</span>}
              {(parcel.owner_label || parcel.contractor) && (
                <span style={{ color: C.textMuted }} title={parcel.owner_label ? `County record: ${parcel.contractor}` : undefined}>
                  Owner: {parcel.owner_label ? <span style={{ color: C.text }}>{parcel.owner_label}</span> : parcel.contractor}
                  {parcel.owner_type_label ? ` · ${parcel.owner_type_label}` : ""}
                </span>
              )}
              {onShowOnMap && parcel.latitude && (
                <button
                  onClick={(e) => { e.stopPropagation(); onShowOnMap(parcel); }}
                  style={{ ...homeLinkBtn, fontSize: 11 }}
                  aria-label={`Show ${parcel.address || "this parcel"} on the map`}
                >
                  📍 Map
                </button>
              )}
              {onProForma && parcel.external_id && (
                <button
                  onClick={(e) => { e.stopPropagation(); onProForma(parcel); }}
                  style={{ ...homeLinkBtn, fontSize: 11 }}
                  title="Price this parcel yourself: your purchase price, loan terms and cost lines"
                  aria-label={`Pro forma for ${parcel.address || "this parcel"}`}
                >
                  🧮 Pro forma
                </button>
              )}
              {isAdmin && parcel.external_id && (
                <button
                  onClick={(e) => { e.stopPropagation(); setNotesOpen((o) => !o); }}
                  style={{ ...homeLinkBtn, fontSize: 11 }}
                  aria-expanded={notesOpen}
                  aria-label={`Owner and notes for ${parcel.address || "this parcel"}`}
                >
                  ✎ Notes
                </button>
              )}
            </div>
            {parcel.construction && <ConstructionBadge c={parcel.construction} />}
            {parcel.notes && (
              <div title={parcel.notes} style={{ color: C.textSub, fontSize: 12, marginTop: 4, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                📝 {parcel.notes}
              </div>
            )}
          </div>
          <div className="project-header-side" style={{ display: "flex", alignItems: "center", gap: 12, flexShrink: 0 }}>
            <div className="parcel-land-value" style={{ textAlign: "right" }}
              title={parcel.exempt
                ? "Tax-exempt owner, so the county assigns no value. The estimate uses assessed land per acre on similar-sized Peninsula lots."
                : "Appraised value of the land (county assessor)"}>
              <div style={{ fontSize: 9, letterSpacing: 1, textTransform: "uppercase", color: C.textMuted, fontFamily: "'Space Mono', monospace" }}>
                Land value
              </div>
              <div style={{ color: C.text, fontWeight: 700, fontSize: 14, fontFamily: "'JetBrains Mono', monospace", whiteSpace: "nowrap" }}>
                {parcel.land_value ? fmt$(parcel.land_value) : parcel.exempt ? "Not assessed" : "—"}
              </div>
              {!parcel.land_value && parcel.land_est && (
                <div style={{ color: C.textMuted, fontSize: 10 }}>~{fmt$(parcel.land_est)} est.</div>
              )}
            </div>
            <div style={{ width: 110, display: "flex", justifyContent: "flex-end" }}>
              <span
                title="Share of appraised value that is land rather than buildings"
                style={{
                  fontSize: 11, fontWeight: 700, padding: "2px 8px", borderRadius: 4, whiteSpace: "nowrap",
                  color, background: `${color}1f`, border: `1px solid ${color}55`,
                }}
              >
                {parcel.opp_score}% underutilized
              </span>
            </div>
          </div>
        </div>
        <ParcelEconomics
          parcel={parcel}
          analysis={analysis}
          status={status}
          error={error}
          onAnalyze={onAnalyze}
          onOpenAnalysis={onOpenAnalysis}
        />
      </div>
      {isAdmin && notesOpen && (
        <ParcelNotesForm
          tms={parcel.external_id}
          initial={{ owner_label: parcel.parcel_props?.OWNER_LABEL || "", owner_type: parcel.parcel_props?.OWNER_TYPE || "",
            notes: parcel.parcel_props?.NOTES || "", hidden: false }}
          onDone={(row) => { setNotesOpen(false); if (row !== undefined) reloadList?.(); }}
        />
      )}
    </div>
  );
}

// First LANDING_PREVIEW cards, then more in steps (lists can run to thousands).
const LANDING_STEP = 25;
function CardList({ items, renderItem }) {
  const [count, setCount] = useState(LANDING_PREVIEW);
  const shown = items.slice(0, count);
  const btn = {
    flex: 1, padding: "8px 0", background: "transparent",
    border: `1px solid ${C.border}`, borderRadius: 8, color: C.textSub,
    fontSize: 12, cursor: "pointer", fontFamily: "'DM Sans', sans-serif",
  };
  return (
    <>
      {shown.map((p, i) => renderItem(p, Math.min(i, 12) * 0.03))}
      {items.length > LANDING_PREVIEW && (
        <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
          {count < items.length && (
            <button style={btn} onClick={() => setCount((c) => c + LANDING_STEP)}>
              Show {Math.min(LANDING_STEP, items.length - count)} more · {shown.length} of {items.length}
            </button>
          )}
          {count > LANDING_PREVIEW && (
            <button style={btn} onClick={() => setCount(LANDING_PREVIEW)}>Show fewer</button>
          )}
        </div>
      )}
    </>
  );
}

function LandingSection({ blurb, summary, hiddenControl, controls, items, loading, emptyText, renderItem, after, body }) {
  return (
    <section style={{ minWidth: 0 }}>
      <div style={{ display: "flex", gap: 12, alignItems: "baseline", flexWrap: "wrap", marginBottom: 14 }}>
        <div style={{ color: C.textSub, fontSize: 12, flex: "1 1 320px" }}>{blurb}</div>
        <div style={{ color: C.textMuted, fontSize: 12 }}>{loading ? "Loading…" : summary}{!loading && hiddenControl}</div>
      </div>
      {!loading && controls}
      {loading ? (
        <div style={{ textAlign: "center", padding: 40 }}><div style={styles.spinner} /></div>
      ) : items.length === 0 ? (
        <div style={{ color: C.textMuted, fontSize: 13, padding: "24px 0", textAlign: "center" }}>{emptyText}</div>
      ) : (
        body || <CardList items={items} renderItem={renderItem} />
      )}
      {!loading && after}
    </section>
  );
}

function readHomeView() {
  try {
    const v = localStorage.getItem(HOME_VIEW_KEY);
    return v === "gc" || v === "proforma" ? v : "developer";
  } catch { return "developer"; }
}

// ─── GC PIPELINE ────────────────────────────────────────────────────────────

const GC_STAGE_LABELS = {
  land: "Land acquisition approved",
  phase1: "Phase I approved (pre-design)",
  "ae-selection": "Architect selection",
  "board-concept": "City board · concept",
  "board-final": "City board · final",
  phase2: "Phase II approved (construction budget)",
  "cmr-solicitation": "CM at Risk solicitation",
  "design-build-solicitation": "Design-build solicitation",
  bid: "Out to bid",
  award: "Shortlist / award",
  other: "Update",
};
const GC_SOURCE_LABELS = {
  jbrc: "Joint Bond Review Committee",
  sfaa: "State Fiscal Accountability Authority",
  "scbo-ae": "SCBO · A/E",
  "scbo-construction": "SCBO",
  board: "City board",
  award: "Agency notice",
  intel: "Research note",
};
// Private, per-user tracking of a pipeline project (PUT /pipeline/projects/{id}/save).
const GC_SAVE_STATUSES = [
  { id: "interested", label: "Interested" },
  { id: "contacted", label: "Contacted" },
  { id: "pursuing", label: "Pursuing" },
  { id: "bidding", label: "Bidding" },
  { id: "won", label: "Won" },
  { id: "lost", label: "Lost" },
  { id: "passed", label: "Passed" },
];
const gcSaveLabel = (id) => GC_SAVE_STATUSES.find((s) => s.id === id)?.label || "Saved";
const GC_DELIVERY_OPTIONS = [
  { id: "cmr", label: "CM at Risk" },
  { id: "design-build", label: "Design-build" },
  { id: "qualifications", label: "Qualifications-based" },
  { id: "design-bid-build", label: "Hard bid" },
];
const GC_TYPE_OPTIONS = [
  { id: "higher-ed", label: "Higher ed" }, { id: "k12", label: "K-12" }, { id: "healthcare", label: "Healthcare" },
  { id: "government", label: "Government" }, { id: "commercial", label: "Commercial" },
  { id: "hospitality", label: "Hospitality" }, { id: "multifamily", label: "Multifamily" },
  { id: "industrial", label: "Industrial" },
];
const GC_MIN_VALUES = [0, 500000, 1000000, 5000000, 10000000, 25000000];
const DEFAULT_GC_PREFS = {
  gc_delivery_methods: ["cmr", "design-build", "qualifications"],
  gc_exclude_wood_frame: true,
  gc_min_value: 1000000,
  gc_project_types: [],
  gc_show_unconfirmed: true,
};
const gcDeliveryLabel = (id) => (GC_DELIVERY_OPTIONS.find((o) => o.id === id) || {}).label || "Not stated";
const fmtDay = (iso) => (iso ? new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "—");

function GcPrefsPanel({ prefs, onSave }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(prefs);
  const [saving, setSaving] = useState(false);
  const toggleIn = (key, id) => setDraft((d) => {
    const list = d[key] || [];
    return { ...d, [key]: list.includes(id) ? list.filter((x) => x !== id) : [...list, id] };
  });
  const summary = [
    (prefs.gc_delivery_methods || []).map(gcDeliveryLabel).join(" · ") || "Any delivery",
    prefs.gc_exclude_wood_frame ? "no wood frame" : null,
    prefs.gc_min_value ? `${fmt$(prefs.gc_min_value)}+` : null,
    (prefs.gc_project_types || []).length ? prefs.gc_project_types.map((t) => (GC_TYPE_OPTIONS.find((o) => o.id === t) || {}).label || t).join(", ") : null,
    "Charleston area",
  ].filter(Boolean).join(" · ");
  const label = { fontSize: 11, color: C.textMuted, textTransform: "uppercase", letterSpacing: 1, fontFamily: "'Space Mono', monospace", marginBottom: 6 };
  return (
    <div style={{ border: `1px solid ${C.border}`, borderRadius: 10, padding: "10px 14px", marginBottom: 14, background: C.surface }}>
      <div style={{ display: "flex", gap: 10, alignItems: "baseline", flexWrap: "wrap" }}>
        <span style={{ color: C.textSub, fontSize: 12 }}>Your profile:</span>
        <span style={{ color: C.text, fontSize: 12, flex: 1 }}>{summary}</span>
        <button style={homeLinkBtn} onClick={() => { setDraft(prefs); setOpen((v) => !v); }}>{open ? "Close" : "Edit"}</button>
      </div>
      {open && (
        <div style={{ marginTop: 12, display: "grid", gap: 14 }}>
          <div>
            <div style={label}>Delivery methods</div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {GC_DELIVERY_OPTIONS.map((o) => (
                <button key={o.id} aria-pressed={(draft.gc_delivery_methods || []).includes(o.id)}
                  style={chipStyle((draft.gc_delivery_methods || []).includes(o.id), C.sky)}
                  onClick={() => toggleIn("gc_delivery_methods", o.id)}>{o.label}</button>
              ))}
            </div>
          </div>
          <div style={{ display: "flex", gap: 18, flexWrap: "wrap", alignItems: "center" }}>
            <label style={{ color: C.text, fontSize: 13, display: "flex", gap: 6, alignItems: "center" }}>
              <input type="checkbox" checked={!!draft.gc_exclude_wood_frame}
                onChange={(e) => setDraft((d) => ({ ...d, gc_exclude_wood_frame: e.target.checked }))} />
              Exclude wood frame
            </label>
            <label style={{ color: C.text, fontSize: 13, display: "flex", gap: 6, alignItems: "center" }}>
              Minimum value
              <select value={draft.gc_min_value || 0}
                onChange={(e) => setDraft((d) => ({ ...d, gc_min_value: Number(e.target.value) }))}
                style={{ background: C.surface, color: C.text, border: `1px solid ${C.border}`, borderRadius: 6, padding: "3px 6px" }}>
                {GC_MIN_VALUES.map((v) => <option key={v} value={v}>{v ? `${fmt$(v)}+` : "Any"}</option>)}
              </select>
            </label>
            <label style={{ color: C.text, fontSize: 13, display: "flex", gap: 6, alignItems: "center" }}>
              <input type="checkbox" checked={draft.gc_show_unconfirmed !== false}
                onChange={(e) => setDraft((d) => ({ ...d, gc_show_unconfirmed: e.target.checked }))} />
              Show unconfirmed matches
            </label>
          </div>
          <div>
            <div style={label}>Project types (none selected = any)</div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {GC_TYPE_OPTIONS.map((o) => (
                <button key={o.id} aria-pressed={(draft.gc_project_types || []).includes(o.id)}
                  style={chipStyle((draft.gc_project_types || []).includes(o.id))}
                  onClick={() => toggleIn("gc_project_types", o.id)}>{o.label}</button>
              ))}
            </div>
          </div>
          <div>
            <button
              disabled={saving}
              onClick={async () => { setSaving(true); await onSave(draft); setSaving(false); setOpen(false); }}
              style={{ ...styles.saveBtn, opacity: saving ? 0.6 : 1 }}
            >
              {saving ? "Saving…" : "Save preferences"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// Permit categories that correspond to each pipeline building type.
const PIPELINE_PERMIT_CATEGORIES = {
  "higher-ed": ["education", "institutional"], k12: ["education"], healthcare: ["healthcare"],
  government: ["government", "institutional"], commercial: ["office", "retail", "restaurant", "commercial", "mixed-use"],
  hospitality: ["hotel"], multifamily: ["multi-family", "mixed-use"], industrial: ["industrial"],
};

// Trades a GC usually needs covered, and how to recognize them in a saved sub's specialty.
const SUB_LIST_TRADES = [
  ["electrical", "Electrical", /electric/i], ["mechanical", "Mechanical / HVAC", /mechanic|hvac|air\b|heating|cooling/i],
  ["plumbing", "Plumbing & gas", /plumb|gas\b/i], ["fire-sprinkler", "Fire protection & alarm", /fire|sprinkler|alarm/i],
  ["roofing", "Roofing", /roof/i], ["masonry", "Masonry", /mason|brick|stone/i], ["concrete", "Concrete", /concrete/i],
  ["windows-doors", "Glass, windows & doors", /glass|glaz|window|door|curtain/i],
  ["drywall-finishes", "Drywall, paint & finishes", /drywall|paint|finish|plaster/i],
  ["grading-sitework", "Sitework & utilities", /site|grading|utilit|paving|excavat/i],
];

// For one pipeline project: by trade, the user's saved subs plus subs proven on similar
// local jobs. Tick the ones to invite and export the list.
function ProjectSubList({ project: p }) {
  const mine = useMyContractorsState();
  const cats = PIPELINE_PERMIT_CATEGORIES[p.building_type] || [];
  const minValue = p.estimate ? Math.max(1000000, Math.round(p.estimate * 0.25)) : 5000000;
  const params = new URLSearchParams({ min_value: minValue, days: 1825 });
  if (cats.length) params.set("categories", cats.join(","));
  const narrow = useApiGet(`/directory/subs?${params}`, (d) => !!d?.trades);
  // Few local jobs of this type and size (e.g. $20M+ higher-ed): widen to any commercial job of $5M+.
  const tooFew = narrow.data && narrow.data.jobs_checked < 5;
  const broad = useApiGet(tooFew ? "/directory/subs?min_value=5000000&days=1825" : null, (d) => !!d?.trades);
  const data = tooFew ? broad.data : narrow.data;
  const failed = narrow.failed || broad.failed;
  const [picked, setPicked] = useState({});   // `${trade}|${name}` -> row, for export

  const rowsFor = (id, rx) => {
    const saved = mine.list.filter((c) => c.type === "sub" && rx.test(c.specialty || "")).map((c) => ({
      name: c.name, source: "My list", phone: c.phone, email: c.email, jobs: null,
    }));
    const savedNames = new Set(saved.map((r) => nameKey(r.name)));
    const suggested = (data?.trades?.[id]?.subs || []).filter((s) => !savedNames.has(nameKey(s.name))).slice(0, 4)
      .map((s) => ({ name: s.name, source: "Suggested", jobs: s.job_count, gcs: s.gcs,
        phone: s.contact?.phone || "", website: s.contact?.website || "", local: s.local }));
    return [...saved, ...suggested];
  };
  const toggle = (k, row) => setPicked((m) => {
    const next = { ...m };
    if (next[k]) delete next[k]; else next[k] = row;
    return next;
  });
  const exportCsv = () => {
    const rows = [["trade", "name", "source", "phone", "email", "website", "local", "similar jobs"].join(","),
      ...Object.values(picked).map((r) => [r.trade, r.name, r.source, r.phone, r.email, r.website,
        r.local == null ? "" : r.local ? "yes" : "no", r.jobs ?? ""].map(csvCell).join(","))];
    const url = URL.createObjectURL(new Blob([rows.join("\n")], { type: "text/csv" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${(p.title || "project").replace(/[^a-z0-9]+/gi, "-").toLowerCase()}-subs.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };
  const covered = SUB_LIST_TRADES.filter(([id]) => Object.values(picked).some((r) => r.tradeId === id)).length;

  return (
    <div style={{ marginTop: 8, fontSize: 12, border: `1px solid ${C.border}`, borderRadius: 8, padding: 10 }}>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", marginBottom: 6 }}>
        <span style={{ color: C.textMuted }}>
          {tooFew
            ? `Your saved subs, plus subs on local commercial jobs of $5M+ (only ${narrow.data.jobs_checked} similar jobs of ${fmt$(minValue)}+ locally). Tick the ones to invite.`
            : `Your saved subs, plus subs on ${cats.length ? "similar" : "commercial"} local jobs of ${fmt$(minValue)}+. Tick the ones to invite.`}
        </span>
        <span style={{ color: C.textSub }}>{covered} of {SUB_LIST_TRADES.length} trades covered</span>
      </div>
      {failed && <div style={{ color: C.textMuted }}>Couldn't load suggestions; your saved subs are still listed.</div>}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(240px, 100%), 1fr))", gap: 10 }}>
        {SUB_LIST_TRADES.map(([id, label, rx]) => {
          const rows = rowsFor(id, rx);
          return (
            <div key={id}>
              <div style={{ fontSize: 10, letterSpacing: 1, textTransform: "uppercase", color: C.textMuted, fontFamily: "'Space Mono', monospace", marginBottom: 3 }}>{label}</div>
              {rows.length === 0 ? (
                <div style={{ color: C.textMuted }}>{data || failed ? "None yet" : "Loading…"}</div>
              ) : rows.map((r) => {
                const k = `${id}|${r.name}`;
                return (
                  <label key={k} style={{ display: "flex", gap: 6, alignItems: "baseline", color: C.textSub, cursor: "pointer", marginBottom: 2 }}>
                    <input type="checkbox" checked={!!picked[k]} onChange={() => toggle(k, { ...r, trade: label, tradeId: id })} />
                    <span>
                      <span style={{ color: C.text }}>{r.name}</span>
                      <span style={{ color: r.source === "My list" ? "#22c55e" : C.textMuted }}>
                        {r.source === "My list" ? " · my list" : ` · ${r.jobs} ${tooFew ? "" : "similar "}job${r.jobs === 1 ? "" : "s"}`}
                      </span>
                      {r.source !== "My list" && r.phone && <span style={{ color: C.textMuted }}> · {r.phone}</span>}
                      {r.local === false && <span style={{ color: C.orange }}> · out of area</span>}
                    </span>
                  </label>
                );
              })}
            </div>
          );
        })}
      </div>
      <div style={{ marginTop: 8 }}>
        <button style={chipStyle(false, C.sky)} disabled={!Object.keys(picked).length} onClick={exportCsv}>
          ⬇ Export {Object.keys(picked).length || ""} to CSV
        </button>
      </div>
    </div>
  );
}

// GCs who've built this kind of building locally at a comparable size.
function LikelyCompetitors({ project: p }) {
  const [selected, setSelected] = useState(null);
  const cats = PIPELINE_PERMIT_CATEGORIES[p.building_type] || [];
  const minValue = p.estimate ? Math.max(1000000, Math.round(p.estimate * 0.25)) : 5000000;
  const params = new URLSearchParams({ min_value: minValue, days: 1825, limit: 5 });
  if (cats.length) params.set("categories", cats.join(","));
  const narrow = useApiGet(`/directory/gc-leaders?${params}`, (d) => Array.isArray(d?.contractors));
  // Nothing that type and size locally (e.g. $40M+ higher-ed): widen to any commercial job of $10M+.
  const widen = narrow.data && narrow.data.contractors.length === 0;
  const broad = useApiGet(widen ? "/directory/gc-leaders?min_value=10000000&days=1825&limit=5" : null,
    (d) => Array.isArray(d?.contractors));
  const data = widen ? broad.data : narrow.data;
  const failed = narrow.failed || broad.failed;
  const rows = data?.contractors || null;
  return (
    <div style={{ marginTop: 8, fontSize: 12 }}>
      <ContractorDetail contractor={selected} onClose={() => setSelected(null)} />
      <div style={{ color: C.textMuted, marginBottom: 4 }}>
        {widen
          ? `No local ${cats.length ? "jobs of this type" : "jobs"} of ${fmt$(minValue)}+ in the last 5 years. GCs on any commercial job of $10M+:`
          : `GCs who've built ${cats.length ? "this type of building" : "commercial jobs"} of ${fmt$(minValue)}+ locally in the last 5 years:`}
      </div>
      {failed ? <span style={{ color: C.textMuted }}>Couldn't load.</span>
        : !rows ? <span style={{ color: C.textMuted }}>Loading…</span>
        : rows.length === 0 ? <span style={{ color: C.textMuted }}>None found in local permits.</span>
        : rows.map((c) => (
          <button key={c.key} style={{ ...homeLinkBtn, display: "block", fontSize: 12, textAlign: "left", marginBottom: 2 }}
            onClick={() => setSelected({ ...c, kind: "gc" })}>
            {c.name} <span style={{ color: C.textMuted }}>· {c.job_count} job{c.job_count === 1 ? "" : "s"}, largest {fmt$(c.largest_value)}</span>
          </button>
        ))}
    </div>
  );
}

// Private status + notes for one pipeline project. Saved through the API and
// visible only to the signed-in user (pipeline events are shared by everyone).
function PipelineSavePanel({ project, onSaved, onClose }) {
  const [status, setStatus] = useState(project.saved?.status || "interested");
  const [notes, setNotes] = useState(project.saved?.notes || "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const call = async (method, body) => {
    setBusy(true);
    setError("");
    try {
      const d = await api(`/pipeline/projects/${project.id}/save`, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
      if (!d || !("saved" in d)) throw new Error(typeof d?.detail === "string" ? d.detail : "Couldn't save. Try again.");
      onSaved(d.saved);
      onClose();
    } catch (e) {
      setError(e.message);
    }
    setBusy(false);
  };
  return (
    <div style={{ marginTop: 10, padding: 12, background: C.bg, border: `1px solid ${C.border}`, borderRadius: 8 }}>
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 8 }}>
        <select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)} style={styles.select}>
          {GC_SAVE_STATUSES.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
        </select>
        <span style={{ color: C.textMuted, fontSize: 11 }}>Only you can see your status and notes.</span>
      </div>
      <textarea
        aria-label="Notes"
        value={notes}
        onChange={(e) => setNotes(e.target.value)}
        maxLength={10000}
        rows={4}
        placeholder="Contacts, calls, who else is pricing…"
        style={{ ...styles.input, marginBottom: 8, resize: "vertical", fontSize: 13 }}
      />
      {error && <div style={{ color: "#ef4444", fontSize: 12, marginBottom: 8 }}>{error}</div>}
      <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
        <button style={styles.saveBtn} disabled={busy} onClick={() => call("PUT", { status, notes })}>
          {busy ? "Saving…" : "Save"}
        </button>
        {project.saved && (
          <button style={{ ...homeLinkBtn, fontSize: 11 }} disabled={busy} onClick={() => call("DELETE")}>Remove</button>
        )}
        <button style={{ ...homeLinkBtn, fontSize: 11, color: C.textSub }} disabled={busy} onClick={onClose}>Cancel</button>
      </div>
    </div>
  );
}

function PipelineCard({ project: p, onSavedChange }) {
  const [showAll, setShowAll] = useState(false);
  const [showCompetitors, setShowCompetitors] = useState(false);
  const [showSubs, setShowSubs] = useState(false);
  const [showSave, setShowSave] = useState(false);
  const matchColor_ = p.match === "match" ? "#22c55e" : p.match === "unconfirmed" ? "#f59e0b" : C.textMuted;
  const matchLabel = p.match === "match" ? "Matches your profile" : p.match === "unconfirmed" ? "Unconfirmed" : "Not a match";
  const events = p.events || [];
  const shownEvents = showAll ? [...events].reverse() : [...events].reverse().slice(0, 3);
  const fact = (k, v, title) => (
    <div style={{ minWidth: 0 }} title={title}>
      <div style={{ fontSize: 9, letterSpacing: 1, textTransform: "uppercase", color: C.textMuted, fontFamily: "'Space Mono', monospace" }}>{k}</div>
      <div style={{ fontSize: 13, fontWeight: 600, color: C.text }}>{v}</div>
    </div>
  );
  const basis = (b) => (b === "stated" ? "" : b === "inferred" ? " (likely)" : "");
  const budget = p.estimate ? `${p.estimate_basis === "inferred" ? "~" : ""}${fmt$(p.estimate)}` : "Not published";
  const construction = p.construction_type === "non-wood" ? "Non-wood" : p.construction_type === "wood" ? "Wood frame" : "Not confirmed";
  return (
    <div className="card-row" style={{ ...styles.projectRow, marginBottom: 8, borderLeft: `3px solid ${matchColor_}`, cursor: "default" }}>
      <div className="project-header" style={styles.projectHeader}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={styles.projectTitle}>{p.title || "Untitled project"}</div>
          <div style={{ ...styles.projectMeta, display: "flex", flexWrap: "wrap", columnGap: 12, rowGap: 2 }}>
            {p.owner && <span style={{ color: C.text }}>{p.owner}</span>}
            {p.pip_number && <span>State project {p.pip_number}</span>}
            {(p.address || p.city) && <span>{[p.address, p.city].filter(Boolean).join(", ")}</span>}
          </div>
        </div>
        <div className="project-header-side" style={{ display: "flex", alignItems: "center", gap: 10, flexShrink: 0 }}>
          {p.saved && (
            <span title="Your status. Only you can see it." style={{ fontSize: 11, fontWeight: 700, padding: "2px 8px", borderRadius: 4,
              whiteSpace: "nowrap", color: C.orange, background: `${C.orange}1f`, border: `1px solid ${C.orange}55` }}>
              ★ {gcSaveLabel(p.saved.status)}
            </span>
          )}
          <span style={{ fontSize: 11, fontWeight: 700, padding: "2px 8px", borderRadius: 4, whiteSpace: "nowrap",
            color: matchColor_, background: `${matchColor_}1f`, border: `1px solid ${matchColor_}55` }}>
            {matchLabel}
          </span>
        </div>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(130px, 1fr))", gap: 12, marginTop: 10 }}>
        {fact("Stage", GC_STAGE_LABELS[p.current_stage] || "Update")}
        {fact("Delivery", `${gcDeliveryLabel(p.delivery_method)}${basis(p.delivery_basis)}`)}
        {fact("Construction", construction, p.construction_reason)}
        {fact("Budget", budget)}
        {p.next_deadline && fact("Next deadline", fmtDay(p.next_deadline))}
      </div>
      {p.summary && <div style={{ color: C.textSub, fontSize: 12, marginTop: 10, lineHeight: 1.5 }}>{p.summary}</div>}
      {p.match !== "match" && (p.match_reasons || []).length > 0 && (
        <div style={{ color: matchColor_, fontSize: 11, marginTop: 6 }}>{p.match_reasons.join(" · ")}</div>
      )}
      {p.saved?.notes && !showSave && (
        <div style={{ color: C.textSub, fontSize: 12, marginTop: 8, lineHeight: 1.5, whiteSpace: "pre-wrap" }}>
          <span style={{ color: C.orange, fontWeight: 600 }}>Your notes: </span>
          {p.saved.notes.length > 280 ? `${p.saved.notes.slice(0, 280)}…` : p.saved.notes}
        </div>
      )}
      <div style={{ display: "flex", gap: 14, marginTop: 8, flexWrap: "wrap" }}>
        <button style={{ ...homeLinkBtn, fontSize: 11 }} aria-expanded={showSave} onClick={() => setShowSave((v) => !v)}>
          {showSave ? "Close notes" : p.saved ? "Edit status / notes" : "Save / add notes"}
        </button>
        <button style={{ ...homeLinkBtn, fontSize: 11 }} aria-expanded={showCompetitors} onClick={() => setShowCompetitors((v) => !v)}>
          {showCompetitors ? "Hide likely competitors" : "Likely competitors"}
        </button>
        <button style={{ ...homeLinkBtn, fontSize: 11 }} aria-expanded={showSubs} onClick={() => setShowSubs((v) => !v)}>
          {showSubs ? "Hide sub list" : "Build sub list"}
        </button>
      </div>
      {showSave && (
        <PipelineSavePanel
          project={p}
          onSaved={(saved) => onSavedChange?.(p.id, saved)}
          onClose={() => setShowSave(false)}
        />
      )}
      {showCompetitors && <LikelyCompetitors project={p} />}
      {showSubs && <ProjectSubList project={p} />}
      {events.length > 0 && (
        <div style={{ marginTop: 10, borderTop: `1px solid ${C.border}`, paddingTop: 8 }}>
          {shownEvents.map((e, i) => (
            <div key={i} style={{ display: "flex", gap: 10, fontSize: 12, padding: "3px 0", flexWrap: "wrap" }}>
              <span style={{ color: C.textMuted, width: 92, flexShrink: 0 }}>{fmtDay(e.date)}</span>
              <span style={{ color: C.sky, flexShrink: 0 }}>{GC_STAGE_LABELS[e.stage] || "Update"}</span>
              <span style={{ color: C.textSub, flex: 1, minWidth: 160 }}>
                {e.url ? <a href={e.url} target="_blank" rel="noopener noreferrer" style={{ color: C.textSub }}>{e.title || GC_SOURCE_LABELS[e.source]}</a> : (e.title || GC_SOURCE_LABELS[e.source])}
                <span style={{ color: C.textMuted }}> · {GC_SOURCE_LABELS[e.source] || e.source}</span>
              </span>
            </div>
          ))}
          {events.length > 3 && (
            <button style={{ ...homeLinkBtn, fontSize: 11 }} onClick={() => setShowAll((v) => !v)}>
              {showAll ? "Show less" : `Show all ${events.length} updates`}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// ─── COMMERCIAL RENOVATIONS (under General Contractors) ──────────────────────
// Alteration, addition and upfit jobs from City permits and the GC pipeline. Admins can
// change the rules that decide what's listed, and edit or hide each entry.

const listText = (arr) => (arr || []).join(", ");
const textList = (t) => String(t || "").split(",").map((x) => x.trim()).filter(Boolean);

function RenovationRules({ data, onSaved }) {
  const r = data.rules;
  const [form, setForm] = useState(() => ({
    min_value: String(r.min_value), max_age_days: String(r.max_age_days), permit_types: r.permit_types, work_classes: r.work_classes,
    include_pipeline: r.include_pipeline, keywords: listText(r.keywords), exclude_keywords: listText(r.exclude_keywords),
  }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  const toggle = (k, v) => set(k, form[k].includes(v) ? form[k].filter((x) => x !== v) : [...form[k], v]);
  const save = async () => {
    setBusy(true); setError("");
    try {
      await apiSend("/renovations/rules", "PUT", {
        min_value: pfNum(form.min_value) ?? 0, max_age_days: Math.round(pfNum(form.max_age_days) ?? 730),
        permit_types: form.permit_types, work_classes: form.work_classes, include_pipeline: form.include_pipeline,
        keywords: textList(form.keywords), exclude_keywords: textList(form.exclude_keywords),
      });
      onSaved();
    } catch (e) { setError(e.message); } finally { setBusy(false); }
  };
  const reset = async () => {
    if (!window.confirm("Put the rules back to the defaults?")) return;
    setBusy(true); setError("");
    try { await apiSend("/renovations/rules", "DELETE"); onSaved(); } catch (e) { setError(e.message); } finally { setBusy(false); }
  };
  return (
    <div style={{ margin: "0 0 14px", padding: 14, border: `1px solid ${C.sky}55`, borderRadius: 10, background: `${C.sky}0a` }}>
      <div style={{ fontWeight: 700, color: C.text, fontSize: 14, marginBottom: 2 }}>What counts as a commercial renovation</div>
      <div style={{ color: C.textMuted, fontSize: 11, marginBottom: 12 }}>These rules apply to every user.</div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(220px, 100%), 1fr))", gap: 10, marginBottom: 12 }}>
        <label style={adminLabel}>Minimum value ($)
          <input style={adminInput} inputMode="decimal" value={form.min_value} onChange={(e) => set("min_value", e.target.value)} />
        </label>
        <label style={adminLabel}>Look back (days)
          <input style={adminInput} inputMode="numeric" value={form.max_age_days} onChange={(e) => set("max_age_days", e.target.value)} />
        </label>
      </div>
      <div style={adminLabel}>City permit types</div>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 10 }}>
        {data.options.permit_types.map((t) => (
          <button key={t} type="button" aria-pressed={form.permit_types.includes(t)} style={chipStyle(form.permit_types.includes(t), C.sky)} onClick={() => toggle("permit_types", t)}>{t}</button>
        ))}
      </div>
      <div style={adminLabel}>Kind of work on the permit</div>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 12 }}>
        {data.options.work_classes.map((t) => (
          <button key={t} type="button" aria-pressed={form.work_classes.includes(t)} style={chipStyle(form.work_classes.includes(t), C.sky)} onClick={() => toggle("work_classes", t)}>{t}</button>
        ))}
      </div>
      <label style={{ color: C.textSub, fontSize: 12, display: "flex", gap: 6, alignItems: "center", cursor: "pointer", marginBottom: 10 }}>
        <input type="checkbox" checked={form.include_pipeline} onChange={(e) => set("include_pipeline", e.target.checked)} />
        Include GC pipeline projects whose documents use one of these words
      </label>
      <label style={adminLabel}>Renovation words (comma-separated)
        <textarea rows={2} style={{ ...adminInput, resize: "vertical" }} value={form.keywords} onChange={(e) => set("keywords", e.target.value)} />
      </label>
      <label style={{ ...adminLabel, marginTop: 8 }}>Leave out anything mentioning (comma-separated)
        <input style={adminInput} value={form.exclude_keywords} placeholder="e.g. sign, tent" onChange={(e) => set("exclude_keywords", e.target.value)} />
      </label>
      {error && <div role="alert" style={{ color: "#ef4444", fontSize: 12, margin: "8px 0 0" }}>{error}</div>}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 12 }}>
        <button style={adminBtn(true)} onClick={save} disabled={busy}>{busy ? "Saving…" : "Save rules"}</button>
        <button style={{ ...adminBtn(false), marginLeft: "auto", color: C.orange }} onClick={reset} disabled={busy}>Reset to defaults</button>
      </div>
    </div>
  );
}

const BLANK_LEAD = { title: "", address: "", city: "Charleston", square_feet: "", value: "", status: "Upcoming vacancy", expected_date: "",
  owner: "", tenant: "", broker: "", source: "", source_url: "", notes: "" };

// Add or change a job entered by hand (e.g. an upcoming vacancy from a broker's quarterly report).
function RenovationLeadForm({ lead, onDone }) {
  const [form, setForm] = useState(() => (lead ? {
    ...BLANK_LEAD, ...Object.fromEntries(Object.keys(BLANK_LEAD).map((k) => [k, lead[k] == null ? "" : String(lead[k])])),
  } : BLANK_LEAD));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  const save = async () => {
    setBusy(true); setError("");
    try {
      const body = { ...form, title: form.title.trim(), square_feet: pfNum(form.square_feet), value: pfNum(form.value), expected_date: form.expected_date || null };
      await apiSend(lead ? `/renovations/manual/${lead.lead_id}` : "/renovations/manual", lead ? "PUT" : "POST", body);
      onDone(true);
    } catch (e) { setError(e.message); } finally { setBusy(false); }
  };
  const remove = async () => {
    if (!window.confirm(`Delete "${lead.title}"? This can't be undone.`)) return;
    setBusy(true); setError("");
    try { await apiSend(`/renovations/manual/${lead.lead_id}`, "DELETE"); onDone(true); } catch (e) { setError(e.message); } finally { setBusy(false); }
  };
  const field = (k, label, props = {}) => (
    <label key={k} style={adminLabel}>{label}
      <input style={adminInput} value={form[k]} onChange={(e) => set(k, e.target.value)} {...props} />
    </label>
  );
  return (
    <div style={{ margin: "0 0 14px", padding: 14, border: `1px solid ${C.sky}55`, borderRadius: 10, background: `${C.sky}0a` }}>
      <div style={{ fontWeight: 700, color: C.text, fontSize: 14, marginBottom: 2 }}>{lead ? "Edit job" : "Add a renovation job"}</div>
      <div style={{ color: C.textMuted, fontSize: 11, marginBottom: 12 }}>
        For work that isn't in the permit or pipeline data, such as an upcoming vacancy from a broker's quarterly report. Every user sees it. Only the name is required.
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(220px, 100%), 1fr))", gap: 10, marginBottom: 10 }}>
        {field("title", "Property or project name", { placeholder: "e.g. 25 Calhoun St, 4th floor" })}
        {field("address", "Address")}
        {field("city", "City")}
        {field("square_feet", "Square feet", { inputMode: "decimal" })}
        {field("value", "Estimated value ($)", { inputMode: "decimal" })}
        {field("status", "Status", { placeholder: "Upcoming vacancy, Tenant signed…" })}
        {field("expected_date", "Vacancy or start date", { type: "date" })}
        {field("tenant", "Tenant", { placeholder: "Leaving or moving in" })}
        {field("owner", "Owner / landlord")}
        {field("broker", "Broker")}
        {field("source", "Source", { placeholder: "e.g. CBRE Q4 2026 office report" })}
        {field("source_url", "Link")}
      </div>
      <label style={adminLabel}>Notes
        <textarea rows={3} style={{ ...adminInput, resize: "vertical" }} value={form.notes} onChange={(e) => set("notes", e.target.value)} />
      </label>
      {error && <div role="alert" style={{ color: "#ef4444", fontSize: 12, margin: "8px 0 0" }}>{error}</div>}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 12 }}>
        <button style={adminBtn(true)} onClick={save} disabled={busy || !form.title.trim()}>{busy ? "Saving…" : lead ? "Save" : "Add job"}</button>
        <button style={adminBtn(false)} onClick={() => onDone(false)} disabled={busy}>Cancel</button>
        {lead && <button style={{ ...adminBtn(false), marginLeft: "auto", color: C.orange }} onClick={remove} disabled={busy}>Delete job</button>}
      </div>
    </div>
  );
}

const LEAD_FIELDS = ["title", "address", "city", "square_feet", "value", "status", "expected_date", "owner", "tenant", "broker", "source", "source_url", "notes"];
const MAX_REPORT_MB = 20;

// Read a broker's quarterly market report (link, PDF or pasted text) into candidate jobs,
// then add the ones the admin keeps. Nothing is saved until "Add selected".
function RenovationImport({ onDone }) {
  const [url, setUrl] = useState("");
  const [file, setFile] = useState(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState("");            // "read" | "add"
  const [error, setError] = useState("");
  const [result, setResult] = useState(null);      // { source, candidates }
  const [picked, setPicked] = useState({});        // index -> keep

  const toBase64 = (f) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
    reader.onerror = () => reject(new Error("Couldn't read that file."));
    reader.readAsDataURL(f);
  });
  const read = async () => {
    setBusy("read"); setError(""); setResult(null);
    try {
      if (file && file.size > MAX_REPORT_MB * 1024 * 1024) throw new Error(`That PDF is over ${MAX_REPORT_MB} MB.`);
      const body = file ? { pdf_base64: await toBase64(file) } : url.trim() ? { url: url.trim() } : { text };
      const d = await apiSend("/renovations/import", "POST", body);
      setResult(d);
      setPicked(Object.fromEntries(d.candidates.map((c, i) => [i, !c.already_added])));
    } catch (e) { setError(e.message); } finally { setBusy(""); }
  };
  const chosen = result ? result.candidates.filter((_, i) => picked[i]) : [];
  const add = async () => {
    setBusy("add"); setError("");
    try {
      const jobs = chosen.map((c) => Object.fromEntries(LEAD_FIELDS.filter((k) => c[k] != null && c[k] !== "").map((k) => [k, c[k]])));
      await apiSend("/renovations/manual/batch", "POST", { jobs });
      onDone(true);
    } catch (e) { setError(e.message); } finally { setBusy(""); }
  };
  const ready = !!(file || url.trim() || text.trim().length > 100);
  return (
    <div style={{ margin: "0 0 14px", padding: 14, border: `1px solid ${C.sky}55`, borderRadius: 10, background: `${C.sky}0a` }}>
      <div style={{ fontWeight: 700, color: C.text, fontSize: 14, marginBottom: 2 }}>Import a broker's market report</div>
      <div style={{ color: C.textMuted, fontSize: 11, marginBottom: 12 }}>
        Give a quarterly report from CBRE, Avison Young, Colliers, Lee & Associates or similar. The AI lists the leases, move-outs and
        available space it names; you choose which to add. Nothing is saved until you add them.
      </div>
      {!result && (
        <>
          <label style={adminLabel}>Link to the report (PDF or web page)
            <input style={adminInput} value={url} placeholder="https://…" onChange={(e) => { setUrl(e.target.value); setFile(null); }} />
          </label>
          <label style={{ ...adminLabel, marginTop: 10 }}>Or upload the PDF
            <input type="file" accept="application/pdf,.pdf" style={{ ...adminInput, padding: 6 }}
              onChange={(e) => { setFile(e.target.files?.[0] || null); if (e.target.files?.[0]) setUrl(""); }} />
          </label>
          <details style={{ marginTop: 10 }}>
            <summary style={{ cursor: "pointer", fontSize: 12, color: C.sky }}>Or paste the report's text</summary>
            <textarea rows={6} aria-label="Report text" style={{ ...adminInput, resize: "vertical", marginTop: 6 }} value={text} onChange={(e) => setText(e.target.value)} />
          </details>
        </>
      )}
      {result && (
        <div>
          <div style={{ color: C.text, fontSize: 13, marginBottom: 8 }}>
            {result.candidates.length === 0 ? "The report names no specific properties to track."
              : <>Found <strong>{result.candidates.length}</strong> in {result.source || "the report"}. Untick any you don't want.</>}
          </div>
          {result.candidates.map((c, i) => (
            <label key={i} style={{ display: "flex", gap: 10, padding: "8px 0", borderTop: `1px solid ${C.border}`, cursor: "pointer", alignItems: "flex-start" }}>
              <input type="checkbox" checked={!!picked[i]} onChange={(e) => setPicked((m) => ({ ...m, [i]: e.target.checked }))} style={{ marginTop: 3 }} />
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={{ color: C.text, fontWeight: 600, fontSize: 13 }}>{c.title}</span>
                {c.already_added && <span style={{ fontSize: 10, color: C.orange, marginLeft: 8 }}>ALREADY ADDED</span>}
                <span style={{ display: "block", color: C.textSub, fontSize: 12, marginTop: 2 }}>
                  {[c.status, c.city, c.square_feet ? `${Number(c.square_feet).toLocaleString()} SF` : "", c.tenant ? `Tenant: ${c.tenant}` : "",
                    c.owner ? `Owner: ${c.owner}` : "", c.expected_date ? `Expected ${fmtDate(`${c.expected_date}T12:00:00`)}` : ""].filter(Boolean).join(" · ")}
                </span>
                {c.notes && <span style={{ display: "block", color: C.textSub, fontSize: 12, marginTop: 2 }}>{c.notes}</span>}
                {c.quote && <span style={{ display: "block", color: C.textMuted, fontSize: 11, marginTop: 2, fontStyle: "italic" }}>“{c.quote}”</span>}
              </span>
            </label>
          ))}
        </div>
      )}
      {error && <div role="alert" style={{ color: "#ef4444", fontSize: 12, margin: "8px 0 0" }}>{error}</div>}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 12 }}>
        {!result
          ? <button style={adminBtn(true)} onClick={read} disabled={!!busy || !ready}>{busy === "read" ? "Reading… (up to a minute)" : "Read report"}</button>
          : <button style={adminBtn(true)} onClick={add} disabled={!!busy || chosen.length === 0}>{busy === "add" ? "Adding…" : `Add ${chosen.length} selected`}</button>}
        {result && <button style={adminBtn(false)} onClick={() => { setResult(null); setError(""); }} disabled={!!busy}>Read another</button>}
        <button style={adminBtn(false)} onClick={() => onDone(false)} disabled={!!busy}>Cancel</button>
      </div>
    </div>
  );
}

function RenovationCard({ item: it, isAdmin, onChanged }) {
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const base = it.original || it;
  const startEdit = () => {
    setForm({ title: it.edited && it.title !== base.title ? it.title : "", value: it.edited && it.value !== base.value ? String(it.value ?? "") : "",
      status: it.edited && it.status !== base.status ? it.status : "", notes: it.notes || "", hidden: !!it.hidden });
    setEditing(true); setError("");
  };
  const send = async (method, body) => {
    setBusy(true); setError("");
    try { await apiSend(`/renovations/items/${encodeURIComponent(it.key)}`, method, body); setEditing(false); onChanged(); }
    catch (e) { setError(e.message); } finally { setBusy(false); }
  };
  const save = () => send("PUT", { title: form.title.trim(), value: pfNum(form.value), status: form.status.trim(), notes: form.notes, hidden: form.hidden });
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  const manual = it.kind === "manual";
  const color = it.kind === "permit" ? C.orange : manual ? "#22c55e" : C.sky;
  const meta = [
    it.kind === "permit" ? `${it.permit_type} · ${it.work_class}` : manual ? (it.status || "Added by hand") : `GC pipeline${it.stage ? ` · ${it.stage}` : ""}`,
    manual && it.tenant ? `Tenant: ${it.tenant}` : "", it.owner && manual ? `Owner: ${it.owner}` : it.owner,
    manual && it.broker ? `Broker: ${it.broker}` : "", manual && it.source ? `Source: ${it.source}` : "",
    it.contractors?.length ? `Contractor: ${it.contractors.slice(0, 3).join(", ")}${it.contractors.length > 3 ? "…" : ""}` : "",
    it.status && it.kind === "permit" ? it.status : "", it.permit_count > 1 ? `${it.permit_count} permits` : it.permit_number,
    it.square_feet ? `${Number(it.square_feet).toLocaleString()} SF` : "",
  ].filter(Boolean).join(" · ");
  return (
    <div style={{ ...styles.projectRow, borderLeft: `3px solid ${color}`, marginBottom: 6, opacity: it.hidden ? 0.55 : 1 }}>
      <div style={{ display: "flex", gap: 12, alignItems: "flex-start" }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={styles.projectTitle}>
            {it.title}
            {it.hidden && <span style={{ fontSize: 10, color: C.orange, marginLeft: 8 }}>HIDDEN</span>}
            {it.edited && !it.hidden && <span style={{ fontSize: 10, color: C.textMuted, marginLeft: 8 }} title={it.updated_by ? `Edited by ${it.updated_by}` : "Edited"}>EDITED</span>}
          </div>
          <div style={{ ...styles.projectMeta, display: "flex", flexWrap: "wrap", columnGap: 12, rowGap: 2 }}>
            {it.address && it.address !== it.title && <span style={{ color: C.text }}>{it.address}</span>}
            {it.city && <span>{it.city}</span>}
            {manual && it.expected_date
              ? <span style={{ color: "#22c55e" }}>Expected {fmtDate(`${it.expected_date}T12:00:00`)}</span>
              : (it.last_date || it.date) && !manual && <span>{fmtDate(it.last_date || it.date)}</span>}
            {it.source_url && <a href={it.source_url} target="_blank" rel="noopener noreferrer" style={{ color: C.blue }}>Source</a>}
            {isAdmin && !editing && <button style={{ ...homeLinkBtn, fontSize: 11 }} onClick={startEdit} aria-label={`Edit ${it.title}`}>✎ Edit</button>}
          </div>
          <div style={{ color: C.textMuted, fontSize: 12, marginTop: 3 }}>{meta}</div>
          {it.description && it.kind === "pipeline" && <div style={{ color: C.textSub, fontSize: 12, marginTop: 4, lineHeight: 1.5 }}>{it.description}</div>}
          {it.notes && <div style={{ color: C.textSub, fontSize: 12, marginTop: 4, whiteSpace: "pre-wrap" }}>📝 {it.notes}</div>}
        </div>
        <div style={{ textAlign: "right", flexShrink: 0 }}>
          <div style={{ fontSize: 9, letterSpacing: 1, textTransform: "uppercase", color: C.textMuted, fontFamily: "'Space Mono', monospace" }}>
            {it.kind === "permit" ? "Permit value" : "Estimate"}
          </div>
          <div style={{ color: C.text, fontWeight: 700, fontSize: 14, fontFamily: "'JetBrains Mono', monospace", whiteSpace: "nowrap" }}>{it.value ? fmt$(it.value) : "—"}</div>
        </div>
      </div>
      {editing && manual && (
        <div style={{ marginTop: 10 }}>
          <RenovationLeadForm lead={it} onDone={(changed) => { setEditing(false); if (changed) onChanged(); }} />
        </div>
      )}
      {editing && form && !manual && (
        <div style={{ marginTop: 10, padding: 12, border: `1px solid ${C.sky}55`, borderRadius: 10, background: `${C.sky}0a` }}>
          <div style={{ color: C.textMuted, fontSize: 11, marginBottom: 10 }}>Every user sees these changes. Leave a field blank to keep the {it.kind === "permit" ? "permit's" : "pipeline's"} own value.</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(200px, 100%), 1fr))", gap: 10, marginBottom: 10 }}>
            <label style={adminLabel}>Name
              <input style={adminInput} value={form.title} placeholder={base.title} onChange={(e) => set("title", e.target.value)} />
            </label>
            <label style={adminLabel}>Value ($)
              <input style={adminInput} inputMode="decimal" value={form.value} placeholder={base.value ? String(Math.round(base.value)) : ""} onChange={(e) => set("value", e.target.value)} />
            </label>
            <label style={adminLabel}>Status
              <input style={adminInput} value={form.status} placeholder={base.status} onChange={(e) => set("status", e.target.value)} />
            </label>
          </div>
          <label style={adminLabel}>Notes
            <textarea rows={3} style={{ ...adminInput, resize: "vertical" }} value={form.notes} onChange={(e) => set("notes", e.target.value)} />
          </label>
          <label style={{ color: C.textSub, fontSize: 12, display: "flex", gap: 6, alignItems: "center", cursor: "pointer", margin: "10px 0" }}>
            <input type="checkbox" checked={form.hidden} onChange={(e) => set("hidden", e.target.checked)} />
            Remove from the list (it doesn't belong here)
          </label>
          {error && <div role="alert" style={{ color: "#ef4444", fontSize: 12, marginBottom: 8 }}>{error}</div>}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button style={adminBtn(true)} onClick={save} disabled={busy}>{busy ? "Saving…" : "Save"}</button>
            <button style={adminBtn(false)} onClick={() => setEditing(false)} disabled={busy}>Cancel</button>
            {it.edited && <button style={{ ...adminBtn(false), marginLeft: "auto", color: C.orange }} onClick={() => send("DELETE")} disabled={busy}>Undo all edits</button>}
          </div>
        </div>
      )}
    </div>
  );
}

function RenovationsSection() {
  const isAdmin = useContext(AdminContext);
  const [version, setVersion] = useState(0);
  const [showHidden, setShowHidden] = useState(false);
  const [showRules, setShowRules] = useState(false);
  const [adding, setAdding] = useState(false);
  const [importing, setImporting] = useState(false);
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState("");
  const { data, loading, failed } = useApiGet(
    `/renovations?include_hidden=${showHidden && isAdmin ? "true" : "false"}${version ? `&v=${version}` : ""}`, (d) => Array.isArray(d?.items));
  const [last, setLast] = useState(null);
  if (data && data !== last) setLast(data);
  const shownData = data || last;          // keep the list on screen while it reloads after an edit
  const reload = () => setVersion((v) => v + 1);
  const q = query.trim().toLowerCase();
  const items = (shownData?.items || []).filter((i) => (!kind || i.kind === kind)
    && (!q || [i.title, i.address, i.owner, i.notes, i.permit_number, i.tenant, i.broker, i.source, ...(i.contractors || [])].some((v) => (v || "").toLowerCase().includes(q))));
  const r = shownData?.rules;
  const total = items.reduce((sum, i) => sum + (i.value || 0), 0);
  return (
    <section>
      <div style={{ color: C.textSub, fontSize: 12, marginBottom: 12 }}>
        Commercial alteration, addition and upfit work: City of Charleston building permits, renovation projects from the GC pipeline, and jobs added by hand.
        {r && <> Showing {r.permit_types.join(" and ")} permits for {r.work_classes.join(" or ").toLowerCase()} of {fmt$(r.min_value)} or more from the last {Math.round(r.max_age_days / 30)} months{r.include_pipeline ? "" : ", without pipeline projects"}.</>}
      </div>
      {shownData && (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginBottom: 12 }}>
          <input type="search" aria-label="Search renovations" placeholder="Search name, address, owner or contractor" value={query} onChange={(e) => setQuery(e.target.value)}
            style={{ ...adminInput, flex: "1 1 240px", width: "auto" }} />
          {[["", `All (${shownData.items.length})`], ["permit", `Permits (${shownData.counts.permit})`], ["pipeline", `Pipeline (${shownData.counts.pipeline})`],
            ...(shownData.counts.manual ? [["manual", `Added by hand (${shownData.counts.manual})`]] : [])].map(([id, label]) => (
            <button key={id} aria-pressed={kind === id} style={chipStyle(kind === id, C.sky)} onClick={() => setKind(id)}>{label}</button>
          ))}
          {isAdmin && <button style={chipStyle(adding, "#22c55e")} aria-expanded={adding} onClick={() => setAdding((v) => !v)}>＋ Add a job</button>}
          {isAdmin && <button style={chipStyle(importing, "#22c55e")} aria-expanded={importing} onClick={() => setImporting((v) => !v)}>⬆ Import a broker report</button>}
          {isAdmin && <button style={chipStyle(showRules, C.orange)} aria-expanded={showRules} onClick={() => setShowRules((v) => !v)}>⚙ Edit rules</button>}
          {isAdmin && shownData.hidden_count > 0 && (
            <button style={{ ...homeLinkBtn, fontSize: 12 }} onClick={() => setShowHidden((v) => !v)}>
              {showHidden ? "Hide removed entries" : `Show ${shownData.hidden_count} removed`}
            </button>
          )}
        </div>
      )}
      {isAdmin && importing && <RenovationImport onDone={(changed) => { setImporting(false); if (changed) reload(); }} />}
      {isAdmin && adding && <RenovationLeadForm onDone={(changed) => { setAdding(false); if (changed) reload(); }} />}
      {isAdmin && showRules && shownData && <RenovationRules key={JSON.stringify(shownData.rules)} data={shownData} onSaved={() => { setShowRules(false); reload(); }} />}
      {loading && !shownData ? <div style={{ textAlign: "center", padding: 40 }}><div style={styles.spinner} /></div>
        : failed && !shownData ? <div style={{ color: C.textMuted, fontSize: 13, padding: "24px 0", textAlign: "center" }}>Couldn't load commercial renovations. Try again shortly.</div>
        : items.length === 0 ? (
          <div style={{ color: C.textMuted, fontSize: 13, padding: 24, textAlign: "center", border: `1px dashed ${C.border}`, borderRadius: 10 }}>
            {q || kind ? "Nothing matches." : "No commercial renovations match the rules yet."}
          </div>
        ) : (
          <>
            <div style={{ color: C.textMuted, fontSize: 12, marginBottom: 8 }}>{items.length} job{items.length === 1 ? "" : "s"} · {fmt$(total)} total</div>
            {items.map((it) => <RenovationCard key={it.key} item={it} isAdmin={isAdmin} onChanged={reload} />)}
          </>
        )}
    </section>
  );
}

function GcPipelineSection() {
  const [prefs, setPrefs] = useState(null);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [showExcluded, setShowExcluded] = useState(false);
  const [savedOnly, setSavedOnly] = useState(false);

  // A card saved/edited/removed its private status: update it in place.
  const updateSaved = useCallback((id, saved) => {
    setData((d) => (d ? { ...d, projects: d.projects.map((x) => (x.id === id ? { ...x, saved } : x)) } : d));
  }, []);

  const load = useCallback(async (includeExcluded) => {
    setError(null);
    try {
      const d = await api(`/pipeline/projects${includeExcluded ? "?include_excluded=true" : ""}`);
      if (!Array.isArray(d?.projects)) throw new Error(d?.detail || "Pipeline unavailable");
      setData(d);
    } catch (e) {
      setError(e.message);
    }
  }, []);

  useEffect(() => {
    api("/auth/me")
      .then((me) => setPrefs({ ...DEFAULT_GC_PREFS, ...Object.fromEntries(Object.entries(me || {}).filter(([k, v]) => k.startsWith("gc_") && v != null)) }))
      .catch(() => setPrefs(DEFAULT_GC_PREFS));
  }, []);
  useEffect(() => { load(showExcluded); }, [load, showExcluded]);

  const savePrefs = async (next) => {
    await api("/auth/me", { method: "PATCH", body: JSON.stringify(next) });
    setPrefs(next);
    await load(showExcluded);
  };

  const all = data?.projects || [];
  const showUnconfirmed = prefs?.gc_show_unconfirmed !== false;
  // Projects you saved always show (the API returns them even when excluded).
  const visible = all.filter((p) => (savedOnly ? !!p.saved
    : !!p.saved || p.match === "match" || (p.match === "unconfirmed" && showUnconfirmed) || (p.match === "excluded" && showExcluded)));
  const savedCount = all.filter((p) => p.saved).length;
  const counts = data?.counts || { match: 0, unconfirmed: 0, excluded: 0 };
  const total = counts.match + counts.unconfirmed + counts.excluded;

  return (
    <section>
      <div style={{ color: C.textSub, fontSize: 12, marginBottom: 12 }}>
        Charleston-area projects from first state approval or city board review through the CM at Risk / design-build solicitation,
        matched to your profile. Delivery method, construction type and budget come from the documents where stated; otherwise they're AI estimates.
      </div>
      {prefs && <GcPrefsPanel prefs={prefs} onSave={savePrefs} />}
      {error ? (
        <div style={{ color: C.textMuted, fontSize: 13, padding: "24px 0", textAlign: "center" }}>
          The pipeline isn't available yet ({error}).
        </div>
      ) : !data ? (
        <div style={{ textAlign: "center", padding: 40 }}><div style={styles.spinner} /></div>
      ) : total === 0 ? (
        <div style={{ color: C.textMuted, fontSize: 13, padding: "24px 0", textAlign: "center" }}>
          No pipeline projects yet. The pipeline fills in after its first daily run.
        </div>
      ) : (
        <>
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "baseline", fontSize: 12, color: C.textMuted, marginBottom: 10 }}>
            <span><strong style={{ color: "#22c55e" }}>{counts.match}</strong> matching</span>
            <span><strong style={{ color: "#f59e0b" }}>{counts.unconfirmed}</strong> unconfirmed{showUnconfirmed ? "" : " (hidden)"}</span>
            <span>
              {counts.excluded} not matching ·{" "}
              <button style={{ ...homeLinkBtn, fontSize: 12 }} onClick={() => setShowExcluded((v) => !v)}>
                {showExcluded ? "Hide" : "Show"}
              </button>
            </span>
            <span>
              <strong style={{ color: C.orange }}>★ {savedCount}</strong> saved ·{" "}
              <button style={{ ...homeLinkBtn, fontSize: 12 }} aria-pressed={savedOnly} onClick={() => setSavedOnly((v) => !v)}>
                {savedOnly ? "Show all" : "Show saved only"}
              </button>
            </span>
          </div>
          {visible.length === 0
            ? (
              <div style={{ color: C.textMuted, fontSize: 13, padding: "24px 0", textAlign: "center" }}>
                {savedOnly ? "You haven't saved any pipeline projects yet." : "Nothing matches your profile right now."}
              </div>
            )
            : visible.map((p) => <PipelineCard key={p.id} project={p} onSavedChange={updateSaved} />)}
        </>
      )}
    </section>
  );
}

// ─── PRO FORMA FOR A PROSPECTIVE PROPERTY ────────────────────────────────────
// The user's own pro forma: any county parcel (or none), the price they'd pay, their loan
// terms, and scenarios the AI suggests or they type in. The server does the math
// (/prospect/calculate) so it matches the estimates elsewhere. Saved per user.

const BLANK_SCENARIO = { name: "", use_type: "", zoning_fit: "by_right", assumptions: { exit: "hold" } };
const PF_FIELDS = {
  common: [["gross_sf", "Gross SF"], ["units", "Units / keys"], ["hard_cost_psf", "Hard cost $/SF"], ["soft_cost_pct", "Soft costs %", "pct"], ["build_months", "Build months"]],
  hold: [["stabilized_noi", "Stabilized NOI $/yr"], ["cap_rate", "Exit cap rate %"]],
  sell: [["saleable_sf", "Saleable SF"], ["sale_price_psf", "Sale price $/SF"], ["selling_cost_pct", "Selling costs %", "pct"]],
};
const pfNum = (v) => { const n = parseFloat(String(v ?? "").replace(/[$,%\s]/g, "")); return Number.isFinite(n) ? n : null; };
const PF_KINDS = Object.fromEntries(Object.values(PF_FIELDS).flat().map(([k, , kind]) => [k, kind || "num"]));
// What the user types stays as text (so "7." can become "7.5"). Numbers from the AI or the
// server are shown as they are, with fractions (0.25) as percents (25).
const pfShow = (v, kind) => (v == null ? "" : typeof v === "string" ? v
  : kind === "pct" && v <= 1 ? String(Math.round(v * 1000) / 10) : String(v));
const pfValue = (v, kind) => (typeof v !== "string" ? v : kind === "pct" ? (pfNum(v) == null ? null : pfNum(v) / 100) : pfNum(v));
const pfItems = (items, kind) => (items && typeof items === "object"
  ? Object.fromEntries(Object.entries(items).map(([k, v]) => [k, pfValue(v, kind)])) : items);
// Scenarios as the server expects them: typed text to numbers, typed percents to fractions.
const pfToApi = (scenarios) => scenarios.map((s) => ({
  ...s,
  assumptions: Object.fromEntries(Object.entries(s.assumptions || {}).map(([k, v]) => [k,
    k === "hard_cost_breakdown" ? pfItems(v, "num") : k === "soft_cost_breakdown" ? pfItems(v, "pct")
      : PF_KINDS[k] ? pfValue(v, PF_KINDS[k]) : v])),
}));
const pfScenarios = (analysis) => (analysis?.scenarios || []).map((s) => ({
  name: s.name || "", use_type: s.use_type || "", description: s.description || "",
  zoning_fit: s.zoning_fit || "by_right", zoning_notes: s.zoning_notes || "", assumptions: s.assumptions || {},
}));
// Line items offered when itemizing (the server knows the same keys).
const PF_HARD_ITEMS = [["sitework", "Sitework & foundations"], ["structure", "Structure & shell"], ["mep", "Mech., electrical & plumbing"],
  ["interiors", "Interiors & finishes"], ["parking", "Structured parking"], ["gc", "General conditions & GC fee"], ["contingency", "Construction contingency"]];
const PF_SOFT_ITEMS = [["arch_eng", "Architecture & engineering"], ["permits", "Permits & impact fees"], ["legal", "Legal, accounting & insurance"],
  ["dev_fee", "Developer fee"], ["marketing", "Marketing & leasing"], ["ffe", "FF&E & pre-opening"], ["contingency", "Soft-cost contingency"]];

function prospectFromParcel(p, analysis) {
  const addr = [p.HOUSE, p.STREET].filter(Boolean).join(" ") || `Parcel ${p.TMS}`;
  const sold = Number(p.SALE_PRICE) >= 50000 ? Number(p.SALE_PRICE) : null;
  return {
    id: null, name: `${addr}${p.CITY ? `, ${p.CITY}` : ""}`, tms: p.TMS || "", parcel: p,
    price: analysis?.land_basis || Number(p.LAND_APPR) || Number(p.APPRVAL) || sold || "", rate: "", ltc: "",
    summary: analysis?.summary || "", zoning: analysis?.zoning || null,
    scenarios: analysis?.scenarios?.length ? pfScenarios(analysis) : [{ ...BLANK_SCENARIO, assumptions: { exit: "hold" } }],
  };
}

function ProspectScenario({ s, result, isBest, threshold, onChange, onRemove }) {
  const a = s.assumptions || {};
  const exit = String(a.exit || "hold").toLowerCase() === "sell" ? "sell" : "hold";
  const setA = (k, v) => onChange({ ...s, assumptions: { ...a, [k]: v } });
  const pf = result?.proforma;
  const hb = a.hard_cost_breakdown && typeof a.hard_cost_breakdown === "object" ? a.hard_cost_breakdown : null;
  const sb = a.soft_cost_breakdown && typeof a.soft_cost_breakdown === "object" ? a.soft_cost_breakdown : null;
  const itemized = !!(hb || sb);
  // Start from the lines shown (the AI's, or the typical split of the totals typed so far).
  const itemize = () => {
    const d = pf?.cost_detail;
    onChange({ ...s, assumptions: { ...a,
      hard_cost_breakdown: hb || Object.fromEntries(PF_HARD_ITEMS.map(([k]) => [k, d?.hard?.find((i) => i.key === k)?.psf ?? 0])),
      soft_cost_breakdown: sb || Object.fromEntries(PF_SOFT_ITEMS.map(([k]) => [k, d?.soft?.find((i) => i.key === k)?.pct ?? 0])),
    } });
  };
  const useTotals = () => {
    const rest = { ...a };
    delete rest.hard_cost_breakdown;
    delete rest.soft_cost_breakdown;
    onChange({ ...s, assumptions: { ...rest, hard_cost_psf: pf?.hard_cost_psf ?? a.hard_cost_psf, soft_cost_pct: pf?.soft_cost_pct ?? a.soft_cost_pct } });
  };
  const setItem = (group, k, v) => setA(group, { ...(a[group] || {}), [k]: v });
  const itemField = (group, kind) => ([k, label]) => (
    <div key={k}>
      <label style={adminLabel}>{label}
        <input style={adminInput} inputMode="decimal" value={pfShow((a[group] || {})[k] === 0 ? "" : (a[group] || {})[k], kind)} placeholder="0"
          onChange={(e) => setItem(group, k, e.target.value)} />
      </label>
    </div>
  );
  const field = ([k, label, kind]) => (
    <div key={k}>
      <label style={adminLabel}>{label}
        <input style={adminInput} inputMode="decimal" value={pfShow(a[k], kind)} onChange={(e) => setA(k, e.target.value)} />
      </label>
    </div>
  );
  return (
    <div style={{ border: `1px solid ${isBest ? C.orange : C.border}`, borderRadius: 10, padding: 14, background: C.surfaceHi, marginBottom: 12 }}>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end", marginBottom: 10 }}>
        <label style={{ ...adminLabel, flex: "2 1 200px", marginBottom: 0 }}>Scenario
          <input style={adminInput} value={s.name} placeholder="e.g. 150-key hotel" onChange={(e) => onChange({ ...s, name: e.target.value })} />
        </label>
        <label style={{ ...adminLabel, flex: "1 1 130px", marginBottom: 0 }}>Exit
          <select style={adminInput} value={exit} onChange={(e) => setA("exit", e.target.value)}>
            <option value="hold">Hold & lease</option><option value="sell">Build to sell</option>
          </select>
        </label>
        <label style={{ ...adminLabel, flex: "1 1 150px", marginBottom: 0 }}>Zoning
          <select style={adminInput} value={s.zoning_fit || "by_right"} onChange={(e) => onChange({ ...s, zoning_fit: e.target.value })}>
            <option value="by_right">Allowed by right (6 mo)</option>
            <option value="needs_approval">Needs approval (15 mo)</option>
            <option value="not_allowed">Needs rezoning (24 mo)</option>
          </select>
        </label>
        <button style={{ ...homeLinkBtn, fontSize: 12, color: C.orange, paddingBottom: 8 }} onClick={onRemove}>Remove</button>
      </div>
      {s.description && <p style={{ margin: "0 0 10px", color: C.textSub, fontSize: 12, lineHeight: 1.5 }}>{s.description}</p>}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(140px, 100%), 1fr))", gap: 8, marginBottom: 12 }}>
        {[...PF_FIELDS.common, ...PF_FIELDS[exit]].filter(([k]) => !itemized || (k !== "hard_cost_psf" && k !== "soft_cost_pct")).map(field)}
      </div>
      {itemized ? (
        <div style={{ border: `1px solid ${C.border}`, borderRadius: 8, padding: "10px 12px", marginBottom: 12 }}>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", fontSize: 12, color: C.text, fontWeight: 700, marginBottom: 6 }}>
            <span>Construction estimate, $ per gross SF{pf ? ` · total $${Math.round(pf.hard_cost_psf)}/SF` : ""}</span>
            <button style={{ ...homeLinkBtn, fontSize: 12, fontWeight: 400 }} onClick={useTotals}>Use single totals instead</button>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(170px, 100%), 1fr))", gap: 8, marginBottom: 10 }}>
            {PF_HARD_ITEMS.map(itemField("hard_cost_breakdown", "num"))}
          </div>
          <div style={{ fontSize: 12, color: C.text, fontWeight: 700, marginBottom: 6 }}>
            Soft costs, % of construction{pf ? ` · total ${Math.round(pf.soft_cost_pct * 1000) / 10}%` : ""}
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(170px, 100%), 1fr))", gap: 8 }}>
            {PF_SOFT_ITEMS.map(itemField("soft_cost_breakdown", "pct"))}
          </div>
        </div>
      ) : (
        <button style={{ ...homeLinkBtn, fontSize: 12, marginBottom: 12, display: "block" }} onClick={itemize}>
          + Itemize costs (architecture & engineering, permits, structure, MEP, contingency…)
        </button>
      )}
      {pf ? (
        <>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(130px, 100%), 1fr))", gap: 8, background: C.bg, borderRadius: 8, padding: "10px 12px" }}>
            {[["Land (your price)", fmt$(pf.land_cost)], ["Hard costs", fmt$(pf.estimated_hard_cost)], ["Soft costs", fmt$(pf.soft_costs)],
              ["Financing", fmt$(pf.financing_cost)], ["Total cost", fmt$(pf.total_development_cost)],
              [pf.exit === "sell" ? "Net sales" : "Value at exit", fmt$(pf.projected_value)], ["Profit", pf.profit < 0 ? `-${fmt$(-pf.profit)}` : fmt$(pf.profit)],
              ...(pf.yield_on_cost != null ? [["Yield on cost", `${pf.yield_on_cost}%`]] : []),
            ].map(([label, val]) => (
              <div key={label}>
                <div style={{ fontSize: 10, color: C.textMuted, textTransform: "uppercase", letterSpacing: ".06em" }}>{label}</div>
                <div style={{ fontWeight: 700, color: C.text, fontSize: 13, fontFamily: "'Space Mono', monospace" }}>{val}</div>
              </div>
            ))}
            <div>
              <div style={{ fontSize: 10, color: C.textMuted, textTransform: "uppercase", letterSpacing: ".06em" }}>Profit on cost</div>
              <div style={{ fontWeight: 700, fontSize: 15, fontFamily: "'Space Mono', monospace", color: pf.pencils ? "#22c55e" : "#ef4444" }}>
                {pf.profit_margin || "—"}
              </div>
            </div>
          </div>
          <CostDetail pf={pf} />
          <ProfitMath pf={pf} threshold={threshold} landLabel="Land (your price)" />
          <div style={{ marginTop: 8, fontSize: 12, color: C.textSub, lineHeight: 1.5 }}>
            {breakevenLines(pf, threshold).map((l) => <div key={l}>{l}</div>)}
            <div style={{ color: C.textMuted }}>
              Loan: {Math.round(pf.financing.loan_to_cost * 100)}% of cost at {(pf.financing.interest_rate * 100).toFixed(2).replace(/\.?0+$/, "")}%,
              {" "}{pf.financing.build_months}-month build after {pf.financing.entitlement_months} months of approvals.
            </div>
          </div>
        </>
      ) : (
        <div style={{ color: C.textMuted, fontSize: 12 }}>
          {result?.problem || "Enter gross SF and hard cost, plus NOI and cap rate (hold) or a sale price (sell), to see the numbers."}
        </div>
      )}
    </div>
  );
}

function ProspectSection({ seed }) {
  const [saved, setSaved] = useState([]);
  const [query, setQuery] = useState("");
  const [lookup, setLookup] = useState(null);       // { loading, error, features }
  const [draft, setDraft] = useState(null);
  const [calc, setCalc] = useState(null);
  const [busy, setBusy] = useState("");             // "suggest" | "save"
  const [message, setMessage] = useState("");

  const loadSaved = () => api("/prospect/saved").then((d) => setSaved(Array.isArray(d) ? d : [])).catch(() => {});
  useEffect(() => { loadSaved(); }, []);

  const financing = (d) => ({
    ...(pfNum(d.rate) != null ? { interest_rate: pfNum(d.rate) / 100 } : {}),
    ...(pfNum(d.ltc) != null ? { loan_to_cost: pfNum(d.ltc) / 100 } : {}),
  });

  // Recalculate shortly after any change.
  const calcKey = draft ? JSON.stringify([draft.price, draft.rate, draft.ltc, draft.scenarios]) : "";
  useEffect(() => {
    if (!draft || pfNum(draft.price) == null || !draft.scenarios.length) { setCalc(null); return undefined; }
    let live = true;
    const t = setTimeout(() => {
      apiSend("/prospect/calculate", "POST", { price: pfNum(draft.price), financing: financing(draft), scenarios: pfToApi(draft.scenarios) })
        .then((d) => { if (live) { setCalc(d); setMessage(""); } })
        .catch((e) => { if (live) setMessage(e.message); });
    }, 350);
    return () => { live = false; clearTimeout(t); };
  }, [calcKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const find = async () => {
    const q = query.trim();
    if (q.length < 3) return;
    setLookup({ loading: true });
    try {
      const d = await api(`/projects/home/parcels/lookup?q=${encodeURIComponent(q)}`);
      setLookup({ features: d.features || [] });
    } catch (e) { setLookup({ error: e.message || "lookup failed" }); }
  };
  const start = (d) => { setDraft(d); setCalc(null); setMessage(""); setLookup(null); };
  // Opened from a parcel in the listing ("Pro forma" / "Edit as my pro forma").
  useEffect(() => { if (seed) start(seed); }, [seed]);
  const set = (patch) => setDraft((d) => ({ ...d, ...patch }));
  const setScenario = (i, sc) => set({ scenarios: draft.scenarios.map((x, j) => (j === i ? sc : x)) });

  const suggest = async () => {
    setBusy("suggest"); setMessage("");
    try {
      const body = { parcel: draft.parcel, financing: financing(draft), ...(pfNum(draft.price) ? { price: pfNum(draft.price) } : {}) };
      const d = await apiSend("/prospect/suggest", "POST", body);
      const a = d.analysis || {};
      set({
        price: d.price, summary: a.summary || "", zoning: a.zoning || null,
        scenarios: pfScenarios(a),
      });
    } catch (e) { setMessage(e.message); } finally { setBusy(""); }
  };
  const save = async () => {
    setBusy("save"); setMessage("");
    try {
      const { id, name, tms, ...data } = draft;
      const body = { name: name.trim() || "Untitled property", tms: tms || "", data: { ...data, price: pfNum(draft.price) } };
      const row = await apiSend(id ? `/prospect/saved/${id}` : "/prospect/saved", id ? "PUT" : "POST", body);
      set({ id: row.id });
      setMessage("Saved.");
      loadSaved();
    } catch (e) { setMessage(e.message); } finally { setBusy(""); }
  };
  const remove = async (row) => {
    if (!window.confirm(`Delete the pro forma for ${row.name}?`)) return;
    await apiSend(`/prospect/saved/${row.id}`, "DELETE").catch(() => {});
    if (draft?.id === row.id) setDraft(null);
    loadSaved();
  };
  const open = (row) => start({ rate: "", ltc: "", summary: "", zoning: null, parcel: null, scenarios: [], ...row.data, id: row.id, name: row.name, tms: row.tms });

  const p = draft?.parcel;
  const box = { background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, padding: 14, marginBottom: 16 };
  return (
    <section>
      <div style={{ color: C.textSub, fontSize: 13, marginBottom: 14 }}>
        Price a property you're considering: find it, enter what you'd pay and your loan terms, then let the AI suggest
        scenarios or type in your own. Numbers update as you edit. Saved pro formas are private to you.
      </div>

      {!draft && (
        <>
          <div style={box}>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <input type="search" aria-label="Find a property" placeholder="Address, owner or parcel ID (Charleston County)"
                value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") find(); }}
                style={{ ...adminInput, flex: "1 1 260px", width: "auto" }} />
              <button style={adminBtn(true)} onClick={find} disabled={query.trim().length < 3}>Find property</button>
              <button style={adminBtn(false)} onClick={() => start({ id: null, name: "", tms: "", parcel: null, price: "", rate: "", ltc: "", summary: "", zoning: null, scenarios: [{ ...BLANK_SCENARIO }] })}>
                Start without a parcel
              </button>
            </div>
            {lookup && (
              <div style={{ marginTop: 10, fontSize: 13 }}>
                {lookup.loading ? <div style={{ color: C.textMuted }}>Looking up…</div>
                  : lookup.error ? <div style={{ color: C.textMuted }}>Couldn't reach the county ({lookup.error}).</div>
                  : lookup.features.length === 0 ? <div style={{ color: C.textMuted }}>No county parcel matches. Try the street number and name (“612 King”), the owner, or the parcel ID.</div>
                  : lookup.features.map((f) => {
                    const fp = f.properties;
                    return (
                      <div key={fp.TMS} style={{ padding: "8px 0", borderTop: `1px solid ${C.border}`, display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                        <div style={{ flex: "1 1 260px", minWidth: 0 }}>
                          <div style={{ color: C.text, fontWeight: 600 }}>{[fp.HOUSE, fp.STREET].filter(Boolean).join(" ") || "No street address"}{fp.CITY ? `, ${fp.CITY}` : ""}</div>
                          <div style={{ color: C.textMuted, fontSize: 12 }}>
                            {fp.OWNER_LABEL || fp.OWNER} · {fp.USE} · {fp.GISACRES ? `${Number(fp.GISACRES).toFixed(2)} ac` : ""}
                            {fp.LAND_APPR ? ` · land ${fmt$(fp.LAND_APPR)}` : " · not assessed"} · parcel {fp.TMS}
                          </div>
                        </div>
                        <button style={adminBtn(true)} onClick={() => start(prospectFromParcel(fp))}>Start pro forma</button>
                      </div>
                    );
                  })}
              </div>
            )}
          </div>
          <div style={box}>
            <div style={{ fontWeight: 700, color: C.text, fontSize: 15, marginBottom: 6 }}>Your saved pro formas</div>
            {saved.length === 0 ? <div style={{ color: C.textMuted, fontSize: 13 }}>None yet.</div> : saved.map((r) => (
              <div key={r.id} style={{ padding: "8px 0", borderTop: `1px solid ${C.border}`, display: "flex", gap: 10, alignItems: "baseline", flexWrap: "wrap" }}>
                <button style={{ ...homeLinkBtn, fontSize: 13, fontWeight: 600 }} onClick={() => open(r)}>{r.name}</button>
                <span style={{ color: C.textMuted, fontSize: 12 }}>
                  {r.price ? `${fmt$(r.price)} · ` : ""}{(r.data?.scenarios || []).length} scenario{(r.data?.scenarios || []).length === 1 ? "" : "s"}
                  {r.updated_at ? ` · ${fmtDate(r.updated_at)}` : ""}
                </span>
                <button style={{ ...homeLinkBtn, fontSize: 12, color: C.orange, marginLeft: "auto" }} onClick={() => remove(r)}>Delete</button>
              </div>
            ))}
          </div>
        </>
      )}

      {draft && (
        <div>
          <button style={{ ...homeLinkBtn, fontSize: 12, marginBottom: 10 }} onClick={() => setDraft(null)}>← All pro formas</button>
          <div style={box}>
            <label style={adminLabel}>Property
              <input style={{ ...adminInput, fontSize: 15, fontWeight: 700 }} value={draft.name} placeholder="Name or address" onChange={(e) => set({ name: e.target.value })} />
            </label>
            {p && (
              <div style={{ color: C.textSub, fontSize: 12, margin: "8px 0 0", lineHeight: 1.6 }}>
                {p.OWNER_LABEL || p.OWNER}{p.USE ? ` · ${p.USE}` : ""}{p.GISACRES ? ` · ${Number(p.GISACRES).toFixed(2)} ac` : ""} · parcel {p.TMS}
                <br />
                County assessment: land {p.LAND_APPR ? fmt$(p.LAND_APPR) : "not assessed"}{p.IMP_APPR ? `, buildings ${fmt$(p.IMP_APPR)}` : ""}
                {Number(p.SALE_PRICE) >= 50000 && p.SALE_DATE ? ` · last sold for ${fmt$(p.SALE_PRICE)} on ${fmtDate(`${p.SALE_DATE}T12:00:00`)}` : ""}
                {zoningSummary(draft.zoning) ? <><br />🏛 {zoningSummary(draft.zoning)}</> : null}
              </div>
            )}
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(190px, 100%), 1fr))", gap: 10, marginTop: 12 }}>
              <label style={adminLabel}>Price you'd pay ($)
                <input style={adminInput} inputMode="decimal" value={draft.price == null ? "" : Number(draft.price) ? Number(draft.price).toLocaleString() : draft.price}
                  onChange={(e) => set({ price: e.target.value.replace(/[^\d.]/g, "") })} />
              </label>
              <label style={adminLabel}>Loan rate % (default 7.5)
                <input style={adminInput} inputMode="decimal" value={draft.rate} placeholder="7.5" onChange={(e) => set({ rate: e.target.value })} />
              </label>
              <label style={adminLabel}>Loan-to-cost % (default 65)
                <input style={adminInput} inputMode="decimal" value={draft.ltc} placeholder="65" onChange={(e) => set({ ltc: e.target.value })} />
              </label>
            </div>
            {draft.summary && <p style={{ margin: "12px 0 0", color: C.text, fontSize: 13, lineHeight: 1.6 }}>{draft.summary}</p>}
          </div>

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginBottom: 12 }}>
            {p && (
              <button style={adminBtn(true)} onClick={suggest} disabled={!!busy}
                title="Reads the zoning, any project filed with the City and the owner notes. Replaces the scenarios below.">
                {busy === "suggest" ? "Thinking… (10–20 s)" : "✨ Suggest scenarios with AI"}
              </button>
            )}
            <button style={adminBtn(!p)} onClick={() => set({ scenarios: [...draft.scenarios, { ...BLANK_SCENARIO, assumptions: { exit: "hold" } }] })} disabled={draft.scenarios.length >= 8}>
              + Add scenario
            </button>
            <button style={adminBtn(false)} onClick={save} disabled={!!busy}>{busy === "save" ? "Saving…" : draft.id ? "Save changes" : "Save"}</button>
            {message && <span role="status" style={{ fontSize: 12, color: message === "Saved." ? "#22c55e" : "#ef4444" }}>{message}</span>}
          </div>

          {draft.scenarios.map((sc, i) => (
            <ProspectScenario key={i} s={sc} result={calc?.scenarios?.[i]} threshold={calc?.pencil_threshold}
              isBest={!!sc.name && calc?.recommended_scenario === sc.name && draft.scenarios.length > 1}
              onChange={(next) => setScenario(i, next)}
              onRemove={() => set({ scenarios: draft.scenarios.filter((_, j) => j !== i) })} />
          ))}
          <div style={{ color: C.textMuted, fontSize: 11 }}>
            A starting point, not an appraisal. Profit on cost of {Math.round((calc?.pencil_threshold || 0.15) * 100)}% or more is shown in green.
          </div>
        </div>
      )}
    </section>
  );
}

function LandingTab({
  parcels, parcelsLoading, bids, hiddenBids, bidsLoading, analyses, analysisStatus, analysisErrors = {}, onAnalyze,
  bondingCapacity, onEditProfile, onSave, savedIds, dismissedIds, onDismiss, onRestore,
}) {
  const [view, setView] = useState(readHomeView);
  const [prefs, setPrefs] = useState(readHomePrefs);
  const [openAnalysis, setOpenAnalysis] = useState(null);
  const [showHiddenBids, setShowHiddenBids] = useState(false);
  const [selectedParcelId, setSelectedParcelId] = useState(null);
  const [parcelQuery, setParcelQuery] = useState("");
  const [lookup, setLookup] = useState(null);   // { q, loading, error, features }
  const [prospectSeed, setProspectSeed] = useState(null);
  const { sortBy, fitsBonding, devLayout, gcSub, showBuilt } = prefs;
  const updatePrefs = (patch) => {
    const next = { ...prefs, ...patch };
    setPrefs(next);
    writeStored(HOME_PREFS_KEY, next);
  };
  const choose = (v) => {
    setView(v);
    try { localStorage.setItem(HOME_VIEW_KEY, v); } catch { /* storage unavailable */ }
  };

  const allParcels = useMemo(
    () => parcels
      .filter((p) => !dismissedIds.has(p.id))
      .map((p) => {
        const summary = analyses[p.external_id] ? summarizeAnalysis(analyses[p.external_id]) : null;
        return {
          ...p, summary,
          useGroup: groupForUse(summary?.use),
          hood: parcelArea(p),
          construction: p.parcel_props?.CONSTRUCTION || null,
          perAcre: p.acres && p.land_value ? p.land_value / p.acres : null,
        };
      }),
    [parcels, dismissedIds, analyses],
  );
  const usesPresent = USE_GROUPS.filter((g) => allParcels.some((p) => p.useGroup === g.id));
  const hoodsPresent = [...new Set(allParcels.map((p) => p.hood).filter(Boolean))].sort();
  // A remembered filter only applies once the data offers that option, so it can't silently empty the list.
  const useFilter = usesPresent.some((g) => g.id === prefs.useFilter) ? prefs.useFilter : "";
  const hoodFilter = hoodsPresent.includes(prefs.hoodFilter) ? prefs.hoodFilter : "";
  // Search covers every listed parcel (filters are ignored while searching) by address,
  // owner, parcel ID, neighborhood or estimated use.
  const pq = parcelQuery.trim().toLowerCase();
  const pqDigits = pq.replace(/\D/g, "");
  const parcelMatches = (p) => [p.address, p.contractor, p.hood, p.city, p.title, p.summary?.use]
    .some((v) => (v || "").toLowerCase().includes(pq))
    || (pqDigits.length >= 4 && String(p.external_id || "").includes(pqDigits));
  const parcelItems = useMemo(
    () => sortParcels(
      allParcels.filter((p) => (pq ? parcelMatches(p) : (showBuilt || !p.construction)
        && (!useFilter || p.useGroup === useFilter) && (!hoodFilter || p.hood === hoodFilter))),
      sortBy,
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [allParcels, useFilter, hoodFilter, sortBy, showBuilt, pq],
  );
  const runLookup = async () => {
    const q = parcelQuery.trim();
    if (q.length < 3) return;
    setLookup({ q, loading: true });
    try {
      const d = await api(`/projects/home/parcels/lookup?q=${encodeURIComponent(q)}`);
      setLookup({ q, features: d.features || [] });
    } catch (e) {
      setLookup({ q, error: e.message || "lookup failed" });
    }
  };
  // City permits show new construction on these since 2021, so they're no longer open opportunities.
  const builtCount = allParcels.filter((p) => p.construction).length;
  // Counted over the parcels the list can show (recent construction only when that's switched on).
  const listable = showBuilt ? allParcels : allParcels.filter((p) => !p.construction);
  const estimatedCount = listable.filter((p) => p.summary).length;

  const allBids = useMemo(
    () => bids.filter((p) => !dismissedIds.has(p.id)),
    [bids, dismissedIds],
  );
  const filteredOutBids = useMemo(
    () => hiddenBids.filter((p) => !dismissedIds.has(p.id)),
    [hiddenBids, dismissedIds],
  );
  // Bids with no published value are kept under "Fits my bonding" (we can't tell) and marked as such.
  const bondingOn = fitsBonding && !!bondingCapacity;
  const bidItems = useMemo(
    () => (bondingOn ? allBids.filter((p) => !p.value || p.value <= bondingCapacity) : allBids),
    [allBids, bondingOn, bondingCapacity],
  );
  const unpublishedCount = bidItems.filter((p) => !p.value).length;
  const landTotal = parcelItems.reduce((sum, p) => sum + (p.land_value || 0), 0);
  const dueThisWeek = countDueWithin(bidItems, 7);
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

  // Cards the user dismissed (✕) in the current view, with a way to bring them back.
  const viewIds = view === "developer" ? parcels.map((p) => p.id) : [...bids, ...hiddenBids].map((p) => p.id);
  const dismissedHere = viewIds.filter((id) => dismissedIds.has(id));
  const hiddenControl = dismissedHere.length > 0 ? (
    <span>
      {" · "}{dismissedHere.length} hidden ·{" "}
      <button style={homeLinkBtn} onClick={() => onRestore(dismissedHere)}>Restore</button>
    </span>
  ) : null;

  const tabs = [
    { id: "developer", label: "Developers", sub: "Underutilized parcels", count: parcelsLoading ? null : allParcels.length - builtCount, accent: "#22c55e" },
    { id: "gc",        label: "General Contractors", sub: "Pipeline & open bids", count: null, accent: C.sky },
    { id: "proforma",  label: "Pro forma", sub: "Price a prospective property", count: null, accent: C.orange },
  ];

  const selectStyle = {
    background: C.surface, color: C.text, border: `1px solid ${C.border}`, borderRadius: 8,
    padding: "5px 8px", fontSize: 12, fontFamily: "'DM Sans', sans-serif", maxWidth: "100%",
  };
  const controlRow = { display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", marginBottom: 14 };

  const showOnMap = (p) => {
    setSelectedParcelId(p.id);
    updatePrefs({ devLayout: "map" });
  };
  const renderParcelCard = (p, animDelay = 0) => (
    <ParcelCard
      key={p.id}
      parcel={p}
      analysis={analyses[p.external_id]}
      status={analysisStatus[p.external_id]}
      error={analysisErrors[p.external_id]}
      onAnalyze={onAnalyze}
      onOpenAnalysis={setOpenAnalysis}
      onDismiss={onDismiss}
      onShowOnMap={devLayout === "list" ? showOnMap : null}
      onProForma={openProForma}
      animDelay={animDelay}
    />
  );
  // A parcel from the listing as the user's own pro forma, starting from its estimate if it has one.
  const openProForma = (parcel, analysis) => {
    setProspectSeed(prospectFromParcel(parcel.parcel_props, analysis || analyses[parcel.external_id]));
    setOpenAnalysis(null);
    choose("proforma");
  };
  const selectedParcel = selectedParcelId ? allParcels.find((p) => p.id === selectedParcelId) || null : null;

  const lookupPanel = pq && lookup?.q?.toLowerCase() === pq ? (
    <div style={{ border: `1px solid ${C.border}`, borderRadius: 10, padding: 12, marginBottom: 14, fontSize: 13 }}>
      <div style={{ color: C.textSub, fontSize: 12, marginBottom: 6 }}>County records for “{lookup.q}”</div>
      {lookup.loading ? <div style={{ color: C.textMuted }}>Looking up…</div>
        : lookup.error ? <div style={{ color: C.textMuted }}>Couldn't reach the county ({lookup.error}).</div>
        : lookup.features.length === 0 ? <div style={{ color: C.textMuted }}>No county parcel matches. Try the street number and name (“129 Columbus”), the owner, or the parcel ID.</div>
        : lookup.features.map((f) => {
          const p = f.properties;
          const addr = [p.HOUSE, p.STREET].filter(Boolean).join(" ") || "No street address";
          return (
            <div key={p.TMS} style={{ padding: "8px 0", borderTop: `1px solid ${C.border}` }}>
              <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                <span style={{ color: C.text, fontWeight: 600 }}>{addr}{p.CITY ? `, ${p.CITY}` : ""}</span>
                <span style={{ color: p.LISTED ? "#22c55e" : C.orange, fontSize: 12 }}>{p.LISTED ? "● On the list" : "● Not on the list"}</span>
              </div>
              <div style={{ color: C.textMuted, fontSize: 12, marginTop: 2 }}>
                {p.OWNER} · {p.USE} · {p.GISACRES ? `${Number(p.GISACRES).toFixed(2)} ac` : ""}
                {p.LAND_APPR ? ` · land ${fmt$(p.LAND_APPR)}` : " · not assessed"}{p.IMP_APPR ? ` · buildings ${fmt$(p.IMP_APPR)}` : ""}
                {` · parcel ${p.TMS}`}
              </div>
              {p.REASON && <div style={{ color: C.textSub, fontSize: 12, marginTop: 3 }}>Why not: {p.REASON}</div>}
              {p.LISTED && <div style={{ color: C.textSub, fontSize: 12, marginTop: 3 }}>It may be hidden by a filter or dismissed.</div>}
            </div>
          );
        })}
    </div>
  ) : null;

  const developerControls = (
    <>
    <div style={controlRow}>
      <input type="search" aria-label="Search parcels" placeholder="Search address, owner or parcel ID"
        value={parcelQuery} onChange={(e) => setParcelQuery(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter" && parcelItems.length === 0) runLookup(); }}
        style={{ ...selectStyle, flex: "1 1 240px", minWidth: 0 }} />
      {pq.length >= 3 && (
        <button style={chipStyle(false, C.sky)} onClick={runLookup}
          title="Search all Charleston County parcels and see why one isn't on this list">
          Look up in county records
        </button>
      )}
    </div>
    <div style={controlRow}>
      <div role="group" aria-label="Layout" style={{ display: "flex", gap: 4, marginRight: 6 }}>
        {[["list", "☰ List"], ["map", "🗺️ Map"]].map(([id, label]) => (
          <button key={id} style={chipStyle(devLayout === id, "#22c55e")} aria-pressed={devLayout === id}
            onClick={() => updatePrefs({ devLayout: id })}>
            {label}
          </button>
        ))}
      </div>
      <select aria-label="Sort parcels" value={sortBy} onChange={(e) => updatePrefs({ sortBy: e.target.value })} style={selectStyle}>
        {PARCEL_SORTS.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
      </select>
      {hoodsPresent.length > 1 && (
        <select aria-label="Neighborhood" value={hoodFilter} onChange={(e) => updatePrefs({ hoodFilter: e.target.value })} style={selectStyle}>
          <option value="">All areas</option>
          {hoodsPresent.map((h) => <option key={h} value={h}>{h}</option>)}
        </select>
      )}
      {usesPresent.length > 0 && (
        <>
          <button style={chipStyle(!useFilter)} onClick={() => updatePrefs({ useFilter: "" })}>Any use</button>
          {usesPresent.map((g) => (
            <button key={g.id} style={chipStyle(useFilter === g.id)} onClick={() => updatePrefs({ useFilter: useFilter === g.id ? "" : g.id })}>
              {g.label}
            </button>
          ))}
        </>
      )}
      {builtCount > 0 && (
        <button style={chipStyle(showBuilt, "#f59e0b")} aria-pressed={showBuilt}
          onClick={() => updatePrefs({ showBuilt: !showBuilt })}
          title="Parcels where City of Charleston permits show new construction since 2021">
          {showBuilt ? "Hide" : "Show"} {builtCount} with recent construction
        </button>
      )}
      {estimatedCount < listable.length && (
        <span style={{ color: C.textMuted, fontSize: 11, marginLeft: "auto" }}>
          {estimatedCount} of {listable.length} have estimates{(sortBy === "profit" || sortBy === "size" || useFilter) ? "; ranking and use filters cover those" : ""}
        </span>
      )}
    </div>
    {lookupPanel}
    </>
  );

  const gcControls = (
    <div style={controlRow}>
      {bondingCapacity ? (
        <button style={chipStyle(fitsBonding, C.sky)} onClick={() => updatePrefs({ fitsBonding: !fitsBonding })} aria-pressed={fitsBonding}>
          Fits my bonding ({fmt$(bondingCapacity)})
        </button>
      ) : (
        <span style={{ color: C.textMuted, fontSize: 12 }}>
          <button
            onClick={onEditProfile}
            style={{ background: "none", border: "none", padding: 0, color: C.blue, cursor: "pointer", fontSize: 12, textDecoration: "underline", fontFamily: "inherit" }}
          >
            Add your bonding capacity
          </button>{" "}to filter out bids that are too big.
        </span>
      )}
    </div>
  );

  const noteStyle = (color) => ({ marginTop: 8, fontSize: 12, color });
  const bidNote = (p) => {
    if (bondingCapacity && p.value > bondingCapacity) {
      return <div style={noteStyle("#f59e0b")}>Over your {fmt$(bondingCapacity)} bonding capacity</div>;
    }
    if (bondingOn && !p.value) {
      return <div style={noteStyle(C.textSub)}>No published value, so it can't be checked against your bonding. Review the solicitation.</div>;
    }
    return null;
  };
  const renderBid = (p, animDelay, footer) => (
    <ProjectCard
      key={p.id}
      group={{ address: p.address || null, displayAddress: p.address, lat: p.latitude, lng: p.longitude, projects: [p] }}
      animDelay={animDelay}
      onSave={onSave}
      savedIds={savedIds}
      onDismiss={onDismiss}
      missingValueLabel="Value not published"
      footer={footer}
    />
  );

  const hiddenBidsBlock = filteredOutBids.length > 0 ? (
    <div style={{ marginTop: 16 }}>
      <div style={{ color: C.textMuted, fontSize: 12, marginBottom: 10 }}>
        {plural(filteredOutBids.length, "bid")} hidden (trade-only or outside Charleston) ·{" "}
        <button style={homeLinkBtn} onClick={() => setShowHiddenBids((v) => !v)} aria-expanded={showHiddenBids}>
          {showHiddenBids ? "Hide" : "Show"}
        </button>
      </div>
      {showHiddenBids && (
        <CardList
          items={filteredOutBids}
          renderItem={(p, d) => renderBid(p, d, (
            <>
              <div style={{ marginTop: 8 }}>
                <span style={{
                  fontSize: 11, fontWeight: 600, padding: "2px 8px", borderRadius: 4,
                  color: C.textSub, background: "#ffffff0a", border: `1px solid ${C.border}`,
                }}>
                  Hidden: {p.hiddenReason}
                </span>
              </div>
              {bidNote(p)}
            </>
          ))}
        />
      )}
    </div>
  ) : null;

  return (
    <div>
      <AnalysisModal
        state={openAnalysis ? {
          loading: analysisStatus[openAnalysis.external_id] === "loading",
          error: analysisStatus[openAnalysis.external_id] === "error" ? `Estimate unavailable: ${analysisErrors[openAnalysis.external_id] || "request failed"}` : null,
          data: analysisStatus[openAnalysis.external_id] === "loading" ? null : analyses[openAnalysis.external_id],
        } : null}
        parcel={openAnalysis?.parcel_props}
        onProForma={openAnalysis ? (data) => openProForma(openAnalysis, data) : null}
        onClose={() => setOpenAnalysis(null)}
        onRerun={openAnalysis ? () => onAnalyze(openAnalysis, { refresh: true }) : null}
      />
      <div role="tablist" aria-label="Home view" style={{ display: "flex", gap: 8, marginBottom: 18, flexWrap: "wrap" }}>
        {tabs.map((t) => {
          const active = view === t.id;
          return (
            <button
              key={t.id}
              role="tab"
              aria-selected={active}
              onClick={() => choose(t.id)}
              style={{
                flex: "1 1 220px", textAlign: "left", cursor: "pointer", padding: "10px 14px", borderRadius: 10,
                border: `1px solid ${active ? t.accent : C.border}`, background: active ? `${t.accent}14` : C.surface,
                fontFamily: "'DM Sans', sans-serif", transition: "all 0.15s",
              }}
            >
              <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
                <span style={{ color: active ? C.text : C.textSub, fontWeight: 700, fontSize: 15 }}>{t.label}</span>
                {t.count != null && (
                  <span style={{ color: active ? t.accent : C.textMuted, fontWeight: 700, fontSize: 13, fontFamily: "'Space Mono', monospace" }}>{t.count}</span>
                )}
              </div>
              <div style={{ color: active ? t.accent : C.textMuted, fontSize: 11, marginTop: 2, textTransform: "uppercase", letterSpacing: 1, fontFamily: "'Space Mono', monospace" }}>
                {t.sub}
              </div>
            </button>
          );
        })}
      </div>

      {view === "proforma" ? <ProspectSection seed={prospectSeed} /> : view === "developer" ? (
        <LandingSection
          key="developer"
          blurb="Commercial parcels where land value outweighs improvements, highest opportunity first. Ideal use, project size and profit on cost are AI estimates; treat them as a starting point, not an appraisal."
          summary={`${plural(parcelItems.length, "parcel")} · ${fmt$(landTotal)} land value`}
          hiddenControl={hiddenControl}
          controls={developerControls}
          items={parcelItems}
          loading={parcelsLoading}
          emptyText={pq ? `No listed parcel matches “${parcelQuery.trim()}”. Use “Look up in county records” to see why it isn't listed.` : "No underutilized commercial parcels found."}
          renderItem={renderParcelCard}
          body={devLayout === "map" ? (
            <ParcelMapView
              parcels={parcelItems}
              analyses={analyses}
              selected={selectedParcel}
              onSelect={(p) => setSelectedParcelId(p.id)}
              renderCard={(p) => renderParcelCard(p)}
            />
          ) : null}
        />
      ) : (
        <>
        <div role="group" aria-label="GC view" style={{ display: "flex", gap: 6, marginBottom: 14 }}>
          {[["pipeline", "Pipeline"], ["renovations", "Commercial renovations"], ["bids", `Open bids${bidsLoading ? "" : ` (${bidItems.length})`}`]].map(([id, label]) => (
            <button key={id} aria-pressed={gcSub === id} style={chipStyle(gcSub === id, C.sky)} onClick={() => updatePrefs({ gcSub: id })}>
              {label}
            </button>
          ))}
        </div>
        {gcSub === "pipeline" ? <GcPipelineSection /> : gcSub === "renovations" ? <RenovationsSection /> : (
        <LandingSection
          key="gc"
          blurb="Open general-contractor solicitations in the Charleston area, soonest deadline first. Single-trade scopes (roofing, HVAC, paving and the like) are left out."
          summary={`${plural(bidItems.length, "open bid")} · ${dueThisWeek} due this week${bondingOn && unpublishedCount ? ` · ${unpublishedCount} with no published value` : ""}`}
          hiddenControl={hiddenControl}
          controls={gcControls}
          items={bidItems}
          loading={bidsLoading}
          emptyText={bondingOn ? "No open bids within your bonding capacity right now." : "No open GC solicitations in the Charleston area right now."}
          renderItem={(p, animDelay) => renderBid(p, animDelay, bidNote(p))}
          after={hiddenBidsBlock}
        />
        )}
        </>
      )}
    </div>
  );
}

export default function SiteScanApp() {
  const [authed, setAuthed] = useState(!!getToken());
  const [tab, setTab] = useState("home");
  const [showMap, setShowMap] = useState(false);
  const [projects, setProjects] = useState([]);
  const [parcelOpportunities, setParcelOpportunities] = useState([]);
  const [parcelsLoading, setParcelsLoading] = useState(true);
  const [openBids, setOpenBids] = useState([]);
  const [hiddenBids, setHiddenBids] = useState([]);
  const [homeDismissedIds, setHomeDismissedIds] = useState(readHomeDismissed);
  // The Map overlay shows the same parcels as Home → Developers by default:
  // nothing the user dismissed, and nothing with recent construction.
  const mapParcels = useMemo(
    () => parcelOpportunities.filter((p) => !homeDismissedIds.has(p.id) && !p.parcel_props?.CONSTRUCTION),
    [parcelOpportunities, homeDismissedIds],
  );
  const [parcelAnalyses, setParcelAnalyses] = useState({});
  const [analysisStatus, setAnalysisStatus] = useState({});
  const [analysisErrors, setAnalysisErrors] = useState({});
  const [bondingCapacity, setBondingCapacity] = useState(null);
  const [bidsLoading, setBidsLoading] = useState(true);
  const [total, setTotal] = useState(0);
  const [totalUnfiltered, setTotalUnfiltered] = useState(0);
  const [stats, setStats] = useState(null);
  const [saved, setSaved] = useState([]);
  const [history, setHistory] = useState([]);
  const [loading, setLoading] = useState(false);
  const [filters, setFilters] = useState({
    search: "", category: "", source: "", clientTypes: [], minValue: 100000, categories: [], statuses: [], sortBy: "value", sortDir: "desc", lowcountry: false,
  });
  const [categories, setCategories] = useState([]);
  const [sources, setSources] = useState([]);
  const [dismissedIds, setDismissedIds] = useState(new Set());
  const [valueMedians, setValueMedians] = useState({});
  const debounceRef = useRef(null);

  const loadProjects = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({
        sort_by: filters.sortBy,
        sort_dir: filters.sortDir || "desc",
        limit: "1000",
      });
      if (filters.search) params.set("search", filters.search);
      if (filters.category) params.set("categories", filters.category);
      if (filters.source) params.set("sources", filters.source);

      const data = await api(`/projects?${params}`);
      const allProjects = data.projects || [];
      const filtered = allProjects.filter(p => {
        // Bids and parcel opportunities live on Home; this tab is permit activity.
        if (!PERMIT_SOURCES.has(p.source_id)) return false;
        if (!projectMatchesClientTypes(p, filters.clientTypes || [])) return false;
        if ((filters.minValue || 0) > 0 && p.value && p.value < filters.minValue) return false;
        if ((filters.categories || []).length) {
          if (!filters.categories.includes(p.category)) return false;
        } else {
          if (TRADE_CATEGORIES.has(p.category)) return false;
          if (CIVIL_INFRA_RE.test(p.title || "")) return false;
        }
        if ((filters.statuses || []).length && filters.statuses.includes(p.status)) return false;
        if (filters.lowcountry && !projectInLowcountry(p)) return false;
        if (PERMIT_SOURCES.has(p.source_id) && p.posted_date &&
            (Date.now() - new Date(p.posted_date)) > THREE_YEARS_MS) return false;
        return true;
      });
      setProjects(filtered);
      setTotal(filtered.length);
      setTotalUnfiltered(allProjects.filter((p) => PERMIT_SOURCES.has(p.source_id)).length);
      setValueMedians(buildValueMedians(allProjects));

      // Extract unique categories and sources
      const cats = [...new Set((data.projects || []).map((p) => p.category))];
      const srcs = [...new Set((data.projects || []).map((p) => p.source_id))];
      if (cats.length) setCategories(cats);
      if (srcs.length) setSources(srcs);
    } catch (err) {
      console.error("Load projects failed:", err);
    }
    setLoading(false);
  }, [filters]);

  const loadStats = async () => {
    try {
      const data = await api("/projects/stats/summary");
      setStats(data);
    } catch (err) {}
  };

  const loadParcelOpportunities = async () => {
    // Every saved estimate in one request, started alongside the parcel list (it was ~30
    // requests of 150 parcels, sent one by one after the list, so estimates trickled in).
    const allAnalyses = api("/analyze/parcels/cached").catch(() => null);
    try {
      // Charleston County commercial + vacant-commercial parcels, ranked by the backend.
      // Falls back to the older city-layer query if the backend hasn't deployed yet.
      let d = await api("/projects/home/parcels");
      if (!Array.isArray(d?.features)) {
        d = await api("/projects/map/parcels?west=-80.2&south=32.55&east=-79.7&north=33.05&limit=1000&genuse=commercial");
      }
      const opps = (d.features || [])
        .filter(f => parcelOppScore(f.properties) >= 55)
        .map(parcelToProject);
      setParcelOpportunities(opps);
      setParcelsLoading(false);
      loadParcelAnalyses(opps, await allAnalyses);
      return;
    } catch (e) { /* supplementary data — fail silently */ }
    setParcelsLoading(false);
  };

  const analyzeParcel = async (parcel, { refresh = false } = {}) => {
    const tms = parcel.external_id;
    if (!tms) return;
    setAnalysisStatus((s) => ({ ...s, [tms]: "loading" }));
    try {
      const result = await api(`/analyze/parcel/${encodeURIComponent(tms)}${refresh ? "?refresh=true" : ""}`, {
        method: "POST",
        body: JSON.stringify({ parcel: parcel.parcel_props }),
      });
      if (!result.analysis) throw new Error(typeof result.detail === "string" ? result.detail : "No analysis returned");
      setParcelAnalyses((a) => ({ ...a, [tms]: result.analysis }));
      setAnalysisStatus((s) => ({ ...s, [tms]: "done" }));
    } catch (e) {
      // A non-JSON reply (gateway timeout page) throws a SyntaxError from res.json().
      const reason = e instanceof SyntaxError ? "The server didn't respond in time" : e.message || "Request failed";
      setAnalysisErrors((m) => ({ ...m, [tms]: reason }));
      setAnalysisStatus((s) => ({ ...s, [tms]: "error" }));
    }
  };

  // Show stored analyses for every parcel. New estimates come from the backend's
  // nightly job or the per-card "Estimate" button; the browser doesn't queue any.
  const loadParcelAnalyses = async (opps, all) => {
    if (all && typeof all.analyses === "object") {
      setParcelAnalyses((a) => ({ ...all.analyses, ...a }));
      return;
    }
    // Older backend: look the parcels up in batches.
    const tmsList = opps.map((p) => p.external_id).filter(Boolean);
    const cached = {};
    for (let i = 0; i < tmsList.length; i += 150) {
      try {
        const d = await api(`/analyze/parcels/cached?tms=${encodeURIComponent(tmsList.slice(i, i + 150).join(","))}`);
        Object.assign(cached, d.analyses || {});
      } catch { /* cached analyses are optional */ }
    }
    setParcelAnalyses((a) => ({ ...cached, ...a }));
  };

  const loadOpenBids = async () => {
    setBidsLoading(true);
    try {
      const params = new URLSearchParams({ sources: GC_SOURCE_IDS.join(","), sort_by: "posted_date", sort_dir: "desc", limit: "1000" });
      const data = await api(`/projects?${params}`);
      const { bids, hidden } = selectGcBids(data.projects || []);
      setOpenBids(bids);
      setHiddenBids(hidden);
    } catch (err) {
      console.error("Load open bids failed:", err);
    }
    setBidsLoading(false);
  };

  const loadSaved = async () => {
    try {
      const data = await api("/projects/saved/list");
      setSaved(Array.isArray(data) ? data : []);
    } catch (err) {}
  };

  const loadHistory = async () => {
    try {
      const data = await api("/scan/history?limit=30");
      setHistory(Array.isArray(data) ? data : []);
    } catch (err) {}
  };



  const saveProject = async (projectId) => {
    await api("/projects/save", {
      method: "POST",
      body: JSON.stringify({ project_id: projectId }),
    });
    loadSaved();
  };

  const unsaveProject = async (savedId) => {
    await api(`/projects/saved/${savedId}`, { method: "DELETE" });
    loadSaved();
  };

  const handleScanComplete = () => {
    loadProjects();
    loadStats();
    loadHistory();
  };

  const handleCriteriaChange = () => {
    loadProjects();
    loadStats();
  };

  const logout = () => {
    clearToken();
    setAuthed(false);
  };

  const [isAdmin, setIsAdmin] = useState(false);
  useEffect(() => {
    if (!authed) return;
    loadStats();
    loadSaved();
    loadHistory();
    loadParcelOpportunities();
    loadOpenBids();
    api("/profile/org").then((org) => setBondingCapacity(parseMoney(org?.bonding_capacity))).catch(() => {});
    // Pre-populate filters from saved profile preferences
    api("/auth/me").then((data) => {
      setIsAdmin(!!data.is_admin);
      setFilters((f) => ({
        ...f,
        clientTypes: data.criteria_client_types?.length ? data.criteria_client_types : f.clientTypes,
        minValue: data.criteria_min_value || f.minValue,
        categories: data.criteria_categories?.length ? data.criteria_categories : f.categories,
        statuses: data.criteria_statuses?.length ? data.criteria_statuses : f.statuses,
      }));
    }).catch(() => {});
  }, [authed]);

  // Poll history every 30s — if the most recent entry has no finished_at, a scan
  // is in progress; reload projects/stats too once it completes.
  const prevRunningRef = useRef(false);
  useEffect(() => {
    if (!authed) return;
    const t = setInterval(async () => {
      const data = await api("/scan/history?limit=30").catch(() => null);
      if (!data) return;
      setHistory(Array.isArray(data) ? data : []);
      const isRunning = data.some((h) => !h.finished_at || h.status === "running");
      if (prevRunningRef.current && !isRunning) {
        // Scan just finished — reload projects and stats
        loadProjects();
        loadStats();
      }
      prevRunningRef.current = isRunning;
    }, 30000);
    return () => clearInterval(t);
  }, [authed]);

  useEffect(() => {
    if (!authed) return;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(loadProjects, 300);
    return () => clearTimeout(debounceRef.current);
  }, [filters, authed, loadProjects]);

  if (!authed) return <AuthScreen onAuth={() => setAuthed(true)} />;

  const savedIds = new Set(saved.map((s) => s.project_id));

  // Compute live stats: project count and pipeline value from the filtered local
  // list (reflects active filters); new_this_week and bids_open from the API
  // stats (covers the full DB, not just the 1000-item page loaded in the list).
  const liveStats = total > 0
    ? {
        total_projects: total,
        total_pipeline_value: projects.reduce((s, p) => s + (p.value || 0), 0),
        new_this_week: stats?.new_this_week ?? 0,
        bids_open: stats?.bids_open ?? 0,
        last_scan_at: stats?.last_scan_at,
      }
    : stats;

  return (
    <div style={styles.app}>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Space+Mono:wght@400;700&family=DM+Sans:wght@300;400;500;600;700;800&display=swap');
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body { background: #080f1a; }
        ::-webkit-scrollbar { width: 6px; }
        ::-webkit-scrollbar-track { background: #080f1a; }
        ::-webkit-scrollbar-thumb { background: #1a2f50; border-radius: 3px; }
        input::placeholder { color: #3d5a7a; }
        select option { background: #0c1524; }
        @keyframes spin { to { transform: rotate(360deg); } }
        @keyframes fadeIn { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }
        .leaflet-popup-content-wrapper { border-radius: 10px !important; box-shadow: 0 8px 32px rgba(0,0,0,0.4) !important; padding: 0 !important; }
        .leaflet-popup-content { margin: 14px 16px !important; }
        .leaflet-popup-tip-container { margin-top: -1px; }
        .leaflet-container { font-family: 'DM Sans', sans-serif; }
        .leaflet-control-attribution { background: rgba(8,15,26,0.8) !important; color: #3d5a7a !important; }
        .leaflet-control-attribution a { color: #4a9fd4 !important; }
        .leaflet-control-zoom a { background: #0c1524 !important; color: #e8f0fa !important; border-color: #1a2f50 !important; }
        .leaflet-control-zoom a:hover { background: #101d30 !important; }
        /* ── Responsive layout ── */
        .header-wrap { width: 100%; max-width: 1400px; margin: 0 auto; display: flex; align-items: center; gap: 12px; }
        .app-nav { display: flex; gap: 2px; overflow-x: auto; -webkit-overflow-scrolling: touch; scrollbar-width: none; -ms-overflow-style: none; flex: 1; }
        .app-nav::-webkit-scrollbar { display: none; }
        .app-nav button { white-space: nowrap; flex-shrink: 0; }
        .app-main { max-width: 1400px; margin: 0 auto; padding: 20px 32px; box-sizing: border-box; width: 100%; }
        .stats-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin-bottom: 20px; }
        @media (max-width: 899px) {
          .header-wrap { flex-wrap: wrap; align-items: center; }
          .header-logo { order: 1; flex-shrink: 0; }
          .header-right { order: 2; margin-left: auto; }
          .app-nav { order: 3; width: 100%; }
          .app-main { padding: 16px; }
          .stats-grid { grid-template-columns: repeat(2, 1fr); }
        }
        .card-dismiss { position: absolute; top: 4px; right: 4px; z-index: 1; background: none; border: none; color: #4a5a6e; font-size: 15px; line-height: 1; cursor: pointer; padding: 6px 8px; border-radius: 6px; opacity: 0; transition: opacity 0.1s, color 0.1s; font-family: inherit; }
        .card-row:hover .card-dismiss, .card-dismiss:focus-visible { opacity: 1; }
        .card-dismiss:hover, .card-dismiss:focus-visible { color: #ef4444; }
        @media (hover: none) { .card-dismiss { opacity: 1; } }
        @media (max-width: 640px) {
          .project-header { flex-wrap: wrap; }
          .project-header-side { width: 100%; justify-content: flex-start; }
          .project-header-side > div:last-child { width: auto !important; margin-left: auto; }
          .parcel-land-value { text-align: left !important; }
        }
        @media (max-width: 480px) {
          .app-main { padding: 12px; }
          .stats-grid { gap: 8px; }
        }
      `}</style>

      {/* HEADER */}
      <header style={styles.header}>
        <div className="header-wrap">
          <div className="header-logo" style={styles.logo}>
            <span style={{ color: C.text, fontFamily: "'DM Sans', sans-serif", fontSize: 22, fontWeight: 800, letterSpacing: -0.5 }}>
              Ya
            </span>
            <span style={{ color: C.orange, fontFamily: "'DM Sans', sans-serif", fontSize: 22, fontWeight: 800, letterSpacing: -0.5 }}>
              bodle
            </span>
            <span style={{ fontSize: 9, color: C.textMuted, marginLeft: 8, fontFamily: "'Space Mono', monospace", letterSpacing: 1, textTransform: "uppercase" }}>
              beta
            </span>
          </div>
          <nav className="app-nav">
            {[
              { id: "home",         label: "Home",                       icon: "🏠" },
              { id: "scanner",      label: "Permits",                    icon: "🏗️" },
              { id: "map",          label: "Map",                        icon: "🗺️" },
              { id: "calendar",     label: "Calendar",                   icon: "📅" },
              { id: "saved",        label: `Saved (${saved.length})`,    icon: "★" },
              { id: "contractors",  label: "Contractors",                icon: "🤝" },
              { id: "company",      label: "Profile",                    icon: "🏢" },
              { id: "history",      label: "History",                    icon: "📊" },
              { id: "profile",      label: "Settings",                   icon: "⚙" },
              ...(isAdmin ? [{ id: "usage", label: "Admin", icon: "📈" }] : []),
            ].map((t) => (
              <button
                key={t.id}
                style={{ ...styles.navBtn, ...((t.id === "map" ? showMap : tab === t.id) ? styles.navBtnActive : {}) }}
                onClick={() => t.id === "map" ? setShowMap((v) => !v) : setTab(t.id)}
              >
                {t.icon} {t.label}
              </button>
            ))}
          </nav>
          <div className="header-right" style={styles.headerRight}>
            <CitySelector />
            <button style={styles.logoutBtn} onClick={logout}>Sign Out</button>
          </div>
        </div>
      </header>

      {/* MAIN */}
      <AdminContext.Provider value={isAdmin}>
      <ParcelListContext.Provider value={loadParcelOpportunities}>
      <main className="app-main">
        {tab === "scanner" && (
          <>
            <StatsBar stats={liveStats} />
            <FilterBar
              filters={filters}
              setFilters={setFilters}
            />
            <div style={styles.resultHeader}>
              <span style={{ color: "#888", fontSize: 13 }}>
                {totalUnfiltered > 0 && total < totalUnfiltered
                  ? <><span style={{ color: C.text, fontWeight: 600 }}>{total}</span> of {totalUnfiltered} permits</>
                  : <>{total} permit{total !== 1 ? "s" : ""}</>
                }
                {filters.search && ` matching "${filters.search}"`}
              </span>
              {dismissedIds.size > 0 && (
                <span style={{ color: "#555", fontSize: 13, marginLeft: 12 }}>
                  · {dismissedIds.size} hidden{" "}
                  <button
                    onClick={() => setDismissedIds(new Set())}
                    style={{ background: "none", border: "none", color: C.blue, cursor: "pointer", fontSize: 13, padding: 0, fontFamily: "inherit" }}
                  >
                    Clear
                  </button>
                </span>
              )}
            </div>
            {loading ? (
              <div style={{ textAlign: "center", padding: 60, color: "#555" }}>
                <div style={styles.spinner} />
                <div style={{ marginTop: 12 }}>Loading projects...</div>
              </div>
            ) : projects.length === 0 ? (
              <div style={{ textAlign: "center", padding: 60, color: "#555" }}>
                <div style={{ fontSize: 40, marginBottom: 12 }}>🔍</div>
                <div>No permits found. Try running a scan or adjusting filters.</div>
              </div>
            ) : (
              <div>
                {groupByAddress(
                  projects.filter((p) => !isSubpermit(p) && !dismissedIds.has(p.id)),
                ).map((group, i) => (
                  <ProjectCard
                    key={group.address ?? `noaddr-${i}`}
                    group={group}
                    onSave={saveProject}
                    savedIds={savedIds}
                    animDelay={Math.min(i, 25) * 0.03}
                    onDismiss={(id) => setDismissedIds(s => new Set([...s, id]))}
                    valueMedians={valueMedians}
                  />
                ))}
              </div>
            )}
          </>
        )}
        {tab === "home" && (
          <LandingTab
            parcels={parcelOpportunities}
            parcelsLoading={parcelsLoading}
            bids={openBids}
            hiddenBids={hiddenBids}
            bidsLoading={bidsLoading}
            analyses={parcelAnalyses}
            analysisStatus={analysisStatus}
            analysisErrors={analysisErrors}
            onAnalyze={analyzeParcel}
            bondingCapacity={bondingCapacity}
            onEditProfile={() => setTab("company")}
            onSave={saveProject}
            savedIds={savedIds}
            dismissedIds={homeDismissedIds}
            onDismiss={(id) => setHomeDismissedIds((s) => {
              const next = new Set([...s, id]);
              writeHomeDismissed(next);
              return next;
            })}
            onRestore={(ids) => setHomeDismissedIds((s) => {
              const next = new Set(s);
              ids.forEach((id) => next.delete(id));
              writeHomeDismissed(next);
              return next;
            })}
          />
        )}
        {tab === "calendar" && <CalendarTab />}
        {tab === "saved" && <SavedTab saved={saved} onUnsave={unsaveProject} />}
        {tab === "contractors" && <AdminContext.Provider value={isAdmin}><ContractorsTab /></AdminContext.Provider>}
        {tab === "usage" && isAdmin && <AdminContext.Provider value={isAdmin}><AdminTab /></AdminContext.Provider>}
        {tab === "company" && <CompanyTab />}
        {tab === "history" && <HistoryTab history={history} onRefresh={loadHistory} />}
        {tab === "profile" && (
          <ProfileTab
            lastScanAt={stats?.last_scan_at}
            onScan={handleScanComplete}
          />
        )}
      </main>
      </ParcelListContext.Provider>
      </AdminContext.Provider>

      {/* MAP OVERLAY */}
      {showMap && (
        <div style={{
          position: "fixed", inset: 0, zIndex: 200,
          display: "flex", flexDirection: "column",
          background: C.bg,
        }}>
          {/* Overlay header */}
          <div style={{
            display: "flex", alignItems: "center", justifyContent: "space-between",
            padding: "10px 24px",
            borderBottom: `1px solid ${C.border}`,
            background: C.surface,
            boxShadow: "0 2px 16px rgba(0,0,0,0.3)",
            flexShrink: 0,
          }}>
            <span style={{ color: C.text, fontWeight: 700, fontSize: 15, fontFamily: "'DM Sans', sans-serif" }}>
              🗺️ Project Map — Charleston, SC
            </span>
            <button
              onClick={() => setShowMap(false)}
              style={{
                background: "none", border: `1px solid ${C.border}`,
                color: C.textSub, borderRadius: 6, padding: "5px 14px",
                cursor: "pointer", fontSize: 13, fontFamily: "'DM Sans', sans-serif",
              }}
            >
              ✕ Close
            </button>
          </div>
          {/* Map content */}
          <div style={{ flex: 1, padding: "16px 24px", overflow: "hidden", minHeight: 0 }}>
            <MapTab
              mapHeight="calc(100vh - 116px)"
              parcels={mapParcels}
              analyses={parcelAnalyses}
              analysisStatus={analysisStatus}
              analysisErrors={analysisErrors}
              onAnalyze={analyzeParcel}
            />
          </div>
        </div>
      )}
    </div>
  );
}

// ─── STYLES ─────────────────────────────────────────────────────────────────

const styles = {
  app: {
    fontFamily: "'DM Sans', -apple-system, sans-serif",
    background: C.bg,
    color: C.text,
    minHeight: "100vh",
  },
  // Auth
  authWrap: {
    position: "fixed",
    inset: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    background: `radial-gradient(ellipse at 50% 40%, #0e2040 0%, ${C.bg} 65%)`,
    padding: "40px 16px",
    boxSizing: "border-box",
    overflowY: "auto",
  },
  authCard: {
    background: C.surface,
    border: `1px solid ${C.border}`,
    borderRadius: 16,
    padding: 40,
    width: "100%",
    maxWidth: 380,
    boxShadow: "0 24px 64px rgba(0,0,0,0.5)",
  },
  authLogo: {
    textAlign: "center",
    marginBottom: 4,
  },
  authTabs: {
    display: "flex",
    gap: 4,
    marginBottom: 20,
    background: C.bg,
    borderRadius: 8,
    padding: 3,
    border: `1px solid ${C.border}`,
  },
  authTab: {
    flex: 1,
    padding: "8px 0",
    background: "none",
    border: "none",
    color: C.textSub,
    fontSize: 13,
    fontWeight: 600,
    cursor: "pointer",
    borderRadius: 6,
    fontFamily: "'DM Sans', sans-serif",
  },
  authTabActive: {
    background: C.navy,
    color: C.text,
  },
  authError: {
    background: "#dc262615",
    border: "1px solid #dc262640",
    color: "#f87171",
    padding: "8px 12px",
    borderRadius: 8,
    fontSize: 12,
    marginBottom: 16,
  },
  authBtn: {
    width: "100%",
    padding: "12px 0",
    background: `linear-gradient(135deg, ${C.orange}, ${C.orangeHi})`,
    color: "#fff",
    border: "none",
    borderRadius: 8,
    fontSize: 14,
    fontWeight: 700,
    cursor: "pointer",
    fontFamily: "'DM Sans', sans-serif",
    marginTop: 8,
    letterSpacing: "0.02em",
  },
  input: {
    width: "100%",
    padding: "11px 14px",
    background: C.bg,
    border: `1px solid ${C.border}`,
    borderRadius: 8,
    color: C.text,
    fontSize: 14,
    marginBottom: 10,
    outline: "none",
    fontFamily: "'DM Sans', sans-serif",
  },
  // Header
  header: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    padding: "12px 24px",
    borderBottom: `1px solid ${C.border}`,
    background: C.surface,
    position: "sticky",
    top: 0,
    zIndex: 100,
    boxShadow: "0 2px 16px rgba(0,0,0,0.3)",
  },
  headerLeft: {
    display: "flex",
    alignItems: "center",
    gap: 32,
  },
  headerRight: {
    display: "flex",
    alignItems: "center",
    gap: 12,
  },
  logo: { display: "flex", alignItems: "baseline" },
  nav: { display: "flex", gap: 2 },
  navBtn: {
    padding: "8px 14px",
    background: "none",
    border: "none",
    color: C.textSub,
    fontSize: 13,
    fontWeight: 500,
    cursor: "pointer",
    borderRadius: 6,
    fontFamily: "'DM Sans', sans-serif",
    transition: "all 0.15s",
  },
  navBtnActive: {
    background: C.navy,
    color: C.text,
  },
  scanBtn: {
    padding: "8px 18px",
    background: `linear-gradient(135deg, #c47d10, ${C.orange})`,
    color: "#fff",
    border: "none",
    borderRadius: 8,
    fontSize: 13,
    fontWeight: 700,
    cursor: "pointer",
    fontFamily: "'DM Sans', sans-serif",
    letterSpacing: "0.02em",
  },
  logoutBtn: {
    padding: "8px 12px",
    background: "none",
    border: `1px solid ${C.border}`,
    color: C.textSub,
    fontSize: 12,
    borderRadius: 6,
    cursor: "pointer",
    fontFamily: "'DM Sans', sans-serif",
  },
  // Main
  main: {
    padding: "20px 32px",
    width: "100%",
    boxSizing: "border-box",
  },
  // Stats
  statsBar: {
    display: "grid",
    gridTemplateColumns: "repeat(4, 1fr)",
    gap: 12,
    marginBottom: 20,
  },
  statBox: {
    background: C.surface,
    border: `1px solid ${C.border}`,
    borderRadius: 10,
    padding: "18px 22px",
    textAlign: "left",
  },
  statNumber: {
    fontSize: 22,
    fontWeight: 800,
    color: C.text,
    fontFamily: "'Space Mono', monospace",
  },
  statLabel: {
    fontSize: 11,
    color: C.textSub,
    textTransform: "uppercase",
    letterSpacing: "0.08em",
    marginTop: 4,
  },
  // Filters
  filterBar: {
    display: "flex",
    gap: 8,
    marginBottom: 16,
    flexWrap: "wrap",
  },
  searchInput: {
    flex: 1,
    minWidth: 200,
    padding: "9px 14px",
    background: C.surface,
    border: `1px solid ${C.border}`,
    borderRadius: 8,
    color: C.text,
    fontSize: 13,
    outline: "none",
    fontFamily: "'DM Sans', sans-serif",
  },
  select: {
    padding: "9px 12px",
    background: C.surface,
    border: `1px solid ${C.border}`,
    borderRadius: 8,
    color: C.text,
    fontSize: 12,
    outline: "none",
    fontFamily: "'DM Sans', sans-serif",
    cursor: "pointer",
  },
  resultHeader: {
    marginBottom: 12,
    paddingBottom: 8,
    borderBottom: `1px solid ${C.border}`,
  },
  // Projects
  projectRow: {
    background: C.surface,
    border: `1px solid ${C.border}`,
    borderRadius: 10,
    marginBottom: 8,
    padding: "16px 20px",
    cursor: "pointer",
    transition: "border-color 0.15s, background 0.15s",
  },
  projectHeader: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 16,
  },
  projectTitle: {
    fontSize: 14,
    fontWeight: 600,
    color: C.text,
    marginBottom: 4,
    lineHeight: 1.3,
  },
  projectMeta: {
    fontSize: 12,
    color: C.textSub,
  },
  projectExpanded: {
    marginTop: 16,
    paddingTop: 16,
    borderTop: `1px solid ${C.border}`,
  },
  detailLabel: {
    fontSize: 10,
    color: C.textMuted,
    textTransform: "uppercase",
    letterSpacing: "0.06em",
    marginBottom: 3,
  },
  detailValue: {
    fontSize: 13,
    color: C.textSub,
  },
  linkBtn: {
    display: "inline-block",
    padding: "6px 14px",
    background: `${C.blue}18`,
    border: `1px solid ${C.blue}40`,
    borderRadius: 6,
    color: C.sky,
    fontSize: 12,
    fontWeight: 600,
    textDecoration: "none",
    cursor: "pointer",
  },
  saveBtn: {
    padding: "6px 14px",
    background: `${C.orange}18`,
    border: `1px solid ${C.orange}40`,
    borderRadius: 6,
    color: C.orange,
    fontSize: 12,
    fontWeight: 600,
    cursor: "pointer",
    fontFamily: "'DM Sans', sans-serif",
  },
  // Table
  th: {
    textAlign: "left",
    padding: "10px 14px",
    fontSize: 10,
    color: C.textMuted,
    textTransform: "uppercase",
    letterSpacing: "0.08em",
    borderBottom: `1px solid ${C.border}`,
  },
  tr: {
    borderBottom: `1px solid ${C.border}`,
  },
  td: {
    padding: "10px 14px",
    fontSize: 13,
    color: C.textSub,
  },
  criteriaLabel: {
    fontSize: 11,
    color: C.textMuted,
    textTransform: "uppercase",
    letterSpacing: "0.08em",
    marginBottom: 10,
    fontWeight: 600,
  },
  // Misc
  spinner: {
    display: "inline-block",
    width: 14,
    height: 14,
    border: `2px solid ${C.border}`,
    borderTopColor: C.orange,
    borderRadius: "50%",
    animation: "spin 0.6s linear infinite",
    verticalAlign: "middle",
  },
};
