const SITE_ORIGIN = "https://merrickascoin.com";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODES = ["manual", "automatic", "phase1"];

function reply(body, status = 200, extraHeaders = {}) {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY", "Permissions-Policy": "camera=(), microphone=(), geolocation=()", ...extraHeaders }
  });
}

function normalizeAudit(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const valid = typeof value.runId === "string" && UUID.test(value.runId) &&
    typeof value.token === "string" && value.token.trim().length > 0 && value.token.length <= 200 &&
    typeof value.chain === "string" && value.chain.trim().length > 0 && value.chain.length <= 60 &&
    MODES.includes(value.mode) && typeof value.score === "number" &&
    Number.isFinite(value.score) && value.score >= 0 && value.score <= 100 &&
    (value.participantId == null || (typeof value.participantId === "string" && UUID.test(value.participantId)));
  if (!valid) return null;
  return {
    runId: value.runId,
    participantId: value.participantId || null,
    token: value.token.trim(),
    chain: value.chain.trim(),
    score: value.score,
    mode: value.mode,
    tier: typeof value.tier === "string" ? value.tier.slice(0, 120) : "Not recorded",
    scoringVersion: typeof value.scoringVersion === "string" ? value.scoringVersion.slice(0, 120) : "Not recorded",
    originalReceiptId: typeof value.originalReceiptId === "string" && /^[0-9a-f]{64}$/i.test(value.originalReceiptId) ? value.originalReceiptId : null,
    originalReceiptHash: typeof value.originalReceiptHash === "string" && /^[0-9a-f]{64}$/i.test(value.originalReceiptHash) ? value.originalReceiptHash : null,
    source: value.source === "saved_phase1_receipt" ? "saved_phase1_receipt" : "completed_run",
    completedAt: typeof value.completedAt === "string" && Number.isFinite(Date.parse(value.completedAt))
      ? new Date(value.completedAt).toISOString() : null
  };
}

