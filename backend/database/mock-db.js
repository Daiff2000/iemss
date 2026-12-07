const fs = require('fs');
const path = require('path');

// In-memory PostgreSQL-compatible store used when DATABASE_URL is not configured
// (e.g. AI Studio sandbox) or PostgreSQL is unreachable. Seeded from
// database/initial-data.json + the protected system_creator account (id = 0).

function loadInitialData() {
  const candidates = [
    path.join(__dirname, '..', '..', 'database', 'initial-data.json'),
    path.join(__dirname, '..', '..', 'iemss', 'database', 'initial-data.json'),
  ];
  for (const filePath of candidates) {
    try {
      if (fs.existsSync(filePath)) {
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
      }
    } catch (err) {
      console.warn('[IEMS Mock DB] Failed to load initial-data.json:', err.message);
    }
  }
  return { employees: [], employee_summary: [], stage_daily: [], supervisor_targets: [], login_audit: [] };
}

function canonicalTargetShift(shift) {
  const s = String(shift || '').trim().toUpperCase();
  return ['A', 'B', 'C', 'D'].includes(s) ? s : 'Other';
}

function createMockStore() {
  const raw = loadInitialData();

  const employees = (raw.employees || []).map(e => ({
    ...e,
    id: Number(e.id),
    emp_num: e.emp_num != null ? Number(e.emp_num) : Number(e.id),
    must_change_password: !!e.must_change_password,
    status: e.status || 'active',
    target_shift: e.target_shift || canonicalTargetShift(e.shift),
    supervisor_shifts: Array.isArray(e.supervisor_shifts) ? e.supervisor_shifts : [],
    left_date: e.left_date || null,
    departure_reason: e.departure_reason || null,
  }));

  // Ensure protected system_creator account (id = 0) matches bootstrap.sql
  let creator = employees.find(e => e.id === 0);
  if (!creator) {
    creator = {
      id: 0,
      emp_num: 0,
      name: 'منشئ النظام',
      education: null,
      residence: null,
      company: null,
      shift: null,
      target_shift: 'Other',
      department: null,
      password_hash: '$2a$10$jgAAd7acszesuDTBuihE2OGRjg4NSKPIvjA5iEORJBfnfFNhtSSIy',
      role: 'system_creator',
      must_change_password: true,
      status: 'active',
      created_at: new Date().toISOString(),
      left_date: null,
      departure_reason: null,
      supervisor_shifts: [],
    };
    employees.unshift(creator);
  } else {
    creator.role = 'system_creator';
    if (creator.name === 'مدير النظام') creator.name = 'منشئ النظام';
  }

  const employee_summary = (raw.employee_summary || []).map(s => ({ ...s }));
  const employee_monthly_summary = [];
  const stage_daily = (raw.stage_daily || []).map(sd => ({
    id: sd.id,
    employee_id: Number(sd.employee_id),
    stage: sd.stage,
    entry_date: String(sd.entry_date).slice(0, 10),
    value_num: sd.value_num !== null && sd.value_num !== undefined ? Number(sd.value_num) : null,
    value_text: sd.value_text !== undefined ? sd.value_text : null,
  }));
  const employee_stage_targets = [];
  const employee_shift_profiles = [];
  const supervisor_targets = (raw.supervisor_targets || []).map(st => ({
    ...st,
    employee_id: st.employee_id != null ? Number(st.employee_id) : null,
    entry_date: String(st.entry_date).slice(0, 10),
  }));
  const login_audit = (raw.login_audit || []).map(l => ({ ...l }));
  const audit_logs = [];
  const import_history = [];
  const system_settings = new Map();

  return {
    employees,
    employee_summary,
    employee_monthly_summary,
    stage_daily,
    employee_stage_targets,
    employee_shift_profiles,
    supervisor_targets,
    login_audit,
    audit_logs,
    import_history,
    system_settings,
    nextIds: {
      stage_daily: stage_daily.reduce((m, r) => Math.max(m, Number(r.id) || 0), 0) + 1,
      supervisor_targets: supervisor_targets.reduce((m, r) => Math.max(m, Number(r.id) || 0), 0) + 1,
      login_audit: login_audit.reduce((m, r) => Math.max(m, Number(r.id) || 0), 0) + 1,
      audit_logs: 1,
      import_history: 1,
    },
  };
}

let store = createMockStore();

function normalizeCompany(company) {
  const c = String(company || '').trim().toUpperCase();
  if (c.includes('SMART') || c === 'SB') return 'SMART BUSINESS';
  if (c.includes('BRAVOS')) return 'BRAVOS';
  return 'أخرى';
}

function classifyAttendance(sd) {
  const num = sd.value_num;
  const txt = String(sd.value_text || '').trim();
  const isPresent = num === 0.5 || num === 1 || num === 1.5;
  const isCasual = num !== null && num !== undefined && num === 0;
  const isPermission = txt === 'ا';
  const isUnauthorized = txt === 'ب';
  const isMedical = txt === 'م';
  const isAbsent = isCasual || isPermission || isUnauthorized || isMedical;
  return { isPresent, isCasual, isPermission, isUnauthorized, isMedical, isAbsent };
}

function parseSqlWhereFilters(sql, params) {
  // Helper to evaluate simple positional `$N` conditions present in the backend SQL
  const normSql = sql.replace(/\s+/g, ' ').trim();
  return { normSql, params };
}

// Extract positional parameter values for simple sequential conditions in WHERE
function extractSimplePredicates(whereClause, params) {
  // Walk `$1`, `$2`, ... in order of appearance in `whereClause`
  const used = [];
  whereClause.replace(/\$(\d+)/g, (_, n) => {
    used.push(params[Number(n) - 1]);
    return '';
  });
  return used;
}

function matchInCondition(sqlSegment, params, colPattern) {
  const m = sqlSegment.match(new RegExp(`${colPattern}\\s+IN\\s*\\(([^)]+)\\)`, 'i'));
  if (!m) return null;
  const vals = [];
  m[1].replace(/\$(\d+)/g, (_, n) => { vals.push(params[Number(n) - 1]); return ''; });
  return vals;
}

function matchEqCondition(sqlSegment, params, colPattern) {
  const m = sqlSegment.match(new RegExp(`${colPattern}\\s*=\\s*\\$(\\d+)`, 'i'));
  if (!m) return undefined;
  return params[Number(m[1]) - 1];
}

function matchCmpCondition(sqlSegment, params, colPattern, op) {
  const escapedOp = op.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = sqlSegment.match(new RegExp(`${colPattern}\\s*${escapedOp}\\s*\\$(\\d+)`, 'i'));
  if (!m) return undefined;
  return params[Number(m[1]) - 1];
}