async function ensureSchema(db) {
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS mevs_audit_runs_v1 (
      run_id TEXT PRIMARY KEY, token TEXT NOT NULL, chain TEXT NOT NULL,
      score REAL NOT NULL CHECK (score >= 0 AND score <= 100),
      mode TEXT NOT NULL, recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS mevs_public_audits_v2 (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL UNIQUE,
      participant_id TEXT,
      token TEXT NOT NULL,
      chain TEXT NOT NULL,
      score REAL NOT NULL CHECK (score >= 0 AND score <= 100),
      mode TEXT NOT NULL,
      tier TEXT NOT NULL,
      scoring_version TEXT NOT NULL,
      completed_at TEXT,
      recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      reported_receipt_json TEXT,
      receipt_hash TEXT,
      provenance TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS mevs_storage_migrations (
      migration_id TEXT PRIMARY KEY
    )`),
    db.prepare(`INSERT OR IGNORE INTO mevs_public_audits_v2
      (run_id, token, chain, score, mode, tier, scoring_version, recorded_at, provenance)
      SELECT run_id, token, chain, score, mode, 'Not recorded', 'Not recorded', recorded_at,
      'Migrated from saved audit counter v1' FROM mevs_audit_runs_v1
      WHERE NOT EXISTS (SELECT 1 FROM mevs_storage_migrations WHERE migration_id = 'audit-v1-to-v2')`),
    db.prepare(`INSERT OR IGNORE INTO mevs_storage_migrations (migration_id)
      VALUES ('audit-v1-to-v2')`)
  ]);
}

async function stats(db) {
  const result = await db.prepare(`SELECT COUNT(*) AS total,
    COUNT(DISTINCT participant_id) AS participatingBrowsers,
    SUM(CASE WHEN participant_id IS NULL THEN 1 ELSE 0 END) AS runsWithoutParticipant,
    MIN(recorded_at) AS startedAt FROM mevs_public_audits_v2`).first();
  return { ...result, runsWithoutParticipant: result.runsWithoutParticipant || 0,
    metric: "completed_audit_runs", participantMetric: "anonymous_browsers" };
}

async function receiptHash(text) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

const legacyTracker = {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/" && url.pathname !== "/api/mrc-site-visits") {
      return reply({ error: "Not found" }, 404);
    }
    if (!["GET", "POST"].includes(request.method)) {
      return reply({ error: "Method not allowed" }, 405, { Allow: "GET, POST" });
    }
    if (!env.COUNTER_DB) return reply({ error: "COUNTER_DB binding required" }, 503);

    let audit;
    if (request.method === "POST") {
      if (request.headers.get("Origin") !== SITE_ORIGIN) {
        return reply({ error: "Website origin required" }, 403);
      }
      const body = await request.text();
      if (body.length > 8192) return reply({ error: "Audit receipt too large" }, 413);
      try { audit = normalizeAudit(JSON.parse(body)); }
      catch { return reply({ error: "Completed audit receipt required" }, 400); }
      if (!audit) return reply({ error: "Invalid completed audit receipt" }, 400);
    }

    try {
      await ensureSchema(env.COUNTER_DB);
      if (audit) {
        const { participantId, ...publicAudit } = audit;
        const encoded = JSON.stringify(publicAudit);
        const hash = await receiptHash(encoded);
        const result = await env.COUNTER_DB.batch([
          env.COUNTER_DB.prepare(`INSERT OR IGNORE INTO mevs_public_audits_v2
            (run_id, participant_id, token, chain, score, mode, tier, scoring_version,
            completed_at, reported_receipt_json, receipt_hash, provenance)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .bind(audit.runId, audit.participantId, audit.token, audit.chain, audit.score,
              audit.mode, audit.tier, audit.scoringVersion, audit.completedAt, encoded,
              hash, audit.source === "saved_phase1_receipt" ? "Recovered browser-stored Phase 1 receipt" : "Browser-reported completed scoring run"),
          env.COUNTER_DB.prepare(`SELECT run_id, token, chain, score, mode, receipt_hash,
            reported_receipt_json FROM mevs_public_audits_v2 WHERE run_id = ?`).bind(audit.runId)
        ]);
        const saved = result[1].results[0];
        const same = saved.reported_receipt_json != null
          ? saved.reported_receipt_json === encoded
          : saved.token === audit.token && saved.chain === audit.chain &&
            saved.score === audit.score && saved.mode === audit.mode;
        if (!same) return reply({ error: "Receipt ID already belongs to a different result" }, 409);
        return reply({ ...await stats(env.COUNTER_DB), receiptId: saved.run_id, receiptHash: saved.receipt_hash });
      }

      if (url.searchParams.has("badge")) {
        const id = url.searchParams.get("badge");
        if (!UUID.test(id)) return reply({ error: "Invalid receipt ID" }, 400);
        const record = await env.COUNTER_DB.prepare(`SELECT token, chain, score, tier,
          scoring_version, completed_at, recorded_at, provenance
          FROM mevs_public_audits_v2 WHERE run_id = ?`).bind(id).first();
        if (!record) return reply({ error: "Receipt not found" }, 404);
        const escape = text => String(text).replace(/[&<>"']/g, character => ({
          "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;"
        })[character]);
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="350" viewBox="0 0 900 350" role="img" aria-label="MEVS recorded scoring result">
          <rect width="900" height="350" rx="24" fill="#101827"/>
          <rect x="2" y="2" width="896" height="346" rx="22" fill="none" stroke="#d6a549" stroke-width="4"/>
          <g font-family="Arial,sans-serif" fill="#eef4ff">
            <text x="32" y="49" font-size="22">MEVS RECORDED SCORING RESULT</text>
            <text x="32" y="123" font-size="58" fill="#f4cc78">${escape(record.score)} / 100</text>
            <text x="32" y="167" font-size="27">${escape(record.tier)}</text>
            <text x="32" y="207" font-size="18">${escape(record.chain)} · ${escape(record.token)}</text>
            <text x="32" y="241" font-size="16">${escape(record.scoring_version)} · ${escape(record.completed_at || record.recorded_at)}</text>
            <text x="32" y="278" font-size="14">${escape(record.provenance)}</text>
            <text x="32" y="314" font-size="13">Receipt ${escape(id)}</text>
          </g></svg>`;
        return new Response(svg, { headers: {
          "Content-Type": "image/svg+xml; charset=utf-8", "Cache-Control": "no-store",
          "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
          "X-Content-Type-Options": "nosniff"
        } });
      }

      if (url.searchParams.has("receipt")) {
        const id = url.searchParams.get("receipt");
        if (!UUID.test(id)) return reply({ error: "Invalid receipt ID" }, 400);
        const record = await env.COUNTER_DB.prepare(`SELECT run_id, token, chain, score,
          mode, tier, scoring_version, completed_at, recorded_at, receipt_hash, provenance,
          reported_receipt_json FROM mevs_public_audits_v2 WHERE run_id = ?`).bind(id).first();
        if (!record) return reply({ error: "Receipt not found" }, 404);
        const { reported_receipt_json, ...publicRecord } = record;
        return reply({ ...publicRecord,
          recordedReceipt: reported_receipt_json ? JSON.parse(reported_receipt_json) : null });
      }

      if (url.searchParams.get("view") === "records") {
        const cursor = url.searchParams.get("before");
        if (cursor && (!/^\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor)))) {
          return reply({ error: "Invalid page cursor" }, 400);
        }
        const query = `SELECT sequence, run_id, token, chain, score, mode, tier,
          scoring_version, completed_at, recorded_at, receipt_hash, provenance
          FROM mevs_public_audits_v2 ${cursor ? "WHERE sequence < ?" : ""}
          ORDER BY sequence DESC LIMIT 51`;
        const statement = env.COUNTER_DB.prepare(query);
        const result = await (cursor ? statement.bind(Number(cursor)) : statement).all();
        const records = result.results.slice(0, 50);
        return reply({ ...await stats(env.COUNTER_DB), records,
          next: result.results.length > 50 ? records[records.length - 1].sequence : null });
      }
      return reply(await stats(env.COUNTER_DB));
    } catch {
      return reply({ error: "Audit storage unavailable; keep pending receipts and retry" }, 503);
    }
  }
};

const ENGINE_HTML = "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>MEVS contract evidence audit | MerrickasCoin</title><link rel=\"icon\" href=\"https://merrickascoin.com/assets/icon.svg\"><style>:root{color-scheme:dark;font-family:system-ui,sans-serif;background:#080f1d;color:#eaf0fc;font-size:16px}*{box-sizing:border-box}body{margin:0}a{color:#8dded5;text-underline-offset:.22em}header{display:flex;justify-content:space-between;gap:24px;align-items:center;padding:24px max(20px,calc((100vw - 1120px)/2));border-bottom:1px solid #273550}header>a{font-weight:800;text-decoration:none;color:#fff}nav{display:flex;flex-wrap:wrap;gap:18px}main{max-width:1120px;margin:auto;padding:24px 20px 60px}.hero{padding:30px 0}.eyebrow{text-transform:uppercase;letter-spacing:.14em;color:#81dbce;font-size:.9rem;font-weight:700}h1{font-size:clamp(2.2rem,5vw,4rem);line-height:1.08;margin:16px 0 24px}h2{font-size:1.5rem}p,li{line-height:1.65;color:#c5d1e6}.panel{background:#101b2e;border:1px solid #2b3b55;border-radius:16px;padding:26px;margin:22px 0}.notice{padding:14px 18px;background:#28251b;border-left:3px solid #edc478;color:#ffe4b4}label{display:block;margin:20px 0 8px;font-weight:650}input,select,button,.button{font:inherit;border-radius:8px;padding:13px 16px}input,select{width:100%;background:#080f1d;border:1px solid #52617b;color:#f5f8ff}input:focus,select:focus,button:focus,a:focus{outline:2px solid #7cdbcd;outline-offset:3px}.actions{display:flex;flex-wrap:wrap;gap:12px;margin:22px 0}button,.button{cursor:pointer;background:#89dfcf;color:#07181c;font-weight:700;border:1px solid transparent;text-decoration:none;display:inline-block}button:disabled{opacity:.65;cursor:wait}.secondary{color:#e2edff;border:1px solid #52617b;background:transparent}#status{min-height:3em}.resulthead{display:flex;justify-content:space-between;gap:20px}.score{align-self:center;white-space:nowrap}.score strong{display:block;font-size:3rem;color:#a0e4d8}.score span{color:#aebcd4}.finding{border:1px solid #34445e;padding:16px;margin:12px 0;border-radius:9px}.finding h4{margin:0 0 10px}.finding.pass{border-left:4px solid #82c8b9}.finding.risk{border-left:4px solid #f99c8f}.finding.unknown{border-left:4px solid #e6c572}.status{font-size:.9rem;text-transform:uppercase;letter-spacing:.05em}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#09111e;padding:14px;font-size:.85rem;line-height:1.5;max-height:32rem;overflow:auto}summary{cursor:pointer;padding:10px 0}.tablewrap{overflow:auto}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:14px 10px;border-bottom:1px solid #34445e}td{font-size:.9rem;vertical-align:top}.contract,.hash{overflow-wrap:anywhere;font-family:monospace}.hash{font-size:.85rem}footer{margin-top:28px;line-height:1.7;color:#aebcd4}[hidden]{display:none!important}@media(max-width:650px){header{display:block}nav{margin-top:20px;gap:12px}.panel{padding:18px}.resulthead{display:block}.score strong{font-size:2.5rem}.actions>*{width:100%;text-align:center}}\n</style></head><body><header><a href=\"https://merrickascoin.com/\">MerrickasCoin</a><nav aria-label=\"Website\"><a href=\"https://merrickascoin.com/docs/\">Whitepaper</a><a href=\"https://merrickascoin.com/pages/registry.html\">Historical registry</a><a href=\"https://merrickascoin.com/pages/audit-results.html\">Earlier results</a><a href=\"https://merrickascoin.com/pages/mevs-manual.html\">Manual scoring</a></nav></header><main><section class=\"hero\"><p class=\"eyebrow\">MEVS \u00b7 Alyssa Edition</p><h1>Inspect the evidence.<br>See the risks.</h1><p>Check a token\u2019s reported contract powers, trading restrictions, simulated taxes, ownership, common proxy indicators and holder concentration. Each finding includes its source and limitations.</p><p class=\"notice\">Automated risk screening. Unknown means unverified. A high score does not prove that a token cannot be exploited or rug pulled.</p></section><section class=\"panel\"><h2>Run a contract audit</h2><form id=\"auditForm\"><label for=\"chain\">Network</label><select id=\"chain\"><option value=\"base\">Base</option><option value=\"ethereum\">Ethereum</option><option value=\"bnb\">BNB Smart Chain</option><option value=\"arbitrum\">Arbitrum One</option><option value=\"optimism\">Optimism</option><option value=\"polygon\">Polygon</option><option value=\"avalanche\">Avalanche C-Chain</option></select><label for=\"address\">Token contract address</label><input id=\"address\" required pattern=\"0x[a-fA-F0-9]{40}\" placeholder=\"0x\u2026\" autocomplete=\"off\" spellcheck=\"false\"><div class=\"actions\"><button id=\"run\" type=\"submit\">Run audit and save receipt</button><button type=\"button\" class=\"secondary\" id=\"mrc\">Use MRC address</button></div></form><p id=\"status\" role=\"status\" aria-live=\"polite\">A submitted audit is computed on the server and saved with its evidence. Opening this page does not count as an audit.</p></section><section class=\"panel\" id=\"result\" hidden><div class=\"resulthead\"><div><p class=\"eyebrow\">Recorded evidence score</p><h2 id=\"tokenName\"></h2><p id=\"verdict\"></p></div><div class=\"score\"><strong id=\"score\"></strong><span>/ 100</span></div></div><p id=\"coverage\"></p><p id=\"timestamp\"></p><p id=\"scoreMeaning\"></p><p id=\"conflicts\" class=\"notice\" hidden></p><div class=\"actions\"><a id=\"json\" class=\"button\" target=\"_blank\" rel=\"noopener\">Public JSON receipt</a><a id=\"badge\" class=\"button secondary\" target=\"_blank\" rel=\"noopener\">Shareable badge</a><button type=\"button\" id=\"download\" class=\"secondary\">Download evidence</button><button type=\"button\" id=\"share\" class=\"secondary\">Copy result link</button></div><p id=\"receiptHash\" class=\"hash\"></p><h3>Findings and evidence</h3><div id=\"findings\"></div><h3>Scope and unresolved checks</h3><ul id=\"limitations\"></ul><details><summary>Raw provider evidence</summary><pre id=\"raw\"></pre></details></section><section class=\"panel\"><h2>Public audit ledger</h2><p id=\"counts\" aria-live=\"polite\">Loading saved results\u2026</p><p>Participating browsers are anonymous browser IDs, not verified people. Browser resets and different devices can change this count. Earlier manual and Phase 1 results remain in the <a href=\"https://merrickascoin.com/pages/audit-results.html\">earlier results ledger</a>.</p><div class=\"tablewrap\"><table><thead><tr><th>Recorded</th><th>Network / contract</th><th>Evidence score</th><th>Receipt</th></tr></thead><tbody id=\"records\"></tbody></table></div><button type=\"button\" id=\"more\" class=\"secondary\" hidden>Load older audits</button></section><section class=\"panel\"><h2>Your historical records remain separate</h2><p>MRC\u2019s recovered historical receipt records <strong>90.73 \u00b7 Elite</strong>, dated February 21, 2026. The new engine uses a different methodology and cannot overwrite or rename that result.</p><a href=\"https://merrickascoin.com/registry/receipt-0001-mrc.json\">Original historical receipt</a> \u00b7 <a href=\"https://merrickascoin.com/official/\">Original public ledger</a></section><footer>Provider sources <a href=\"https://docs.gopluslabs.io/reference/response-details\">GoPlus</a> \u00b7 <a href=\"https://docs.honeypot.is/ishoneypot\">Honeypot.is</a> \u00b7 chain RPC. No wallet connection or payment required.</footer></main><script>(()=>{'use strict';\nconst API='/api/mrc-site-visits', $=id=>document.getElementById(id);\nlet current=null,next=null,busy=false,participant;\nconst validUUID=v=>/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v||'');\ntry{participant=localStorage.getItem('mevs_participant_v1');if(!validUUID(participant)){participant=crypto.randomUUID();localStorage.setItem('mevs_participant_v1',participant);}}catch{participant=crypto.randomUUID();}\nconst endpoint=(action,extra={})=>API+'?'+new URLSearchParams({action,...extra});\nasync function get(action,extra={}){const r=await fetch(endpoint(action,extra),{cache:'no-store',signal:AbortSignal.timeout(60000)});const j=await r.json();if(!r.ok)throw Error(j.error||'Request failed');return j;}\nfunction text(tag,value,parent){const e=document.createElement(tag);e.textContent=String(value??'Unknown');if(parent)parent.append(e);return e;}\nfunction render(j){\n current=j;const r=j.receipt;$('result').hidden=false;$('tokenName').textContent=(r.name||r.address)+(r.symbol?' ('+r.symbol+')':'');\n $('verdict').textContent=r.verdict;$('score').textContent=r.score;$('coverage').textContent='Evidence coverage '+r.coverage+'%. Unknown checks earn no points.';\n $('timestamp').textContent='Checked '+new Date(r.checkedAt).toLocaleString()+' \u00b7 '+r.chain+' \u00b7 RPC block '+(r.rpcBlock||'unavailable');\n $('scoreMeaning').textContent=r.scoreMeaning;$('receiptHash').textContent='Receipt '+r.runId+' \u00b7 SHA-256 '+j.receiptHash;\n $('conflicts').hidden=!r.conflicts.length;$('conflicts').textContent=r.conflicts.join(' \u00b7 ');\n $('json').href=endpoint('engine-receipt',{id:r.runId});$('badge').href=endpoint('engine-badge',{id:r.runId});\n $('findings').replaceChildren();for(const f of r.findings){const d=document.createElement('article');d.className='finding '+f.status;\n text('span',f.status==='pass'?'No flag in this test':f.status==='risk'?'Risk indicator':'Unknown / unverified',d).className='status';\n text('h4',f.label,d);text('p','Weight '+f.weight+' \u00b7 '+f.severity+' severity',d);\n const details=document.createElement('details');text('summary','View source evidence',details);text('pre',JSON.stringify(f.evidence,null,2),details);d.append(details);$('findings').append(d);}\n $('limitations').replaceChildren();r.limitations.forEach(v=>text('li',v,$('limitations')));$('raw').textContent=JSON.stringify({sourceReview:r.sourceReview,providers:r.sources},null,2);\n history.replaceState(null,'','?receipt='+encodeURIComponent(r.runId));\n}\nasync function ledger(append=false){try{const j=await get('engine-records',append&&next?{before:String(next)}:{});\n $('counts').textContent=j.total+' server-computed audit runs \u00b7 '+j.participatingBrowsers+' participating browsers';\n if(!append)$('records').replaceChildren();for(const r of j.records){const tr=document.createElement('tr');text('td',new Date(r.created_at).toLocaleString(),tr);\n const td=text('td',r.chain,tr);text('div',r.address,td).className='contract';text('td',r.score+' / 100',tr);\n const a=document.createElement('a');a.textContent='Open result';a.href='?receipt='+encodeURIComponent(r.run_id);text('td','',tr).append(a);$('records').append(tr);}\n if(!append&&!j.records.length){const tr=document.createElement('tr');const td=text('td','No server-computed audit receipts yet.',tr);td.colSpan=4;$('records').append(tr);}\n next=j.next;$('more').hidden=!next;\n }catch(e){$('counts').textContent='Ledger unavailable: '+e.message+'. Existing records have not been changed.';}}\n$('auditForm').addEventListener('submit',async e=>{e.preventDefault();if(busy)return;busy=true;$('run').disabled=true;\n const address=$('address').value.trim().toLowerCase(),chain=$('chain').value;\n let pending;try{pending=JSON.parse(localStorage.getItem('mevs_evidence_pending_v1'));}catch{}\n if(!pending||pending.address!==address||pending.chain!==chain||!validUUID(pending.runId))pending={address,chain,runId:crypto.randomUUID(),participantId:participant};\n try{localStorage.setItem('mevs_evidence_pending_v1',JSON.stringify(pending));}catch{}\n $('status').textContent='Checking security providers and chain state. Waiting for the saved receipt\u2026';\n try{const response=await fetch(endpoint('engine-scan'),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(pending),signal:AbortSignal.timeout(65000)});\n  const j=await response.json();if(!response.ok)throw Error(j.error||'Audit failed');render(j);try{localStorage.removeItem('mevs_evidence_pending_v1');}catch{}\n  $('status').textContent='Audit saved. Review risks, unknowns and evidence below.';await ledger();$('result').scrollIntoView({behavior:'smooth',block:'start'});\n }catch(err){$('status').textContent=err.message+' Your pending receipt ID is retained when browser storage is available. Press Run audit to retry the same address.';}\n finally{busy=false;$('run').disabled=false;}\n});\n$('mrc').addEventListener('click',()=>{$('chain').value='base';$('address').value='0xb7D99C1F91aa68662476bD550b34f36798fFc0d7';});\n$('more').addEventListener('click',()=>ledger(true));\n$('download').addEventListener('click',()=>{if(!current)return;const u=URL.createObjectURL(new Blob([JSON.stringify(current,null,2)],{type:'application/json'}));const a=document.createElement('a');a.href=u;a.download='MEVS-'+current.receipt.runId+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(u),1000);});\n$('share').addEventListener('click',async()=>{if(!current)return;try{await navigator.clipboard.writeText(location.origin+location.pathname+'?receipt='+current.receipt.runId);$('status').textContent='Public result link copied.';}catch{$('status').textContent='Copy the current address bar to share this saved result.';}});\nconst params=new URLSearchParams(location.search);if(params.get('address'))$('address').value=params.get('address');if(['base','ethereum','bnb','arbitrum','optimism','polygon','avalanche'].includes(params.get('chain')))$('chain').value=params.get('chain');\nif(validUUID(params.get('receipt')))get('engine-receipt',{id:params.get('receipt')}).then(render).catch(e=>{$('status').textContent=e.message;});\nvoid ledger();\n})();\n</script></body></html>\n";
/* MEVS Evidence Engine 2.0. Additive storage; no deletes or historical score rewrites. */
const ENGINE_VERSION = 'MEVS Evidence Engine 2.0';
const ADDRESS = /^0x[0-9a-f]{40}$/i;
const ZERO = '0x0000000000000000000000000000000000000000';
const DEAD = '0x000000000000000000000000000000000000dead';
const CHAINS = {
  base: {id:8453, rpc:'https://mainnet.base.org', explorer:'https://basescan.org'},
  ethereum: {id:1, rpc:'https://ethereum-rpc.publicnode.com', explorer:'https://etherscan.io'},
  bnb: {id:56, rpc:'https://bsc-rpc.publicnode.com', explorer:'https://bscscan.com'},
  arbitrum: {id:42161, rpc:'https://arbitrum-one-rpc.publicnode.com', explorer:'https://arbiscan.io'},
  optimism: {id:10, rpc:'https://optimism-rpc.publicnode.com', explorer:'https://optimistic.etherscan.io'},
  polygon: {id:137, rpc:'https://polygon-bor-rpc.publicnode.com', explorer:'https://polygonscan.com'},
  avalanche: {id:43114, rpc:'https://avalanche-c-chain-rpc.publicnode.com', explorer:'https://snowtrace.io'}
};
const SLOTS = {
 implementation:'0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc',
 admin:'0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103',
 beacon:'0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50'
};
const CHECKS = [
 ['is_honeypot','Honeypot flag',12,'critical'],
 ['is_mintable','Mint capability',8,'high'],
 ['hidden_owner','Hidden ownership',8,'critical'],
 ['can_take_back_ownership','Ownership recovery',5,'high'],
 ['owner_change_balance','Privileged balance changes',8,'critical'],
 ['is_blacklisted','Blacklist capability',5,'high'],
 ['is_whitelisted','Whitelist restrictions',2,'medium'],
 ['transfer_pausable','Transfer pause capability',4,'high'],
 ['slippage_modifiable','Changeable tax',4,'high'],
 ['personal_slippage_modifiable','Wallet-specific tax',3,'high'],
 ['cannot_sell_all','Restriction on selling all tokens',4,'high'],
 ['trading_cooldown','Trading cooldown',1,'medium'],
 ['anti_whale_modifiable','Changeable transaction limits',2,'medium'],
 ['external_call','External calls in token operations',2,'medium'],
 ['selfdestruct','Self-destruct capability',1,'high']
];
const finite = v => v !== '' && v !== null && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : null;
const bit = v => v === '1' || v === 1 || v === true ? true : v === '0' || v === 0 || v === false ? false : null;
const wordAddress = v => typeof v === 'string' && /^0x[0-9a-f]{64}$/i.test(v) ? '0x'+v.slice(-40).toLowerCase() : null;
const esc = s => String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]));
async function jsonFetch(url, options={}) {
 const r=await fetch(url,{...options,signal:AbortSignal.timeout(14000)});
 if(!r.ok) throw new Error('HTTP '+r.status);
 const text=await r.text(); if(text.length>2000000) throw new Error('Response too large');
 return JSON.parse(text);
}
async function rpcCollect(chain,address) {
 const call=async(method,params)=> {
  try { const j=await jsonFetch(chain.rpc,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
   return j.error ? {error:String(j.error.message||'RPC error').slice(0,200)} : {value:j.result};
  } catch(e){return {error:e.message};}
 };
 const block=await call('eth_blockNumber',[]);
 if(!/^0x[0-9a-f]+$/i.test(block.value||'')) return {error:'RPC block unavailable',block:null};
 const tag=block.value;
 const requests=[['code','eth_getCode',[address,tag]],['owner','eth_call',[{to:address,data:'0x8da5cb5b'},tag]],
 ...Object.entries(SLOTS).map(([k,v])=>[k,'eth_getStorageAt',[address,v,tag]])];
 const values=await Promise.all(requests.map(async([k,m,p])=>[k,await call(m,p)]));
 return {block:tag,...Object.fromEntries(values),endpoint:chain.rpc};
}
async function collectEvidence(chainKey,address) {
 const chain=CHAINS[chainKey];
 const endpoints={goplus:`https://api.gopluslabs.io/api/v1/token_security/${chain.id}?contract_addresses=${address}`,
 honeypot:`https://api.honeypot.is/v2/IsHoneypot?address=${address}&chainID=${chain.id}`,
 sourcify:`https://sourcify.dev/server/v2/contract/${chain.id}/${address}?fields=abi,metadata,sources`};
 const [gp,hp,rpc,source]=await Promise.all([
  jsonFetch(endpoints.goplus).then(j=>{if(j.code!==1||!j.result?.[address]) throw Error(j.message||'No token data');return {data:j.result[address]};}).catch(e=>({error:e.message})),
  jsonFetch(endpoints.honeypot).then(j=>{if(String(j.chain?.id)!==String(chain.id)||j.token?.address?.toLowerCase()!==address)throw Error('Provider token/chain mismatch');return {data:j};}).catch(e=>({error:e.message})),
  rpcCollect(chain,address),
  jsonFetch(endpoints.sourcify,{headers:{'User-Agent':'MEVS/1.0 (https://merrickascoin.com)'}}).then(j=>{
   if(String(j.chainId)!==String(chain.id)||j.address?.toLowerCase()!==address||!['match','exact_match'].includes(j.runtimeMatch))throw Error('No matching verified source returned');
   return {data:j};
  }).catch(e=>({error:e.message}))
 ]);
 return {goplus:gp,honeypot:hp,rpc,sourcify:source,endpoints,collectedAt:new Date().toISOString()};
}
function assessEvidence(e,address,chainKey) {
 const gp=e.goplus.data||{}, hp=e.honeypot.data||{}, rpc=e.rpc;
 const findings=[];
 const verifiedSource=e.sourcify?.data;
 const abi=Array.isArray(verifiedSource?.abi)?verifiedSource.abi:[];
 const sourceReview={provider:'Sourcify',runtimeMatch:verifiedSource?.runtimeMatch??null,
  error:e.sourcify?.error??null,functions:abi.filter(x=>x.type==='function').map(x=>({name:x.name,mutability:x.stateMutability,inputs:x.inputs})),
  signals:[],scope:'Source text and ABI indicators for manual review. These pattern matches neither establish exploitability nor prove absence of hidden controls.'};
 for(const [file,entry] of Object.entries(verifiedSource?.sources||{})){
  // Preserve line numbers while excluding comments from the heuristic review.
  const content=String(entry.content||'').replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,m=>m.replace(/[^\n]/g,' '));
  const patterns=[['delegatecall',/\bdelegatecall\b/i],['assembly',/\bassembly\b/i],['selfdestruct',/\bselfdestruct\s*\(/i],['role control',/\b(onlyOwner|onlyRole|grantRole|DEFAULT_ADMIN_ROLE)\b/],['trade controls',/\b(blacklist|whitelist|setTax|setFees|pause|setTrading|tradingEnabled)\b/i]];
  content.split('\n').forEach((line,i)=>{for(const [kind,re] of patterns)if(re.test(line)&&sourceReview.signals.length<100)sourceReview.signals.push({file,line:i+1,kind,text:line.trim().slice(0,300)});});
 }

 const add=(id,label,weight,status,severity,evidence)=>findings.push({id,label,weight,status,severity,evidence});
 for(const [key,label,weight,severity] of CHECKS){
  const value=bit(gp[key]);
  add(key,label,weight,value===null?'unknown':value?'risk':'pass',severity,{provider:'GoPlus',field:key,value:gp[key]??null,meaning:value===null?'Not returned; no conclusion':value?'Capability or risk reported':'No flag reported'});
 }
 // A successful simulation is required before awarding the simulation points.
 const simulation=hp.simulationSuccess===true && typeof hp.honeypotResult?.isHoneypot==='boolean';
 const hpRisk=hp.honeypotResult?.isHoneypot;
 add('sell_simulation','Buy/sell simulation',8,hpRisk===true?'risk':simulation?'pass':'unknown','critical',{
  provider:'Honeypot.is',simulationSuccess:hp.simulationSuccess??null,isHoneypot:hpRisk??null,
  error:hp.simulationError??e.honeypot.error??null,pair:hp.pairAddress??null,simulation:hp.simulationResult??null,
  scope:'Provider-selected pool, simulated size and execution state; not every wallet, size or future block'});
 // Conflicting providers always surface and cannot yield a high ranking.
 const conflicts=[];
 if(bit(gp.is_honeypot)!==null && typeof hpRisk==='boolean' && bit(gp.is_honeypot)!==hpRisk) conflicts.push('Honeypot providers disagree');
 const open=bit(gp.is_open_source), hpOpen=hp.contractCode?.openSource;
 if(open!==null&&typeof hpOpen==='boolean'&&open!==hpOpen)conflicts.push('Source-availability providers disagree');
 add('source','Verified source availability',5,open===false||hpOpen===false?'risk':open===true||hpOpen===true||!!verifiedSource?'pass':'unknown','high',{
  provider:'GoPlus / Honeypot.is',goplus:gp.is_open_source??null,honeypot:hpOpen??null,sourcifyRuntimeMatch:verifiedSource?.runtimeMatch??null,
  scope:'Provider verification status. This engine does not perform a full source-code vulnerability audit.'});
 const impl=wordAddress(rpc.implementation?.value), beacon=wordAddress(rpc.beacon?.value), admin=wordAddress(rpc.admin?.value);
 const minimalProxy=/363d3d373d3d3d363d73[0-9a-f]{40}5af43d82803e903d91602b57fd5bf3/i.test(rpc.code?.value||'');
 const knownProxy=bit(gp.is_proxy)===true||hp.contractCode?.isProxy===true||minimalProxy||[impl,beacon,admin].some(x=>x&&x!==ZERO);
 const noProxy=bit(gp.is_proxy)===false&&hp.contractCode?.isProxy===false&&impl===ZERO&&beacon===ZERO&&admin===ZERO;
 if(bit(gp.is_proxy)!==null&&typeof hp.contractCode?.isProxy==='boolean'&&bit(gp.is_proxy)!==hp.contractCode.isProxy)conflicts.push('Proxy providers disagree');
 add('proxy','Proxy and upgrade indicators',5,knownProxy?'risk':noProxy?'pass':'unknown','high',{
  provider:'GoPlus / Honeypot.is / RPC',goplus:gp.is_proxy??null,honeypot:hp.contractCode?.isProxy??null,
  eip1967:{implementation:impl,beacon,admin},minimalProxy,
  scope:'Checks common proxy indicators; does not rule out custom proxies or map every upgrade role.'});
 const owner=wordAddress(rpc.owner?.value);
 add('owner','owner() control',4,owner ? owner===ZERO||owner===DEAD?'pass':'risk':'unknown','medium',{
  provider:'RPC',block:rpc.block,owner,raw:rpc.owner??null,
  scope:'Zero owner disables only owner-gated powers. Role-based and hidden controls are separate checks.'});
 const gpTax=[finite(gp.buy_tax),finite(gp.sell_tax),finite(gp.transfer_tax)].map(x=>x===null?null:x*100);
 const hpTax=simulation?[finite(hp.simulationResult?.buyTax),finite(hp.simulationResult?.sellTax),finite(hp.simulationResult?.transferTax)]:[null,null,null];
 const taxes=[...gpTax,...hpTax].filter(x=>x!==null&&x>=0);
 const highTax=taxes.some(x=>x>10), completeTax=gpTax.every(x=>x!==null)||hpTax.every(x=>x!==null);
 if(gpTax.some((v,i)=>v!==null&&hpTax[i]!==null&&Math.abs(v-hpTax[i])>1))conflicts.push('Tax measurements disagree');
 add('tax','Tax above 10%',4,highTax?'risk':completeTax?'pass':'unknown','high',{provider:'GoPlus / Honeypot.is',goplusPercent:gpTax,simulatedPercent:hpTax,thresholdPercent:10});
 // Only the largest UNLOCKED, non-burn entry in the returned holder sample is measured.
 const holders=Array.isArray(gp.holders)?gp.holders:[];
 const available=holders.filter(h=>ADDRESS.test(h.address||'')&&![ZERO,DEAD].includes(h.address.toLowerCase())&&bit(h.is_locked)===false&&finite(h.percent)!==null);
 const largest=available.reduce((a,h)=>Math.max(a,Number(h.percent)*100),0);
 add('holders','Largest reported unlocked holding above 10%',3,available.length?largest>10?'risk':'pass':'unknown','high',{
  provider:'GoPlus',largestUnlockedPercent:available.length?largest:null,holderSample:holders,
  creatorPercent:finite(gp.creator_percent)===null?null:Number(gp.creator_percent)*100,
  scope:'Returned holder sample only. Custody, vesting terms, beneficial ownership and linked-wallet clustering are not independently verified.'});
 // Token locks, V3/V4 position locks and fungible V2 LP locks are NOT interchangeable.
 add('liquidity_control','Liquidity withdrawal / position lock verification',4,'unknown','high',{
  provider:'GoPlus',pools:gp.dex??[],lpHolders:gp.lp_holders??[],
  scope:'Displayed provider data only. Pool-position ownership, unlock dates, locker withdrawal authority and V3/V4 NFT coverage require independent verification. Token vesting does not prove LP locking.'});
 const weight=findings.reduce((s,f)=>s+f.weight,0);
 const coverage=100*findings.filter(f=>f.status!=='unknown').reduce((s,f)=>s+f.weight,0)/weight;
 const raw=100*findings.filter(f=>f.status==='pass').reduce((s,f)=>s+f.weight,0)/weight;
 const critical=findings.some(f=>f.status==='risk'&&f.severity==='critical');
 const score=Number(Math.min(raw,critical?39:100,conflicts.length?59:100).toFixed(2));
 const verdict=critical?'Critical risk reported':conflicts.length?'Conflicting evidence':coverage<80?'Incomplete evidence':findings.some(f=>f.status==='risk')?'Risk indicators reported':'No tested risk flags reported';
 return {engineVersion:ENGINE_VERSION,chain:chainKey,chainId:CHAINS[chainKey].id,address,
  name:gp.token_name||hp.token?.name||address,symbol:gp.token_symbol||hp.token?.symbol||'',
  checkedAt:e.collectedAt,rpcBlock:rpc.block,sourceReview,score,coverage:Number(coverage.toFixed(2)),verdict,conflicts,findings,
  scoreMeaning:'Conservative evidence score. Unknown checks earn no points. A pass means the named test returned no flag, not proof of safety. Critical flags cap at 39; conflicting providers cap at 59. Weights normalized to 100.',
  limitations:['Provider-driven risk screening, not a comprehensive source-code audit or guarantee against loss.',
   'Provider snapshot times may differ from the displayed RPC block. No formal verification, arbitrary exploit discovery, full role/call-graph analysis, linked-wallet attribution or independent LP-lock validation.',
   'No autonomous scanning of every token. Each submitted address is checked when Run audit is pressed.',
   'Receipt hash detects changes relative to this receipt; it is not external blockchain anchoring or an immutable storage guarantee.',
   'No Sovereign/Platinum tier is inferred or rewritten. Historical receipts retain their original score and tier.'],
  sources:e};
}
async function engineSchema(db){await db.batch([
 db.prepare(`CREATE TABLE IF NOT EXISTS mevs_evidence_audits_v1 (sequence INTEGER PRIMARY KEY AUTOINCREMENT,run_id TEXT UNIQUE NOT NULL,participant_hash TEXT NOT NULL,chain TEXT NOT NULL,address TEXT NOT NULL,score REAL NOT NULL,created_at TEXT NOT NULL,receipt_json TEXT NOT NULL,receipt_hash TEXT NOT NULL)`),
 db.prepare(`CREATE INDEX IF NOT EXISTS mevs_evidence_chain_address ON mevs_evidence_audits_v1(chain,address)`)
]);}
async function savedReceipt(db,id){return db.prepare('SELECT receipt_json, receipt_hash FROM mevs_evidence_audits_v1 WHERE run_id = ?').bind(id).first();}
async function engineStats(db){return db.prepare('SELECT COUNT(*) AS total, COUNT(DISTINCT participant_hash) AS participatingBrowsers FROM mevs_evidence_audits_v1').first();}
async function engineAPI(request,env,url){
 if(!env.COUNTER_DB)return reply({error:'COUNTER_DB D1 binding is required. No result was recorded.'},503);
 await engineSchema(env.COUNTER_DB);
 const action=url.searchParams.get('action');
 if(request.method==='GET'&&action==='engine-health')return reply({ok:true,engineVersion:ENGINE_VERSION,storage:'D1',supportedChains:Object.entries(CHAINS).map(([key,v])=>({key,chainId:v.id,explorer:v.explorer})),timestamp:new Date().toISOString()});
 if(request.method==='GET'&&action==='engine-records'){
  const before=url.searchParams.get('before');if(before&&!/^\d{1,15}$/.test(before))return reply({error:'Invalid cursor'},400);
  const query='SELECT sequence,run_id,chain,address,score,created_at,receipt_hash FROM mevs_evidence_audits_v1 '+(before?'WHERE sequence < ? ':'')+'ORDER BY sequence DESC LIMIT 51';
  const stmt=env.COUNTER_DB.prepare(query);const rows=(await (before?stmt.bind(Number(before)):stmt).all()).results;
  return reply({...await engineStats(env.COUNTER_DB),records:rows.slice(0,50),next:rows.length>50?rows[49].sequence:null,metric:'server_evidence_audits'});
 }
 if(request.method==='GET'&&['engine-receipt','engine-badge','engine-verify'].includes(action)){
  const id=url.searchParams.get('id');if(!UUID.test(id||''))return reply({error:'Invalid receipt ID'},400);
  const saved=await savedReceipt(env.COUNTER_DB,id);if(!saved)return reply({error:'Receipt not found'},404);
  const receipt=JSON.parse(saved.receipt_json);
  if(action==='engine-verify'){
   const recomputed=await receiptHash(saved.receipt_json);
   return reply({valid:recomputed===saved.receipt_hash,receiptId:id,storedHash:saved.receipt_hash,recomputedHash:recomputed,engineVersion:receipt.engineVersion,checkedAt:receipt.checkedAt});
  }
  if(action==='engine-receipt')return reply({receipt,receiptHash:saved.receipt_hash});
  const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="900" height="310" viewBox="0 0 900 310"><rect width="900" height="310" rx="20" fill="#0b172a"/><g fill="#e8efff" font-family="Arial,sans-serif"><text x="28" y="45" font-size="24">MEVS EVIDENCE SCREENING</text><text x="28" y="100" font-size="32">${esc(receipt.score)}/100 · coverage ${esc(receipt.coverage)}%</text><text x="28" y="145" font-size="22">${esc(receipt.verdict)}</text><text x="28" y="185" font-size="16">${esc(receipt.chain)} · ${esc(receipt.address)}</text><text x="28" y="220" font-size="14">${esc(receipt.checkedAt)}</text><text x="28" y="253" font-size="14">Automated risk screening. No guarantee of safety.</text><text x="28" y="283" font-size="12">Receipt ${esc(id)}</text></g></svg>`;
  return new Response(svg,{headers:{'Content-Type':'image/svg+xml','Content-Security-Policy':"default-src 'none'",'X-Content-Type-Options':'nosniff'}});
 }
 if(request.method!=='POST'||action!=='engine-scan')return reply({error:'Method/action not supported'},405,{'Allow':'GET, POST'});
 // Same-origin is a browser restriction, not authentication. All scores are computed here.
 const origin=request.headers.get('Origin');
 if(origin!==SITE_ORIGIN&&origin!==url.origin)return reply({error:'Same-origin request required'},403);
 let raw='';const reader=request.body?.getReader();
 if(!reader)return reply({error:'Request body required'},400);
 const chunks=[];let size=0;
 while(true){const part=await reader.read();if(part.done)break;size+=part.value.byteLength;
  if(size>4096){await reader.cancel();return reply({error:'Request too large'},413);}chunks.push(part.value);}
 const joined=new Uint8Array(size);let offset=0;for(const chunk of chunks){joined.set(chunk,offset);offset+=chunk.length;}raw=new TextDecoder().decode(joined);
 let body;try{body=JSON.parse(raw);}catch{return reply({error:'Invalid JSON'},400);}
 if(!body||typeof body!=='object'||Array.isArray(body))return reply({error:'Audit request object required'},400);
 const address=String(body.address||'').toLowerCase(), chain=String(body.chain||'');
 if(!ADDRESS.test(address)||!CHAINS[chain]||!UUID.test(body.runId||'')||!UUID.test(body.participantId||''))return reply({error:'Select a supported EVM network and supply a valid contract address and receipt IDs.'},400);
 const participantHash=await receiptHash('MEVS anonymous browser '+body.participantId);
 const existing=await savedReceipt(env.COUNTER_DB,body.runId);
 if(existing){
  const r=JSON.parse(existing.receipt_json);
  if(r.address!==address||r.chain!==chain)return reply({error:'Receipt ID belongs to another audit'},409);
  return reply({receipt:r,receiptHash:existing.receipt_hash,...await engineStats(env.COUNTER_DB)});
 }
 // Per-client throttling prevents accidental repeated provider calls; not a Sybil defense.
 const ip=request.headers.get('CF-Connecting-IP');
 if(ip&&globalThis.caches?.default){
  const ipHash=await receiptHash(ip);const key=new Request(url.origin+'/__mevs_rate/'+ipHash);
  if(await caches.default.match(key))return reply({error:'Please wait 15 seconds before running another audit.'},429,{'Retry-After':'15'});
  await caches.default.put(key,new Response('1',{headers:{'Cache-Control':'max-age=15'}}));
 }
 const e=await collectEvidence(chain,address);
 if(e.rpc.code?.value==='0x')return reply({error:'No deployed contract at this address on the selected chain.'},422);
 if(!e.goplus.data&&!e.honeypot.data)return reply({error:'Both security providers are unavailable. No audit was recorded.',sources:e},503);
 const receipt={runId:body.runId,...assessEvidence(e,address,chain)};
 const encoded=JSON.stringify(receipt), hash=await receiptHash(encoded);
 await env.COUNTER_DB.prepare('INSERT OR IGNORE INTO mevs_evidence_audits_v1(run_id,participant_hash,chain,address,score,created_at,receipt_json,receipt_hash) VALUES (?,?,?,?,?,?,?,?)')
  .bind(body.runId,participantHash,chain,address,receipt.score,receipt.checkedAt,encoded,hash).run();
 const saved=await savedReceipt(env.COUNTER_DB,body.runId);
 const final=JSON.parse(saved.receipt_json);
 if(final.chain!==chain||final.address!==address)return reply({error:'Receipt ID conflict'},409);
 return reply({receipt:final,receiptHash:saved.receipt_hash,...await engineStats(env.COUNTER_DB)});
}
export {assessEvidence,collectEvidence,engineAPI,CHAINS};
export default {
 async fetch(request,env,ctx){
  const url=new URL(request.url);
  try{
   if(request.method==='GET'&&url.pathname==='/'&&url.hostname.endsWith('.workers.dev'))return new Response(ENGINE_HTML,{headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
   if((url.pathname==='/'||url.pathname==='/api/mrc-site-visits')&&url.searchParams.get('action')?.startsWith('engine-'))return await engineAPI(request,env,url);
   if(url.hostname==='merrickascoin.com'&&url.pathname!=='/api/mrc-site-visits')return await fetch(request);
   return await legacyTracker.fetch(request,env,ctx);
  }catch(e){console.error('MEVS request failed',e.message);return reply({error:'Audit service unavailable. Existing records were not changed. Retry with the same receipt ID.'},503);}
 }
};