function filterEmployeesFromWhere(whereSql, params, alias = 'e') {
  const p = alias ? `${alias}\\.` : '';
  const eqId = matchEqCondition(whereSql, params, `(?:${p})?id`);
  const eqRole = whereSql.match(new RegExp(`(?:${p})?role\\s*=\\s*'([^']+)'`, 'i'))?.[1];
  const eqShift = matchEqCondition(whereSql, params, `(?:${p})?shift`);
  const inShifts = matchInCondition(whereSql, params, `COALESCE\\((?:${p})?shift,''\\)`) || matchInCondition(whereSql, params, `(?:${p})?shift`);
  const inCompanies = matchInCondition(whereSql, params, `COALESCE\\((?:${p})?company,''\\)`);
  const inDepts = matchInCondition(whereSql, params, `COALESCE\\((?:${p})?department,''\\)`);
  const anyShift = whereSql.match(new RegExp(`(?:${p})?shift\\s*=\\s*ANY\\(\\$(\\d+)`, 'i'));
  const anyShiftVals = anyShift ? params[Number(anyShift[1]) - 1] : null;
  const searchMatch = whereSql.match(/LIKE\s+\$(\d+)/i);
  const searchTerm = searchMatch ? String(params[Number(searchMatch[1]) - 1] || '').replace(/%/g, '').toLowerCase() : null;

  return store.employees.filter(e => {
    if (eqId !== undefined && Number(e.id) !== Number(eqId)) return false;
    if (eqRole && e.role !== eqRole) return false;
    if (eqShift !== undefined && String(e.shift || '') !== String(eqShift)) return false;
    if (inShifts && !inShifts.includes(String(e.shift || ''))) return false;
    if (anyShiftVals && !anyShiftVals.includes(String(e.shift || ''))) return false;
    if (inCompanies && !inCompanies.includes(String(e.company || ''))) return false;
    if (inDepts && !inDepts.includes(String(e.department || ''))) return false;
    if (searchTerm) {
      const hitId = String(e.id).toLowerCase().includes(searchTerm);
      const hitName = String(e.name || '').toLowerCase().includes(searchTerm);
      if (!hitId && !hitName) return false;
    }
    return true;
  });
}

function filterStageDailyWithEmployees(sql, params) {
  const whereIdx = sql.search(/\bWHERE\b/i);
  const whereSql = whereIdx >= 0 ? sql.slice(whereIdx) : sql;

  const empIdEq = matchEqCondition(whereSql, params, '(?:sd\\.)?employee_id') ?? matchEqCondition(whereSql, params, 'e\\.id');
  const roleEq = whereSql.match(/e\.role\s*=\s*'([^']+)'/i)?.[1];
  const stageEq = whereSql.match(/(?:sd\.)?stage\s*=\s*'([^']+)'/i)?.[1] ?? matchEqCondition(whereSql, params, '(?:sd\\.)?stage');
  const inStages = matchInCondition(whereSql, params, '(?:sd\\.)?stage');
  const excludeStages = whereSql.includes("NOT IN ('الحضور', 'TOTAL TARGET %')");
  const excludeTotalTarget = whereSql.includes("<> 'TOTAL TARGET %'");
  const onlyUnauth = whereSql.includes("TRIM(COALESCE(sd.value_text, '')) = 'ب'") || whereSql.includes("TRIM(COALESCE(sd.value_text,''))='ب'");

  let from = matchCmpCondition(whereSql, params, '(?:sd\\.)?entry_date', '>=');
  let to = matchCmpCondition(whereSql, params, '(?:sd\\.)?entry_date', '<=');
  const betweenM = whereSql.match(/(?:sd\.)?entry_date\s+BETWEEN\s+\$(\d+)\s+AND\s+\$(\d+)/i);
  if (betweenM) {
    from = params[Number(betweenM[1]) - 1];
    to = params[Number(betweenM[2]) - 1];
  }

  const eqShift = matchEqCondition(whereSql, params, 'e\\.shift');
  const inShifts = matchInCondition(whereSql, params, "COALESCE\\(e\\.shift,''\\)") || matchInCondition(whereSql, params, 'e\\.shift');
  const inCompanies = matchInCondition(whereSql, params, "COALESCE\\(e\\.company,''\\)");
  const inDepts = matchInCondition(whereSql, params, "COALESCE\\(e\\.department,''\\)");
  const searchMatch = whereSql.match(/LIKE\s+\$(\d+)/i);
  const searchTerm = searchMatch ? String(params[Number(searchMatch[1]) - 1] || '').replace(/%/g, '').toLowerCase() : null;

  // Attendance status filter in attendance.js
  let statusChecks = null;
  const statusMatch = whereSql.match(/AND\s+\(((?:\(sd\.value_num[^)]+\)|TRIM\(COALESCE\(sd\.value_text,''\)\)='.'|\([^)]+OR[^)]+\)| OR )+)\)/);
  if (statusMatch) {
    const s = statusMatch[1];
    statusChecks = {
      present: s.includes('sd.value_num IN (0.5,1,1.5)'),
      casual: s.includes('sd.value_num=0'),
      permission: s.includes("='ا'"),
      unauthorized: s.includes("='ب'"),
      medical: s.includes("='م'"),
    };
  }

  const empMap = new Map(store.employees.map(e => [e.id, e]));
  const joined = [];
  for (const sd of store.stage_daily) {
    const e = empMap.get(sd.employee_id);
    if (!e) continue;
    if (roleEq && e.role !== roleEq) continue;
    if (empIdEq !== undefined && sd.employee_id !== Number(empIdEq)) continue;
    if (stageEq && sd.stage !== stageEq) continue;
    if (inStages && !inStages.includes(sd.stage)) continue;
    if (excludeStages && (sd.stage === 'الحضور' || sd.stage === 'TOTAL TARGET %')) continue;
    if (excludeTotalTarget && sd.stage === 'TOTAL TARGET %') continue;
    if (from && sd.entry_date < from) continue;
    if (to && sd.entry_date > to) continue;
    if (eqShift !== undefined && String(e.shift || '') !== String(eqShift)) continue;
    if (inShifts && !inShifts.includes(String(e.shift || ''))) continue;
    if (inCompanies && !inCompanies.includes(String(e.company || ''))) continue;
    if (inDepts && !inDepts.includes(String(e.department || ''))) continue;
    if (onlyUnauth && String(sd.value_text || '').trim() !== 'ب') continue;
    if (searchTerm) {
      const hitId = String(e.id).toLowerCase().includes(searchTerm);
      const hitName = String(e.name || '').toLowerCase().includes(searchTerm);
      if (!hitId && !hitName) continue;
    }
    if (statusChecks) {
      const c = classifyAttendance(sd);
      const ok =
        (statusChecks.present && c.isPresent) ||
        (statusChecks.casual && c.isCasual) ||
        (statusChecks.permission && c.isPermission) ||
        (statusChecks.unauthorized && c.isUnauthorized) ||
        (statusChecks.medical && c.isMedical);
      if (!ok) continue;
    }
    joined.push({ sd, e });
  }
  return joined;
}

async function executeMockQuery(rawSql, params = []) {
  const sql = String(rawSql).replace(/\s+/g, ' ').trim();
  const upper = sql.toUpperCase();

  // Transaction & lock no-ops
  if (/^(BEGIN|COMMIT|ROLLBACK|SELECT PG_ADVISORY_)/i.test(sql)) {
    return { rows: [], rowCount: 0 };
  }

  // ---- INSERT / UPDATE / DELETE ----
  if (upper.startsWith('INSERT INTO LOGIN_AUDIT')) {
    store.login_audit.push({
      id: store.nextIds.login_audit++,
      employee_id: params[0] != null ? Number(params[0]) : null,
      success: Number(params[1] || 0),
      ip: params[2] || null,
      ts: new Date().toISOString(),
    });
    return { rows: [], rowCount: 1 };
  }

  if (upper.startsWith('INSERT INTO AUDIT_LOGS')) {
    if (sql.includes("'login_success'")) {
      let details = {};
      try { details = typeof params[3] === 'string' ? JSON.parse(params[3]) : (params[3] || {}); } catch (_) {}
      store.audit_logs.unshift({
        id: store.nextIds.audit_logs++,
        actor_id: params[0] != null ? Number(params[0]) : null,
        actor_name: params[1] || null,
        action: 'login_success',
        entity_type: 'auth',
        entity_id: params[2] != null ? String(params[2]) : null,
        details_json: details,
        ip: params[4] || null,
        created_at: new Date().toISOString(),
      });
    } else {
      let details = {};
      try { details = typeof params[5] === 'string' ? JSON.parse(params[5]) : (params[5] || {}); } catch (_) {}
      store.audit_logs.unshift({
        id: store.nextIds.audit_logs++,
        actor_id: params[0] != null ? Number(params[0]) : null,
        actor_name: params[1] || null,
        action: params[2],
        entity_type: params[3] || null,
        entity_id: params[4] != null ? String(params[4]) : null,
        details_json: details,
        ip: params[6] || null,
        created_at: new Date().toISOString(),
      });
    }
    return { rows: [], rowCount: 1 };
  }

  if (upper.startsWith('INSERT INTO SYSTEM_SETTINGS')) {
    const key = sql.includes("'home_banner'") ? 'home_banner' : params[0];
    const jsonRaw = sql.includes("'home_banner'") ? params[0] : params[1];
    const updatedBy = sql.includes("'home_banner'") ? params[1] : params[2];
    let parsed = {};
    try { parsed = typeof jsonRaw === 'string' ? JSON.parse(jsonRaw) : (jsonRaw || {}); } catch (_) {}
    store.system_settings.set(key, {
      key,
      value_json: parsed,
      updated_by: updatedBy != null ? Number(updatedBy) : null,
      updated_at: new Date().toISOString(),
    });
    return { rows: [], rowCount: 1 };
  }

  if (upper.startsWith('DELETE FROM SYSTEM_SETTINGS')) {
    const key = sql.includes("'home_banner'") ? 'home_banner' : params[0];
    const had = store.system_settings.delete(key);
    return { rows: [], rowCount: had ? 1 : 0 };
  }

  if (upper.startsWith('INSERT INTO IMPORT_HISTORY')) {
    let details = {};
    try { details = typeof params[10] === 'string' ? JSON.parse(params[10]) : (params[10] || {}); } catch (_) {}
    store.import_history.unshift({
      id: store.nextIds.import_history++,
      imported_by: params[0] != null ? Number(params[0]) : null,
      imported_by_name: params[1] || null,
      filename: params[2],
      month_start: params[3],
      updated_count: Number(params[4] || 0),
      created_count: Number(params[5] || 0),
      daily_count: Number(params[6] || 0),
      skipped_count: Number(params[7] || 0),
      supervisor_linked: Number(params[8] || 0),
      supervisor_unmatched: Number(params[9] || 0),
      status: 'success',
      details_json: details,
      created_at: new Date().toISOString(),
    });
    return { rows: [], rowCount: 1 };
  }

  if (upper.startsWith('INSERT INTO EMPLOYEES') && upper.includes('UNNEST(')) {
    const [ids, empNums, names, educations, residences, companies, shifts, targetShifts, depts, hashes] = params;
    for (let i = 0; i < ids.length; i++) {
      const existing = store.employees.find(e => e.id === Number(ids[i]));
      if (existing) {
        if (existing.role === 'employee') {
          Object.assign(existing, {
            emp_num: Number(empNums[i]), name: names[i], education: educations[i],
            residence: residences[i], company: companies[i], shift: shifts[i],
            target_shift: targetShifts[i], department: depts[i],
          });
        }
      } else {
        store.employees.push({
          id: Number(ids[i]), emp_num: Number(empNums[i]), name: names[i],
          education: educations[i], residence: residences[i], company: companies[i],
          shift: shifts[i], target_shift: targetShifts[i], department: depts[i],
          password_hash: hashes[i], role: 'employee', must_change_password: false,
          status: 'active', created_at: new Date().toISOString(), left_date: null,
          departure_reason: null, supervisor_shifts: [],
        });
      }
    }
    return { rows: [], rowCount: ids.length };
  }

  if (upper.startsWith('INSERT INTO EMPLOYEES')) {
    // Single insert (manual or leaver)
    const isLeaver = sql.includes("'left'");
    if (isLeaver) {
      const row = {
        id: Number(params[0]), emp_num: params[1], name: params[2], education: params[3],
        residence: params[4], company: params[5], shift: params[6], target_shift: params[7],
        department: params[8], password_hash: params[9], role: 'employee',
        must_change_password: true, status: 'left', created_at: new Date().toISOString(),
        left_date: null, departure_reason: null, supervisor_shifts: [],
      };
      store.employees.push(row);
      return { rows: [row], rowCount: 1 };
    }
    const row = {
      id: Number(params[0]), emp_num: Number(params[1] || params[0]), name: params[2],
      education: params[3], residence: params[4], company: params[5], shift: params[6],
      target_shift: canonicalTargetShift(params[6]), department: params[7],
      password_hash: params[8], role: 'employee', must_change_password: false,
      status: 'active', created_at: new Date().toISOString(), left_date: null,
      departure_reason: null, supervisor_shifts: [],
    };
    store.employees.push(row);
    return { rows: [row], rowCount: 1 };
  }

  if (upper.startsWith('UPDATE EMPLOYEES AS E SET') && upper.includes('UNNEST(')) {
    const [ids, empNums, names, educations, residences, companies, shifts, targetShifts, depts] = params;
    for (let i = 0; i < ids.length; i++) {
      const e = store.employees.find(x => x.id === Number(ids[i]) && x.role === 'employee');
      if (e) {
        Object.assign(e, {
          emp_num: Number(empNums[i]), name: names[i], education: educations[i],
          residence: residences[i], company: companies[i], shift: shifts[i],
          target_shift: targetShifts[i], department: depts[i],
        });
      }
    }
    return { rows: [], rowCount: ids.length };
  }

  if (upper.startsWith('UPDATE EMPLOYEES SET')) {
    if (upper.includes('WHERE ID = ANY(')) {
      const ids = new Set((params[0] || []).map(Number));
      const newStatus = sql.match(/status\s*=\s*'([^']+)'/i)?.[1];
      let count = 0;
      for (const e of store.employees) {
        if (ids.has(e.id) && newStatus) { e.status = newStatus; count++; }
      }
      return { rows: [], rowCount: count };
    }
    const targetId = Number(params[params.length - 1]);
    const emp = store.employees.find(e => e.id === targetId);
    if (!emp) return { rows: [], rowCount: 0 };
    if (upper.includes("STATUS='ACTIVE',LEFT_DATE=NULL")) {
      if (emp.role === 'employee') {
        emp.status = 'active'; emp.left_date = null; emp.departure_reason = null;
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
    if (upper.includes("STATUS='LEFT',LEFT_DATE=")) {
      emp.status = 'left'; emp.left_date = params[0]; emp.departure_reason = params[1];
      return { rows: [], rowCount: 1 };
    }
    if (upper.includes('SUPERVISOR_SHIFTS =')) {
      emp.role = params[0];
      emp.supervisor_shifts = Array.isArray(params[1]) ? params[1] : [];
      return { rows: [], rowCount: 1 };
    }
    if (upper.includes('PASSWORD_HASH =') && upper.includes('MUST_CHANGE_PASSWORD = FALSE')) {
      // Handles both reset-password and /me/profile
      const setPart = sql.slice(sql.indexOf('SET') + 3, sql.search(/\bWHERE\b/i));
      const assigns = setPart.split(',').map(s => s.trim());
      let pIdx = 0;
      for (const a of assigns) {
        const m = a.match(/^([a-z_]+)\s*=\s*\$(\d+)/i);
        if (m) emp[m[1]] = params[Number(m[2]) - 1];
        else if (/must_change_password\s*=\s*FALSE/i.test(a)) emp.must_change_password = false;
        pIdx++;
      }
      return { rows: [], rowCount: 1 };
    }
    if (upper.includes('SET ID = $1 WHERE ID = $2')) {
      emp.id = Number(params[0]);
      return { rows: [], rowCount: 1 };
    }
    // Generic single-employee column updates
    const setPart = sql.slice(sql.indexOf('SET') + 3, sql.search(/\bWHERE\b/i));
    for (const a of setPart.split(',')) {
      const m = a.trim().match(/^([a-z_]+)\s*=\s*\$(\d+)/i);
      if (m) emp[m[1]] = params[Number(m[2]) - 1];
    }
    return { rows: [], rowCount: 1 };
  }

  if (upper.startsWith('DELETE FROM EMPLOYEES WHERE ID =')) {
    const id = Number(params[0]);
    const idx = store.employees.findIndex(e => e.id === id);
    if (idx >= 0) {
      store.employees.splice(idx, 1);
      store.employee_summary = store.employee_summary.filter(s => s.employee_id !== id);
      store.stage_daily = store.stage_daily.filter(d => d.employee_id !== id);
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }

  if (upper.startsWith('INSERT INTO EMPLOYEE_SHIFT_PROFILES')) {
    const [empIds, shifts, profiles] = params;
    for (let i = 0; i < empIds.length; i++) {
      const empId = Number(empIds[i]);
      const shift = shifts[i];
      let prof = {};
      try { prof = typeof profiles[i] === 'string' ? JSON.parse(profiles[i]) : profiles[i]; } catch (_) {}
      const idx = store.employee_shift_profiles.findIndex(r => r.employee_id === empId && r.shift === shift);
      const rec = { employee_id: empId, shift, profile_json: prof, updated_at: new Date().toISOString() };
      if (idx >= 0) store.employee_shift_profiles[idx] = rec; else store.employee_shift_profiles.push(rec);
    }
    return { rows: [], rowCount: empIds.length };
  }

  if (upper.startsWith('DELETE FROM EMPLOYEE_STAGE_TARGETS')) {
    const ids = new Set((params[0] || []).map(Number));
    const monthStart = String(params[1]).slice(0, 10);
    const shifts = new Set(params[2] || []);
    store.employee_stage_targets = store.employee_stage_targets.filter(
      r => !(ids.has(r.employee_id) && r.month_start === monthStart && shifts.has(r.shift))
    );
    return { rows: [], rowCount: 0 };
  }

  if (upper.startsWith('INSERT INTO EMPLOYEE_STAGE_TARGETS')) {
    const [empIds, shifts, months, stages, targets, formulas] = params;
    for (let i = 0; i < empIds.length; i++) {
      const rec = {
        employee_id: Number(empIds[i]), shift: shifts[i],
        month_start: String(months[i]).slice(0, 10), stage: stages[i],
        target_monthly: Number(targets[i]), source_formula: formulas[i] || null,
        updated_at: new Date().toISOString(),
      };
      const idx = store.employee_stage_targets.findIndex(
        r => r.employee_id === rec.employee_id && r.shift === rec.shift && r.month_start === rec.month_start && r.stage === rec.stage
      );
      if (idx >= 0) store.employee_stage_targets[idx] = rec; else store.employee_stage_targets.push(rec);
    }
    return { rows: [], rowCount: empIds.length };
  }

  if (upper.startsWith('DELETE FROM STAGE_DAILY')) {
    if (upper.includes('ENTRY_DATE BETWEEN')) {
      const ids = new Set((params[0] || []).map(Number));
      const from = String(params[1]).slice(0, 10);
      const to = String(params[2]).slice(0, 10);
      store.stage_daily = store.stage_daily.filter(d => !(ids.has(d.employee_id) && d.entry_date >= from && d.entry_date <= to));
    } else if (upper.includes('ANY(')) {
      const ids = new Set((params[0] || []).map(Number));
      store.stage_daily = store.stage_daily.filter(d => !ids.has(d.employee_id));
    }
    return { rows: [], rowCount: 0 };
  }

  if (upper.startsWith('INSERT INTO STAGE_DAILY') && upper.includes('UNNEST(')) {
    const [empIds, stages, dates, nums, texts] = params;
    for (let i = 0; i < empIds.length; i++) {
      const empId = Number(empIds[i]);
      const stage = stages[i];
      const entryDate = String(dates[i]).slice(0, 10);
      const valNum = nums[i] !== null && nums[i] !== undefined ? Number(nums[i]) : null;
      const valText = texts[i] !== null && texts[i] !== undefined ? String(texts[i]) : null;
      const existing = store.stage_daily.find(d => d.employee_id === empId && d.stage === stage && d.entry_date === entryDate);
      if (existing) { existing.value_num = valNum; existing.value_text = valText; }
      else store.stage_daily.push({ id: store.nextIds.stage_daily++, employee_id: empId, stage, entry_date: entryDate, value_num: valNum, value_text: valText });
    }
    return { rows: [], rowCount: empIds.length };
  }

  if (upper.startsWith('INSERT INTO STAGE_DAILY')) {
    const [empId, stage, entryDate, valNum, valText] = params;
    const existing = store.stage_daily.find(d => d.employee_id === Number(empId) && d.stage === stage && d.entry_date === entryDate);
    if (existing) { existing.value_num = valNum; existing.value_text = valText; }
    else store.stage_daily.push({ id: store.nextIds.stage_daily++, employee_id: Number(empId), stage, entry_date: entryDate, value_num: valNum, value_text: valText });
    return { rows: [], rowCount: 1 };
  }

  if (upper.startsWith('DELETE FROM EMPLOYEE_SUMMARY')) {
    const ids = new Set((params[0] || []).map(Number));
    store.employee_summary = store.employee_summary.filter(s => !ids.has(s.employee_id));
    return { rows: [], rowCount: 0 };
  }

  if (upper.startsWith('INSERT INTO EMPLOYEE_SUMMARY') && upper.includes('UNNEST(')) {
    const cols = ['total_achievement', 'total_target', 'percentage', 'bonus_tier', 'unauthorized_absence', 'total_absence',
      'work_nature_allowance', 'monthly_target', 'total_present_days', 'total_absence_days', 'casual_leave',
      'leave_with_permission', 'leave_without_permission', 'sick_leave', 'late_days', 'late_hours', 'overtime_days',
      'overtime_hours', 'special_bonus_days', 'special_deductions'];
    const empIds = params[0];
    for (let i = 0; i < empIds.length; i++) {
      const rec = { employee_id: Number(empIds[i]) };
      cols.forEach((c, ci) => { rec[c] = params[ci + 1][i]; });
      const idx = store.employee_summary.findIndex(s => s.employee_id === rec.employee_id);
      if (idx >= 0) store.employee_summary[idx] = rec; else store.employee_summary.push(rec);
    }
    return { rows: [], rowCount: empIds.length };
  }

  if (upper.startsWith('INSERT INTO EMPLOYEE_SUMMARY')) {
    const cols = ['employee_id', 'total_achievement', 'total_target', 'percentage', 'bonus_tier', 'unauthorized_absence', 'total_absence',
      'work_nature_allowance', 'monthly_target', 'total_present_days', 'total_absence_days', 'casual_leave',
      'leave_with_permission', 'leave_without_permission', 'sick_leave', 'late_days', 'late_hours', 'overtime_days',
      'overtime_hours', 'special_bonus_days', 'special_deductions'];
    const rec = {};
    cols.forEach((c, idx) => { rec[c] = params[idx]; });
    rec.employee_id = Number(rec.employee_id);
    const i = store.employee_summary.findIndex(s => s.employee_id === rec.employee_id);
    if (i >= 0) store.employee_summary[i] = rec; else store.employee_summary.push(rec);
    return { rows: [], rowCount: 1 };
  }

  if (upper.startsWith('INSERT INTO EMPLOYEE_MONTHLY_SUMMARY')) {
    const cols = ['total_achievement', 'total_target', 'percentage', 'bonus_tier', 'unauthorized_absence', 'total_absence',
      'work_nature_allowance', 'monthly_target', 'total_present_days', 'total_absence_days', 'casual_leave',
      'leave_with_permission', 'leave_without_permission', 'sick_leave', 'late_days', 'late_hours', 'overtime_days',
      'overtime_hours', 'special_bonus_days', 'special_deductions'];
    const empIds = params[0];
    const monthStart = String(params[params.length - 1]).slice(0, 10);
    for (let i = 0; i < empIds.length; i++) {
      const rec = { employee_id: Number(empIds[i]), month_start: monthStart };
      cols.forEach((c, ci) => { rec[c] = params[ci + 1][i]; });
      const idx = store.employee_monthly_summary.findIndex(s => s.employee_id === rec.employee_id && s.month_start === monthStart);
      if (idx >= 0) store.employee_monthly_summary[idx] = rec; else store.employee_monthly_summary.push(rec);
    }
    return { rows: [], rowCount: empIds.length };
  }

  if (upper.startsWith('INSERT INTO SUPERVISOR_TARGETS') && upper.includes('UNNEST(')) {
    const [empIds, names, sections, dates, dailys, monthlys, metrics] = params;
    for (let i = 0; i < empIds.length; i++) {
      const rec = {
        id: store.nextIds.supervisor_targets++,
        employee_id: empIds[i] != null ? Number(empIds[i]) : null,
        supervisor_name: names[i], section: sections[i], entry_date: String(dates[i]).slice(0, 10),
        target_daily: dailys[i], target_monthly: monthlys[i], metrics_json: metrics[i],
      };
      const idx = store.supervisor_targets.findIndex(r => r.section === rec.section && r.supervisor_name === rec.supervisor_name && r.entry_date === rec.entry_date);
      if (idx >= 0) store.supervisor_targets[idx] = { ...store.supervisor_targets[idx], ...rec };
      else store.supervisor_targets.push(rec);
    }
    return { rows: [], rowCount: empIds.length };
  }

  if (upper.startsWith('INSERT INTO SUPERVISOR_TARGETS')) {
    const [empId, name, section, entryDate, targetDaily, targetMonthly, metricsJson] = params;
    const rec = {
      id: store.nextIds.supervisor_targets++,
      employee_id: empId != null ? Number(empId) : null,
      supervisor_name: name, section, entry_date: entryDate,
      target_daily: targetDaily, target_monthly: targetMonthly, metrics_json: metricsJson,
    };
    const idx = store.supervisor_targets.findIndex(r => r.section === section && r.supervisor_name === name && r.entry_date === entryDate);
    if (idx >= 0) store.supervisor_targets[idx] = { ...store.supervisor_targets[idx], ...rec };
    else store.supervisor_targets.push(rec);
    return { rows: [], rowCount: 1 };
  }

  if (upper.startsWith('UPDATE EMPLOYEE_SUMMARY SET EMPLOYEE_ID')) {
    const [nid, oldId] = params.map(Number);
    store.employee_summary.forEach(s => { if (s.employee_id === oldId) s.employee_id = nid; });
    return { rows: [], rowCount: 1 };
  }
  if (upper.startsWith('UPDATE STAGE_DAILY SET EMPLOYEE_ID')) {
    const [nid, oldId] = params.map(Number);
    store.stage_daily.forEach(s => { if (s.employee_id === oldId) s.employee_id = nid; });
    return { rows: [], rowCount: 1 };
  }
  if (upper.startsWith('UPDATE LOGIN_AUDIT SET EMPLOYEE_ID')) {
    const [nid, oldId] = params.map(Number);
    store.login_audit.forEach(s => { if (s.employee_id === oldId) s.employee_id = nid; });
    return { rows: [], rowCount: 1 };
  }

  // ---- SELECT QUERIES ----

  // 1. system_settings
  if (upper.includes('FROM SYSTEM_SETTINGS')) {
    const key = sql.includes("'home_banner'") ? 'home_banner' : params[0];
    const row = store.system_settings.get(key);
    return { rows: row ? [{ value_json: row.value_json }] : [] };
  }

  // 2. audit_logs
  if (upper.includes('FROM AUDIT_LOGS')) {
    const limit = Number(params[0] || 200);
    return { rows: store.audit_logs.slice(0, limit) };
  }

  // 3. import_history
  if (upper.includes('FROM IMPORT_HISTORY')) {
    return { rows: store.import_history.slice(0, 100) };
  }

  // 4. employee_monthly_summary
  if (upper.includes('FROM EMPLOYEE_MONTHLY_SUMMARY')) {
    if (upper.includes('SELECT DISTINCT MONTH_START')) {
      const months = [...new Set(store.employee_monthly_summary.map(r => r.month_start))].sort().reverse();
      return { rows: months.map(m => ({ month_start: m })) };
    }
    const [empId, mFrom, mTo] = params;
    const rows = store.employee_monthly_summary
      .filter(r => r.employee_id === Number(empId) && r.month_start >= mFrom && r.month_start < mTo)
      .sort((a, b) => b.month_start.localeCompare(a.month_start));
    return { rows: rows.slice(0, 1) };
  }

  // 5. employee_summary
  if (upper.includes('FROM EMPLOYEE_SUMMARY') && !upper.includes('STAGE_DAILY')) {
    const empId = Number(params[0]);
    const row = store.employee_summary.find(s => s.employee_id === empId);
    return { rows: row ? [row] : [] };
  }

  // 6. employee_shift_profiles
  if (upper.includes('FROM EMPLOYEE_SHIFT_PROFILES')) {
    const empId = Number(params[0]);
    const shift = params[1];
    let rows = store.employee_shift_profiles.filter(r => r.employee_id === empId);
    if (shift !== undefined) rows = rows.filter(r => r.shift === shift);
    return { rows };
  }

  // 7. employee_stage_targets
  if (upper.includes('FROM EMPLOYEE_STAGE_TARGETS')) {
    const empId = Number(params[0]);
    const shift = params[1];
    let rows = store.employee_stage_targets.filter(r => r.employee_id === empId && r.shift === shift);
    if (upper.includes('MONTH_START >=') && upper.includes('MONTH_START <')) {
      rows = rows.filter(r => r.month_start >= params[2] && r.month_start < params[3]);
    } else if (upper.includes('MONTH_START <=')) {
      rows = rows.filter(r => r.month_start <= params[2]);
    }
    rows.sort((a, b) => b.month_start.localeCompare(a.month_start));
    return { rows };
  }

  // 8. supervisor_targets
  if (upper.includes('FROM SUPERVISOR_TARGETS')) {
    if (upper.includes('SELECT DISTINCT SECTION')) {
      const sections = [...new Set(store.supervisor_targets.map(r => r.section).filter(Boolean))].sort();
      return { rows: sections.map(section => ({ section })) };
    }
    if (upper.includes('EMPLOYEE_ID IS NULL')) {
      let rows = store.supervisor_targets.filter(r => r.employee_id == null);
      const from = matchCmpCondition(sql, params, 'entry_date', '>=');
      const to = matchCmpCondition(sql, params, 'entry_date', '<=');
      if (from) rows = rows.filter(r => r.entry_date >= from);
      if (to) rows = rows.filter(r => r.entry_date <= to);
      return { rows };
    }
    const empId = Number(params[0]);
    let rows = store.supervisor_targets.filter(r => r.employee_id === empId);
    const from = matchCmpCondition(sql, params, 'entry_date', '>=');
    const to = matchCmpCondition(sql, params, 'entry_date', '<=');
    if (from) rows = rows.filter(r => r.entry_date >= from);
    if (to) rows = rows.filter(r => r.entry_date <= to);
    return { rows };
  }

  // 9. stage_daily-only queries (no JOIN employees)
  if (upper.includes('FROM STAGE_DAILY') && !upper.includes('JOIN EMPLOYEES')) {
    if (upper.includes('SELECT DISTINCT STAGE')) {
      const stages = [...new Set(store.stage_daily.map(r => r.stage).filter(s => s && s.trim() && s !== 'TOTAL TARGET %'))].sort();
      return { rows: stages.map(stage => ({ stage })) };
    }
    if (upper.includes('SELECT DISTINCT ENTRY_DATE')) {
      const onlyAtt = upper.includes("STAGE='الحضور'") || upper.includes("STAGE = 'الحضور'");
      const dates = [...new Set(store.stage_daily.filter(r => r.entry_date && (!onlyAtt || r.stage === 'الحضور')).map(r => r.entry_date))].sort();
      return { rows: dates.map(entry_date => ({ entry_date })) };
    }
    if (upper.includes('SELECT MIN(ENTRY_DATE)')) {
      const dates = store.stage_daily.filter(r => r.stage === 'الحضور' && r.entry_date).map(r => r.entry_date).sort();
      return { rows: [{ min: dates[0] || null, max: dates[dates.length - 1] || null }] };
    }
    if (upper.includes('SELECT MAX(ENTRY_DATE)')) {
      const empId = Number(params[0]);
      const dates = store.stage_daily.filter(r => r.employee_id === empId && r.entry_date).map(r => r.entry_date).sort();
      return { rows: [{ d: dates[dates.length - 1] || null }] };
    }
    if (upper.includes('COALESCE(SUM(VALUE_NUM),0) T')) {
      const empId = Number(params[0]);
      const from = params[params.length - 2];
      const to = params[params.length - 1];
      const stages = params.slice(1, params.length - 2);
      const sum = store.stage_daily
        .filter(r => r.employee_id === empId && (!stages.length || stages.includes(r.stage)) && r.entry_date >= from && r.entry_date <= to)
        .reduce((acc, r) => acc + (typeof r.value_num === 'number' ? r.value_num : 0), 0);
      return { rows: [{ t: sum }] };
    }
    if (upper.includes('AS PRESENT_DAYS')) {
      const empId = Number(params[0]);
      const from = matchCmpCondition(sql, params, 'entry_date', '>=');
      const to = matchCmpCondition(sql, params, 'entry_date', '<=');
      let present_days = 0, casual_leave = 0, leave_with_permission = 0, leave_without_permission = 0, sick_leave = 0;
      for (const sd of store.stage_daily) {
        if (sd.employee_id !== empId || sd.stage !== 'الحضور') continue;
        if (from && sd.entry_date < from) continue;
        if (to && sd.entry_date > to) continue;
        const c = classifyAttendance(sd);
        if (c.isPresent) present_days += sd.value_num;
        if (c.isCasual) casual_leave++;
        if (c.isPermission) leave_with_permission++;
        if (c.isUnauthorized) leave_without_permission++;
        if (c.isMedical) sick_leave++;
      }
      return { rows: [{ present_days, casual_leave, leave_with_permission, leave_without_permission, sick_leave }] };
    }
    if (upper.includes('SELECT STAGE, ENTRY_DATE, VALUE_NUM, VALUE_TEXT')) {
      const empId = Number(params[0]);
      const from = matchCmpCondition(sql, params, 'entry_date', '>=');
      const to = matchCmpCondition(sql, params, 'entry_date', '<=');
      const stage = matchEqCondition(sql, params, 'stage');
      const rows = store.stage_daily
        .filter(r => r.employee_id === empId && (!from || r.entry_date >= from) && (!to || r.entry_date <= to) && (!stage || r.stage === stage))
        .sort((a, b) => a.stage.localeCompare(b.stage) || a.entry_date.localeCompare(b.entry_date));
      return { rows };
    }
  }

  // 10. stage_daily JOIN employees queries
  if (upper.includes('FROM STAGE_DAILY SD JOIN EMPLOYEES E')) {
    const joined = filterStageDailyWithEmployees(sql, params);

    // Distinct employee_id for report
    if (upper.includes('SELECT DISTINCT SD.EMPLOYEE_ID')) {
      const ids = [...new Set(joined.map(x => x.sd.employee_id))];
      return { rows: ids.map(employee_id => ({ employee_id })) };
    }

    // Top 5 computation
    if (upper.includes('SELECT SD.EMPLOYEE_ID, E.NAME, E.COMPANY, E.SHIFT, SD.STAGE, SD.ENTRY_DATE')) {
      return {
        rows: joined.map(({ sd, e }) => ({
          employee_id: sd.employee_id, name: e.name, company: e.company, shift: e.shift,
          stage: sd.stage, entry_date: sd.entry_date, value_num: sd.value_num,
        })).sort((a, b) => a.stage.localeCompare(b.stage) || a.employee_id - b.employee_id || a.entry_date.localeCompare(b.entry_date)),
      };
    }

    // Employee dashboard attendance summary
    if (upper.includes('AS ATTENDANCE_ENTRIES')) {
      let present_days = 0, absent_days = 0;
      const distinctPresent = new Set();
      for (const { sd } of joined) {
        const c = classifyAttendance(sd);
        if (c.isPresent) { present_days += sd.value_num; distinctPresent.add(`${sd.employee_id}:${sd.entry_date}`); }
        if (sd.value_num === 0) absent_days++;
      }
      return { rows: [{ present_days, absent_days, attendance_entries: joined.length, distinct_present_days: distinctPresent.size }] };
    }

    // Attendance by employee (dashboard)
    if (upper.includes('SELECT SD.EMPLOYEE_ID AS ID')) {
      const map = new Map();
      for (const { sd } of joined) {
        const c = classifyAttendance(sd);
        const cur = map.get(sd.employee_id) || 0;
        map.set(sd.employee_id, cur + (c.isPresent ? sd.value_num : 0));
      }
      return { rows: [...map.entries()].map(([id, present_days]) => ({ id, present_days })) };
    }

    // Unauthorized absence >= 3 (dashboard)
    if (upper.includes('AS UNAUTHORIZED_DAYS')) {
      const byEmp = new Map();
      for (const { sd, e } of joined) {
        if (!byEmp.has(e.id)) byEmp.set(e.id, { id: e.id, name: e.name, company: e.company, shift: e.shift, department: e.department, dates: [] });
        byEmp.get(e.id).dates.push(sd.entry_date);
      }
      const rows = [];
      for (const rec of byEmp.values()) {
        if (rec.dates.length >= 3) {
          rec.dates.sort();
          rows.push({
            id: rec.id, name: rec.name, company: rec.company, shift: rec.shift, department: rec.department,
            unauthorized_days: rec.dates.length, first_absence: rec.dates[0], last_absence: rec.dates[rec.dates.length - 1],
          });
        }
      }
      rows.sort((a, b) => b.unauthorized_days - a.unauthorized_days || a.name.localeCompare(b.name, 'ar'));
      return { rows };
    }

    // attendance.js totals
    if (upper.includes('SELECT COUNT(*) TOTAL,SUM(CASE WHEN')) {
      let present = 0, absent = 0, casual = 0, permission = 0, unauthorized = 0, medical = 0;
      for (const { sd } of joined) {
        const c = classifyAttendance(sd);
        if (c.isPresent) present += sd.value_num;
        if (c.isAbsent) absent++;
        if (c.isCasual) casual++;
        if (c.isPermission) permission++;
        if (c.isUnauthorized) unauthorized++;
        if (c.isMedical) medical++;
      }
      return { rows: [{ total: joined.length, present, absent, casual, permission, unauthorized, medical }] };
    }

    // attendance.js companies breakdown
    if (upper.includes('GRADUATE_PRESENT')) {
      const groups = new Map();
      for (const { sd, e } of joined) {
        const name = normalizeCompany(e.company);
        if (!groups.has(name)) {
          groups.set(name, { name, total: 0, present: 0, absent: 0, graduate_present: 0, graduate_absent: 0, student_present: 0, student_absent: 0, casual: 0, permission: 0, unauthorized: 0, medical: 0 });
        }
        const g = groups.get(name);
        const c = classifyAttendance(sd);
        g.total++;
        if (c.isPresent) g.present += sd.value_num;
        if (c.isAbsent) g.absent++;
        if (e.education === 'خريج') { if (c.isPresent) g.graduate_present += sd.value_num; else g.graduate_absent++; }
        if (e.education === 'طالب') { if (c.isPresent) g.student_present += sd.value_num; else g.student_absent++; }
        if (c.isCasual) g.casual++;
        if (c.isPermission) g.permission++;
        if (c.isUnauthorized) g.unauthorized++;
        if (c.isMedical) g.medical++;
      }
      return { rows: [...groups.values()].sort((a, b) => b.total - a.total) };
    }

    // attendance.js stage x company matrix
    if (upper.includes('COALESCE(NULLIF(TRIM(E.DEPARTMENT)')) {
      const groups = new Map();
      for (const { sd, e } of joined) {
        const stage = (e.department || '').trim() || 'غير محدد';
        const compRaw = normalizeCompany(e.company);
        const company = compRaw === 'أخرى' ? '__OTHER__' : compRaw;
        const key = `${stage}|${company}`;
        if (!groups.has(key)) groups.set(key, { stage, company, present: 0, absent: 0 });
        const g = groups.get(key);
        const c = classifyAttendance(sd);
        if (c.isPresent) g.present += sd.value_num; else g.absent++;
      }
      return { rows: [...groups.values()] };
    }

    // attendance.js daily series
    if (upper.includes('SELECT SD.ENTRY_DATE DATE,')) {
      const groups = new Map();
      for (const { sd } of joined) {
        if (!groups.has(sd.entry_date)) groups.set(sd.entry_date, { date: sd.entry_date, total: 0, present: 0, absent: 0, casual: 0, permission: 0, unauthorized: 0, medical: 0 });
        const g = groups.get(sd.entry_date);
        const c = classifyAttendance(sd);
        g.total++;
        if (c.isPresent) g.present += sd.value_num;
        if (c.isAbsent) g.absent++;
        if (c.isCasual) g.casual++;
        if (c.isPermission) g.permission++;
        if (c.isUnauthorized) g.unauthorized++;
        if (c.isMedical) g.medical++;
      }
      return { rows: [...groups.values()].sort((a, b) => a.date.localeCompare(b.date)) };
    }

    // attendance.js employee rows
    if (upper.includes('AS MASTER_PRESENT_VALUE')) {
      const sumMap = new Map(store.employee_summary.map(s => [s.employee_id, s]));
      const groups = new Map();
      for (const { sd, e } of joined) {
        if (!groups.has(e.id)) {
          const sum = sumMap.get(e.id);
          groups.set(e.id, {
            id: e.id, name: e.name, company: e.company, shift: e.shift, department: e.department,
            present: 0, absent: 0, casual: 0, permission: 0, unauthorized: 0, medical: 0,
            master_present_value: sum ? sum.total_present_days : null, attendance_days: 0,
          });
        }
        const g = groups.get(e.id);
        const c = classifyAttendance(sd);
        g.attendance_days++;
        if (c.isPresent) g.present += sd.value_num;
        if (c.isAbsent) g.absent++;
        if (c.isCasual) g.casual++;
        if (c.isPermission) g.permission++;
        if (c.isUnauthorized) g.unauthorized++;
        if (c.isMedical) g.medical++;
      }
      return { rows: [...groups.values()].sort((a, b) => b.absent - a.absent || a.name.localeCompare(b.name, 'ar')) };
    }
  }

  // 11. EMPLOYEES queries
  if (upper.includes('FROM EMPLOYEES')) {
    const whereIdx = sql.search(/\bWHERE\b/i);
    const whereSql = whereIdx >= 0 ? sql.slice(whereIdx) : '';

    // getPrimaryAdminId
    if (upper.includes("ROLE IN ('SYSTEM_CREATOR','ADMIN')")) {
      const admins = store.employees
        .filter(e => e.role === 'system_creator' || e.role === 'admin')
        .sort((a, b) => (a.role === 'system_creator' ? 0 : 1) - (b.role === 'system_creator' ? 0 : 1) || a.id - b.id);
      return { rows: admins.length ? [{ id: admins[0].id }] : [] };
    }

    // existingCreator check
    if (upper.includes("WHERE ROLE = 'SYSTEM_CREATOR'")) {
      const c = store.employees.find(e => e.role === 'system_creator');
      return { rows: c ? [{ id: c.id }] : [] };
    }

    // DISTINCT company / department / shift
    if (upper.includes('SELECT DISTINCT COALESCE(COMPANY')) {
      const list = filterEmployeesFromWhere(whereSql, params, '');
      const vals = [...new Set(list.map(e => e.company || '').filter(Boolean))].sort();
      return { rows: vals.map(v => ({ v })) };
    }
    if (upper.includes('SELECT DISTINCT COALESCE(DEPARTMENT')) {
      const list = filterEmployeesFromWhere(whereSql, params, '');
      const vals = [...new Set(list.map(e => e.department || '').filter(Boolean))].sort();
      return { rows: vals.map(v => ({ v })) };
    }
    if (upper.includes('SELECT DISTINCT COALESCE(SHIFT')) {
      const list = filterEmployeesFromWhere(whereSql, params, '');
      const vals = [...new Set(list.map(e => e.shift || '').filter(Boolean))].sort();
      return { rows: vals.map(v => ({ v })) };
    }
    if (upper.includes('SELECT DISTINCT SHIFT FROM EMPLOYEES')) {
      const vals = [...new Set(store.employees.filter(e => e.role === 'employee' && e.shift && e.shift.trim()).map(e => e.shift))].sort();
      return { rows: vals.map(shift => ({ shift })) };
    }

    // attendance.js company employee counts
    if (upper.includes('COUNT(*) EMPLOYEE_COUNT FROM EMPLOYEES')) {
      const list = filterEmployeesFromWhere(whereSql, params, '');
      const groups = new Map();
      for (const e of list) {
        const name = normalizeCompany(e.company);
        groups.set(name, (groups.get(name) || 0) + 1);
      }
      return { rows: [...groups.entries()].map(([name, employee_count]) => ({ name, employee_count })) };
    }

    // COUNT(*) c (overview / attendance)
    if (upper.includes('SELECT COUNT(*) C FROM EMPLOYEES')) {
      let list = filterEmployeesFromWhere(whereSql, params, whereSql.includes('e.') ? 'e' : '');
      if (whereSql.includes("COALESCE(e.status,'active') = 'active'")) {
        list = list.filter(e => (e.status || 'active') === 'active');
      }
      if (whereSql.includes("e.status='left'")) {
        list = list.filter(e => e.status === 'left');
      }
      if (whereSql.includes('date_trunc')) {
        const now = new Date();
        const ym = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
        list = list.filter(e => String(e.created_at || '').startsWith(ym));
      }
      if (whereSql.includes("LIKE '%SMART%'")) {
        list = list.filter(e => {
          const u = String(e.company || '').toUpperCase();
          return u.includes('SMART') || u === 'SB';
        });
      }
      if (whereSql.includes("LIKE '%BRAVOS%'")) {
        list = list.filter(e => String(e.company || '').toUpperCase().includes('BRAVOS'));
      }
      if (whereSql.includes("education = 'طالب'")) {
        list = list.filter(e => e.education === 'طالب');
      }
      if (whereSql.includes("education = 'خريج'")) {
        list = list.filter(e => e.education === 'خريج');
      }
      return { rows: [{ c: list.length }] };
    }

    // WHERE id IN (...)
    if (upper.includes('WHERE ID IN (')) {
      const ids = matchInCondition(whereSql, params, 'id') || [];
      const set = new Set(ids.map(Number));
      const rows = store.employees
        .filter(e => set.has(e.id) && (!whereSql.includes("role = 'employee'") || e.role === 'employee'))
        .sort((a, b) => a.name.localeCompare(b.name, 'ar'));
      return { rows };
    }

    // Employee group / list / single lookup
    let list = filterEmployeesFromWhere(whereSql, params, whereSql.includes('e.') ? 'e' : '');
    if (whereSql.includes("COALESCE(e.status,'active')='active'")) {
      list = list.filter(e => (e.status || 'active') === 'active');
    } else if (whereSql.includes("e.status='left'")) {
      list = list.filter(e => e.status === 'left');
    } else if (whereSql.includes("e.status='archive'")) {
      list = list.filter(e => e.status === 'archive');
    }
    if (upper.includes('ORDER BY') && upper.includes('NAME')) {
      list = [...list].sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'ar'));
    }
    return { rows: list.map(e => ({ ...e })) };
  }

  return { rows: [] };
}

module.exports = {
  executeMockQuery,
};
