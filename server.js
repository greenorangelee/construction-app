const express = require('express');
const mysql = require('mysql2/promise');
const snmp = require('net-snmp');
const QRCode = require('qrcode');
const XLSX = require('xlsx');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const upload = multer({ storage: multer.memoryStorage() });
const { execSync } = require('child_process');
const https = require('https');
const crypto = require('crypto');

const JWT_SECRET = process.env.JWT_SECRET || 'ksm-nw-secret-2024-xkf92mz';

const app = express();
const PORT = process.env.PORT || 3000;

// MariaDB 연결 설정
const DB_CONFIG = {
  host:               process.env.DB_HOST     || 'mariadb',
  port:               parseInt(process.env.DB_PORT || '3306'),
  user:               process.env.DB_USER     || 'ksmapp',
  password:           process.env.DB_PASSWORD || 'KsmApp2024!',
  database:           process.env.DB_NAME     || 'ksmdb',
  charset:            'utf8mb4',
  waitForConnections: true,
  connectionLimit:    10,
  queueLimit:         0,
  timezone:           '+09:00',
  enableKeepAlive:    true,
  keepAliveInitialDelay: 30000,
  connectTimeout:     10000,
};

let pool;

const DATA_DIR  = process.env.DATA_DIR || path.join(__dirname, 'data');
const FLOOR_IMG_DIR = path.join(DATA_DIR, 'floorplans');
const FILES_DIR = path.join(DATA_DIR, 'construction_files');
if (!fs.existsSync(FILES_DIR)) fs.mkdirSync(FILES_DIR, { recursive: true });
if (!fs.existsSync(FLOOR_IMG_DIR)) fs.mkdirSync(FLOOR_IMG_DIR, { recursive: true });
const NAC_HOST = process.env.NAC_HOST || 'https://172.16.1.11:8443';
const NAC_API_KEY = process.env.NAC_API_KEY || '';

app.use(cors());
app.use(express.json({ limit: '20mb' }));
app.use(express.urlencoded({ extended: true, limit: '20mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ── 인증 미들웨어 ──────────────────────────────────────────
function authMiddleware(req, res, next) {
  const token = req.headers['authorization']?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: '로그인이 필요합니다' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch(e) {
    return res.status(401).json({ error: '세션이 만료됐습니다. 다시 로그인하세요' });
  }
}

function requireWrite(req, res, next) {
  if (!['write','admin'].includes(req.user?.role))
    return res.status(403).json({ error: '쓰기 권한이 없습니다' });
  next();
}

function requireAdmin(req, res, next) {
  if (req.user?.role !== 'admin')
    return res.status(403).json({ error: '관리자 권한이 필요합니다' });
  next();
}


async function initDB() {
  pool = mysql.createPool(DB_CONFIG);

  // 연결 테스트
  let retries = 10;
  while (retries-- > 0) {
    try { await pool.query('SELECT 1'); break; }
    catch(e) { console.log('DB 연결 대기 중...', e.message); await new Promise(r=>setTimeout(r,3000)); }
  }
  console.log('MariaDB 연결 성공');

  // 연결 풀 유휴 방지 - 10분마다 ping
  setInterval(async () => {
    try { await pool.query('SELECT 1'); }
    catch(e) { console.warn('[DB] keepalive ping 실패:', e.message); }
  }, 10 * 60 * 1000);

  const run = (sql) => pool.query(sql);

  await run(`CREATE TABLE IF NOT EXISTS users (
    id INT AUTO_INCREMENT PRIMARY KEY,
    username VARCHAR(100) NOT NULL UNIQUE,
    password VARCHAR(255) NOT NULL,
    name VARCHAR(100) NOT NULL,
    role VARCHAR(20) NOT NULL DEFAULT 'read',
    created_at DATETIME DEFAULT NOW(),
    updated_at DATETIME DEFAULT NOW()
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  const [[{cnt}]] = await pool.query('SELECT COUNT(*) as cnt FROM users');
  if (cnt === 0) {
    const hash = bcrypt.hashSync('zpdldptmdpa2@', 10);
    await pool.query("INSERT INTO users (username, password, name, role) VALUES (?, ?, ?, ?)",
      ['ksm00', hash, '관리자', 'admin']);
  }

  await run(`CREATE TABLE IF NOT EXISTS history (
    id INT AUTO_INCREMENT PRIMARY KEY,
    construction_id INT, action TEXT, changed_by TEXT,
    changed_at DATETIME DEFAULT NOW(), diff TEXT
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await run(`CREATE TABLE IF NOT EXISTS networks (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(50) NOT NULL, color VARCHAR(20) NOT NULL, shape VARCHAR(20) DEFAULT 'circle',
    created_at DATETIME DEFAULT NOW()
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  const [[{ncnt}]] = await pool.query('SELECT COUNT(*) as ncnt FROM networks');
  if (ncnt === 0) {
    await pool.query("INSERT INTO networks (name, color, shape) VALUES ('DA', '#FF0000', 'circle')");
    await pool.query("INSERT INTO networks (name, color, shape) VALUES ('VP', '#FFD700', 'circle')");
  }

  await run(`CREATE TABLE IF NOT EXISTS floorplans (
    id INT AUTO_INCREMENT PRIMARY KEY,
    location_id INT, region VARCHAR(100), dong VARCHAR(100), floor VARCHAR(50), filename VARCHAR(255),
    dxf_minx REAL, dxf_miny REAL, dxf_maxx REAL, dxf_maxy REAL, dxf_labels TEXT,
    created_at DATETIME DEFAULT NOW()
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await run(`CREATE TABLE IF NOT EXISTS cables (
    id INT AUTO_INCREMENT PRIMARY KEY,
    floorplan_id INT, cable_no VARCHAR(100), construction_no VARCHAR(100),
    x REAL, y REAL, dxf_x REAL, dxf_y REAL,
    color VARCHAR(20) DEFAULT '#e74c3c', shape VARCHAR(20) DEFAULT 'circle', memo TEXT,
    created_at DATETIME DEFAULT NOW()
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await run(`CREATE TABLE IF NOT EXISTS locations (
    id INT AUTO_INCREMENT PRIMARY KEY,
    region VARCHAR(100) NOT NULL, dong VARCHAR(100) NOT NULL, floors TEXT NOT NULL,
    created_at DATETIME DEFAULT NOW()
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  const [[{lcnt}]] = await pool.query('SELECT COUNT(*) as lcnt FROM locations');
  if (lcnt === 0) {
    const defaultLocs = [
      ['대곶', 'HO동', JSON.stringify(['1F','2F','3F','4F'])],
      ['대곶', 'B1동', JSON.stringify(['1F','2F'])],
      ['대곶', 'S1동', JSON.stringify(['1F','2F','3F'])],
      ['대곶', 'R&D1동', JSON.stringify(['1F','2F','3F','4F'])],
      ['하성', 'A1동', JSON.stringify(['1F','2F','3F'])],
      ['대포', '본관', JSON.stringify(['1F','2F','3F'])],
    ];
    for (const [region, dong, floors] of defaultLocs) {
      await pool.query('INSERT INTO locations (region, dong, floors) VALUES (?,?,?)', [region, dong, floors]);
    }
  }

  await run(`CREATE TABLE IF NOT EXISTS ip_subnets (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(100) NOT NULL,
    network VARCHAR(50) NOT NULL,
    prefix INT NOT NULL,
    gateway VARCHAR(50),
    dns VARCHAR(100),
    vlan VARCHAR(50),
    description TEXT,
    created_at DATETIME DEFAULT NOW()
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await run(`CREATE TABLE IF NOT EXISTS ip_assets (
    id INT AUTO_INCREMENT PRIMARY KEY,
    subnet_id INT,
    ip VARCHAR(50) NOT NULL UNIQUE,
    mac VARCHAR(50),
    hostname VARCHAR(255),
    user_name VARCHAR(100),
    dept VARCHAR(100),
    device_type VARCHAR(50),
    os VARCHAR(100),
    status VARCHAR(20) DEFAULT 'unused',
    nac_status TEXT,
    last_seen TEXT,
    location TEXT,
    description TEXT,
    tag_id INT,
    created_at DATETIME DEFAULT NOW(),
    updated_at DATETIME DEFAULT NOW()
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await run(`CREATE TABLE IF NOT EXISTS ip_tags (
    id INT AUTO_INCREMENT PRIMARY KEY,
    subnet_id INT,
    name VARCHAR(100) NOT NULL,
    color VARCHAR(20) NOT NULL DEFAULT '#3b82f6',
    created_at DATETIME DEFAULT NOW()
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await run(`CREATE TABLE IF NOT EXISTS ip_tag_ranges (
    id INT AUTO_INCREMENT PRIMARY KEY,
    tag_id INT NOT NULL,
    subnet_id INT NOT NULL,
    ip_start VARCHAR(50) NOT NULL,
    ip_end VARCHAR(50) NOT NULL,
    created_at DATETIME DEFAULT NOW()
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await run(`CREATE TABLE IF NOT EXISTS constructions (
    id INT AUTO_INCREMENT PRIMARY KEY, no INT, gubun VARCHAR(50), req_date VARCHAR(20),
    corp VARCHAR(100), dept VARCHAR(100), requester VARCHAR(100), work_name TEXT,
    loc_region VARCHAR(100), loc_dong VARCHAR(100), loc_floor VARCHAR(50), loc_detail TEXT,
    move_region VARCHAR(100), move_dong VARCHAR(100), move_floor VARCHAR(50), move_detail TEXT,
    demolish_region VARCHAR(100), demolish_dong VARCHAR(100), demolish_floor VARCHAR(50), demolish_detail TEXT,
    status VARCHAR(50), scheduled_date VARCHAR(20), deadline VARCHAR(20), complete_date VARCHAR(20),
    purchase_doc VARCHAR(255), payment_doc VARCHAR(255), related_doc VARCHAR(255),
    it_manager VARCHAR(100), worker VARCHAR(100), memo TEXT,
    group_id INT,
    created_at DATETIME DEFAULT NOW()
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await run(`CREATE TABLE IF NOT EXISTS firewall_requests (
    id INT AUTO_INCREMENT PRIMARY KEY,
    req_date VARCHAR(20), corp VARCHAR(100), dept VARCHAR(100), requester VARCHAR(100),
    status VARCHAR(50) DEFAULT '결재 대기중',
    title TEXT, worker VARCHAR(100), doc VARCHAR(255), memo TEXT,
    period_from VARCHAR(20), period_to VARCHAR(20),
    created_at DATETIME DEFAULT NOW(),
    updated_at DATETIME DEFAULT NOW()
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  // 기존 테이블에 컬럼 추가 (이미 있으면 무시)
  await pool.query("ALTER TABLE firewall_requests ADD COLUMN period_from VARCHAR(20)").catch(()=>{});
  await pool.query("ALTER TABLE firewall_requests ADD COLUMN period_to VARCHAR(20)").catch(()=>{});
  await pool.query("ALTER TABLE constructions ADD COLUMN scheduled_date VARCHAR(20)").catch(()=>{});
  await pool.query("ALTER TABLE constructions ADD COLUMN doc_url TEXT").catch(()=>{});

  // 그룹웨어 접수함: gw-collector가 찾은 품의를 사람이 검토 후 공사 이력으로 등록
  await run(`CREATE TABLE IF NOT EXISTS gw_inbox (
    id INT AUTO_INCREMENT PRIMARY KEY,
    doc_id INT NOT NULL UNIQUE, doc_no VARCHAR(50),
    data TEXT, items TEXT,
    status VARCHAR(20) NOT NULL DEFAULT 'pending',
    construction_id INT, decided_by VARCHAR(100), decided_at DATETIME,
    created_at DATETIME DEFAULT NOW()
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await pool.query("ALTER TABLE gw_inbox ADD COLUMN kind VARCHAR(20) NOT NULL DEFAULT 'construction'").catch(()=>{});

  // 앱 설정 (그룹웨어 수집 계정 등)
  await run(`CREATE TABLE IF NOT EXISTS app_settings (
    k VARCHAR(100) PRIMARY KEY, v TEXT,
    updated_at DATETIME DEFAULT NOW(), updated_by VARCHAR(100)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  // 그룹웨어 결재 진행 상황 (gw-collector가 갱신)
  await run(`CREATE TABLE IF NOT EXISTS gw_doc_status (
    doc_no VARCHAR(50) PRIMARY KEY,
    doc_id INT, title TEXT, form_name VARCHAR(100),
    status VARCHAR(20), status_label VARCHAR(20),
    step_done INT, step_total INT,
    current_signer VARCHAR(255), signers TEXT,
    decided_at VARCHAR(30), found TINYINT DEFAULT 1,
    checked_at DATETIME DEFAULT NOW()
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  // 방화벽 구성: 방화벽 장비(상위 방화벽으로 연결된 트리)와 각 방화벽 아래 대역
  await run(`CREATE TABLE IF NOT EXISTS fw_devices (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(100) NOT NULL, kind VARCHAR(30), vendor VARCHAR(50), mgmt_ip VARCHAR(100),
    parent_id INT, is_edge TINYINT DEFAULT 0,
    api_type VARCHAR(30), api_url VARCHAR(255), memo TEXT, sort INT DEFAULT 0,
    created_at DATETIME DEFAULT NOW()
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query("ALTER TABLE fw_devices ADD COLUMN api_client_id VARCHAR(255)").catch(()=>{});
  await pool.query("ALTER TABLE fw_devices ADD COLUMN api_secret TEXT").catch(()=>{});
  await pool.query("ALTER TABLE fw_devices ADD COLUMN api_insecure TINYINT DEFAULT 1").catch(()=>{});
  await pool.query("ALTER TABLE fw_devices ADD COLUMN api_opts TEXT").catch(()=>{});   // SNMP 등 비밀 아닌 연동 옵션(JSON)
  // 품의서 가져오기 요청 (앱 → gw-collector가 그룹웨어에서 문서를 읽어 결과를 돌려줌)
  await run(`CREATE TABLE IF NOT EXISTS gw_doc_fetch (
    id INT AUTO_INCREMENT PRIMARY KEY, doc_id INT NOT NULL, requested_by VARCHAR(100),
    state VARCHAR(20) DEFAULT 'requested', result MEDIUMTEXT, message TEXT,
    created_at DATETIME DEFAULT NOW(), finished_at DATETIME
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // 서버팜(Bluemax) 정책 대기열
  await run(`CREATE TABLE IF NOT EXISTS farm_fw_queue (
    id INT AUTO_INCREMENT PRIMARY KEY, device_id INT NOT NULL, op VARCHAR(20) DEFAULT 'add',
    rule_name VARCHAR(200), rule MEDIUMTEXT NOT NULL, position TEXT, fw_grp_id INT,
    status VARCHAR(20) DEFAULT 'pending', error TEXT, overlap MEDIUMTEXT,
    created_by VARCHAR(100), created_at DATETIME DEFAULT NOW(), applied_by VARCHAR(100), applied_at DATETIME
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query("UPDATE farm_fw_queue SET status='unknown', error='적용 중 서버가 재시작됨 — 장비 GUI에서 확인하세요' WHERE status='applying'").catch(()=>{});
  // 방화벽 정책 적용 묶음 (요청서 1건 또는 직접 입력 1건 = 묶음 1개)
  await run(`CREATE TABLE IF NOT EXISTS fw_batches (
    id INT AUTO_INCREMENT PRIMARY KEY, doc_no VARCHAR(100), doc_id VARCHAR(40), title VARCHAR(500),
    source MEDIUMTEXT, created_by VARCHAR(100), created_at DATETIME DEFAULT NOW(), closed TINYINT DEFAULT 0
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query("ALTER TABLE farm_fw_queue ADD COLUMN batch_id INT").catch(()=>{});
  // Azure 방화벽 정책 대기열: 입력해 둔 규칙을 서버가 순서대로 Azure에 반영
  await run(`CREATE TABLE IF NOT EXISTS azure_fw_queue (
    id INT AUTO_INCREMENT PRIMARY KEY,
    policy_id VARCHAR(500) NOT NULL, policy_name VARCHAR(200),
    rcg_name VARCHAR(200) NOT NULL, collection_name VARCHAR(200) NOT NULL,
    rule_type VARCHAR(20) NOT NULL, rule_name VARCHAR(200), rule TEXT NOT NULL,
    status VARCHAR(20) DEFAULT 'pending', error TEXT, job_id VARCHAR(40),
    created_by VARCHAR(100), created_at DATETIME DEFAULT NOW(),
    applied_by VARCHAR(100), applied_at DATETIME
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // 서버가 적용 도중 재시작됐으면 '확인 필요'로 표시 (Azure에는 반영됐을 수도 있음)
  await pool.query("ALTER TABLE azure_fw_queue ADD COLUMN overlap TEXT").catch(()=>{});
  await pool.query("ALTER TABLE azure_fw_queue MODIFY COLUMN overlap MEDIUMTEXT").catch(()=>{});
  await pool.query("ALTER TABLE azure_fw_queue ADD COLUMN op VARCHAR(20) DEFAULT 'add'").catch(()=>{});
  await pool.query("ALTER TABLE azure_fw_queue ADD COLUMN batch_id INT").catch(()=>{});   // add: 새 규칙 / merge: 기존 규칙에 포트 추가
  await pool.query("UPDATE azure_fw_queue SET status='unknown', error='적용 중 서버가 재시작됨 — Azure 포털에서 반영 여부를 확인하세요' WHERE status IN ('applying','waiting')").catch(()=>{});
  await run(`CREATE TABLE IF NOT EXISTS fw_networks (
    id INT AUTO_INCREMENT PRIMARY KEY,
    cidr VARCHAR(255) NOT NULL, name VARCHAR(100), fw_id INT, memo TEXT,
    created_at DATETIME DEFAULT NOW()
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  // 구매품의서 수신부서 의견 / 금액 총액
  for (const col of ['recv_opinion TEXT', 'amount_total BIGINT', 'amount_detail TEXT', 'recv_checked TINYINT DEFAULT 0'])
    await pool.query(`ALTER TABLE gw_doc_status ADD COLUMN ${col}`).catch(()=>{});

  await run(`CREATE TABLE IF NOT EXISTS construction_files (
    id INT AUTO_INCREMENT PRIMARY KEY,
    construction_id INT NOT NULL,
    file_type VARCHAR(50) NOT NULL,
    original_name VARCHAR(255) NOT NULL,
    filename VARCHAR(255) NOT NULL,
    file_size INT,
    group_id INT,
    created_at DATETIME DEFAULT NOW()
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await run(`CREATE TABLE IF NOT EXISTS net_devices (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    ip VARCHAR(50) DEFAULT '',
    snmp_community VARCHAR(100) NOT NULL DEFAULT 'public',
    snmp_port INT NOT NULL DEFAULT 161,
    location TEXT DEFAULT '',
    location_detail TEXT DEFAULT '',
    network_type VARCHAR(100) DEFAULT '',
    vendor VARCHAR(100) DEFAULT '',
    model VARCHAR(100) DEFAULT '',
    serial VARCHAR(100) DEFAULT '',
    mac VARCHAR(50) DEFAULT '',
    interfaces TEXT DEFAULT '[]',
    purchase_date VARCHAR(20) DEFAULT '',
    description TEXT DEFAULT '',
    created_at DATETIME DEFAULT NOW()
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await run(`CREATE TABLE IF NOT EXISTS conreq (
    id INT AUTO_INCREMENT PRIMARY KEY,
    requester VARCHAR(100) NOT NULL,
    dept VARCHAR(100) NOT NULL,
    title TEXT NOT NULL,
    due_date VARCHAR(20),
    location TEXT,
    qty_office INT DEFAULT 0,
    qty_field INT DEFAULT 0,
    qty_device INT DEFAULT 0,
    qty_phone INT DEFAULT 0,
    memo TEXT,
    status VARCHAR(20) DEFAULT '대기중',
    pins LONGTEXT,
    floor_img LONGTEXT,
    req_date DATE DEFAULT (CURDATE()),
    created_at DATETIME DEFAULT NOW()
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await run(`CREATE TABLE IF NOT EXISTS incidents (
    id INT AUTO_INCREMENT PRIMARY KEY,
    no INT,
    category VARCHAR(100),
    summary TEXT,
    inc_date VARCHAR(20),
    region VARCHAR(100),
    location TEXT,
    reporter VARCHAR(100),
    start_time VARCHAR(10),
    end_time VARCHAR(10),
    duration_min INT,
    content LONGTEXT,
    action LONGTEXT,
    cause LONGTEXT,
    memo TEXT,
    level INT DEFAULT 3,
    created_at DATETIME DEFAULT NOW(),
    updated_at DATETIME DEFAULT NOW()
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  console.log('DB 초기화 완료');
}


function saveDB() { /* MariaDB - no-op */ }

const FIELD_LABELS = {
  'gubun':'구분','req_date':'요청일','corp':'법인','dept':'부서','requester':'요청자','work_name':'공사명',
  'loc_region':'작업지역','loc_dong':'작업동','loc_floor':'작업층','loc_detail':'작업 상세위치',
  'move_region':'공사위치지역','move_dong':'공사위치동','move_floor':'공사위치층','move_detail':'공사위치 상세',
  'demolish_region':'철거지역','demolish_dong':'철거동','demolish_floor':'철거층','demolish_detail':'철거 상세',
  'status':'상태','scheduled_date':'공사예정일','deadline':'기한일','complete_date':'완료일',
  'purchase_doc':'구매품의서','payment_doc':'지출품의서','related_doc':'연관품의서',
  'it_manager':'IT담당자','worker':'작업자','memo':'메모','doc_url':'품의서 URL'
};

async function recordHistory(constructionId, action, changedBy, diff) {
  await dbRun(`INSERT INTO history (construction_id, action, changed_by, diff) VALUES (?,?,?,?)`,
    [constructionId, action, changedBy || '시스템', JSON.stringify(diff)]);
}

function diffRecords(before, after) {
  const changes = [];
  for (const k of Object.keys(FIELD_LABELS)) {
    const bv = (before[k] ?? '').toString().trim();
    const av = (after[k] ?? '').toString().trim();
    if (bv !== av) changes.push({ field: k, label: FIELD_LABELS[k], before: bv, after: av });
  }
  return changes;
}

function s(v) { return (v === undefined || v === null) ? '' : String(v).trim(); }

async function queryAll(sql, params = []) {
  try {
    const [rows] = await pool.query(sql, params);
    return rows;
  } catch(e) {
    // 연결 끊김 오류 시 1회 재시도
    if (e.code === 'ECONNRESET' || e.code === 'PROTOCOL_CONNECTION_LOST' || e.code === 'ECONNREFUSED') {
      console.warn('[DB] 연결 재시도:', e.code);
      const [rows] = await pool.query(sql, params);
      return rows;
    }
    throw e;
  }
}

async function queryOne(sql, params = []) {
  const rows = await queryAll(sql, params);
  return rows[0] || null;
}

async function dbRun(sql, params = []) {
  try {
    const [result] = await pool.query(sql, params);
    return result;
  } catch(e) {
    if (e.code === 'ECONNRESET' || e.code === 'PROTOCOL_CONNECTION_LOST' || e.code === 'ECONNREFUSED') {
      console.warn('[DB] 연결 재시도:', e.code);
      const [result] = await pool.query(sql, params);
      return result;
    }
    throw e;
  }
}

// IP 범위 유틸
function ipToInt(ip) {
  return ip.split('.').reduce((acc, oct) => (acc << 8) + parseInt(oct), 0) >>> 0;
}

function isIpInRange(ip, start, end) {
  const i = ipToInt(ip), s = ipToInt(start), e = ipToInt(end);
  return i >= s && i <= e;
}



// DXF 좌표 기반 핀 재매핑
async function remapCablesToNewDxf(floorplanId, oldFp, newCoords) {
  const cables = await queryAll('SELECT * FROM cables WHERE floorplan_id=?', [floorplanId]);
  if (!cables.length) return;

  const oldW = (oldFp.dxf_maxx || 1) - (oldFp.dxf_minx || 0);
  const oldH = (oldFp.dxf_maxy || 1) - (oldFp.dxf_miny || 0);
  const newW = newCoords.maxx - newCoords.minx;
  const newH = newCoords.maxy - newCoords.miny;

  let remapped = 0;
  for (const cable of cables) {
    if (cable.dxf_x !== null && cable.dxf_x !== undefined) {
      // DXF 실제 좌표로 새 도면에서 비율 재계산
      const newX = (cable.dxf_x - newCoords.minx) / newW;
      const newY = 1 - ((cable.dxf_y - newCoords.miny) / newH); // Y축 반전
      await dbRun('UPDATE cables SET x=?, y=? WHERE id=?', [newX, newY, cable.id]);
      remapped++;
    }
  }
  console.log(`핀 재매핑 완료: ${remapped}/${cables.length}개`);
}



// ── 공사 이력 API ──────────────────────────────────────────

app.get('/api/constructions', authMiddleware, async (req, res) => {
  const { search, gubun, status, corp } = req.query;
  let sql = 'SELECT * FROM constructions WHERE 1=1';
  const params = [];
  if (search) {
    // 쉼표로 OR 그룹 분리, 스페이스로 AND 키워드 분리
    const colList = ['work_name','requester','dept','loc_region','loc_dong','loc_floor','loc_detail','worker','it_manager','purchase_doc','payment_doc','related_doc'];
    const orGroups = search.split(',').map(s => s.trim()).filter(Boolean);
    const orClauses = [];
    for (const group of orGroups) {
      const keywords = group.split(/\s+/).filter(Boolean);
      const andClauses = keywords.map(() =>
        '(' + colList.map(c => `TRIM(${c}) LIKE ?`).join(' OR ') + ')'
      );
      orClauses.push('(' + andClauses.join(' AND ') + ')');
      for (const kw of keywords) {
        colList.forEach(() => params.push(`%${kw}%`));
      }
    }
    if (orClauses.length) sql += ' AND (' + orClauses.join(' OR ') + ')';
  }
  if (gubun && gubun !== '전체') {
    const gubuns = gubun.split(',').map(g => g.trim()).filter(Boolean);
    if (gubuns.length === 1) {
      sql += ' AND gubun = ?'; params.push(gubuns[0]);
    } else if (gubuns.length > 1) {
      sql += ` AND gubun IN (${gubuns.map(() => '?').join(',')})`;
      params.push(...gubuns);
    }
  }
  if (status && status !== '전체') { sql += ' AND status = ?'; params.push(status); }
  if (corp && corp !== '전체') { sql += ' AND corp = ?'; params.push(corp); }
  sql += ' ORDER BY id DESC';
  const raw = await queryAll(sql, params);
  // group_id별로 자동 색상 부여 (이름/색 설정 없이)
  const GROUP_COLORS = ['#6366f1','#10b981','#f59e0b','#ec4899','#06b6d4','#84cc16','#f97316','#8b5cf6'];
  const gids = [...new Set(raw.filter(r => r.group_id).map(r => r.group_id))];
  const gColorMap = {};
  gids.forEach((gid, i) => { gColorMap[gid] = GROUP_COLORS[i % GROUP_COLORS.length]; });
  res.json(raw.map(r => ({
    ...r,
    group_color: r.group_id ? gColorMap[r.group_id] : null
  })));
});

// ── 방화벽 구성 API (방화벽 장비 / 대역) ──────────────────────────────
const FW_DEV_COLS = ['name', 'kind', 'vendor', 'mgmt_ip', 'parent_id', 'is_edge', 'api_type', 'api_url', 'memo', 'sort'];
// API 비밀값은 화면으로 내보내지 않음 (등록 여부만)
function fwDevPublic(d) {
  const { api_secret, api_opts, ...rest } = d;
  let opts = null; try { opts = api_opts ? JSON.parse(api_opts) : null; } catch (e) {}
  return { ...rest, api_opts: opts, api_has_secret: !!api_secret || !!opts?.net_device_id };
}
// API 계정(Client ID/Secret)은 관리자만 변경. Secret은 비워 두면 기존 값 유지
async function saveFwApiCreds(id, body, user) {
  if (user?.role !== 'admin' || !body) return;
  if (body.api_type === 'SNMP' && body.snmp) {
    // SNMP: 옵션은 api_opts(JSON), community / v3 키는 암호화해서 api_secret(JSON)에
    const o = body.snmp, opts = {
      net_device_id: o.net_device_id ? parseInt(o.net_device_id, 10) : null,
      host: s(o.host), port: parseInt(o.port, 10) || 161, version: o.version === '3' ? '3' : '2c',
      auth_proto: s(o.auth_proto) || 'sha', priv_proto: s(o.priv_proto) || 'aes', level: s(o.level) || 'authPriv',
      vrfs: s(o.vrfs),
    };
    let old = {};
    const cur = await queryOne('SELECT api_secret FROM fw_devices WHERE id=?', [id]);
    try { old = cur?.api_secret ? JSON.parse(decryptText(cur.api_secret)) : {}; } catch (e) { old = {}; }
    const sec = { community: s(o.community) || old.community || '', auth_key: s(o.auth_key) || old.auth_key || '', priv_key: s(o.priv_key) || old.priv_key || '' };
    const hasSecret = opts.net_device_id || sec.community || sec.auth_key;
    await dbRun('UPDATE fw_devices SET api_client_id=?, api_opts=?, api_secret=? WHERE id=?', [opts.version === '3' ? s(o.user) : '', JSON.stringify(opts), hasSecret ? encryptText(JSON.stringify(sec)) : null, id]);
    return;
  }
  if (body.api_client_id === undefined) return;
  const sets = ['api_client_id=?', 'api_insecure=?'], vals = [s(body.api_client_id), body.api_insecure === false || body.api_insecure === 0 ? 0 : 1];
  if (body.api_secret_clear) sets.push('api_secret=NULL');
  else if (s(body.api_secret)) { sets.push('api_secret=?'); vals.push(encryptText(s(body.api_secret))); }
  await dbRun(`UPDATE fw_devices SET ${sets.join(',')} WHERE id=?`, [...vals, id]);
  bluemax.forget(id, { session: true });
}
const FW_NET_COLS = ['cidr', 'name', 'fw_id', 'memo'];
const fwVal = (c, v) => ['parent_id', 'fw_id', 'sort'].includes(c) ? (v === '' || v == null ? null : parseInt(v, 10)) : c === 'is_edge' ? (v ? 1 : 0) : s(v);

app.get('/api/fw-config', authMiddleware, async (req, res) => {
  try {
    res.json({
      devices: (await queryAll('SELECT * FROM fw_devices ORDER BY sort, id')).map(fwDevPublic),
      networks: await queryAll('SELECT * FROM fw_networks ORDER BY fw_id, id'),
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/fw-devices', authMiddleware, requireWrite, async (req, res) => {
  try {
    if (!s(req.body?.name)) return res.status(400).json({ error: '방화벽 이름이 필요합니다' });
    const r = await dbRun(`INSERT INTO fw_devices (${FW_DEV_COLS.join(',')}) VALUES (${FW_DEV_COLS.map(() => '?').join(',')})`, FW_DEV_COLS.map(c => fwVal(c, req.body[c])));
    await saveFwApiCreds(r.insertId, req.body, req.user);
    res.json({ id: r.insertId });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.put('/api/fw-devices/:id', authMiddleware, requireWrite, async (req, res) => {
  try {
    if (String(req.body?.parent_id) === String(req.params.id)) return res.status(400).json({ error: '자기 자신을 상위 방화벽으로 지정할 수 없습니다' });
    await dbRun(`UPDATE fw_devices SET ${FW_DEV_COLS.map(c => c + '=?').join(',')} WHERE id=?`, [...FW_DEV_COLS.map(c => fwVal(c, req.body[c])), req.params.id]);
    await saveFwApiCreds(req.params.id, req.body, req.user);
    bluemax.forget(req.params.id, { session: true });
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.delete('/api/fw-devices/:id', authMiddleware, requireWrite, async (req, res) => {
  try {
    await dbRun('UPDATE fw_devices SET parent_id=NULL WHERE parent_id=?', [req.params.id]);
    await dbRun('UPDATE fw_networks SET fw_id=NULL WHERE fw_id=?', [req.params.id]);
    await dbRun('DELETE FROM fw_devices WHERE id=?', [req.params.id]);
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/fw-networks', authMiddleware, requireWrite, async (req, res) => {
  try {
    if (!s(req.body?.cidr)) return res.status(400).json({ error: '대역(IP/CIDR/도메인)이 필요합니다' });
    const r = await dbRun(`INSERT INTO fw_networks (${FW_NET_COLS.join(',')}) VALUES (?,?,?,?)`, FW_NET_COLS.map(c => fwVal(c, req.body[c])));
    res.json({ id: r.insertId });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.put('/api/fw-networks/:id', authMiddleware, requireWrite, async (req, res) => {
  try {
    await dbRun(`UPDATE fw_networks SET ${FW_NET_COLS.map(c => c + '=?').join(',')} WHERE id=?`, [...FW_NET_COLS.map(c => fwVal(c, req.body[c])), req.params.id]);
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
// 선택한 대역 일괄 삭제
app.post('/api/fw-networks/bulk-delete', authMiddleware, requireWrite, async (req, res) => {
  try {
    const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(x => parseInt(x, 10)).filter(Number.isInteger);
    if (!ids.length) return res.status(400).json({ error: '삭제할 대역을 선택하세요' });
    const r = await dbRun(`DELETE FROM fw_networks WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
    res.json({ deleted: r.affectedRows });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.delete('/api/fw-networks/:id', authMiddleware, requireWrite, async (req, res) => {
  try { await dbRun('DELETE FROM fw_networks WHERE id=?', [req.params.id]); res.json({ success: true }); }
  catch(e) { res.status(500).json({ error: e.message }); }
});


// ── Azure Firewall Policy (서비스 주체로 ARM REST API 호출) ───────────────
// 설정: app_settings 'azure_fw' = { tenant_id, client_id, secret(암호화) }
// 규칙 추가 = 규칙 컬렉션 그룹(RCG) GET → 규칙 추가 → PUT(If-Match etag) → 비동기 작업 완료까지 대기
const AZ_LOGIN = (process.env.AZURE_LOGIN_URL || 'https://login.microsoftonline.com').replace(/\/+$/, '');
const AZ_ARM = (process.env.AZURE_ARM_URL || 'https://management.azure.com').replace(/\/+$/, '');
const AZ_API = process.env.AZURE_NETWORK_API_VERSION || '2023-11-01';
const azure = (() => {
  let tok = null;   // { key, token, exp }
  const cache = new Map();
  async function cfg() {
    const row = await getSetting('azure_fw');
    let c = {}; try { c = row?.v ? JSON.parse(row.v) : {}; } catch (e) {}
    if (!c.tenant_id || !c.client_id || !c.secret) throw new Error('Azure 연결 정보가 저장되지 않았습니다 — Azure 정책 탭의 🔑 Azure 연결에서 테넌트 ID·클라이언트 ID·클라이언트 암호를 모두 넣고 저장하세요');
    return { ...c, secret: decryptText(c.secret) };
  }
  async function token() {
    const c = await cfg(), key = c.tenant_id + '|' + c.client_id + '|' + c.secret.length;
    if (tok && tok.key === key && Date.now() < tok.exp - 120e3) return tok.token;
    const r = await fetch(`${AZ_LOGIN}/${encodeURIComponent(c.tenant_id)}/oauth2/v2.0/token`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: c.client_id, client_secret: c.secret, scope: AZ_ARM.replace(/^http:/, 'https:') + '/.default' }),
    }).catch(e => { throw new Error('Azure 로그인 서버 연결 실패: ' + (e.cause?.code || e.message)); });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) throw new Error('Azure 로그인 실패: ' + (j.error_description || j.error || r.status).toString().split('\n')[0].slice(0, 300));
    tok = { key, token: j.access_token, exp: Date.now() + (+j.expires_in || 3600) * 1000 };
    return tok.token;
  }
  async function req(method, pathOrUrl, { body, headers = {}, raw = false } = {}) {
    const url = /^https?:/.test(pathOrUrl) ? pathOrUrl : AZ_ARM + pathOrUrl;
    const r = await fetch(url, {
      method, headers: { Authorization: 'Bearer ' + await token(), 'Content-Type': 'application/json', ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }).catch(e => { throw new Error('Azure 연결 실패: ' + (e.cause?.code || e.message)); });
    const text = await r.text(); let j = null; try { j = text ? JSON.parse(text) : null; } catch (e) {}
    if (raw) return { status: r.status, json: j, headers: r.headers };
    if (!r.ok) { const e = new Error(`Azure ${r.status}: ${j?.error?.message || j?.error?.code || text.slice(0, 300)}`); e.status = r.status; e.code = j?.error?.code; throw e; }
    return j;
  }
  async function listAll(path) {   // nextLink 따라가며 전부
    const out = []; let url = path;
    for (let i = 0; url && i < 50; i++) { const j = await req('GET', url); out.push(...(j?.value || [])); url = j?.nextLink || null; }
    return out;
  }
  async function cached(key, ttl, fn) {
    const c = cache.get(key); if (c && Date.now() - c.at < ttl) return c.data;
    const data = await fn(); cache.set(key, { at: Date.now(), data }); return data;
  }
  const clear = () => { cache.clear(); tok = null; };
  return { cfg, token, req, listAll, cached, clear };
})();
const azSub = id => (String(id).match(/\/subscriptions\/([^/]+)/i) || [])[1];
const azRg = id => (String(id).match(/\/resourceGroups\/([^/]+)/i) || [])[1];
const azVer = `api-version=${AZ_API}`;

// 연결 정보 (관리자)
app.get('/api/azure/settings', authMiddleware, requireAdmin, async (req, res) => {
  const row = await getSetting('azure_fw');
  let c = {}; try { c = row?.v ? JSON.parse(row.v) : {}; } catch (e) {}
  res.json({ tenant_id: c.tenant_id || '', client_id: c.client_id || '', has_secret: !!c.secret, updated_at: row?.updated_at, updated_by: row?.updated_by });
});
app.put('/api/azure/settings', authMiddleware, requireAdmin, async (req, res) => {
  try {
    const row = await getSetting('azure_fw');
    let c = {}; try { c = row?.v ? JSON.parse(row.v) : {}; } catch (e) {}
    c.tenant_id = s(req.body?.tenant_id); c.client_id = s(req.body?.client_id);
    if (req.body?.secret_clear) delete c.secret; else if (s(req.body?.secret)) c.secret = encryptText(s(req.body.secret));
    await setSetting('azure_fw', JSON.stringify(c), req.user?.name || req.user?.username);
    azure.clear();
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/azure/test', authMiddleware, requireAdmin, async (req, res) => {
  try {
    azure.clear();
    const subs = await azure.listAll('/subscriptions?api-version=2022-12-01');
    res.json({ ok: true, subscriptions: subs.map(x => ({ id: x.subscriptionId, name: x.displayName, state: x.state })) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// 방화벽 정책 목록 (권한 있는 모든 구독)
app.get('/api/azure/policies', authMiddleware, requireWrite, async (req, res) => {
  try {
    if (req.query.refresh) azure.clear();
    const list = await azure.cached('policies', 600e3, async () => {
      const subs = await azure.listAll('/subscriptions?api-version=2022-12-01');
      const out = [];
      for (const sub of subs) {
        try {
          for (const p of await azure.listAll(`/subscriptions/${sub.subscriptionId}/providers/Microsoft.Network/firewallPolicies?${azVer}`))
            out.push({ id: p.id, name: p.name, resource_group: azRg(p.id), location: p.location, subscription: sub.displayName, subscription_id: sub.subscriptionId, sku: p.properties?.sku?.tier || '' });
        } catch (e) { out.push({ error: `${sub.displayName}: ${e.message}` }); }
      }
      return out;
    });
    res.json(list);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// 규칙 컬렉션 그룹·컬렉션 (선택한 정책)
function azSummarizeRcg(g) {
  return {
    name: g.name, priority: g.properties?.priority, state: g.properties?.provisioningState,
    collections: (g.properties?.ruleCollections || []).map(c => {
      const types = [...new Set((c.rules || []).map(r => r.ruleType))];
      return {
        name: c.name, priority: c.priority, kind: c.ruleCollectionType === 'FirewallPolicyNatRuleCollection' ? 'nat' : 'filter',
        action: c.action?.type || '', rule_count: (c.rules || []).length,
        rule_type: types.length === 1 ? (types[0] === 'ApplicationRule' ? 'application' : types[0] === 'NetworkRule' ? 'network' : types[0]) : types.length ? 'mixed' : '',
        rule_names: (c.rules || []).map(r => r.name),
      };
    }).sort((a, b) => (a.priority || 0) - (b.priority || 0)),
  };
}
app.get('/api/azure/rcgs', authMiddleware, requireWrite, async (req, res) => {
  try {
    const pid = s(req.query.policy); if (!/\/firewallPolicies\//i.test(pid)) return res.status(400).json({ error: '정책을 선택하세요' });
    if (req.query.refresh) azure.clear();
    const list = (await azRcgRaw(pid)).map(azSummarizeRcg).sort((a, b) => (a.priority || 0) - (b.priority || 0));
    res.json(list);
  } catch (e) { res.status(400).json({ error: e.message }); }
});
// IP 그룹 (정책과 같은 구독)
app.get('/api/azure/ipgroups', authMiddleware, requireWrite, async (req, res) => {
  try {
    const sub = azSub(req.query.policy); if (!sub) return res.status(400).json({ error: '정책을 선택하세요' });
    const list = await azure.cached('ipg:' + sub, 600e3, async () => (await azure.listAll(`/subscriptions/${sub}/providers/Microsoft.Network/ipGroups?${azVer}`))
      .map(g => ({ id: g.id, name: g.name, resource_group: azRg(g.id), count: (g.properties?.ipAddresses || []).length, sample: (g.properties?.ipAddresses || []).slice(0, 5), ips: (g.properties?.ipAddresses || []).slice(0, 5000) })));
    res.json(list);
  } catch (e) { res.status(400).json({ error: e.message }); }
});
// 서비스 태그 (정책 위치 기준)
app.get('/api/azure/servicetags', authMiddleware, requireWrite, async (req, res) => {
  try {
    const sub = azSub(req.query.policy), loc = s(req.query.location) || 'koreacentral';
    if (!sub) return res.status(400).json({ error: '정책을 선택하세요' });
    const list = await azure.cached('tags:' + sub + loc, 86400e3, async () => {
      const j = await azure.req('GET', `/subscriptions/${sub}/providers/Microsoft.Network/locations/${loc}/serviceTags?${azVer}`);
      return [...new Set((j?.values || []).map(v => v.name))].sort();
    });
    res.json(list);
  } catch (e) { res.status(400).json({ error: e.message }); }
});


// ── 겹치는 규칙 찾기 ─────────────────────────────────────────
const azRcgRaw = pid => azure.cached('rcgraw:' + pid, 120e3, () => azure.listAll(`${pid}/ruleCollectionGroups?${azVer}`));
const azIpGroupMap = sub => azure.cached('ipgfull:' + sub, 600e3, async () => {
  const m = {};
  for (const g of await azure.listAll(`/subscriptions/${sub}/providers/Microsoft.Network/ipGroups?${azVer}`)) m[g.id.toLowerCase()] = { name: g.name, ips: g.properties?.ipAddresses || [] };
  return m;
});
const azIp2n = ip => { const p = String(ip).split('.'); if (p.length !== 4 || p.some(x => !/^\d{1,3}$/.test(x) || +x > 255)) return null; return ((+p[0] << 24) >>> 0) + (+p[1] << 16) + (+p[2] << 8) + (+p[3]); };
// 주소 문자열 → 토큰: {any} | {r:[from,to]} | {s:'종류:값'}
function azAddrTok(v, kind) {
  const x = String(v).trim();
  if (x === '*' || /^any$/i.test(x) || x === '0.0.0.0/0') return { any: true, t: x };
  let m = x.match(/^(\d+\.\d+\.\d+\.\d+)\/(\d{1,2})$/);
  if (m) { const n = azIp2n(m[1]), b = +m[2]; if (n != null && b <= 32) { const size = 2 ** (32 - b), f = Math.floor(n / size) * size; return { r: [f, f + size - 1], t: x }; } }
  m = x.match(/^(\d+\.\d+\.\d+\.\d+)\s*-\s*(\d+\.\d+\.\d+\.\d+)$/);
  if (m) { const a = azIp2n(m[1]), b = azIp2n(m[2]); if (a != null && b != null) return { r: [Math.min(a, b), Math.max(a, b)], t: x }; }
  const n = azIp2n(x); if (n != null) return { r: [n, n], t: x };
  return { s: (kind || 'tag') + ':' + x.toLowerCase(), t: x };
}
// 와일드카드 FQDN: '*.sap.com' ⊇ 'a.sap.com'
const azWildIn = (a, b) => { if (a === b) return true; const [ka, va] = a.split(/:(.*)/), [kb, vb] = b.split(/:(.*)/); if (ka !== kb) return false; if (vb === '*') return true; return vb.startsWith('*.') && va.endsWith(vb.slice(1)); };
function azMerge(rs) { const s = rs.slice().sort((a, b) => a[0] - b[0]), o = []; for (const r of s) { const l = o[o.length - 1]; if (l && r[0] <= l[1] + 1) l[1] = Math.max(l[1], r[1]); else o.push([...r]); } return o; }
// 집합 비교: 교집합 있는지 / a ⊆ b 인지
// 범위 → 보기 좋은 글자 (IP: 단일/CIDR/a-b, 포트: n 또는 n-m)
const azN2ip = n => [24, 16, 8, 0].map(sh => Math.floor(n / 2 ** sh) % 256).join('.');
function azFmtRange(f, to, kind) {
  if (kind === 'port') return f === to ? String(f) : `${f}-${to}`;
  if (f === to) return azN2ip(f);
  const size = to - f + 1, bits = 32 - Math.log2(size);
  if (Number.isInteger(bits) && f % size === 0) return `${azN2ip(f)}/${bits}`;
  return `${azN2ip(f)}-${azN2ip(to)}`;
}
// 집합 비교: 교집합(실제로 겹치는 부분) / a ⊆ b 인지
function azSetCmp(A, B, kind) {
  const anyA = A.some(x => x.any), anyB = B.some(x => x.any);
  const rA = A.filter(x => x.r).map(x => x.r), rB = azMerge(B.filter(x => x.r).map(x => x.r));
  const sA = A.filter(x => x.s).map(x => x.s), sB = B.filter(x => x.s).map(x => x.s);
  const hits = [];
  if (anyA && anyB) hits.push('*');
  else if (anyA || anyB) hits.push(...(anyA ? B : A).map(x => x.t));   // 한쪽이 *면 다른 쪽 전체가 겹침
  else {
    for (const ra of azMerge(rA)) for (const rb of rB) { const f = Math.max(ra[0], rb[0]), to = Math.min(ra[1], rb[1]); if (f <= to) hits.push(azFmtRange(f, to, kind)); }
    for (const a of A.filter(x => x.s)) for (const b of B.filter(x => x.s)) {
      if (azWildIn(a.s, b.s)) hits.push(a.t); else if (azWildIn(b.s, a.s)) hits.push(b.t);
    }
  }
  const subset = anyB || (!anyA && rA.every(a => rB.some(b => b[0] <= a[0] && a[1] <= b[1])) && sA.every(a => sB.some(b => azWildIn(a, b))));
  return { inter: hits.length > 0, subset, hits: [...new Set(hits)] };
}
const AZ_PROTO_ALL = ['TCP', 'UDP', 'ICMP'];
function azPortToks(ports) { return (ports || []).map(p => { if (p === '*') return { any: true, t: '*' }; const m = String(p).match(/^(\d+)(?:-(\d+))?$/); return m ? { r: [+m[1], +(m[2] || m[1])], t: p } : { s: 'p:' + p, t: p }; }); }
// 규칙 → 비교용 차원들
function azDims(rule, ipg) {
  const grp = ids => (ids || []).flatMap(id => (ipg[String(id).toLowerCase()]?.ips || [`ipgroup:${String(id).split('/').pop()}`]).map(v => azAddrTok(v, 'ipgroup')));
  const src = [...(rule.sourceAddresses || []).map(v => azAddrTok(v)), ...grp(rule.sourceIpGroups)];
  if (rule.ruleType === 'NetworkRule') {
    const protos = [...new Set((rule.ipProtocols || []).flatMap(p => /^any$/i.test(p) ? AZ_PROTO_ALL : [String(p).toUpperCase()]))];
    const icmpOnly = protos.length === 1 && protos[0] === 'ICMP';
    return { type: 'network', src, dst: [...(rule.destinationAddresses || []).map(v => azAddrTok(v)), ...grp(rule.destinationIpGroups), ...(rule.destinationFqdns || []).map(v => azAddrTok(v, 'fqdn'))],
      proto: protos.map(p => ({ s: 'proto:' + p, t: p })), port: icmpOnly ? [{ any: true, t: '*' }] : azPortToks(rule.destinationPorts) };
  }
  return { type: 'application', src,
    dst: [...(rule.targetFqdns || []).map(v => ({ s: 'fqdn:' + String(v).toLowerCase(), t: v })), ...(rule.targetUrls || []).map(v => ({ s: 'url:' + String(v).toLowerCase(), t: v })),
      ...(rule.fqdnTags || []).map(v => ({ s: 'fqdntag:' + String(v).toLowerCase(), t: v })), ...(rule.webCategories || []).map(v => ({ s: 'webcat:' + String(v).toLowerCase(), t: v }))],
    proto: (rule.protocols || []).map(p => ({ s: `ap:${String(p.protocolType).toLowerCase()}:${p.port}`, t: `${p.protocolType}:${p.port}` })), port: [{ any: true, t: '*' }] };
}
function azCompare(newD, oldD) {
  if (newD.type !== oldD.type) return null;
  const keys = ['src', 'dst', 'proto', 'port'], r = {};
  for (const k of keys) { const kind = k === 'port' ? 'port' : 'ip'; const a = azSetCmp(newD[k], oldD[k], kind); if (!a.inter) return null; r[k] = { ...a, back: azSetCmp(oldD[k], newD[k], kind).subset }; }
  const newInOld = keys.every(k => r[k].subset), oldInNew = keys.every(k => r[k].back);
  return { relation: newInOld && oldInNew ? 'same' : newInOld ? 'covered' : oldInNew ? 'covers' : 'partial',
    detail: { src: r.src.hits.slice(0, 20), dst: r.dst.hits.slice(0, 20), proto: r.proto.hits, ports: newD.type === 'network' ? r.port.hits.slice(0, 20) : [],
      svc: [...r.proto.hits, ...(newD.type === 'network' ? r.port.hits : [])].slice(0, 20) } };
}
// 기존 규칙 요약 (화면에 '어떤 규칙에 걸리는지' 보여주기용)
function azRuleBrief(r) {
  const g = ids => (ids || []).map(x => '📦 ' + String(x).split('/').pop());
  if (r.ruleType === 'NetworkRule') return { type: 'network', desc: r.description || '',
    src: [...(r.sourceAddresses || []), ...g(r.sourceIpGroups)].slice(0, 30), dst: [...(r.destinationAddresses || []), ...g(r.destinationIpGroups), ...(r.destinationFqdns || [])].slice(0, 30),
    proto: r.ipProtocols || [], ports: (r.destinationPorts || []).slice(0, 30) };
  return { type: 'application', desc: r.description || '', src: [...(r.sourceAddresses || []), ...g(r.sourceIpGroups)].slice(0, 30),
    dst: [...(r.targetFqdns || []), ...(r.targetUrls || []), ...(r.fqdnTags || []), ...(r.webCategories || [])].slice(0, 30), proto: (r.protocols || []).map(p => `${p.protocolType}:${p.port}`), ports: [] };
}
// 규칙을 화면에 보이는 값 단위로 나누고, 각 값이 상대 규칙과 겹치는지 표시
function azRuleView(rule, ipg) {
  const ipgName = id => '📦 ' + (ipg[String(id).toLowerCase()]?.name || String(id).split('/').pop());
  const ipgToks = id => (ipg[String(id).toLowerCase()]?.ips || [`ipgroup:${String(id).split('/').pop()}`]).map(v => azAddrTok(v, 'ipgroup'));
  const src = [...(rule.sourceAddresses || []).map(v => ({ v, toks: [azAddrTok(v)] })), ...(rule.sourceIpGroups || []).map(id => ({ v: ipgName(id), toks: ipgToks(id), ips: (ipg[String(id).toLowerCase()]?.ips || []).slice(0, 8) }))];
  if (rule.ruleType === 'NetworkRule') {
    const protos = rule.ipProtocols || [];
    return { type: 'network', desc: rule.description || '', src,
      dst: [...(rule.destinationAddresses || []).map(v => ({ v, toks: [azAddrTok(v)] })), ...(rule.destinationIpGroups || []).map(id => ({ v: ipgName(id), toks: ipgToks(id), ips: (ipg[String(id).toLowerCase()]?.ips || []).slice(0, 8) })), ...(rule.destinationFqdns || []).map(v => ({ v, toks: [azAddrTok(v, 'fqdn')] }))],
      proto: protos.map(p => ({ v: p, toks: (/^any$/i.test(p) ? AZ_PROTO_ALL : [String(p).toUpperCase()]).map(x => ({ s: 'proto:' + x, t: x })) })),
      port: (protos.length === 1 && /^icmp$/i.test(protos[0])) ? [{ v: '(ICMP)', toks: [{ any: true, t: '*' }] }] : (rule.destinationPorts || []).map(v => ({ v, toks: azPortToks([v]) })) };
  }
  return { type: 'application', desc: rule.description || '', src,
    dst: [...(rule.targetFqdns || []).map(v => ({ v, toks: [{ s: 'fqdn:' + String(v).toLowerCase(), t: v }] })), ...(rule.targetUrls || []).map(v => ({ v, toks: [{ s: 'url:' + String(v).toLowerCase(), t: v }] })),
      ...(rule.fqdnTags || []).map(v => ({ v: '🏷 ' + v, toks: [{ s: 'fqdntag:' + String(v).toLowerCase(), t: v }] })), ...(rule.webCategories || []).map(v => ({ v: '🗂 ' + v, toks: [{ s: 'webcat:' + String(v).toLowerCase(), t: v }] }))],
    proto: (rule.protocols || []).map(p => ({ v: `${p.protocolType}:${p.port}`, toks: [{ s: `ap:${String(p.protocolType).toLowerCase()}:${p.port}`, t: `${p.protocolType}:${p.port}` }] })), port: [] };
}
function azMark(view, otherDims) {
  const m = (list, k) => list.slice(0, 40).map(x => ({ v: x.v, hit: azSetCmp(x.toks, otherDims[k], k === 'port' ? 'port' : 'ip').inter, ...(x.ips ? { ips: x.ips } : {}) }));
  return { type: view.type, desc: view.desc, src: m(view.src, 'src'), dst: m(view.dst, 'dst'), proto: m(view.proto, 'proto'), ports: m(view.port, 'port') };
}
async function azFindOverlaps(policyId, rule, excludeQueueId) {
  const sub = azSub(policyId);
  const [rcgs, ipg] = await Promise.all([azRcgRaw(policyId), azIpGroupMap(sub).catch(() => ({}))]);
  const nd = azDims(rule, ipg), nv = azRuleView(rule, ipg), out = [];
  const views = (r, od) => ({ existing: azMark(azRuleView(r, ipg), nd), mine: azMark(nv, od) });
  for (const g of rcgs) for (const c of g.properties?.ruleCollections || []) {
    if (c.ruleCollectionType === 'FirewallPolicyNatRuleCollection') continue;
    for (const r of c.rules || []) {
      const od = azDims(r, ipg), cmp = azCompare(nd, od);
      if (cmp) out.push({ where: 'azure', ...views(r, od), rcg: g.name, rcg_priority: g.properties?.priority, collection: c.name, collection_priority: c.priority, action: c.action?.type || '', rule: r.name, ...cmp });
    }
  }
  const qs = await queryAll("SELECT id, rcg_name, collection_name, rule FROM azure_fw_queue WHERE policy_id=? AND status IN ('pending','waiting','applying','failed','unknown')", [policyId]);
  for (const q of qs) {
    if (excludeQueueId && q.id == excludeQueueId) continue;
    let r; try { r = JSON.parse(q.rule); } catch (e) { continue; }
    const od = azDims(r, ipg), cmp = azCompare(nd, od);
    if (cmp) out.push({ where: 'queue', ...views(r, od), queue_id: q.id, rcg: q.rcg_name, collection: q.collection_name, rule: r.name, ...cmp });
  }
  const order = { same: 0, covered: 1, covers: 2, partial: 3 };
  return out.sort((a, b) => order[a.relation] - order[b.relation] || (a.rcg_priority ?? 1e9) - (b.rcg_priority ?? 1e9) || (a.collection_priority ?? 1e9) - (b.collection_priority ?? 1e9));
}
app.post('/api/azure/overlap', authMiddleware, requireWrite, async (req, res) => {
  try {
    const b = req.body || {};
    if (b.queue_id) {   // 대기열 항목 다시 확인 (저장된 겹침 정보도 갱신)
      const q = await queryOne('SELECT * FROM azure_fw_queue WHERE id=?', [b.queue_id]);
      if (!q) return res.status(404).json({ error: '대기열 항목을 찾을 수 없습니다' });
      const list = await azFindOverlaps(q.policy_id, JSON.parse(q.rule), q.id);
      await dbRun('UPDATE azure_fw_queue SET overlap=? WHERE id=?', [azOverlapSummary(list), q.id]);
      return res.json({ overlaps: list });
    }
    if (!/\/firewallPolicies\//i.test(s(b.policy_id))) return res.status(400).json({ error: '정책을 선택하세요' });
    const rule = azBuildRule(b.rule_type, b.form || {});
    res.json({ overlaps: await azFindOverlaps(b.policy_id, rule, b.exclude_id) });
  } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});
const azOverlapSummary = list => list.length ? JSON.stringify({ count: list.length, worst: list[0].relation, top: list.slice(0, 10) }) : null;


// ── Source·Destination이 완전히 같은 기존 규칙 찾기 (포트만 추가하면 되는 경우) ──
function azEndpointKey(list, groups, fqdns) {
  const norm = v => { const t = azAddrTok(v); return t.any ? '*' : t.r ? `${t.r[0]}-${t.r[1]}` : t.s; };
  return [...(list || []).map(norm), ...(groups || []).map(g => 'ipg:' + String(g).toLowerCase()), ...(fqdns || []).map(f => 'fqdn:' + String(f).toLowerCase())].sort().join('|');
}
const azProtoKey = r => [...new Set((r.ipProtocols || []).flatMap(p => /^any$/i.test(p) ? AZ_PROTO_ALL : [String(p).toUpperCase()]))].sort().join('|');
// 새 포트 중 기존 포트 범위에 이미 들어 있는 것은 빼고 나머지
function azPortsToAdd(have, want) {
  const toks = azPortToks(have);
  if (toks.some(x => x.any)) return [];
  return want.filter(p => { const t = azPortToks([p])[0]; if (t.any) return true; return !toks.some(h => h.r && t.r && h.r[0] <= t.r[0] && t.r[1] <= h.r[1]); });
}
async function azFindSameEndpoints(policyId, rule) {
  if (rule.ruleType !== 'NetworkRule') return [];
  const sk = azEndpointKey(rule.sourceAddresses, rule.sourceIpGroups), dk = azEndpointKey(rule.destinationAddresses, rule.destinationIpGroups, rule.destinationFqdns), pk = azProtoKey(rule);
  const out = [];
  for (const g of await azRcgRaw(policyId)) for (const c of g.properties?.ruleCollections || []) {
    if (c.ruleCollectionType === 'FirewallPolicyNatRuleCollection') continue;
    for (const r of c.rules || []) {
      if (r.ruleType !== 'NetworkRule') continue;
      if (azEndpointKey(r.sourceAddresses, r.sourceIpGroups) !== sk || azEndpointKey(r.destinationAddresses, r.destinationIpGroups, r.destinationFqdns) !== dk) continue;
      out.push({ where: 'azure', rcg: g.name, collection: c.name, action: c.action?.type || '', rule: r.name, protocols: r.ipProtocols || [], ports: r.destinationPorts || [],
        same_proto: azProtoKey(r) === pk, add_ports: azPortsToAdd(r.destinationPorts || [], rule.destinationPorts || []) });
    }
  }
  const qs = await queryAll("SELECT id, rcg_name, collection_name, rule, op FROM azure_fw_queue WHERE policy_id=? AND status IN ('pending','failed','unknown')", [policyId]);
  for (const q of qs) {
    if (q.op === 'merge') continue;
    let r; try { r = JSON.parse(q.rule); } catch (e) { continue; }
    if (r.ruleType !== 'NetworkRule' || azEndpointKey(r.sourceAddresses, r.sourceIpGroups) !== sk || azEndpointKey(r.destinationAddresses, r.destinationIpGroups, r.destinationFqdns) !== dk) continue;
    out.push({ where: 'queue', queue_id: q.id, rcg: q.rcg_name, collection: q.collection_name, rule: r.name, protocols: r.ipProtocols || [], ports: r.destinationPorts || [],
      same_proto: azProtoKey(r) === pk, add_ports: azPortsToAdd(r.destinationPorts || [], rule.destinationPorts || []) });
  }
  return out.sort((a, b) => (b.same_proto - a.same_proto) || (a.where === 'azure' ? -1 : 1));
}
app.post('/api/azure/same-endpoints', authMiddleware, requireWrite, async (req, res) => {
  try {
    const b = req.body || {};
    if (!/\/firewallPolicies\//i.test(s(b.policy_id))) return res.status(400).json({ error: '정책을 선택하세요' });
    const rule = azBuildRule(b.rule_type, b.form || {});
    res.json({ matches: await azFindSameEndpoints(b.policy_id, rule) });
  } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});
// 대기열에 있는(아직 적용 안 한) 규칙에 포트 추가
app.post('/api/azure/queue/:id/add-ports', authMiddleware, requireWrite, async (req, res) => {
  try {
    const q = await queryOne('SELECT * FROM azure_fw_queue WHERE id=?', [req.params.id]);
    if (!q || !['pending', 'failed', 'unknown'].includes(q.status)) return res.status(400).json({ error: '대기·실패 상태 항목에만 포트를 추가할 수 있습니다' });
    const r = JSON.parse(q.rule);
    const add = azPortsToAdd(r.destinationPorts || [], azSplit(req.body?.ports).filter(p => AZ_PORT_RE.test(p)));
    r.destinationPorts = [...(r.destinationPorts || []), ...add];
    await dbRun("UPDATE azure_fw_queue SET rule=?, status='pending', error=NULL WHERE id=?", [JSON.stringify(r), q.id]);
    res.json({ added: add, ports: r.destinationPorts });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── 대기열 ──
const AZ_PORT_RE = /^(\*|\d{1,5}(-\d{1,5})?)$/;
function azSplit(v) { return (Array.isArray(v) ? v : String(v || '').split(/[\s,;]+/)).map(x => String(x).trim()).filter(Boolean); }
// 화면 입력 → Azure 규칙 JSON (검증 포함)
function azBuildRule(type, f) {
  const err = m => { const e = new Error(m); e.status = 400; throw e; };
  const name = s(f.name); if (!name) err('이름을 입력하세요');
  if (name.length > 200) err('이름이 너무 깁니다 (200자 이하)');   // 허용 문자는 Azure가 판단
  const srcIp = f.source_type === 'ipgroup' ? [] : azSplit(f.source);
  const srcGrp = f.source_type === 'ipgroup' ? azSplit(f.source_ipgroups) : [];
  if (!srcIp.length && !srcGrp.length) err('Source를 입력하세요');
  const base = { name, description: s(f.description) || undefined, sourceAddresses: srcIp, sourceIpGroups: srcGrp };
  if (type === 'network') {
    const protocols = azSplit(f.protocols).map(p => ({ tcp: 'TCP', udp: 'UDP', icmp: 'ICMP', any: 'Any' })[p.toLowerCase()]).filter(Boolean);
    if (!protocols.length) err('프로토콜을 선택하세요');
    const ports = azSplit(f.ports); if (!ports.length) err('포트를 입력하세요 (전체는 *)');
    const bad = ports.find(p => !AZ_PORT_RE.test(p)); if (bad) err(`포트 형식 오류: ${bad} (예: 80, 8000-9000, *)`);
    const dt = f.dest_type || 'ip', dv = azSplit(dt === 'ipgroup' ? f.dest_ipgroups : f.dest);
    if (!dv.length) err('Destination을 입력하세요');
    return { ruleType: 'NetworkRule', ...base, ipProtocols: protocols, destinationPorts: ports,
      destinationAddresses: dt === 'ip' || dt === 'servicetag' ? dv : [], destinationIpGroups: dt === 'ipgroup' ? dv : [], destinationFqdns: dt === 'fqdn' ? dv : [] };
  }
  if (type === 'application') {
    const protocols = azSplit(f.app_protocols).map(x => { const m = x.match(/^(https?|mssql):?(\d{1,5})?$/i); if (!m) err(`프로토콜 형식 오류: ${x} (예: Https:443, Http:80)`);
      const t = m[1].toLowerCase(); return { protocolType: t === 'http' ? 'Http' : t === 'https' ? 'Https' : 'Mssql', port: +(m[2] || (t === 'http' ? 80 : t === 'https' ? 443 : 1433)) }; });
    if (!protocols.length) err('프로토콜을 입력하세요 (예: Https:443)');
    const dt = f.dest_type || 'fqdn', dv = azSplit(f.dest);
    if (!dv.length) err('Destination을 입력하세요');
    return { ruleType: 'ApplicationRule', ...base, protocols,
      targetFqdns: dt === 'fqdn' ? dv : [], targetUrls: dt === 'url' ? dv : [], fqdnTags: dt === 'fqdntag' ? dv : [], webCategories: dt === 'webcategory' ? dv : [],
      terminateTLS: !!f.terminate_tls };
  }
  err('규칙 종류가 올바르지 않습니다');
}
const azRow = r => ({ ...r, rule: (() => { try { return JSON.parse(r.rule); } catch (e) { return null; } })(), overlap: (() => { try { return r.overlap ? JSON.parse(r.overlap) : null; } catch (e) { return null; } })() });
app.get('/api/azure/queue', authMiddleware, requireWrite, async (req, res) => {
  try {
    const st = s(req.query.status);
    const where = st === 'open' ? "WHERE status IN ('pending','waiting','applying','failed','unknown')" : st === 'done' ? "WHERE status IN ('done','canceled')" : '';
    const rows = (await queryAll(`SELECT * FROM azure_fw_queue ${where} ORDER BY id DESC LIMIT 500`)).map(azRow);
    res.json({ rows, job: azJob.public() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/azure/queue', authMiddleware, requireWrite, async (req, res) => {
  try {
    const b = req.body || {};
    if (!s(b.policy_id) || !s(b.rcg_name) || !s(b.collection_name)) return res.status(400).json({ error: '정책·규칙 컬렉션 그룹·규칙 컬렉션을 선택하세요' });
    const rule = azBuildRule(b.rule_type, b.form || {});
    if (b.op === 'merge') {
      // 기존 규칙(b.target_rule)에 포트만 추가: 같은 대상에 대기 중인 포트 추가가 있으면 거기에 합침
      const target = s(b.target_rule); if (!target) return res.status(400).json({ error: '포트를 추가할 기존 규칙이 없습니다' });
      const m = { ruleType: 'NetworkRule', mergeInto: target, name: target, description: rule.description, sourceAddresses: rule.sourceAddresses, sourceIpGroups: rule.sourceIpGroups,
        destinationAddresses: rule.destinationAddresses, destinationIpGroups: rule.destinationIpGroups, destinationFqdns: rule.destinationFqdns, ipProtocols: rule.ipProtocols, addPorts: rule.destinationPorts };
      const ex = await queryOne("SELECT * FROM azure_fw_queue WHERE policy_id=? AND rcg_name=? AND collection_name=? AND rule_name=? AND op='merge' AND status IN ('pending','failed','unknown')", [b.policy_id, b.rcg_name, b.collection_name, target]);
      if (ex) {
        const er = JSON.parse(ex.rule); er.addPorts = [...new Set([...(er.addPorts || []), ...m.addPorts])];
        await dbRun("UPDATE azure_fw_queue SET rule=?, status='pending', error=NULL WHERE id=?", [JSON.stringify(er), ex.id]);
        return res.json({ id: ex.id, merged_into_queue: true, rule: er, overlaps: 0 });
      }
      const r = await dbRun("INSERT INTO azure_fw_queue (policy_id, policy_name, rcg_name, collection_name, rule_type, rule_name, rule, created_by, op, batch_id) VALUES (?,?,?,?,?,?,?,?,'merge',?)",
        [s(b.policy_id), s(b.policy_name), s(b.rcg_name), s(b.collection_name), 'network', target, JSON.stringify(m), req.user?.name || req.user?.username, parseInt(b.batch_id, 10) || null]);
      return res.json({ id: r.insertId, rule: m, overlaps: 0 });
    }
    const dup = await queryOne("SELECT id FROM azure_fw_queue WHERE policy_id=? AND rcg_name=? AND collection_name=? AND rule_name=? AND op<>'merge' AND status IN ('pending','waiting','applying','failed','unknown')", [b.policy_id, b.rcg_name, b.collection_name, rule.name]);
    if (dup) return res.status(400).json({ error: `대기열에 같은 이름(${rule.name})의 규칙이 이미 있습니다` });
    const ov = await azFindOverlaps(s(b.policy_id), rule).catch(() => []);
    const r = await dbRun('INSERT INTO azure_fw_queue (policy_id, policy_name, rcg_name, collection_name, rule_type, rule_name, rule, created_by, overlap, batch_id) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [s(b.policy_id), s(b.policy_name), s(b.rcg_name), s(b.collection_name), b.rule_type, rule.name, JSON.stringify(rule), req.user?.name || req.user?.username, azOverlapSummary(ov), parseInt(b.batch_id, 10) || null]);
    res.json({ id: r.insertId, rule, overlaps: ov.length });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.put('/api/azure/queue/:id', authMiddleware, requireWrite, async (req, res) => {
  try {
    const cur = await queryOne('SELECT * FROM azure_fw_queue WHERE id=?', [req.params.id]);
    if (!cur) return res.status(404).json({ error: '없음' });
    if (!['pending', 'failed', 'unknown'].includes(cur.status)) return res.status(400).json({ error: '적용 중이거나 끝난 항목은 수정할 수 없습니다' });
    const b = req.body || {};
    const rule = azBuildRule(b.rule_type || cur.rule_type, b.form || {});
    const ov = await azFindOverlaps(cur.policy_id, rule, cur.id).catch(() => []);
    await dbRun("UPDATE azure_fw_queue SET rcg_name=?, collection_name=?, rule_type=?, rule_name=?, rule=?, overlap=?, status='pending', error=NULL WHERE id=?",
      [s(b.rcg_name) || cur.rcg_name, s(b.collection_name) || cur.collection_name, b.rule_type || cur.rule_type, rule.name, JSON.stringify(rule), azOverlapSummary(ov), cur.id]);
    res.json({ success: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
// 이름·규칙 컬렉션만 바꾸기 (통합 화면에서)
app.put('/api/azure/queue/:id/patch', authMiddleware, requireWrite, async (req, res) => {
  try {
    const q = await queryOne('SELECT * FROM azure_fw_queue WHERE id=?', [req.params.id]);
    if (!q || !['pending', 'failed', 'unknown'].includes(q.status)) return res.status(400).json({ error: '대기·실패 상태 항목만 바꿀 수 있습니다' });
    const b = req.body || {}, rule = JSON.parse(q.rule);
    const rcg = s(b.rcg_name) || q.rcg_name, col = s(b.collection_name) || q.collection_name;
    let name = q.rule_name;
    if (q.op !== 'merge' && b.name != null) {
      name = s(b.name); if (!name) return res.status(400).json({ error: '이름을 입력하세요' }); if (name.length > 200) return res.status(400).json({ error: '이름이 너무 깁니다' });
      const dup = await queryOne("SELECT id FROM azure_fw_queue WHERE policy_id=? AND rcg_name=? AND collection_name=? AND rule_name=? AND op<>'merge' AND id<>? AND status IN ('pending','waiting','applying','failed','unknown')", [q.policy_id, rcg, col, name, q.id]);
      if (dup) return res.status(400).json({ error: `대기열에 같은 이름(${name})의 규칙이 이미 있습니다` });
      rule.name = name;
    }
    await dbRun("UPDATE azure_fw_queue SET rcg_name=?, collection_name=?, rule_name=?, rule=?, status='pending', error=NULL WHERE id=?", [rcg, col, name, JSON.stringify(rule), q.id]);
    res.json({ success: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.post('/api/azure/queue/delete', authMiddleware, requireWrite, async (req, res) => {
  try {
    const ids = (req.body?.ids || []).map(x => parseInt(x, 10)).filter(Number.isInteger);
    if (!ids.length) return res.json({ deleted: 0 });
    const r = await dbRun(`DELETE FROM azure_fw_queue WHERE id IN (${ids.map(() => '?').join(',')}) AND status NOT IN ('waiting','applying')`, ids);
    res.json({ deleted: r.affectedRows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── 적용 작업 (한 번에 하나, 서버에서 순서대로 실행) ──
const azJob = (() => {
  let cur = null;   // { id, mode, by, started, step, total, done, message, cancel }
  const pub = () => cur && { id: cur.id, mode: cur.mode, by: cur.by, started: cur.started, step: cur.step, total: cur.total, message: cur.message, cancel: cur.cancel, finished: cur.finished };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  // 규칙 컬렉션 그룹을 다시 읽어 확인: 프로비저닝 상태 + 넣은 규칙이 실제로 있는지
  async function verifyRcg(items) {
    const { policy_id, rcg_name } = items[0];
    const g = await azure.req('GET', `${policy_id}/ruleCollectionGroups/${encodeURIComponent(rcg_name)}?${azVer}`, { raw: true });
    if (g.status !== 200) return { state: '조회 실패 ' + g.status, present: [], missing: items };
    const cols = g.json?.properties?.ruleCollections || [];
    const has = it => {
      const r = (cols.find(c => c.name === it.collection_name)?.rules || []).find(x => x.name === it.rule_name);
      if (!r) return false;
      if (it.op !== 'merge') return true;
      let want = []; try { want = JSON.parse(it.rule).addPorts || []; } catch (e) {}
      return azPortsToAdd(r.destinationPorts || [], want).length === 0;   // 추가하려던 포트가 모두 들어 있으면 완료
    };
    return { state: g.json?.properties?.provisioningState || '', present: items.filter(has), missing: items.filter(it => !has(it)) };
  }
  // 저장 후 완료 대기: Azure 비동기 작업 상태와 실제 규칙 상태를 함께 확인
  async function waitDone(res, label, items) {
    const url = res.headers.get('azure-asyncoperation') || res.headers.get('location');
    const t0 = Date.now(); let asyncDone = !url, asyncState = '';
    while (Date.now() - t0 < 40 * 60e3) {
      const sec = Math.round((Date.now() - t0) / 1000);
      if (url && !asyncDone) {
        let r = null;
        try { r = await azure.req('GET', url, { raw: true }); } catch (e) { asyncState = '조회 오류'; }   // 일시 오류는 다음 회차에 재시도
        if (r) {
          const st = r.json?.status || r.json?.properties?.provisioningState || '';
          asyncState = st;
          if (/failed|canceled/i.test(st)) throw new Error(r.json?.error?.message || `Azure 작업 ${st}`);
          if ((r.status === 200 && (!st || /succeeded/i.test(st))) || r.status === 204) asyncDone = true;
        }
      }
      const v = await verifyRcg(items).catch(() => null);
      const prov = v?.state || '';
      cur.message = `${label} — Azure 적용 중 (${Math.floor(sec / 60)}분 ${sec % 60}초) · 작업 ${asyncDone ? '완료' : asyncState || '진행 중'} · 그룹 상태 ${prov || '?'}${v ? ` · 규칙 확인 ${v.present.length}/${items.length}` : ''}`;
      if (/failed/i.test(prov)) throw new Error('규칙 컬렉션 그룹 프로비저닝 실패 (Failed) — 포털에서 확인하세요');
      // 그룹이 Succeeded이고 넣은 규칙이 모두 보이면 완료 (비동기 작업 응답이 늦어도)
      if (v && /succeeded/i.test(prov) && !v.missing.length) return { verified: true, asyncDone };
      if (asyncDone && v && /succeeded/i.test(prov) && v.missing.length) throw new Error(`Azure는 완료라고 했지만 규칙이 보이지 않음: ${v.missing.map(x => x.rule_name).join(', ')}`);
      await sleep(10000);
    }
    throw new Error('40분이 지나도 Azure 적용이 끝나지 않음 — 포털에서 확인 후 [Azure에서 확인]을 누르세요');
  }
  // 한 RCG에 항목들을 한 번에 저장
  async function applyGroup(items) {
    const { policy_id, rcg_name } = items[0];
    const label = `${items[0].policy_name || ''} / ${rcg_name}${items.length > 1 ? ` (${items.length}개 묶음)` : ` · ${items[0].rule_name}`}`;
    const ids = items.map(x => x.id);
    await dbRun(`UPDATE azure_fw_queue SET status='applying', error=NULL WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
    for (let attempt = 1; attempt <= 3; attempt++) {
      cur.message = `${label} — 현재 규칙 읽는 중`;
      const url = `${policy_id}/ruleCollectionGroups/${encodeURIComponent(rcg_name)}?${azVer}`;
      const g = await azure.req('GET', url, { raw: true });
      if (g.status !== 200) throw new Error(`규칙 컬렉션 그룹 조회 실패 (${g.status}): ${g.json?.error?.message || ''}`);
      const rcg = g.json, cols = rcg.properties?.ruleCollections || [];
      const skipped = [];
      for (const it of items) {
        const col = cols.find(c => c.name === it.collection_name);
        if (!col) { skipped.push([it, `규칙 컬렉션 '${it.collection_name}'이(가) 없습니다`]); continue; }
        if (col.ruleCollectionType === 'FirewallPolicyNatRuleCollection') { skipped.push([it, 'DNAT 컬렉션에는 넣을 수 없습니다']); continue; }
        const rule = JSON.parse(it.rule), want = rule.ruleType;
        if (it.op === 'merge') {
          const tr = (col.rules || []).find(r => r.name === rule.mergeInto);
          if (!tr) { skipped.push([it, `포트를 추가할 기존 규칙 '${rule.mergeInto}'이(가) 없습니다`]); continue; }
          if (azEndpointKey(tr.sourceAddresses, tr.sourceIpGroups) !== azEndpointKey(rule.sourceAddresses, rule.sourceIpGroups)
            || azEndpointKey(tr.destinationAddresses, tr.destinationIpGroups, tr.destinationFqdns) !== azEndpointKey(rule.destinationAddresses, rule.destinationIpGroups, rule.destinationFqdns)) {
            skipped.push([it, `기존 규칙 '${rule.mergeInto}'의 Source/Destination이 바뀌어 포트를 추가하지 않았습니다`]); continue;
          }
          const add = azPortsToAdd(tr.destinationPorts || [], rule.addPorts || []);
          tr.destinationPorts = [...(tr.destinationPorts || []), ...add];
          continue;
        }
        const has = (col.rules || []).find(r => r.ruleType && r.ruleType !== want);
        if (has) { skipped.push([it, `이 컬렉션은 ${has.ruleType === 'ApplicationRule' ? '애플리케이션' : '네트워크'} 규칙 컬렉션입니다`]); continue; }
        if ((col.rules || []).some(r => r.name === rule.name)) { skipped.push([it, `같은 이름의 규칙(${rule.name})이 이미 있습니다`]); continue; }
        (col.rules ||= []).push(rule);
      }
      for (const [it, msg] of skipped) await dbRun("UPDATE azure_fw_queue SET status='failed', error=? WHERE id=?", [msg, it.id]);
      const ok = items.filter(it => !skipped.some(([x]) => x === it));
      if (!ok.length) return;
      cur.message = `${label} — 저장 요청 중`;
      const body = { properties: { priority: rcg.properties.priority, ruleCollections: cols } };
      const p = await azure.req('PUT', url, { body, raw: true, headers: rcg.etag ? { 'If-Match': rcg.etag } : {} });
      if (p.status === 412 && attempt < 3) { cur.message = `${label} — 다른 곳에서 변경됨, 다시 읽어서 재시도`; continue; }
      if ([409, 429].includes(p.status) && attempt < 3) { cur.message = `${label} — 다른 작업 진행 중(${p.status}), 30초 후 재시도`; await sleep(30000); continue; }
      if (p.status >= 300) throw new Error(`저장 실패 (${p.status}): ${p.json?.error?.message || p.json?.error?.code || ''}`);
      const okIds = ok.map(x => x.id);
      await dbRun(`UPDATE azure_fw_queue SET status='waiting' WHERE id IN (${okIds.map(() => '?').join(',')})`, okIds);
      await waitDone(p, label, ok);
      await dbRun(`UPDATE azure_fw_queue SET status='done', error=NULL, applied_at=NOW(), applied_by=? WHERE id IN (${okIds.map(() => '?').join(',')})`, [cur.by, ...okIds]);
      return;
    }
  }
  async function run(rows, mode) {
    try {
      // 묶음: 정책+RCG별 1회 저장 / 하나씩: 항목마다 1회 저장
      const groups = [];
      if (mode === 'batch') {
        const m = new Map();
        for (const r of rows) { const k = r.policy_id + '|' + r.rcg_name; if (!m.has(k)) { m.set(k, []); groups.push(m.get(k)); } m.get(k).push(r); }
      } else rows.forEach(r => groups.push([r]));
      cur.total = groups.length;
      for (let i = 0; i < groups.length; i++) {
        if (cur.cancel) { const ids = groups.slice(i).flat().map(x => x.id); await dbRun(`UPDATE azure_fw_queue SET status='pending', error='적용 중지로 보류됨' WHERE id IN (${ids.map(() => '?').join(',')})`, ids); break; }
        cur.step = i + 1;
        try { await applyGroup(groups[i]); }
        catch (e) {
          const ids = groups[i].map(x => x.id);
          await dbRun(`UPDATE azure_fw_queue SET status='failed', error=? WHERE id IN (${ids.map(() => '?').join(',')}) AND status IN ('applying','waiting')`, [e.message.slice(0, 1000), ...ids]);
        }
        azure.clear();
      }
      cur.message = cur.cancel ? '중지됨' : '완료';
    } catch (e) { cur.message = '오류: ' + e.message; }
    finally { cur.finished = new Date().toISOString(); setTimeout(() => { if (cur?.finished) cur = null; }, 10 * 60e3); }
  }
  return {
    public: pub, verifyRcg,
    running: () => cur && !cur.finished,
    start(rows, mode, by) {
      cur = { id: Date.now().toString(36), mode, by, started: new Date().toISOString(), step: 0, total: 0, message: '시작', cancel: false, finished: null };
      run(rows, mode);
      return pub();
    },
    stop() { if (cur && !cur.finished) cur.cancel = true; },
  };
})();
app.post('/api/azure/apply', authMiddleware, requireAdmin, async (req, res) => {
  try {
    if (azJob.running()) return res.status(409).json({ error: '이미 적용 작업이 진행 중입니다' });
    const ids = (req.body?.ids || []).map(x => parseInt(x, 10)).filter(Number.isInteger);
    const mode = req.body?.mode === 'single' ? 'single' : 'batch';
    if (!ids.length) return res.status(400).json({ error: '적용할 항목을 선택하세요' });
    const rows = await queryAll(`SELECT * FROM azure_fw_queue WHERE id IN (${ids.map(() => '?').join(',')}) AND status IN ('pending','failed','unknown') ORDER BY id`, ids);
    if (!rows.length) return res.status(400).json({ error: '적용할 수 있는 항목이 없습니다 (대기·실패 상태만 적용 가능)' });
    await azure.token();   // 연결 정보 먼저 확인
    res.json({ job: azJob.start(rows, mode, req.user?.name || req.user?.username), count: rows.length });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
// 'Azure 반영 중'·'확인 필요'·'실패' 항목을 Azure에서 직접 확인 (규칙이 있으면 완료 처리)
app.post('/api/azure/queue/verify', authMiddleware, requireWrite, async (req, res) => {
  try {
    const ids = (req.body?.ids || []).map(x => parseInt(x, 10)).filter(Number.isInteger);
    if (!ids.length) return res.status(400).json({ error: '확인할 항목을 선택하세요' });
    const rows = await queryAll(`SELECT * FROM azure_fw_queue WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
    if (azJob.running() && rows.some(r => ['applying', 'waiting'].includes(r.status))) return res.status(409).json({ error: '적용 작업이 진행 중인 항목은 끝난 뒤 확인하세요' });
    const groups = new Map();
    for (const r of rows) { const k = r.policy_id + '|' + r.rcg_name; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
    const out = [];
    for (const items of groups.values()) {
      const v = await azJob.verifyRcg(items);
      for (const it of v.present) {
        if (it.status !== 'done') await dbRun("UPDATE azure_fw_queue SET status='done', error=?, applied_at=COALESCE(applied_at, NOW()), applied_by=COALESCE(applied_by, ?) WHERE id=?", [/succeeded/i.test(v.state) ? null : `규칙 확인됨 (그룹 상태: ${v.state})`, req.user?.name || req.user?.username, it.id]);
        out.push({ id: it.id, rule: it.rule_name, found: true, state: v.state });
      }
      for (const it of v.missing) out.push({ id: it.id, rule: it.rule_name, found: false, state: v.state });
    }
    res.json({ results: out });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/azure/apply/stop', authMiddleware, requireAdmin, (req, res) => { azJob.stop(); res.json({ success: true }); });

// ── 그룹웨어 수집 계정 설정 API ──────────────────────────────
// 비밀번호는 AES-256-GCM으로 암호화해서 저장 (키: GW_CRED_KEY 또는 JWT_SECRET)
const CRED_KEY = crypto.createHash('sha256').update(process.env.GW_CRED_KEY || JWT_SECRET).digest();
function encryptText(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', CRED_KEY, iv);
  const enc = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), enc].map(b => b.toString('base64')).join('.');
}
function decryptText(s) {
  const [iv, tag, enc] = String(s).split('.').map(x => Buffer.from(x, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', CRED_KEY, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
}
async function getSetting(k) { return queryOne('SELECT v, updated_at, updated_by FROM app_settings WHERE k=?', [k]); }
async function setSetting(k, v, by) {
  await dbRun('INSERT INTO app_settings (k, v, updated_at, updated_by) VALUES (?,?,NOW(),?) ON DUPLICATE KEY UPDATE v=VALUES(v), updated_at=NOW(), updated_by=VALUES(updated_by)', [k, v, by || '']);
}
const GW_BOT_USER = process.env.GW_BOT_USER || 'gw-bot';

// ── BLUEMAX NGF REST API (읽기 전용) ─────────────────────────────
// 인증: 관리자 계정의 '외부 클라이언트 연동' Client ID/Secret → API 토큰(24시간)
// 조회 외에 '서버팜 정책' 탭에서 적용할 때만 객체·정책 추가/수정·적용 API를 호출한다 (쓰기 권한 계정 필요)
const BM_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) KSM-construction-app';
const bluemax = (() => {
  const sessions = new Map();   // deviceId → { token, refresh, at }
  const cache = new Map();      // deviceId:key → { at, data }
  function baseOf(dev) {
    let u = String(dev.api_url || '').trim() || (dev.mgmt_ip ? 'https://' + String(dev.mgmt_ip).trim() : '');
    if (!u) throw new Error('API 주소(https://IP:포트)가 없습니다');
    if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
    return u.replace(/\/+$/, '').replace(/\/api$/i, '');
  }
  function req(dev, method, path, { body, token, timeout = 15000 } = {}) {
    const url = new URL(baseOf(dev) + '/api' + path);
    const data = body !== undefined ? JSON.stringify(body) : null;
    const lib = url.protocol === 'http:' ? require('http') : https;
    return new Promise((resolve, reject) => {
      const r = lib.request(url, {
        method, timeout,
        rejectUnauthorized: !(dev.api_insecure ?? 1),   // 자체 서명 인증서 장비 허용 (장비별 설정)
        headers: {
          'User-Agent': BM_UA, 'Accept': 'application/json', 'Content-Type': 'application/json', 'Accept-Language': 'ko',
          ...(token ? { Authorization: token } : {}),
          ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
        },
      }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let j = null; try { j = JSON.parse(text); } catch (e) {}
          resolve({ status: res.statusCode, json: j, text });
        });
      });
      r.on('timeout', () => r.destroy(new Error(`응답 시간 초과 (${url.host})`)));
      r.on('error', e => reject(new Error(`${url.host} 연결 실패: ${e.code || ''} ${e.message}`.trim())));
      if (data) r.write(data);
      r.end();
    });
  }
  const errMsg = (r) => (r.json && (r.json.message || r.json.dev_t)) ? `${r.json.message || r.json.dev_t} (code ${r.json.code}, HTTP ${r.status})` : `HTTP ${r.status} ${String(r.text || '').slice(0, 200)}`;
  async function loadDev(id) {
    const d = await queryOne('SELECT * FROM fw_devices WHERE id=?', [id]);
    if (!d) throw new Error('방화벽을 찾을 수 없습니다');
    if (!d.api_client_id || !d.api_secret) throw new Error('API Client ID/Secret이 등록되지 않았습니다');
    return d;
  }
  async function login(dev) {
    // 연동 전용 계정 사용 전제: 이전 세션이 남아 있어도 force로 새로 로그인
    // 14020(실행 중인 API가 있어 로그인 불가)은 앞선 요청이 끝나길 기다렸다가 다시 시도
    let r;
    for (let i = 0; i < 4; i++) {
      r = await req(dev, 'POST', '/au/external/login', { body: { ext_clnt_id: dev.api_client_id, ext_clnt_secret: decryptText(dev.api_secret), lang: 'ko', force: 1 } });
      if (r.status === 200 && r.json?.code === 'ok') break;
      if (String(r.json?.code) !== '14020' || i === 3) break;
      await new Promise(ok => setTimeout(ok, 3000 * (i + 1)));
    }
    if (r.status !== 200 || r.json?.code !== 'ok') throw new Error('로그인 실패: ' + errMsg(r) + (String(r.json?.code) === '14020' ? ' — 같은 API 계정을 다른 곳(다른 프로그램·스크립트)에서 쓰고 있는지 확인하세요' : ''));
    const s = { token: r.json.result.api_token, refresh: r.json.result.refresh_token, at: Date.now() };
    sessions.set(String(dev.id), s);
    return s;
  }
  // 같은 장비로 가는 요청은 한 번에 하나씩 (동시에 로그인하면 Bluemax가 14020으로 거부)
  const lanes = new Map();
  function call(id, method, path, body) {
    const key = String(typeof id === 'object' ? id.id : id);
    const prev = lanes.get(key) || Promise.resolve();
    const run = prev.catch(() => {}).then(() => callNow(id, method, path, body));
    lanes.set(key, run.catch(() => {}));
    return run;
  }
  async function callNow(id, method, path, body) {
    const dev = typeof id === 'object' ? id : await loadDev(id);
    let s = sessions.get(String(dev.id));
    if (s && Date.now() - s.at > 20 * 3600e3) {   // 24시간 만료 전 갱신
      const r = await req(dev, 'PUT', '/au/external/refresh-token', { token: s.refresh }).catch(() => null);
      if (r && r.status === 200 && r.json?.code === 'ok') { s = { token: r.json.result.api_token, refresh: r.json.result.refresh_token, at: Date.now() }; sessions.set(String(dev.id), s); }
      else s = null;
    }
    if (!s) s = await login(dev);
    let r = await req(dev, method, path, { body, token: s.token });
    if (r.status === 401) { s = await login(dev); r = await req(dev, method, path, { body, token: s.token }); }
    if (r.status !== 200 || (r.json && r.json.code && r.json.code !== 'ok')) {
      const e = new Error(`${method} ${path}: ${errMsg(r)}`); e.status = r.status; e.code = r.json?.code; throw e;
    }
    return r.json ? r.json.result : r.text;
  }
  async function cached(id, key, ttlMs, fn) {
    const k = id + ':' + key, c = cache.get(k);
    if (c && Date.now() - c.at < ttlMs) return c.data;
    const data = await fn();
    cache.set(k, { at: Date.now(), data });
    return data;
  }
  // 캐시만 비움 (로그인 세션은 유지 — 다시 로그인하면 14020이 나기 쉬움). 계정이 바뀐 경우 session:true
  function forget(id, opt) {
    if (opt?.session) sessions.delete(String(id));
    // 경로 기반 Zone·인터페이스 정보는 자주 안 바뀌므로 유지 (10분 캐시)
    for (const k of [...cache.keys()]) if (k.startsWith(id + ':') && (opt?.session || !/^[^:]+:(zone:|interfaces$)/.test(k))) cache.delete(k);
  }
  return { call, cached, forget, loadDev };
})();


// ── SNMP 조회 (L3 스위치·라우터: 인터페이스 대역, 라우팅 테이블) ────────────
const SNMP_PROTO = { 1: 'other', 2: 'local', 3: 'static', 4: 'icmp', 5: 'egp', 8: 'RIP', 9: 'IS-IS', 11: 'IGRP', 13: 'OSPF', 14: 'BGP', 16: 'EIGRP' };
async function snmpConfig(dev) {
  let opts = {}; try { opts = dev.api_opts ? JSON.parse(dev.api_opts) : {}; } catch (e) {}
  if (opts.net_device_id) {   // '네트워크 장비' 탭에 등록된 장비 정보 사용 (v2c)
    const nd = await queryOne('SELECT * FROM net_devices WHERE id=?', [opts.net_device_id]);
    if (!nd) throw new Error('연결된 네트워크 장비를 찾을 수 없습니다');
    return { host: nd.ip, port: nd.snmp_port || 161, version: '2c', community: nd.snmp_community, vrfs: opts.vrfs || '' };
  }
  let sec = {}; try { sec = dev.api_secret ? JSON.parse(decryptText(dev.api_secret)) : {}; } catch (e) {}
  const host = opts.host || dev.mgmt_ip;
  if (!host) throw new Error('SNMP 대상 IP가 없습니다 (관리 IP 또는 SNMP 주소)');
  if (opts.version !== '3' && !sec.community) throw new Error('SNMP community가 등록되지 않았습니다');
  return { host, port: opts.port || 161, version: opts.version || '2c', community: sec.community, user: dev.api_client_id,
    level: opts.level || 'authPriv', auth_proto: opts.auth_proto || 'sha', auth_key: sec.auth_key, priv_proto: opts.priv_proto || 'aes', priv_key: sec.priv_key, vrfs: opts.vrfs || '' };
}
function snmpOpen(cfg, vrf) {
  const base = { port: cfg.port, retries: 1, timeout: 5000, idBitsSize: 32 };
  if (cfg.version === '3') {
    const lv = { noAuthNoPriv: snmp.SecurityLevel.noAuthNoPriv, authNoPriv: snmp.SecurityLevel.authNoPriv, authPriv: snmp.SecurityLevel.authPriv }[cfg.level] ?? snmp.SecurityLevel.authPriv;
    const user = { name: cfg.user, level: lv };
    if (lv !== snmp.SecurityLevel.noAuthNoPriv) { user.authProtocol = snmp.AuthProtocols[cfg.auth_proto] ?? snmp.AuthProtocols.sha; user.authKey = cfg.auth_key; }
    if (lv === snmp.SecurityLevel.authPriv) { user.privProtocol = snmp.PrivProtocols[cfg.priv_proto] ?? snmp.PrivProtocols.aes; user.privKey = cfg.priv_key; }
    return snmp.createV3Session(cfg.host, user, { ...base, version: snmp.Version3, context: vrf || '' });
  }
  // Cisco: VRF별 조회는 community@vrf
  return snmp.createSession(cfg.host, vrf ? `${cfg.community}@${vrf}` : cfg.community, { ...base, version: snmp.Version2c });
}
function snmpWalk(session, oid, limit = 20000) {
  return new Promise((resolve, reject) => {
    const out = [];
    session.subtree(oid, 50, vbs => {
      for (const vb of vbs) if (!snmp.isVarbindError(vb)) out.push(vb);
      if (out.length >= limit) return true;   // 중단
    }, err => err ? reject(err) : resolve(out));
  });
}
function snmpGet(session, oids) {
  return new Promise((resolve, reject) => session.get(oids, (err, vbs) => err ? reject(err) : resolve(vbs)));
}
const vbIp = v => Buffer.isBuffer(v) ? (v.length === 4 ? [...v].join('.') : v.toString()) : String(v);
const vbStr = v => Buffer.isBuffer(v) ? v.toString('utf8').replace(/\0+$/, '') : String(v ?? '');
const oidTail = (oid, base) => oid.slice(base.length + 1).split('.').map(Number);
const snmpErr = e => (e && (e.name === 'RequestTimedOutError' || /timed out/i.test(e.message))) ? '응답 없음 (IP/포트, community/계정, 장비의 SNMP 허용 IP 확인)' : (e?.message || String(e));

async function snmpCollect(cfg, vrf) {
  const ss = snmpOpen(cfg, vrf), out = { interfaces: [], routes: [], errors: [] };
  const tag = vrf ? `[VRF ${vrf}] ` : '';
  try {
    // 인터페이스 이름/설명
    const ifName = {}, ifAlias = {};
    try {
      for (const vb of await snmpWalk(ss, '1.3.6.1.2.1.31.1.1.1.1')) ifName[oidTail(vb.oid, '1.3.6.1.2.1.31.1.1.1.1')[0]] = vbStr(vb.value);
      if (!Object.keys(ifName).length) for (const vb of await snmpWalk(ss, '1.3.6.1.2.1.2.2.1.2')) ifName[oidTail(vb.oid, '1.3.6.1.2.1.2.2.1.2')[0]] = vbStr(vb.value);
      for (const vb of await snmpWalk(ss, '1.3.6.1.2.1.31.1.1.1.18')) ifAlias[oidTail(vb.oid, '1.3.6.1.2.1.31.1.1.1.18')[0]] = vbStr(vb.value);
    } catch (e) { if (/timed out/i.test(e.message) || e.name === 'RequestTimedOutError') throw e; out.errors.push(tag + '인터페이스 이름: ' + snmpErr(e)); }
    // 인터페이스 IP (ipAdEntTable)
    try {
      const idx = {}, mask = {};
      for (const vb of await snmpWalk(ss, '1.3.6.1.2.1.4.20.1.2')) idx[oidTail(vb.oid, '1.3.6.1.2.1.4.20.1.2').join('.')] = vb.value;
      for (const vb of await snmpWalk(ss, '1.3.6.1.2.1.4.20.1.3')) mask[oidTail(vb.oid, '1.3.6.1.2.1.4.20.1.3').join('.')] = vbIp(vb.value);
      for (const ip of Object.keys(idx)) {
        const bits = maskBits(mask[ip]); if (bits == null || /^127\./.test(ip)) continue;
        out.interfaces.push({ cidr: netOf(ip, bits), ip, ifc: ifName[idx[ip]] || `ifIndex ${idx[ip]}`, desc: ifAlias[idx[ip]] || '', zone: vrf || '' });
      }
    } catch (e) { out.errors.push(tag + '인터페이스 IP: ' + snmpErr(e)); }
    // 라우팅: ipCidrRouteTable → inetCidrRouteTable → ipRouteTable 순서로 시도
    const routes = [];
    try {
      const B = '1.3.6.1.2.1.4.24.4.1', ifx = {};
      for (const vb of await snmpWalk(ss, B + '.5')) ifx[oidTail(vb.oid, B + '.5').join('.')] = vb.value;
      for (const vb of await snmpWalk(ss, B + '.7')) {
        const k = oidTail(vb.oid, B + '.7'); if (k.length < 13) continue;
        routes.push({ dest: k.slice(0, 4).join('.'), bits: maskBits(k.slice(4, 8).join('.')), gw: k.slice(9, 13).join('.'), proto: vb.value, ifIndex: ifx[k.join('.')] });
      }
    } catch (e) {}
    if (!routes.length) try {
      const B = '1.3.6.1.2.1.4.24.7.1', ifx = {};
      const parse = k => {   // destType, len, dest.., pfxLen, policyLen, policy.., nhType, nhLen, nh..
        if (k[0] !== 1 || k[1] !== 4) return null;
        const dest = k.slice(2, 6).join('.'), bits = k[6], pl = k[7], rest = k.slice(8 + pl);
        const gw = rest[0] === 1 && rest[1] === 4 ? rest.slice(2, 6).join('.') : '0.0.0.0';
        return { dest, bits, gw };
      };
      for (const vb of await snmpWalk(ss, B + '.7')) ifx[oidTail(vb.oid, B + '.7').join('.')] = vb.value;
      for (const vb of await snmpWalk(ss, B + '.9')) { const k = oidTail(vb.oid, B + '.9'), r = parse(k); if (r) routes.push({ ...r, proto: vb.value, ifIndex: ifx[k.join('.')] }); }
    } catch (e) {}
    if (!routes.length) try {
      const B = '1.3.6.1.2.1.4.21.1', col = {};
      for (const c of [2, 7, 9, 11]) { col[c] = {}; for (const vb of await snmpWalk(ss, `${B}.${c}`)) col[c][oidTail(vb.oid, `${B}.${c}`).join('.')] = vb.value; }
      for (const dest of Object.keys(col[11])) routes.push({ dest, bits: maskBits(vbIp(col[11][dest])), gw: vbIp(col[7][dest] ?? '0.0.0.0'), proto: col[9][dest], ifIndex: col[2][dest] });
    } catch (e) { out.errors.push(tag + '라우팅: ' + snmpErr(e)); }
    for (const r of routes) {
      if (r.bits == null || r.bits === 0) continue;   // 기본 경로 제외
      out.routes.push({ cidr: netOf(r.dest, r.bits), proto: SNMP_PROTO[r.proto] || String(r.proto ?? ''), gw: r.gw === '0.0.0.0' ? '' : r.gw, ifc: ifName[r.ifIndex] || (r.ifIndex ? `ifIndex ${r.ifIndex}` : ''), vrf: vrf || '' });
    }
  } finally { try { ss.close(); } catch (e) {} }
  return out;
}

const BM_ZONE = { 0: '없음', 1: '내부', 2: '외부', 3: 'DMZ', 4: 'HA', 5: 'Any' };
const BM_PROTO = { 1: 'static', 2: 'direct', 3: 'RIP', 4: 'BGP', 5: 'OSPF', 6: 'RIPng', 7: 'OSPFv3', 8: 'RADVD' };
const ipToN = ip => String(ip).split('.').reduce((a, b) => a * 256 + (+b), 0);
const nToIp = n => [24, 16, 8, 0].map(sh => Math.floor(n / 2 ** sh) % 256).join('.');
const maskBits = m => { if (m === '' || m == null) return null; if (/^\d+$/.test(String(m))) return +m; let n = ipToN(m), b = 0; while (n & 0x80000000) { b++; n = (n << 1) >>> 0; } return b; };
const netOf = (ip, bits) => { const size = 2 ** (32 - bits); return nToIp(Math.floor(ipToN(ip) / size) * size) + '/' + bits; };

app.post('/api/fw-devices/:id/api-test', authMiddleware, requireWrite, async (req, res) => {
  try {
    const d = await queryOne('SELECT * FROM fw_devices WHERE id=?', [req.params.id]);
    if (d?.api_type === 'SNMP') {
      const cfg = await snmpConfig(d), ss = snmpOpen(cfg);
      try {
        const vbs = await snmpGet(ss, ['1.3.6.1.2.1.1.5.0', '1.3.6.1.2.1.1.1.0']);
        return res.json({ ok: true, sys_name: vbStr(vbs[0]?.value), sys_descr: vbStr(vbs[1]?.value).slice(0, 200), host: cfg.host });
      } catch (e) { return res.status(400).json({ error: `${cfg.host}: ${snmpErr(e)}` }); }
      finally { try { ss.close(); } catch (e) {} }
    }
    bluemax.forget(req.params.id);
    const t = await bluemax.call(req.params.id, 'GET', '/co/current-time');
    res.json({ ok: true, current_time: t?.current_time || t });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// 인터페이스·라우팅·주소 객체 → 대역 후보
app.get('/api/fw-devices/:id/discover', authMiddleware, requireWrite, async (req, res) => {
  const id = req.params.id, out = { interfaces: [], routes: [], objects: [], errors: [], raw: {} };
  const want = req.query.raw === '1';
  try {
    const d0 = await queryOne('SELECT * FROM fw_devices WHERE id=?', [id]);
    if (d0?.api_type === 'SNMP') {
      const cfg = await snmpConfig(d0);
      const vrfs = [''].concat(String(cfg.vrfs || '').split(/[\s,]+/).filter(Boolean));
      for (const v of vrfs) {
        try { const r = await snmpCollect(cfg, v); out.interfaces.push(...r.interfaces); out.routes.push(...r.routes); out.errors.push(...r.errors); }
        catch (e) { out.errors.push(`${v ? '[VRF ' + v + '] ' : ''}${cfg.host}: ${snmpErr(e)}`); }
      }
      // 같은 대역 중복 제거 (VRF 여러 개에서 겹칠 수 있음)
      const uniq = (arr, key) => { const seen = new Set(); return arr.filter(x => { const k = key(x); if (seen.has(k)) return false; seen.add(k); return true; }); };
      out.interfaces = uniq(out.interfaces, x => x.cidr + '|' + x.zone);
      out.routes = uniq(out.routes, x => x.cidr + '|' + x.gw + '|' + x.vrf);
      out.source = 'snmp';
      return res.json(out);
    }
    const dev = await bluemax.loadDev(id);
    // 1) 인터페이스 (하위 children 포함)
    try {
      const list = await bluemax.call(dev, 'GET', '/sm/interfaces');
      if (want) out.raw.interfaces = list;
      const walk = (arr, parent) => (arr || []).forEach(f => {
        const ips = [];
        if (f.ipaddress && f.netmask != null && f.netmask !== '') ips.push([f.ipaddress, f.netmask]);
        for (const a of f.mode?.ipv4?.address || []) if (a.ipaddress) ips.push([a.ipaddress, a.netmask]);
        const seen = new Set();
        for (const [ip, m] of ips) {
          const bits = maskBits(m); if (bits == null || bits > 32 || ip === '0.0.0.0') continue;
          const cidr = netOf(ip, bits); if (seen.has(cidr)) continue; seen.add(cidr);
          out.interfaces.push({ cidr, ifc: f.name || f.id || parent || '', ip, zone: BM_ZONE[f.zone] || '', desc: f.desc || '', up: f.link_up });
        }
        if (Array.isArray(f.children)) walk(f.children, f.name);
      });
      walk(Array.isArray(list) ? list : list?.list || list?.children || []);
    } catch (e) { out.errors.push('인터페이스: ' + e.message); }
    // 2) 라우팅 현황 (전체 프로토콜, 페이지 반복)
    try {
      for (let page = 1; page <= 20; page++) {
        const r = await bluemax.call(dev, 'GET', `/sm/routing-status/routings?max_page=500&page=${page}`);
        if (want && page === 1) out.raw.routes = r;
        const rows = r?.rlist || (Array.isArray(r) ? r : []);
        for (const x of rows) {
          let dest = String(x.dest || '');
          if (!dest.includes('/') && x.dest_mask != null) dest += '/' + x.dest_mask;
          if (!dest.includes('/')) dest += '/32';
          if (dest === '0.0.0.0/0') continue;
          const gw = (x.gw || [])[0] || {};
          out.routes.push({ cidr: dest, proto: BM_PROTO[x.protocol] || String(x.protocol || ''), gw: gw.addr || '', ifc: gw.ifc_name || '', type: x.route_type });
        }
        if (!rows.length || !r?.count || page * 500 >= r.count) break;
      }
    } catch (e) { out.errors.push('라우팅: ' + e.message); }
    // 3) 주소 객체 (네트워크·호스트) — 이름을 별칭으로 쓰기 위함
    for (const kind of ['network', 'host']) {
      try {
        const list = await bluemax.call(dev, 'GET', `/op/${kind}/4/objects`);
        if (want) out.raw[kind] = Array.isArray(list) ? list.slice(0, 5) : list;
        for (const o of Array.isArray(list) ? list : []) {
          const l = o.ip_list || {};
          let cidr = '';
          if (kind === 'network') cidr = o.addr_obj_type === 3 ? `${l.ip_info1}~${l.ip_info2}` : (l.ip_info1 ? `${l.ip_info1}/${maskBits(l.ip_info2) ?? l.ip_info2}` : '');
          else cidr = l.ip_info1 || o.ip || (Array.isArray(o.ip_list) ? o.ip_list.map(x => x.ip_info1 || x.ip).filter(Boolean).join(', ') : '');
          if (cidr) out.objects.push({ kind, name: o.name, cidr, zone: BM_ZONE[o.zone] || '', desc: o.desc || '', used: !!o.ref?.fw_ref });
        }
      } catch (e) { out.errors.push(`${kind === 'network' ? '네트워크' : '호스트'} 객체: ` + e.message); }
    }
    res.json(out);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// 선택한 후보를 대역으로 일괄 등록
app.post('/api/fw-devices/:id/import-networks', authMiddleware, requireWrite, async (req, res) => {
  try {
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    const devIds = new Set((await queryAll('SELECT id FROM fw_devices')).map(r => r.id));
    // 같은 대역은 한 장비에만: 이미 다른 장비에 있으면 선택한 장비로 옮김
    const rows = await queryAll('SELECT id, cidr, name, fw_id FROM fw_networks');
    const have = new Map(rows.map(r => [r.cidr.trim(), r]));
    let added = 0, renamed = 0, moved = 0;
    for (const it of items) {
      const cidr = s(it.cidr); if (!cidr) continue;
      const target = devIds.has(parseInt(it.fw_id, 10)) ? parseInt(it.fw_id, 10) : parseInt(req.params.id, 10);
      const ex = have.get(cidr);
      if (ex) {
        if (ex.fw_id !== target) { await dbRun('UPDATE fw_networks SET fw_id=? WHERE id=?', [target, ex.id]); ex.fw_id = target; moved++; }
        // 주소 객체에서 가져온 경우: 이름을 별칭으로 덮어씀
        if (it.rename && s(it.name) && s(it.name) !== ex.name) { await dbRun('UPDATE fw_networks SET name=? WHERE id=?', [s(it.name), ex.id]); ex.name = s(it.name); renamed++; }
        continue;
      }
      const ins = await dbRun('INSERT INTO fw_networks (cidr, name, fw_id, memo) VALUES (?,?,?,?)', [cidr, s(it.name), target, s(it.memo)]);
      have.set(cidr, { id: ins.insertId, cidr, name: s(it.name), fw_id: target }); added++;
    }
    res.json({ added, renamed, moved });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// 요청 줄이 현재 정책으로 허용되는지 확인 (방화벽의 '적용 정책 검색' 기능, 읽기 전용)
// body: { checks: [{ key, src, dst, proto: 'TCP'|'UDP'|'ICMP', port }] }  — src/dst는 대표 IPv4 한 개
app.post('/api/fw-devices/:id/rule-check', authMiddleware, requireWrite, async (req, res) => {
  try {
    const id = req.params.id, dev = await bluemax.loadDev(id);
    const checks = (Array.isArray(req.body?.checks) ? req.body.checks : []).slice(0, 100);
    const protos = await bluemax.cached(id, 'protocols', 3600e3, () => bluemax.call(dev, 'GET', '/op/service/protocols'));
    const protoId = name => (protos || []).find(p => String(p.name).toUpperCase() === name)?.prtc_obj_id
      ?? (protos || []).find(p => p.prtc === ({ TCP: 6, UDP: 17, ICMP: 1 })[name])?.prtc_obj_id;
    const ifcs = await bluemax.cached(id, 'interfaces', 600e3, () => bluemax.call(dev, 'GET', '/sm/interfaces').catch(() => []));
    const ifZone = {};
    const walk = arr => (arr || []).forEach(f => { if (f.name) ifZone[f.name] = f.zone; walk(f.children); });
    walk(Array.isArray(ifcs) ? ifcs : []);
    const rules = await bluemax.cached(id, 'rules', 120e3, () => bluemax.call(dev, 'GET', '/po/fw/4/rules').catch(() => []));
    const ruleById = Object.fromEntries((Array.isArray(rules) ? rules : []).filter(r => r.fw_rule_id != null).map(r => [r.fw_rule_id, r]));
    const nowT = await bluemax.call(dev, 'GET', '/co/current-time').then(r => String(r?.current_time || '').slice(0, 19)).catch(() => '');
    const time = nowT || new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 19).replace('T', ' ');
    const ACTION = { 1: '허용', 2: '거부', 3: '거절(ICMP)', 4: '거절(Reset)' };
    const results = [];
    for (const c of checks) {
      const r = { key: c.key };
      try {
        const proto = String(c.proto || 'TCP').toUpperCase(), pid = protoId(proto);
        if (pid == null) throw new Error(`프로토콜 ${proto}를 장비에서 찾지 못함`);
        // 유입 Zone: 출발지 IP가 어느 인터페이스 쪽인지 장비의 라우팅으로 판단
        let zone = 1;
        try {
          const lk = await bluemax.call(dev, 'GET', '/sm/routing-status/lookup-route?q=' + encodeURIComponent(`dest_addr=${c.src}`));
          if (lk?.gw_ifc_name && ifZone[lk.gw_ifc_name] in BM_ZONE && ifZone[lk.gw_ifc_name] >= 1 && ifZone[lk.gw_ifc_name] <= 3) zone = ifZone[lk.gw_ifc_name];
          r.in_ifc = lk?.gw_ifc_name || '';
        } catch (e) {}
        r.zone = BM_ZONE[zone];
        const body = { zone, protocol: pid, src: c.src, dst: c.dst, time };
        if (proto !== 'ICMP' || c.port != null) body.dst_port = +(c.port || 0);
        if (proto !== 'ICMP') body.src_port = 50000;
        const search = async (b) => {
          let hits;
          try { hits = await bluemax.call(dev, 'POST', '/po/fw/4/apply-rules/search', b); }
          catch (e) { if (e.status === 400) hits = await bluemax.call(dev, 'POST', '/po/fw/4/apply-rules/search', { ...b, vlan: 1, app: '' }); else throw e; }
          // 걸리는 정책이 여러 개면 순번(seq)이 가장 앞선, 사용 중인 정책이 실제 적용 정책
          const list = (Array.isArray(hits) ? hits : []).map(h => {
            const rule = ruleById[h.fw_rule_id] || {};
            return { id: h.fw_rule_id, seq: h.seq, name: rule.name || '', actionCode: rule.action, action: ACTION[rule.action] || '', use: rule.use, desc: rule.desc || '' };
          }).sort((a, b) => (+a.seq || 1e9) - (+b.seq || 1e9));
          const eff = list.find(x => x.use !== 0) || null;
          return { list, eff, verdict: !eff ? 'none' : eff.actionCode === 1 ? 'allow' : eff.actionCode ? 'deny' : 'matched' };
        };
        const main = await search(body);
        r.verdict = main.verdict;
        if (main.eff) { const { actionCode, ...rule } = main.eff; r.rule = rule; }
        r.hits = main.list.map(({ actionCode, ...x }) => x);
        r.probe = { src: c.src, dst: c.dst, proto, port: body.dst_port, zone: BM_ZONE[zone], ifc: r.in_ifc || '' };
        // 허용이 아니면 다른 유입 Zone으로도 검사 → Zone 판정 차이인지 알려 줌
        if (r.verdict !== 'allow') {
          r.alt = [];
          for (const z of [1, 2, 3].filter(z => z !== zone)) {
            try { const a = await search({ ...body, zone: z }); if (a.verdict === 'allow') r.alt.push({ zone: BM_ZONE[z], rule: (({ actionCode, ...x }) => x)(a.eff) }); } catch (e) {}
          }
        }
      } catch (e) { r.verdict = 'error'; r.error = e.message; }
      results.push(r);
    }
    res.json({ results, checked_at: time });
  } catch (e) { res.status(400).json({ error: e.message }); }
});


// 계정 목록: app_settings 'gw_accounts' = [{ gw_id, pw (암호화), enabled, updated_at, updated_by }]
// (이전 단일 계정 gw_id/gw_pw가 있으면 목록으로 옮김)
async function loadGwAccounts() {
  const row = await getSetting('gw_accounts');
  if (row?.v) { try { return JSON.parse(row.v); } catch { return []; } }
  const id = await getSetting('gw_id'), pw = await getSetting('gw_pw');
  if (id?.v) return [{ gw_id: id.v, pw: pw?.v || '', enabled: true, updated_at: pw?.updated_at || id.updated_at, updated_by: pw?.updated_by || id.updated_by || '' }];
  return [];
}
async function saveGwAccounts(list, by) {
  await setSetting('gw_accounts', JSON.stringify(list), by);
  await setSetting('gw_cred_version', String(Date.now()), by);
}
async function loginStatusOf(gwId) {
  const st = await getSetting('gw_login_status:' + gwId);
  return st?.v ? JSON.parse(st.v) : null;
}
const isBot = req => req.user?.role === 'admin' || req.user?.username === GW_BOT_USER;

// 관리자 화면용: 비밀번호 자체는 내려주지 않음
app.get('/api/gw-settings', authMiddleware, requireAdmin, async (req, res) => {
  try {
    const list = await loadGwAccounts();
    const accounts = [];
    for (const a of list) accounts.push({ gw_id: a.gw_id, has_password: !!a.pw, enabled: a.enabled !== false,
      updated_at: a.updated_at || null, updated_by: a.updated_by || '', login_status: await loginStatusOf(a.gw_id) });
    res.json({ accounts });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// 계정 추가/수정: body { gw_pw?, enabled? }
app.put('/api/gw-settings/accounts/:gwId', authMiddleware, requireAdmin, async (req, res) => {
  try {
    const gwId = s(req.params.gwId);
    if (!gwId) return res.status(400).json({ error: 'ID 필요' });
    const list = await loadGwAccounts();
    let a = list.find(x => x.gw_id === gwId);
    if (!a) {
      if (!req.body?.gw_pw) return res.status(400).json({ error: '새 계정은 비밀번호가 필요합니다' });
      a = { gw_id: gwId, pw: '', enabled: true }; list.push(a);
    }
    if (req.body?.gw_pw) a.pw = encryptText(req.body.gw_pw);
    if (req.body?.enabled !== undefined) a.enabled = !!req.body.enabled;
    a.updated_at = new Date().toISOString(); a.updated_by = req.user?.name || '';
    await saveGwAccounts(list, req.user?.name);
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/gw-settings/accounts/:gwId', authMiddleware, requireAdmin, async (req, res) => {
  try {
    const list = (await loadGwAccounts()).filter(x => x.gw_id !== req.params.gwId);
    await saveGwAccounts(list, req.user?.name);
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// GW 접수 화면용: 계정 ID와 로그인 상태만 (비밀번호 없음)
app.get('/api/gw-accounts', authMiddleware, async (req, res) => {
  try {
    const out = [];
    for (const a of await loadGwAccounts()) if (a.enabled !== false && a.pw) out.push({ gw_id: a.gw_id, login_status: await loginStatusOf(a.gw_id) });
    res.json(out);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// gw-collector 전용: 관리자 또는 수집 계정(gw-bot)만 복호화된 값 조회
app.get('/api/gw-settings/credentials', authMiddleware, async (req, res) => {
  if (!isBot(req)) return res.status(403).json({ error: '수집 계정만 조회할 수 있습니다' });
  try {
    const ver = await getSetting('gw_cred_version');
    const accounts = [];
    for (const a of await loadGwAccounts()) {
      if (a.enabled === false || !a.pw) continue;
      try { accounts.push({ gw_id: a.gw_id, gw_pw: decryptText(a.pw) }); }
      catch { /* 키가 바뀌어 복호화 불가 → 제외 */ }
    }
    res.json({ accounts, version: ver?.v || '' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// gw-collector가 로그인 결과를 보고 → 화면에 표시
app.post('/api/gw-settings/status', authMiddleware, requireWrite, async (req, res) => {
  try {
    const { gw_id, ok, message } = req.body || {};
    await setSetting('gw_login_status:' + s(gw_id), JSON.stringify({ ok: !!ok, message: s(message).slice(0, 500), at: new Date().toISOString() }), req.user?.name);
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── 지금 검색 (GW 접수 화면 → gw-collector) ──────────────────────
// app_settings 'gw_run' = { id, gw_id('all'|ID), by, requested_at, state(requested|running|done|error), message, added, finished_at }
async function getRun() { const r = await getSetting('gw_run'); return r?.v ? JSON.parse(r.v) : null; }
app.get('/api/gw-run', authMiddleware, async (req, res) => {
  try { res.json(await getRun() || {}); } catch(e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/gw-run', authMiddleware, requireWrite, async (req, res) => {
  try {
    const cur = await getRun();
    if (cur && ['requested', 'running'].includes(cur.state) && Date.now() - new Date(cur.requested_at).getTime() < 15 * 60e3)
      return res.status(409).json({ error: '이미 검색이 진행 중입니다' });
    const run = { id: String(Date.now()), gw_id: s(req.body?.gw_id) || 'all', by: req.user?.name || '', requested_at: new Date().toISOString(), state: 'requested' };
    await setSetting('gw_run', JSON.stringify(run), req.user?.name);
    res.json(run);
  } catch(e) { res.status(500).json({ error: e.message }); }
});
// gw-collector가 진행 상태 보고
app.post('/api/gw-run/:runId/status', authMiddleware, async (req, res) => {
  if (!isBot(req)) return res.status(403).json({ error: '수집 계정만 가능합니다' });
  try {
    const cur = await getRun();
    if (!cur || cur.id !== req.params.runId) return res.status(404).json({ error: 'Not found' });
    const { state, message, added } = req.body || {};
    Object.assign(cur, { state: s(state) || cur.state, message: s(message).slice(0, 500), added: added ?? cur.added });
    if (['done', 'error'].includes(cur.state)) cur.finished_at = new Date().toISOString();
    await setSetting('gw_run', JSON.stringify(cur), req.user?.name);
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});



// ══ 🏢 서버팜(Bluemax) 방화벽 정책: 대기열 → 겹침 확인 → 객체 재사용/생성 → 정책 추가 → 적용 ══
// 위치: Source가 같은 정책 중 가장 위(순번이 가장 앞선) 정책의 바로 위. 없으면 선택한 그룹의 맨 위.
const fpZoneName = z => BM_ZONE[z] || '';
// 장비의 객체·정책을 읽어 IP/포트로 펼친 스냅샷 (2분 캐시)
async function fpSnapshot(devId, refresh) {
  if (refresh) bluemax.forget(devId);
  return bluemax.cached(devId, 'farmsnap', 120e3, async () => {
    const dev = await bluemax.loadDev(devId);
    const get = p => bluemax.call(dev, 'GET', p).catch(e => { e.path = p; throw e; });
    const [hosts, nets, groups, srvs, srvGroups, fwGroups, rules, protos, domains] = await Promise.all([
      get('/op/host/4/objects'), get('/op/network/4/objects'), get('/op/group/4/objects?q=' + encodeURIComponent('detail=1')).catch(() => []),
      get('/op/service/objects'), get('/op/service-group/objects?q=' + encodeURIComponent('detail=1')).catch(() => []),
      get('/po/fw/4/groups'), get('/po/fw/4/rules'), get('/op/service/protocols'), get('/op/domain/4/objects').catch(() => [])]);
    const addr = {};   // id → { id, name, type, zone, toks:[{r}|{any}|{s}], ips:[표시] }
    const tokOf = (type, ipl) => {
      if (type === 1) { const ip = Array.isArray(ipl) ? ipl[0] : ipl?.ip_info1 || ipl; return ip ? [azAddrTok(String(ip))] : []; }
      if (type === 2) return ipl?.ip_info1 ? [azAddrTok(`${ipl.ip_info1}/${maskBits(ipl.ip_info2)}`)] : [];
      if (type === 3) return ipl?.ip_info1 ? [azAddrTok(`${ipl.ip_info1}-${ipl.ip_info2}`)] : [];
      return [];
    };
    for (const o of [...(hosts || []), ...(nets || [])]) addr[o.addr_obj_id] = { id: o.addr_obj_id, name: o.name, type: o.addr_obj_type, zone: o.zone, toks: tokOf(o.addr_obj_type, o.ip_list), ips: tokOf(o.addr_obj_type, o.ip_list).map(t => t.t) };
    for (const o of domains || []) if (o.dmn_name) addr[o.addr_obj_id] = { id: o.addr_obj_id, name: o.name, type: 5, zone: o.zone, domain: String(o.dmn_name).toLowerCase(), toks: [azAddrTok(o.dmn_name)], ips: [o.dmn_name] };
    for (const g of groups || []) addr[g.addr_obj_id] = { id: g.addr_obj_id, name: g.name, type: 4, zone: g.zone, members: (g.mmbr_obj || []).map(m => m.addr_obj_id), memberObjs: g.mmbr_obj || [] };
    const expandAddr = (id, seen = new Set()) => {
      const o = addr[id]; if (!o || seen.has(id)) return []; seen.add(id);
      if (o.type !== 4) return o.toks;
      return (o.members || []).flatMap(mid => addr[mid] ? expandAddr(mid, seen) : tokOf((o.memberObjs.find(m => m.addr_obj_id === mid) || {}).addr_obj_type, (o.memberObjs.find(m => m.addr_obj_id === mid) || {}).ip_list));
    };
    const protoName = p => { const n = String(p?.name || '').toUpperCase(); return /^(TCP|UDP|ICMP)$/.test(n) ? n : p?.prtc === 6 ? 'TCP' : p?.prtc === 17 ? 'UDP' : p?.prtc === 1 ? 'ICMP' : /ANY|ALL/.test(n) || p?.prtc === 0 ? '*' : n || '?'; };
    const srv = {};    // id → { id, name, tuples:[{p, r}], port, proto }
    const tuplesOf = s => {
      const p = protoName(s.prtc), ports = String(s.srv_port ?? '*').split(',').map(x => x.trim()).filter(Boolean);
      if (p === '*' || p === 'ICMP') return [{ p, r: [0, 65535] }];
      return ports.map(x => x === '*' ? { p, r: [0, 65535] } : (m => m ? { p, r: [+m[1], +(m[2] || m[1])] } : null)(x.match(/^(\d+)(?:\s*-\s*(\d+))?$/))).filter(Boolean);
    };
    for (const s of srvs || []) srv[s.srv_obj_id] = { id: s.srv_obj_id, name: s.name, proto: protoName(s.prtc), port: String(s.srv_port ?? ''), start: String(s.start_port ?? '*'), tuples: tuplesOf(s) };
    for (const g of srvGroups || []) srv[g.srv_obj_id] = { id: g.srv_obj_id, name: g.name, group: true, tuples: (g.mmbr_obj || []).flatMap(m => srv[m.srv_obj_id]?.tuples || tuplesOf(m)) };
    const grpName = Object.fromEntries((fwGroups || []).map(g => [g.fw_grp_id, g.name]));
    const list = (rules || []).filter(r => r.fw_rule_id != null && !r.is_group).map(r => {
      const src = (r.src || []).filter(x => !x.excpt), dst = (r.dst || []).filter(x => !x.excpt);
      return { id: r.fw_rule_id, seq: +r.seq, grp: r.fw_grp_id, grp_name: grpName[r.fw_grp_id] || '', name: r.name, desc: r.desc || '', action: r.action, use: r.use,
        src: src.map(x => ({ id: x.addr_obj_id, name: x.name, type: x.addr_obj_type })), dst: dst.map(x => ({ id: x.addr_obj_id, name: x.name, type: x.addr_obj_type })), srv: (r.srv || []).map(x => ({ id: x.srv_obj_id, name: x.name })),
        excpt: (r.src || []).some(x => x.excpt) || (r.dst || []).some(x => x.excpt),
        dims: { src: src.length ? src.flatMap(x => expandAddr(x.addr_obj_id)) : [{ any: true, t: '*' }], dst: dst.length ? dst.flatMap(x => expandAddr(x.addr_obj_id)) : [{ any: true, t: '*' }],
          svc: (r.srv || []).length ? (r.srv || []).flatMap(x => srv[x.srv_obj_id]?.tuples || []) : [{ p: '*', r: [0, 65535] }] } };
    }).sort((a, b) => a.seq - b.seq);
    return { at: Date.now(), addr, srv, groups: (fwGroups || []).sort((a, b) => a.seq - b.seq), rules: list, protos: protos || [], expandAddr };
  });
}
// 도메인 객체로 만들 값 (예: spamout.ksm.co.kr, *.example.com)
const FP_DOMAIN_RE = /^(\*\.)?([a-z0-9_-]+\.)+[a-z]{2,63}$/i;
// 새 규칙(화면 입력) → 정규화
function fpBuildRule(f) {
  const err = m => { const e = new Error(m); e.status = 400; throw e; };
  const name = s(f.name); if (!name) err('이름을 입력하세요'); if (name.length > 31) err('Bluemax 정책 이름은 31자 이하여야 합니다');
  const src = azSplit(f.source), dst = azSplit(f.dest);
  if (!src.length) err('Source를 입력하세요'); if (!dst.length) err('Destination을 입력하세요');
  for (const v of [...src, ...dst]) { const t = azAddrTok(v); if (!t.any && !t.r && !FP_DOMAIN_RE.test(v)) err(`IP/대역/도메인으로 읽을 수 없습니다: ${v}`); }
  if (Array.isArray(f.svcs) && f.svcs.length) {   // [{proto, port}] 그대로 (요청서에서 프로토콜마다 포트가 다를 때)
    const svcs = [];
    for (const x of f.svcs) {
      const proto = ({ tcp: 'TCP', udp: 'UDP', icmp: 'ICMP', any: 'Any' })[String(x.proto || '').toLowerCase()]; if (!proto) err(`프로토콜 오류: ${x.proto}`);
      const port = proto === 'Any' || proto === 'ICMP' ? '*' : s(x.port); if (!AZ_PORT_RE.test(port)) err(`포트 형식 오류: ${x.port}`);
      if (!svcs.some(y => y.proto === proto && y.port === port)) svcs.push({ proto, port });
    }
    return { name, desc: s(f.description).slice(0, 256), src, dst, svcs: svcs.some(x => x.proto === 'Any') ? [{ proto: 'Any', port: '*' }] : svcs, action: 1 };
  }
  const protocols = azSplit(f.protocols).map(p => ({ tcp: 'TCP', udp: 'UDP', icmp: 'ICMP', any: 'Any' })[p.toLowerCase()]).filter(Boolean);
  if (!protocols.length) err('프로토콜을 선택하세요');
  let ports = azSplit(f.ports);
  if (protocols.includes('Any') || protocols.every(p => p === 'ICMP')) ports = ['*'];
  if (!ports.length) err('포트를 입력하세요 (전체는 *)');
  const bad = ports.find(p => !AZ_PORT_RE.test(p)); if (bad) err(`포트 형식 오류: ${bad}`);
  const svcs = protocols.includes('Any') ? [{ proto: 'Any', port: '*' }] : protocols.flatMap(p => p === 'ICMP' ? [{ proto: 'ICMP', port: '*' }] : ports.map(port => ({ proto: p, port })));
  return { name, desc: s(f.description).slice(0, 256), src, dst, svcs, action: 1 };
}
const fpTuples = svcs => svcs.map(x => x.proto === 'Any' || x.proto === 'ICMP' ? { p: x.proto === 'Any' ? '*' : 'ICMP', r: [0, 65535] } : (m => ({ p: x.proto, r: [+m[1], +(m[2] || m[1])] }))(String(x.port === '*' ? '0-65535' : x.port).match(/^(\d+)(?:-(\d+))?$/)));
const fpDims = rule => ({ src: rule.src.map(v => azAddrTok(v)), dst: rule.dst.map(v => azAddrTok(v)), svc: fpTuples(rule.svcs) });
const fpTupStr = t => (t.p === '*' ? 'ANY' : t.p) + (t.p === '*' || t.p === 'ICMP' ? '' : ' ' + (t.r[0] === 0 && t.r[1] === 65535 ? '*' : t.r[0] === t.r[1] ? t.r[0] : `${t.r[0]}-${t.r[1]}`));
// 서비스(프로토콜+포트) 비교
function fpSvcCmp(A, B) {
  const hits = [];
  for (const a of A) for (const b of B) {
    if (!(a.p === b.p || a.p === '*' || b.p === '*')) continue;
    const f = Math.max(a.r[0], b.r[0]), to = Math.min(a.r[1], b.r[1]);
    if (f <= to) hits.push(fpTupStr({ p: a.p === '*' ? b.p : a.p, r: [f, to] }));
  }
  const subset = A.every(a => B.some(b => (b.p === '*' || b.p === a.p) && b.r[0] <= a.r[0] && a.r[1] <= b.r[1]));
  return { inter: hits.length > 0, subset, hits: [...new Set(hits)] };
}
function fpCompare(nd, od) {
  const s = azSetCmp(nd.src, od.src, 'ip'); if (!s.inter) return null;
  const d = azSetCmp(nd.dst, od.dst, 'ip'); if (!d.inter) return null;
  const v = fpSvcCmp(nd.svc, od.svc); if (!v.inter) return null;
  const newIn = s.subset && d.subset && v.subset, oldIn = azSetCmp(od.src, nd.src, 'ip').subset && azSetCmp(od.dst, nd.dst, 'ip').subset && fpSvcCmp(od.svc, nd.svc).subset;
  return { relation: newIn && oldIn ? 'same' : newIn ? 'covered' : oldIn ? 'covers' : 'partial', detail: { src: s.hits.slice(0, 20), dst: d.hits.slice(0, 20), svc: v.hits.slice(0, 20) } };
}
// 화면 표시용: 값마다 상대 규칙과 겹치는지
function fpMarkExisting(r, snap, nd) {
  const mk = (objs, dim) => objs.length ? objs.map(o => { const toks = snap.expandAddr(o.id); return { v: o.name, hit: azSetCmp(toks.length ? toks : [{ s: 'x' }], nd[dim], 'ip').inter, ips: toks.map(t => t.t).slice(0, 10) }; }) : [{ v: 'ANY', hit: true }];
  return { src: mk(r.src, 'src'), dst: mk(r.dst, 'dst'),
    svc: r.srv.length ? r.srv.map(x => ({ v: x.name, hit: fpSvcCmp(snap.srv[x.id]?.tuples || [], nd.svc).inter, ips: (snap.srv[x.id]?.tuples || []).map(fpTupStr).slice(0, 10) })) : [{ v: 'ANY', hit: true }], desc: r.desc };
}
function fpMarkMine(rule, od) {
  return { src: rule.src.map(v => ({ v, hit: azSetCmp([azAddrTok(v)], od.src, 'ip').inter })), dst: rule.dst.map(v => ({ v, hit: azSetCmp([azAddrTok(v)], od.dst, 'ip').inter })),
    svc: rule.svcs.map(x => ({ v: x.proto === 'Any' ? 'ANY' : x.proto === 'ICMP' ? 'ICMP' : `${x.proto} ${x.port}`, hit: fpSvcCmp(fpTuples([x]), od.svc).inter })), desc: rule.desc };
}
const fpKey = toks => toks.map(t => t.any ? '*' : t.r ? `${t.r[0]}-${t.r[1]}` : t.s).sort().join('|');
async function fpAnalyze(devId, rule, excludeId, pos) {
  const snap = await fpSnapshot(devId), nd = fpDims(rule), overlaps = [], same = [];
  const sk = fpKey(nd.src), dk = fpKey(nd.dst);
  // 새 정책보다 아래에 있을 거부 정책(예: 맨 아래 전체 차단)은 영향이 없으므로 겹침에서 뺌
  const ref = pos?.pre_rule_id ? snap.rules.find(x => x.id === pos.pre_rule_id) : null;
  const posSeq = ref ? (pos.up_down === 1 ? ref.seq : ref.seq + 1) : null;
  const isCatchAll = r => r.dims.src.some(x => x.any) && r.dims.dst.some(x => x.any) && r.dims.svc.some(x => x.p === '*');
  for (const r of snap.rules) {
    if (r.excpt) continue;
    if (r.action !== 1 && (posSeq != null ? r.seq >= posSeq : isCatchAll(r))) continue;
    const cmp = fpCompare(nd, r.dims);
    if (cmp) overlaps.push({ where: 'device', rule_id: r.id, seq: r.seq, group: r.grp_name, rule: r.name, action: r.action === 1 ? 'Allow' : 'Deny', use: r.use, ...cmp, existing: fpMarkExisting(r, snap, nd), mine: fpMarkMine(rule, r.dims) });
    if (fpKey(r.dims.src) === sk && fpKey(r.dims.dst) === dk && r.action === 1) {
      const add = rule.svcs.filter(x => !fpSvcCmp(fpTuples([x]), r.dims.svc).subset);
      same.push({ where: 'device', rule_id: r.id, seq: r.seq, group: r.grp_name, rule: r.name, services: r.srv.map(x => x.name), add_svcs: add });
    }
  }
  const qs = await queryAll("SELECT * FROM farm_fw_queue WHERE device_id=? AND status IN ('pending','failed','unknown')", [devId]);
  for (const q of qs) {
    if (excludeId && q.id == excludeId) continue;
    let r; try { r = JSON.parse(q.rule); } catch (e) { continue; }
    if (q.op === 'merge') continue;
    const od = fpDims(r), cmp = fpCompare(nd, od);
    if (cmp) overlaps.push({ where: 'queue', queue_id: q.id, rule: r.name, ...cmp, existing: fpMarkMine(r, nd), mine: fpMarkMine(rule, od) });
    if (fpKey(od.src) === sk && fpKey(od.dst) === dk) same.push({ where: 'queue', queue_id: q.id, rule: r.name, services: r.svcs.map(x => `${x.proto} ${x.port}`), add_svcs: rule.svcs.filter(x => !fpSvcCmp(fpTuples([x]), od.svc).subset) });
  }
  const order = { same: 0, covered: 1, covers: 2, partial: 3 };
  overlaps.sort((a, b) => order[a.relation] - order[b.relation] || (a.seq ?? 1e9) - (b.seq ?? 1e9));
  return { overlaps, same };
}
// 사용자가 고른 위치 (기준 정책의 위/아래)
function fpPosLabel(ref, upDown) { return `#${ref.seq} '${ref.name}' 바로 ${upDown === 1 ? '위' : '아래'} (그룹 ${ref.grp_name})`; }
const fpParsePos = q => { try { const p = JSON.parse(q.position || 'null'); return p && p.pre_rule_id ? p : null; } catch (e) { return null; } };
// 위치 지정 후보: 고른 Source/Destination 값과 같은 IP의 객체가 들어 있는 정책
function fpCandidates(snap, rule, basis, value) {
  const vals = value ? [value] : rule[basis];
  const keys = new Set(vals.map(v => fpKey([azAddrTok(v)])));
  return snap.rules.filter(r => r[basis].some(o => {
    const a = snap.addr[o.id]; if (!a) return false;
    if (keys.has(fpKey(snap.expandAddr(o.id)))) return true;
    return a.type === 4 && (a.members || []).some(mid => keys.has(fpKey(snap.expandAddr(mid))));
  }));
}
const fpRuleView = (r, snap) => ({ id: r.id, seq: r.seq, group: r.grp_name, name: r.name, desc: r.desc, action: r.action === 1 ? 'Allow' : 'Deny', use: r.use,
  src: r.src.length ? r.src.map(o => ({ v: o.name, ips: (snap.expandAddr(o.id) || []).map(x => x.t).slice(0, 10) })) : [{ v: 'ANY' }],
  dst: r.dst.length ? r.dst.map(o => ({ v: o.name, ips: (snap.expandAddr(o.id) || []).map(x => x.t).slice(0, 10) })) : [{ v: 'ANY' }],
  svc: r.srv.length ? r.srv.map(x => ({ v: x.name, ips: (snap.srv[x.id]?.tuples || []).map(fpTupStr).slice(0, 10) })) : [{ v: 'ANY' }] });
const fpDevOk = async id => { const d = await bluemax.loadDev(id); if (d.api_type !== 'Bluemax OpenAPI') throw Object.assign(new Error('Bluemax 장비가 아닙니다'), { status: 400 }); return d; };
app.get('/api/farm/devices', authMiddleware, requireWrite, async (req, res) => {
  try {
    const rows = await queryAll("SELECT id, name, kind, mgmt_ip, api_client_id, api_secret FROM fw_devices WHERE api_type='Bluemax OpenAPI' ORDER BY sort, id");
    res.json(rows.filter(r => r.api_client_id && r.api_secret).map(({ api_secret, api_client_id, ...r }) => r));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/farm/:dev/meta', authMiddleware, requireWrite, async (req, res) => {
  try {
    await fpDevOk(req.params.dev);
    const snap = await fpSnapshot(req.params.dev, !!req.query.refresh);
    res.json({ groups: snap.groups.map(g => ({ id: g.fw_grp_id, name: g.name, seq: g.seq, rule_cnt: g.rule_cnt })), rules: snap.rules.length, objects: Object.keys(snap.addr).length, services: Object.keys(snap.srv).length, at: snap.at });
  } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});
app.post('/api/farm/:dev/analyze', authMiddleware, requireWrite, async (req, res) => {
  try {
    await fpDevOk(req.params.dev);
    const b = req.body || {};
    let rule;
    if (b.queue_id) {
      const q = await queryOne('SELECT * FROM farm_fw_queue WHERE id=?', [b.queue_id]); if (!q) return res.status(404).json({ error: '없음' });
      rule = JSON.parse(q.rule);
      const out = await fpAnalyze(req.params.dev, rule, q.id, fpParsePos(q));
      await dbRun('UPDATE farm_fw_queue SET overlap=? WHERE id=?', [fpOverlapSummary(out.overlaps), q.id]);
      return res.json(out);
    }
    rule = fpBuildRule(b.form || {});
    const out = await fpAnalyze(req.params.dev, rule, b.exclude_id, null);
    res.json(out);
  } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});
const fpOverlapSummary = list => list.length ? JSON.stringify({ count: list.length, worst: list[0].relation, top: list.slice(0, 10) }) : null;
// 주소 객체 Zone: 장비 라우팅(경로 조회 → 나가는 인터페이스의 Zone)으로 판단. 판단 못 하면 null
async function fpZoneOf(dev, ip) {
  return bluemax.cached(dev.id, 'zone:' + ip, 600e3, async () => {
    try {
      const ifcs = await bluemax.cached(dev.id, 'interfaces', 600e3, () => bluemax.call(dev, 'GET', '/sm/interfaces'));
      const zmap = {}; const walk = a => (a || []).forEach(f => { if (f.name) zmap[f.name] = f.zone; walk(f.children); }); walk(Array.isArray(ifcs) ? ifcs : []);
      const lk = await bluemax.call(dev, 'GET', '/sm/routing-status/lookup-route?q=' + encodeURIComponent(`dest_addr=${ip}`));
      const z = zmap[lk?.gw_ifc_name];
      return { zone: [1, 2, 3].includes(z) ? z : null, ifc: lk?.gw_ifc_name || '' };
    } catch (e) { return { zone: null, ifc: '', err: e.message }; }
  });
}
// 주소 값 하나의 처리 계획: 재사용할 객체 / 새로 만들 Zone / Zone 확인 필요
const fpNameOk = n => /^[^\s'"<>\\]{1,63}$/.test(n);
const fpUniq = (base, used) => { let name = base; for (let i = 2; used.has(name); i++) name = `${base}_${i}`; return name; };
// 주소 객체 이름 = 호스트명(사람이 입력) + '_' + IP 부분(고정)
// 주소 값으로 만들 수 있는 객체 종류: 단일 IP=호스트, CIDR로 딱 맞는 대역=네트워크/범위, 그 밖의 범위=범위
function fpAddrKinds(t) {
  const size = t.r[1] - t.r[0] + 1, bits = 32 - Math.log2(size);
  if (size === 1) return ['host'];
  return Number.isInteger(bits) && t.r[0] % size === 0 ? ['network', 'range'] : ['range'];
}
function fpAddrSuffix(t, kind) {
  const size = t.r[1] - t.r[0] + 1, bits = 32 - Math.log2(size);
  kind = kind || fpAddrKinds(t)[0];
  return '_' + (kind === 'host' ? azN2ip(t.r[0]) : kind === 'network' ? `${azN2ip(t.r[0])}_${bits}` : `${azN2ip(t.r[0])}-${azN2ip(t.r[1])}`);
}
const fpHostOk = h => /^[^\s'"<>\\]+$/.test(h);
// 사용자가 정한 이름 확인 (장비에 같은 이름의 객체가 있으면 안 됨)
function fpNameCheck(custom, used) {
  if (!custom) return null;
  if (!fpNameOk(custom)) return '이름은 공백·따옴표 없이 63자 이하';
  if (used.has(custom)) return '장비에 같은 이름의 객체가 이미 있습니다';
  return null;
}
async function fpAddrPlan(dev, snap, v, override, custom, otype) {
  const t = azAddrTok(v);
  if (t.any) return { v, any: true, status: 'any' };
  if (!t.r) {   // 도메인 → 도메인 객체 (Zone은 경로로 알 수 없으니 사람이 고름)
    const dn = String(v).trim().toLowerCase(), zone = [1, 2, 3, 5].includes(+override) ? +override : null;
    const same = Object.values(snap.addr).filter(o => o.type === 5 && o.domain === dn);
    const pick = zone != null ? (same.find(o => o.zone === zone) || same.find(o => o.zone === 5)) : (same.length === 1 ? same[0] : same.find(o => o.zone === 5));
    const base = { v, kind: 'domain', auto: null, ifc: '', override: zone, zone, others: same.filter(o => o !== pick).map(o => `${o.name} (${fpZoneName(o.zone)})`) };
    if (pick) return { ...base, status: 'reuse', zone: pick.zone, obj: pick.name, obj_id: pick.id, obj_type: 5 };
    const cn = s(custom), name = cn || dn.replace(/^\*\./, 'any.');
    let name_err = null;
    if (!/^[^\s'"<>\\]+$/.test(name)) name_err = '이름에 공백·따옴표는 쓸 수 없습니다';
    else if (name.length > 255) name_err = '이름이 255자를 넘습니다';
    else if (Object.values(snap.addr).some(o => o.name === name)) name_err = '장비에 같은 이름의 객체가 이미 있습니다';
    return { ...base, status: zone == null ? 'need' : 'create', name, name_default: dn.replace(/^\*\./, 'any.'), name_custom: cn || null, name_err };
  }
  const repIp = azN2ip(t.r[0] === t.r[1] ? t.r[0] : t.r[0] + 1);
  const auto = await fpZoneOf(dev, repIp);
  const zone = [1, 2, 3, 5].includes(+override) ? +override : auto.zone;
  const same = Object.values(snap.addr).filter(o => o.type !== 4 && o.type !== 5 && o.toks?.length === 1 && o.toks[0].r && o.toks[0].r[0] === t.r[0] && o.toks[0].r[1] === t.r[1]);
  const pick = zone != null ? (same.find(o => o.zone === zone) || same.find(o => o.zone === 5)) : same.find(o => o.zone === 5);
  const kinds = fpAddrKinds(t), kind = kinds.includes(otype) ? otype : kinds[0];
  const base = { v, kind, kinds, auto: auto.zone, ifc: auto.ifc, override: [1, 2, 3, 5].includes(+override) ? +override : null, zone, others: same.filter(o => o !== pick).map(o => `${o.name} (${fpZoneName(o.zone)})`) };
  if (pick) return { ...base, status: 'reuse', zone: pick.zone, obj: pick.name, obj_id: pick.id, obj_type: pick.type };
  const suffix = fpAddrSuffix(t, kind), host = s(custom).replace(new RegExp(suffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'), '');
  let name_err = null, name = host ? host + suffix : null;
  if (!host) name_err = kind === 'host' ? '호스트명을 입력하세요' : '이름(앞부분)을 입력하세요';
  else if (!fpHostOk(host)) name_err = '이름에 공백·따옴표는 쓸 수 없습니다';
  else if (name.length > 48) name_err = '이름이 48자를 넘습니다 (Bluemax 제한)';
  else if (Object.values(snap.addr).some(o => o.name === name)) name_err = '장비에 같은 이름의 객체가 이미 있습니다';
  const nm = { name, suffix, host: host || null, name_custom: host || null, name_err };
  if (zone == null) return { ...base, ...nm, status: 'need' };
  return { ...base, ...nm, status: 'create' };
}
// 서비스 하나의 처리 계획: 재사용 / 생성(이름)
function fpSrvPlan(snap, x, custom) {
  const key = `${x.proto}:${x.port}`;
  if (x.proto === 'Any') return { key, label: 'ANY', status: 'any' };
  const want = fpTuples([x])[0], label = x.proto === 'ICMP' ? 'ICMP' : `${x.proto} ${x.port}`;
  const same = Object.values(snap.srv).find(o => !o.group && o.proto === want.p && (o.start === '*' || o.start === '' || o.start === '0-65535') && o.tuples.length === 1 && o.tuples[0].r[0] === want.r[0] && o.tuples[0].r[1] === want.r[1]);
  if (same) return { key, label, status: 'reuse', obj: same.name, obj_id: same.id };
  const used = new Set(Object.values(snap.srv).map(o => o.name)), cn = s(custom);
  const name_default = fpUniq(x.proto === 'ICMP' ? 'ICMP_ANY' : `${x.proto}_${x.port}`, used), name_err = fpNameCheck(cn, used);
  return { key, label, status: 'create', name: cn && !name_err ? cn : name_default, name_default, name_custom: cn || null, name_err };
}
async function fpRulePlan(devId, rule, snap) {
  const dev = await bluemax.loadDev(devId); snap = snap || await fpSnapshot(devId);
  const z = rule.zones || {}, n = rule.names || {}, ot = rule.otypes || {};
  const pl = { src: await Promise.all(rule.src.map(v => fpAddrPlan(dev, snap, v, z[v], n['a:' + v], ot[v]))), dst: await Promise.all(rule.dst.map(v => fpAddrPlan(dev, snap, v, z[v], n['a:' + v], ot[v]))),
    srv: rule.svcs.map(x => fpSrvPlan(snap, x, n['s:' + x.proto + ':' + x.port])) };
  // 이 정책 안에서 새로 만들 이름이 서로 겹치면 표시
  const seen = {};
  for (const x of [...pl.src, ...pl.dst, ...pl.srv]) if ((x.status === 'create' || x.status === 'need') && x.name) { if (seen[x.name] && seen[x.name] !== (x.v || x.key)) x.name_err = x.name_err || '같은 정책 안에서 이름이 겹칩니다'; seen[x.name] = x.v || x.key; }
  return pl;
}
const fpPlanNeed = pl => [...pl.src, ...pl.dst].filter(x => x.status === 'need').map(x => x.v);
const fpPlanNameErr = pl => [...pl.src, ...pl.dst, ...(pl.srv || [])].filter(x => x.name_err).map(x => `${x.v || x.label}: ${x.name_err}`);
const fpRow = r => ({ ...r, rule: (() => { try { return JSON.parse(r.rule); } catch (e) { return null; } })(), overlap: (() => { try { return r.overlap ? JSON.parse(r.overlap) : null; } catch (e) { return null; } })() });
app.get('/api/farm/:dev/queue', authMiddleware, requireWrite, async (req, res) => {
  try {
    const st = s(req.query.status);
    const where = st === 'done' ? "AND status IN ('done','canceled')" : "AND status IN ('pending','applying','failed','unknown')";
    const rows = (await queryAll(`SELECT * FROM farm_fw_queue WHERE device_id=? ${where} ORDER BY id DESC LIMIT 500`, [req.params.dev])).map(fpRow);
    if (st !== 'done') {
      const snap = await fpSnapshot(req.params.dev).catch(() => null);
      if (snap) for (const r of rows) if (r.op === 'add' && r.rule && ['pending', 'failed', 'unknown'].includes(r.status)) r.plan = await fpRulePlan(req.params.dev, r.rule, snap).catch(() => null);
    }
    res.json({ rows, job: fpJob.public(req.params.dev) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/farm/:dev/queue', authMiddleware, requireWrite, async (req, res) => {
  try {
    await fpDevOk(req.params.dev);
    const b = req.body || {}, by = req.user?.name || req.user?.username;
    const rule = fpBuildRule(b.form || {});
    if (b.op === 'merge') {
      if (b.target_queue_id) {   // 대기열 항목에 서비스 추가
        const q = await queryOne('SELECT * FROM farm_fw_queue WHERE id=? AND device_id=?', [b.target_queue_id, req.params.dev]);
        if (!q || !['pending', 'failed', 'unknown'].includes(q.status)) return res.status(400).json({ error: '대기·실패 상태 항목에만 추가할 수 있습니다' });
        const r = JSON.parse(q.rule), add = rule.svcs.filter(x => !fpSvcCmp(fpTuples([x]), fpTuples(r.svcs)).subset);
        r.svcs.push(...add);
        await dbRun("UPDATE farm_fw_queue SET rule=?, status='pending', error=NULL WHERE id=?", [JSON.stringify(r), q.id]);
        return res.json({ id: q.id, added: add });
      }
      const snap = await fpSnapshot(req.params.dev), tr = snap.rules.find(x => x.id == b.target_rule_id);
      if (!tr) return res.status(400).json({ error: '서비스를 추가할 기존 정책을 찾지 못했습니다' });
      const m = { ...rule, name: tr.name, mergeInto: tr.id, mergeName: tr.name, addSvcs: rule.svcs };
      const r = await dbRun("INSERT INTO farm_fw_queue (device_id, op, rule_name, rule, position, created_by, batch_id) VALUES (?,?,?,?,?,?,?)", [req.params.dev, 'merge', tr.name, JSON.stringify(m), JSON.stringify({ label: `기존 정책 #${tr.seq} '${tr.name}'에 서비스 추가` }), by, parseInt(b.batch_id, 10) || null]);
      return res.json({ id: r.insertId });
    }
    const dup = await queryOne("SELECT id FROM farm_fw_queue WHERE device_id=? AND rule_name=? AND op='add' AND status IN ('pending','applying','failed','unknown')", [req.params.dev, rule.name]);
    if (dup) return res.status(400).json({ error: `대기열에 같은 이름(${rule.name})의 정책이 이미 있습니다` });
    const out = await fpAnalyze(req.params.dev, rule, null, null).catch(() => ({ overlaps: [] }));
    const r = await dbRun("INSERT INTO farm_fw_queue (device_id, op, rule_name, rule, position, fw_grp_id, overlap, created_by, batch_id) VALUES (?,?,?,?,NULL,NULL,?,?,?)",
      [req.params.dev, 'add', rule.name, JSON.stringify(rule), fpOverlapSummary(out.overlaps), by, parseInt(b.batch_id, 10) || null]);
    res.json({ id: r.insertId, overlaps: out.overlaps.length });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.put('/api/farm/:dev/queue/:id', authMiddleware, requireWrite, async (req, res) => {
  try {
    const q = await queryOne('SELECT * FROM farm_fw_queue WHERE id=? AND device_id=?', [req.params.id, req.params.dev]);
    if (!q || q.op !== 'add' || !['pending', 'failed', 'unknown'].includes(q.status)) return res.status(400).json({ error: '대기·실패 상태의 새 정책만 수정할 수 있습니다' });
    const rule = fpBuildRule(req.body?.form || {});
    try {
      const old = JSON.parse(q.rule), oz = old.zones || {}, on = old.names || {}, keep = {}, keepN = {};
      for (const v of [...rule.src, ...rule.dst]) { if (oz[v]) keep[v] = oz[v]; if (on['a:' + v]) keepN['a:' + v] = on['a:' + v]; if (old.otypes?.[v]) (rule.otypes ||= {})[v] = old.otypes[v]; }
      for (const x of rule.svcs) { const k = `s:${x.proto}:${x.port}`; if (on[k]) keepN[k] = on[k]; }
      if (Object.keys(keep).length) rule.zones = keep; if (Object.keys(keepN).length) rule.names = keepN;
    } catch (e) {}
    const out = await fpAnalyze(req.params.dev, rule, q.id, fpParsePos(q));
    await dbRun("UPDATE farm_fw_queue SET rule_name=?, rule=?, overlap=?, status='pending', error=NULL WHERE id=?", [rule.name, JSON.stringify(rule), fpOverlapSummary(out.overlaps), q.id]);
    res.json({ success: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
// Zone 확인: 미리보기(zones를 바꿔 보며) / 저장
app.post('/api/farm/:dev/queue/:id/zones', authMiddleware, requireWrite, async (req, res) => {
  try {
    const q = await queryOne('SELECT * FROM farm_fw_queue WHERE id=? AND device_id=?', [req.params.id, req.params.dev]);
    if (!q || q.op !== 'add') return res.status(400).json({ error: '새 정책 항목만 Zone을 지정합니다' });
    const rule = JSON.parse(q.rule), b = req.body || {};
    const zones = {}; for (const [k, v] of Object.entries(b.zones || rule.zones || {})) if ([1, 2, 3, 5].includes(+v) && [...rule.src, ...rule.dst].includes(k)) zones[k] = +v;
    const keys = new Set([...[...rule.src, ...rule.dst].map(v => 'a:' + v), ...rule.svcs.map(x => `s:${x.proto}:${x.port}`)]);
    const names = {}; for (const [k, v] of Object.entries(b.names || rule.names || {})) if (keys.has(k) && s(v)) names[k] = s(v).slice(0, 255);
    const otypes = {}; for (const [k, v] of Object.entries(b.otypes || rule.otypes || {})) if ([...rule.src, ...rule.dst].includes(k) && ['network', 'range'].includes(v)) otypes[k] = v;
    if (b.refresh) bluemax.forget(req.params.dev);
    const plan = await fpRulePlan(req.params.dev, { ...rule, zones, names, otypes });
    if (b.save) {
      if (!['pending', 'failed', 'unknown'].includes(q.status)) return res.status(400).json({ error: '대기·실패 상태 항목만 바꿀 수 있습니다' });
      const ne = fpPlanNameErr(plan); if (ne.length) return res.status(400).json({ error: '이름을 확인하세요 — ' + ne.join(' / '), plan });
      rule.zones = zones; rule.names = names; rule.otypes = otypes; await dbRun('UPDATE farm_fw_queue SET rule=? WHERE id=?', [JSON.stringify(rule), q.id]);
    }
    res.json({ plan, zones, names, otypes });
  } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});
// 이름만 바꾸기 (통합 화면에서)
app.put('/api/farm/:dev/queue/:id/patch', authMiddleware, requireWrite, async (req, res) => {
  try {
    const q = await queryOne('SELECT * FROM farm_fw_queue WHERE id=? AND device_id=?', [req.params.id, req.params.dev]);
    if (!q || q.op !== 'add' || !['pending', 'failed', 'unknown'].includes(q.status)) return res.status(400).json({ error: '대기·실패 상태의 새 정책만 바꿀 수 있습니다' });
    const name = s(req.body?.name); if (!name) return res.status(400).json({ error: '이름을 입력하세요' });
    if (name.length > 31) return res.status(400).json({ error: 'Bluemax 정책 이름은 31자 이하여야 합니다' });
    const dup = await queryOne("SELECT id FROM farm_fw_queue WHERE device_id=? AND rule_name=? AND op='add' AND id<>? AND status IN ('pending','applying','failed','unknown')", [req.params.dev, name, q.id]);
    if (dup) return res.status(400).json({ error: `대기열에 같은 이름(${name})의 정책이 이미 있습니다` });
    const rule = JSON.parse(q.rule); rule.name = name;
    await dbRun("UPDATE farm_fw_queue SET rule_name=?, rule=?, status='pending', error=NULL WHERE id=?", [name, JSON.stringify(rule), q.id]);
    res.json({ success: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
// 위치 지정: 후보 정책 목록
app.post('/api/farm/:dev/queue/:id/candidates', authMiddleware, requireWrite, async (req, res) => {
  try {
    const q = await queryOne('SELECT * FROM farm_fw_queue WHERE id=? AND device_id=?', [req.params.id, req.params.dev]);
    if (!q || q.op !== 'add') return res.status(400).json({ error: '새 정책 항목만 위치를 지정합니다' });
    const rule = JSON.parse(q.rule), basis = req.body?.basis === 'dst' ? 'dst' : 'src', value = s(req.body?.value);
    const snap = await fpSnapshot(req.params.dev, !!req.body?.refresh);
    const list = req.body?.all ? snap.rules : fpCandidates(snap, rule, basis, value);
    res.json({ rule, position: fpParsePos(q), total: snap.rules.length, rules: list.map(r => fpRuleView(r, snap)) });
  } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});
// 위치 지정: 저장
app.put('/api/farm/:dev/queue/:id/position', authMiddleware, requireWrite, async (req, res) => {
  try {
    const q = await queryOne('SELECT * FROM farm_fw_queue WHERE id=? AND device_id=?', [req.params.id, req.params.dev]);
    if (!q || q.op !== 'add' || !['pending', 'failed', 'unknown'].includes(q.status)) return res.status(400).json({ error: '대기·실패 상태의 새 정책만 위치를 지정할 수 있습니다' });
    const snap = await fpSnapshot(req.params.dev), ref = snap.rules.find(r => r.id == req.body?.pre_rule_id);
    if (!ref) return res.status(400).json({ error: '기준 정책을 장비에서 찾지 못했습니다 — 새로고침 후 다시 고르세요' });
    const upDown = req.body?.up_down === 2 ? 2 : 1;
    const pos = { mode: 'manual', pre_rule_id: ref.id, up_down: upDown, fw_grp_id: ref.grp, ref: { id: ref.id, seq: ref.seq, name: ref.name }, label: fpPosLabel(ref, upDown) };
    const out = await fpAnalyze(req.params.dev, JSON.parse(q.rule), q.id, pos).catch(() => null);
    await dbRun('UPDATE farm_fw_queue SET position=?, fw_grp_id=?' + (out ? ', overlap=?' : '') + ' WHERE id=?', [JSON.stringify(pos), ref.grp, ...(out ? [fpOverlapSummary(out.overlaps)] : []), q.id]);
    res.json({ success: true, position: pos });
  } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});
app.post('/api/farm/:dev/queue/delete', authMiddleware, requireWrite, async (req, res) => {
  try {
    const ids = (req.body?.ids || []).map(x => parseInt(x, 10)).filter(Number.isInteger);
    if (!ids.length) return res.json({ deleted: 0 });
    const r = await dbRun(`DELETE FROM farm_fw_queue WHERE device_id=? AND id IN (${ids.map(() => '?').join(',')}) AND status<>'applying'`, [req.params.dev, ...ids]);
    res.json({ deleted: r.affectedRows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── 적용: 객체 준비 → 객체 적용 → 정책 추가/수정 → 정책 적용 → 확인 ──
const fpJob = (() => {
  const jobs = new Map();   // devId → job
  const pub = dev => { const j = jobs.get(String(dev)); return j && { by: j.by, started: j.started, step: j.step, total: j.total, message: j.message, finished: j.finished }; };
  // 주소 값 → 객체 (fpAddrPlan 결과: 재사용 / 지정·판단된 Zone으로 생성 / Zone 미정이면 실패)
  async function ensureAddr(dev, snap, v, created, zones, names, otypes) {
    const pl = await fpAddrPlan(dev, snap, v, (zones || {})[v], (names || {})['a:' + v], (otypes || {})[v]);
    if (pl.any) return null;   // ANY는 빈 목록
    if (pl.status === 'reuse') return { addr_obj_id: pl.obj_id, addr_obj_type: pl.obj_type, excpt: 0, reused: pl.obj };
    if (pl.status === 'need') throw new Error(`${v}의 Zone을 정하지 못했습니다 — 🏷️ 객체 확인에서 지정하세요`);
    if (pl.name_err) throw new Error(`${v} 객체 이름: ${pl.name_err}`);
    if (pl.kind === 'domain') {
      const o = await bluemax.call(dev, 'POST', '/op/domain/4/objects', { name: pl.name, dmn_name: String(v).trim().toLowerCase(), zone: pl.zone, ipv4: [], ipv6: [], desc: '', force: 1 });
      const id = o?.addr_obj_id; if (!id) throw new Error(`도메인 객체 생성 응답에 ID가 없습니다 (${pl.name})`);
      snap.addr[id] = { id, name: pl.name, type: 5, zone: pl.zone, domain: String(v).trim().toLowerCase(), toks: [azAddrTok(v)], ips: [v] };
      created.push(`${pl.name} (도메인·${fpZoneName(pl.zone)})`);
      return { addr_obj_id: id, addr_obj_type: 5, excpt: 0 };
    }
    const t = azAddrTok(v), zone = pl.zone, name = pl.name;
    const size = t.r[1] - t.r[0] + 1, bits = 32 - Math.log2(size), isNet = pl.kind === 'network';
    let o;
    if (pl.kind === 'host') o = await bluemax.call(dev, 'POST', '/op/host/4/objects', { name, zone, desc: '', addr_obj_type: 1, ip_list: [azN2ip(t.r[0])], force: 1 });
    else o = await bluemax.call(dev, 'POST', '/op/network/4/objects', { name, zone, desc: '', addr_obj_type: isNet ? 2 : 3, ip_list: isNet ? { ip_info1: azN2ip(t.r[0]), ip_info2: String(bits) } : { ip_info1: azN2ip(t.r[0]), ip_info2: azN2ip(t.r[1]) }, force: 1 });
    const id = o?.addr_obj_id; if (!id) throw new Error(`주소 객체 생성 응답에 ID가 없습니다 (${name})`);
    snap.addr[id] = { id, name, type: pl.kind === 'host' ? 1 : isNet ? 2 : 3, zone, toks: [t], ips: [t.t] };
    created.push(`${name} (${({ host: '호스트', network: '네트워크', range: '범위' })[pl.kind]}·${fpZoneName(zone)})`);
    return { addr_obj_id: id, addr_obj_type: snap.addr[id].type, excpt: 0 };
  }
  async function ensureSrv(dev, snap, x, created, names) {
    const pl = fpSrvPlan(snap, x, (names || {})[`s:${x.proto}:${x.port}`]);
    if (pl.status === 'any') return null;
    if (pl.status === 'reuse') return { srv_obj_id: pl.obj_id, reused: pl.obj };
    if (pl.name_err) throw new Error(`${pl.label} 서비스 이름 '${pl.name_custom}': ${pl.name_err}`);
    const pr = snap.protos.find(p => String(p.name).toUpperCase() === x.proto) || snap.protos.find(p => p.prtc === ({ TCP: 6, UDP: 17, ICMP: 1 })[x.proto]);
    if (!pr) throw new Error(`장비에서 ${x.proto} 프로토콜을 찾지 못했습니다`);
    const name = pl.name;
    const o = await bluemax.call(dev, 'POST', '/op/service/objects', { name, prtc_id: pr.prtc_obj_id, srv_cate: 0, start_port: '*', srv_port: x.proto === 'ICMP' ? '*' : String(x.port), life_time: 3600, prio: 1, desc: '', force: 1 });
    const id = o?.srv_obj_id; if (!id) throw new Error(`서비스 객체 생성 응답에 ID가 없습니다 (${name})`);
    snap.srv[id] = { id, name, proto: x.proto, port: String(x.port), start: '*', tuples: [fpTuples([x])[0]] };
    created.push(name);
    return { srv_obj_id: id };
  }
  // GET 응답 형식의 정책 → 수정(PUT)용 본문
  function toSetBody(r) {
    const sp = r.security_profile || {}, spIds = Object.fromEntries(Object.entries(sp).map(([k, v]) => [k, (v && typeof v === 'object') ? (v.id ?? null) : (v ?? null)]));
    return { fw_grp_id: r.fw_grp_id, fw_rule_type: r.fw_rule_type || 1, name: r.name, desc: r.desc || '', use: r.use, action: r.action, bi_dir: r.bi_dir, log: r.log, tcp_flag: r.tcp_flag,
      vlan_id: r.vlan_id || '', vni: r.vni || '', sess_limit: r.sess_limit || 0, sess_limit_val: r.sess_limit_val || 100000, sess_limit_ip_block: r.sess_limit_ip_block || 10000, sess_limit_block: r.sess_limit_block || 0,
      unuse_auto_chk: r.unuse_auto_chk || 0, mss_ctl: r.mss_ctl || 0, mss_ctl_val: r.mss_ctl_val || 1440, time: (r.time && typeof r.time === 'object') ? (r.time.tm_obj_id ?? null) : (r.time ?? null),
      src: (r.src || []).map(x => ({ addr_obj_id: x.addr_obj_id, addr_obj_type: x.addr_obj_type, excpt: x.excpt || 0 })), dst: (r.dst || []).map(x => ({ addr_obj_id: x.addr_obj_id, addr_obj_type: x.addr_obj_type, excpt: x.excpt || 0 })),
      srv: (r.srv || []).map(x => ({ srv_obj_id: x.srv_obj_id })),
      user: (r.user || []).map(u => { const o = { usr_obj_type: u.usr_obj_type }; for (const k of ['usr_obj_id', 'usr_grp_id', 'ip_map_usr_id', 'ip_map_svr_id', 'ip_map_grp_id', 'ad_map_usr', 'ad_map_grp', 'str_name']) if (u[k] != null) o[k] = u[k]; return o; }),
      device: (r.device || []).map(d => d.dvc_obj_type === 2 ? { dvc_obj_type: 2, dvc_grp_id: d.dvc_grp_id } : { dvc_obj_type: 1, dvc_obj_id: d.dvc_obj_id }),
      app: (r.app || []).map(a => ({ app_obj_id: a.app_obj_id, app_obj_type: a.app_obj_type })), security_profile: spIds, tag: (r.tag || []).map(t => ({ tag_obj_id: t.tag_obj_id })), routing_marker: r.routing_marker?.id ?? null };
  }
  // 값이 없는 항목(라우팅 마커·보안 프로파일·시간 객체): GET에선 비어 있는데 PUT/POST에 0을 넣으면 장비가 거부함
  // (routing marker id : 0 / 0은(는) 존재하지 않는 ips 항목). 문서에 '없음' 형식이 없어서
  // 빼기 → null → -1 순서로 시도하고, 항목별로 성공한 방식을 장비마다 기억
  const emptyWay = new Map();   // `${dev}|${field}` → 'omit' | 'null' | 'neg'
  const SP_KEYS = ['ips', 'av', 'as', 'wf', 'dlp', 'file_type', 'apt', 'dnssec'];
  const isEmpty = v => v == null || v === 0 || v === '' || (typeof v === 'object' && !Object.keys(v).length);
  function applyWay(b, field, way) {
    const [k, sub] = field.split('.'), obj = sub ? (b[k] ||= {}) : b, key = sub || k;
    if (way === 'omit') delete obj[key]; else obj[key] = way === 'null' ? null : -1;
  }
  function fieldOf(e) {
    const m = String(e.message || '');
    if (/routing/i.test(m)) return 'routing_marker';
    const sp = SP_KEYS.find(k => new RegExp(`\\b${k}\\b`, 'i').test(m)); if (sp) return 'security_profile.' + sp;
    if (/\btime\b|시간/i.test(m)) return 'time';
    return null;
  }
  async function writeRule(dev, method, path, body) {
    const b = JSON.parse(JSON.stringify(body)), dk = String(dev.id), tried = {};
    const fields = [...(isEmpty(b.routing_marker) ? ['routing_marker'] : []), ...(isEmpty(b.time) ? ['time'] : []),
      ...SP_KEYS.filter(k => b.security_profile && k in b.security_profile && isEmpty(b.security_profile[k])).map(k => 'security_profile.' + k)];
    for (const f of fields) applyWay(b, f, emptyWay.get(dk + '|' + f) || 'omit');
    for (let i = 0; i < 12; i++) {
      try {
        const r = await bluemax.call(dev, method, path, b);
        for (const f of fields) { const [k, sub] = f.split('.'), o = sub ? b[k] || {} : b, key = sub || k; emptyWay.set(dk + '|' + f, !(key in o) ? 'omit' : o[key] === null ? 'null' : 'neg'); }
        return r;
      } catch (e) {
        if (!['12001', '13000'].includes(String(e.code))) throw e;
        const f = fieldOf(e); if (!f || !fields.includes(f)) throw e;
        const order = ['omit', 'null', 'neg'], next = order[(tried[f] = (tried[f] ?? order.indexOf(emptyWay.get(dk + '|' + f) || 'omit')) + 1)];
        if (!next) throw e;
        applyWay(b, f, next);
      }
    }
    throw new Error('정책 저장 실패: 빈 항목 형식을 맞추지 못했습니다');
  }
  async function run(devId, rows, by) {
    const j = jobs.get(String(devId)), ids = rows.map(r => r.id);
    const mark = (st, err, list = ids) => list.length && dbRun(`UPDATE farm_fw_queue SET status=?, error=? WHERE id IN (${list.map(() => '?').join(',')})`, [st, err, ...list]);
    let staged = false;
    try {
      const dev = await bluemax.loadDev(devId);
      await mark('applying', null);
      j.message = '장비 정책·객체 읽는 중'; j.total = rows.length + 2; j.step = 1;
      const snap = await fpSnapshot(devId, true);
      const rawRules = await bluemax.call(dev, 'GET', '/po/fw/4/rules');
      const rawById = Object.fromEntries((rawRules || []).filter(r => r.fw_rule_id != null).map(r => [r.fw_rule_id, r]));
      // 1) 객체 준비
      const created = [], zc = {}, plan = [];
      for (const q of rows) {
        const rule = JSON.parse(q.rule);
        j.message = `객체 준비 중 — ${rule.name}`;
        try {
          if (q.op === 'merge') {
            const raw = rawById[rule.mergeInto]; if (!raw) throw new Error(`기존 정책 '${rule.mergeName}'을(를) 장비에서 찾지 못했습니다`);
            const cur = snap.rules.find(r => r.id === rule.mergeInto);
            if (fpKey(cur.dims.src) !== fpKey(rule.src.map(v => azAddrTok(v))) || fpKey(cur.dims.dst) !== fpKey(rule.dst.map(v => azAddrTok(v)))) throw new Error(`기존 정책 '${rule.mergeName}'의 Source/Destination이 바뀌어 서비스를 추가하지 않았습니다`);
            const add = rule.addSvcs.filter(x => !fpSvcCmp(fpTuples([x]), cur.dims.svc).subset);
            const srvs = []; for (const x of add) { const o = await ensureSrv(dev, snap, x, created); if (o) srvs.push(o); }
            plan.push({ q, rule, kind: 'merge', raw, srvs });
          } else {
            const src = [], dst = [], srv = [];
            for (const v of rule.src) { const o = await ensureAddr(dev, snap, v, created, rule.zones, rule.names, rule.otypes); if (o) src.push(o); }
            for (const v of rule.dst) { const o = await ensureAddr(dev, snap, v, created, rule.zones, rule.names, rule.otypes); if (o) dst.push(o); }
            for (const x of rule.svcs) { const o = await ensureSrv(dev, snap, x, created, rule.names); if (o) srv.push(o); }
            plan.push({ q, rule, kind: 'add', src, dst, srv });
          }
        } catch (e) { await mark('failed', e.message.slice(0, 1000), [q.id]); }
      }
      if (created.length) { j.message = `객체 ${created.length}개 적용 중`; await bluemax.call(dev, 'PUT', '/op/command/objects/apply', {}); }
      j.step = 2;
      // 2) 정책 추가/수정 (사용자가 지정한 기준 정책의 위/아래)
      const done = [];
      for (const p of plan) {
        j.step++; j.message = `정책 ${p.kind === 'merge' ? '수정' : '추가'} 중 — ${p.rule.name}`;
        try {
          if (p.kind === 'merge') {
            const body = toSetBody(p.raw); const have = new Set(body.srv.map(x => x.srv_obj_id));
            for (const s2 of p.srvs) if (!have.has(s2.srv_obj_id)) body.srv.push({ srv_obj_id: s2.srv_obj_id });
            await writeRule(dev, 'PUT', `/po/fw/4/rules/${p.raw.fw_rule_id}`, body);
          } else {
            const pos = fpParsePos(p.q);
            if (!pos) throw new Error('정책 위치가 지정되지 않았습니다');
            const ref = snap.rules.find(r => r.id === pos.pre_rule_id);
            if (!ref) throw new Error(`기준 정책 '${pos.ref?.name || pos.pre_rule_id}'이(가) 장비에 없습니다 — 위치를 다시 지정하세요`);
            pos.fw_grp_id = ref.grp;
            const tpl = rawById[pos.pre_rule_id] || Object.values(rawById).find(r => r.fw_grp_id === pos.fw_grp_id) || Object.values(rawById)[0] || {};
            const base = toSetBody({ ...tpl, name: p.rule.name, desc: p.rule.desc, action: 1, use: 1, src: [], dst: [], srv: [], user: [], device: [], app: [], tag: [], fw_grp_id: pos.fw_grp_id });
            const body = { ...base, src: p.src, dst: p.dst, srv: p.srv, up_down: pos.up_down, ...(pos.pre_rule_id ? { pre_rule_id: pos.pre_rule_id } : {}) };
            await writeRule(dev, 'POST', '/po/fw/4/rules', body);
          }
          staged = true; done.push(p);
        } catch (e) { await mark('failed', e.message.slice(0, 1000), [p.q.id]); }
      }
      if (!done.length) { if (staged) await bluemax.call(dev, 'PUT', '/po/command/fw-4-policies/cancel', {}).catch(() => {}); j.message = '적용할 항목 없음'; return; }
      j.message = '정책 적용 중'; await bluemax.call(dev, 'PUT', '/po/command/fw-4-policies/apply', {});
      staged = false;
      // 3) 확인
      bluemax.forget(devId);
      const after = await fpSnapshot(devId, true);
      for (const p of done) {
        const r = p.kind === 'merge' ? after.rules.find(x => x.id === p.raw.fw_rule_id) : after.rules.find(x => x.name === p.rule.name);
        const ok = r && (p.kind === 'merge' ? p.rule.addSvcs.every(x => fpSvcCmp(fpTuples([x]), r.dims.svc).subset) : true);
        await dbRun(`UPDATE farm_fw_queue SET status=?, error=?, applied_at=NOW(), applied_by=? WHERE id=?`, [ok ? 'done' : 'unknown', ok ? (r && p.kind === 'add' ? `#${r.seq} (그룹 ${r.grp_name})` : null) : '적용 후 장비에서 확인되지 않음 — GUI에서 확인하세요', by, p.q.id]);
      }
      j.message = `완료 — 정책 ${done.length}개${created.length ? `, 새 객체 ${created.length}개 (${created.slice(0, 5).join(', ')}${created.length > 5 ? ' …' : ''})` : ''}`;
    } catch (e) {
      j.message = '오류: ' + e.message;
      await dbRun(`UPDATE farm_fw_queue SET status='failed', error=? WHERE id IN (${ids.map(() => '?').join(',')}) AND status='applying'`, [e.message.slice(0, 1000), ...ids]).catch(() => {});
      if (staged) { const dev = await bluemax.loadDev(devId).catch(() => null); if (dev) await bluemax.call(dev, 'PUT', '/po/command/fw-4-policies/cancel', {}).catch(() => {}); }
    } finally { j.finished = new Date().toISOString(); bluemax.forget(devId); }
  }
  return {
    public: pub,
    running: dev => { const j = jobs.get(String(dev)); return j && !j.finished; },
    start(dev, rows, by) { jobs.set(String(dev), { by, started: new Date().toISOString(), step: 0, total: 0, message: '시작', finished: null }); run(dev, rows, by); return pub(dev); },
  };
})();
app.post('/api/farm/:dev/apply', authMiddleware, requireAdmin, async (req, res) => {
  try {
    await fpDevOk(req.params.dev);
    if (fpJob.running(req.params.dev)) return res.status(409).json({ error: '이미 적용 작업이 진행 중입니다' });
    const ids = (req.body?.ids || []).map(x => parseInt(x, 10)).filter(Number.isInteger);
    const rows = ids.length ? await queryAll(`SELECT * FROM farm_fw_queue WHERE device_id=? AND id IN (${ids.map(() => '?').join(',')}) AND status IN ('pending','failed','unknown') ORDER BY id`, [req.params.dev, ...ids]) : [];
    if (!rows.length) return res.status(400).json({ error: '적용할 항목이 없습니다 (대기·실패 상태만)' });
    const nopos = rows.filter(q => q.op === 'add' && !fpParsePos(q));
    if (nopos.length) return res.status(400).json({ error: `위치가 지정되지 않은 정책이 있습니다: ${nopos.map(q => q.rule_name).join(', ')} — 📍 위치 지정 후 적용하세요` });
    const snap = await fpSnapshot(req.params.dev, true), needZ = [];
    const nameE = [];
    for (const q of rows.filter(x => x.op === 'add')) {
      const pl = await fpRulePlan(req.params.dev, JSON.parse(q.rule), snap), n = fpPlanNeed(pl), ne = fpPlanNameErr(pl);
      if (n.length) needZ.push(`${q.rule_name} (${n.join(', ')})`); if (ne.length) nameE.push(`${q.rule_name} (${ne.join(', ')})`);
    }
    if (needZ.length) return res.status(400).json({ error: `Zone을 정하지 못한 주소가 있습니다: ${needZ.join(' / ')} — 🏷️ 객체 확인에서 지정하세요` });
    if (nameE.length) return res.status(400).json({ error: `객체 이름을 확인하세요: ${nameE.join(' / ')}` });
    res.json({ job: fpJob.start(req.params.dev, rows, req.user?.name || req.user?.username), count: rows.length });
  } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});

// ── 🛡️ 방화벽 정책 적용 (Azure + Bluemax 통합) ─────────────────────────────
app.post('/api/fw-batches', authMiddleware, requireWrite, async (req, res) => {
  try {
    const b = req.body || {};
    const r = await dbRun('INSERT INTO fw_batches (doc_no, doc_id, title, source, created_by) VALUES (?,?,?,?,?)',
      [s(b.doc_no).slice(0, 100) || null, s(b.doc_id).slice(0, 40) || null, s(b.title).slice(0, 500) || null, JSON.stringify(b.source || {}), req.user?.name || req.user?.username]);
    res.json({ id: r.insertId });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/fw-batches', authMiddleware, requireWrite, async (req, res) => {
  try {
    const rows = await queryAll(`SELECT b.id, b.doc_no, b.title, b.created_by, b.created_at, b.closed,
      (SELECT COUNT(*) FROM azure_fw_queue a WHERE a.batch_id=b.id) + (SELECT COUNT(*) FROM farm_fw_queue f WHERE f.batch_id=b.id) AS total,
      (SELECT COUNT(*) FROM azure_fw_queue a WHERE a.batch_id=b.id AND a.status='done') + (SELECT COUNT(*) FROM farm_fw_queue f WHERE f.batch_id=b.id AND f.status='done') AS done
      FROM fw_batches b ORDER BY b.id DESC LIMIT 100`);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/fw-batches/:id', authMiddleware, requireWrite, async (req, res) => {
  try {
    const b = await queryOne('SELECT * FROM fw_batches WHERE id=?', [req.params.id]); if (!b) return res.status(404).json({ error: '없음' });
    try { b.source = JSON.parse(b.source || '{}'); } catch (e) { b.source = {}; }
    const azure = (await queryAll('SELECT * FROM azure_fw_queue WHERE batch_id=? ORDER BY id', [b.id])).map(azRow);
    const farmRows = (await queryAll('SELECT * FROM farm_fw_queue WHERE batch_id=? ORDER BY id', [b.id])).map(fpRow);
    const farm = {}, jobs = { azure: azJob.public(), farm: {} };
    for (const r of farmRows) (farm[r.device_id] ||= []).push(r);
    for (const dev of Object.keys(farm)) {
      jobs.farm[dev] = fpJob.public(dev);
      // 적용 작업 중이면 장비 요청이 작업 뒤로 줄을 서므로, 확인 정보(plan)는 건너뛰고 진행 상황만 바로 돌려줌
      if (fpJob.running(dev) || !farm[dev].some(r => r.op === 'add' && ['pending', 'failed', 'unknown'].includes(r.status))) continue;
      const snap = await fpSnapshot(dev).catch(e => ({ err: e.message }));
      for (const r of farm[dev]) {
        if (snap.err) { r.plan_error = snap.err; continue; }
        if (r.op === 'add' && r.rule && ['pending', 'failed', 'unknown'].includes(r.status)) r.plan = await fpRulePlan(dev, r.rule, snap).catch(e => { r.plan_error = e.message; return null; });
      }
    }
    res.json({ batch: b, azure, farm, jobs });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.delete('/api/fw-batches/:id', authMiddleware, requireWrite, async (req, res) => {
  try {
    await dbRun("DELETE FROM azure_fw_queue WHERE batch_id=? AND status IN ('pending','failed','unknown')", [req.params.id]);
    await dbRun("DELETE FROM farm_fw_queue WHERE batch_id=? AND status IN ('pending','failed','unknown')", [req.params.id]);
    const left = await queryOne('SELECT (SELECT COUNT(*) FROM azure_fw_queue WHERE batch_id=?) + (SELECT COUNT(*) FROM farm_fw_queue WHERE batch_id=?) AS n', [req.params.id, req.params.id]);
    if (+left.n) await dbRun('UPDATE fw_batches SET closed=1 WHERE id=?', [req.params.id]); else await dbRun('DELETE FROM fw_batches WHERE id=?', [req.params.id]);
    res.json({ success: true, kept: +left.n });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// 일괄 적용: 확인(위치·Zone·이름) 후 Azure 작업 + 장비별 Bluemax 작업을 동시에 시작
app.post('/api/fw-batches/:id/apply', authMiddleware, requireAdmin, async (req, res) => {
  try {
    const az = await queryAll("SELECT * FROM azure_fw_queue WHERE batch_id=? AND status IN ('pending','failed','unknown') ORDER BY id", [req.params.id]);
    const fm = await queryAll("SELECT * FROM farm_fw_queue WHERE batch_id=? AND status IN ('pending','failed','unknown') ORDER BY id", [req.params.id]);
    if (!az.length && !fm.length) return res.status(400).json({ error: '적용할 항목이 없습니다' });
    const byDev = {}; for (const q of fm) (byDev[q.device_id] ||= []).push(q);
    const probs = [];
    for (const [dev, rows] of Object.entries(byDev)) {
      if (fpJob.running(dev)) probs.push(`장비 #${dev}: 이미 적용 작업이 진행 중`);
      const snap = await fpSnapshot(dev);   // 작업이 시작되면 최신으로 다시 읽으므로 여기선 캐시(2분) 사용
      for (const q of rows.filter(x => x.op === 'add')) {
        if (!fpParsePos(q)) probs.push(`${q.rule_name}: 위치 미지정`);
        const pl = await fpRulePlan(dev, JSON.parse(q.rule), snap), n = fpPlanNeed(pl), ne = fpPlanNameErr(pl);
        if (n.length) probs.push(`${q.rule_name}: Zone 미정 (${n.join(', ')})`);
        if (ne.length) probs.push(`${q.rule_name}: ${ne.join(', ')}`);
      }
    }
    if (az.length && azJob.running()) probs.push('Azure: 이미 적용 작업이 진행 중');
    if (probs.length) return res.status(400).json({ error: '적용 전에 확인할 것이 있습니다:\n' + probs.join('\n') });
    const by = req.user?.name || req.user?.username, started = [];
    if (az.length) { await azure.token(); azJob.start(az, req.body?.azure_mode === 'single' ? 'single' : 'batch', by); started.push(`Azure ${az.length}개`); }
    for (const [dev, rows] of Object.entries(byDev)) { fpJob.start(dev, rows, by); started.push(`장비 #${dev} ${rows.length}개`); }
    res.json({ started });
  } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});

// ── 방화벽 정책 요청서 가져오기 (URL/docId/문서번호) ─────────────────────────
// 1) GW 접수함(방화벽)에 이미 있으면 바로  2) 방화벽 정책요청 목록(메모의 [요청내역])  3) 없으면 gw-collector에 요청
app.post('/api/gw-doc/lookup', authMiddleware, requireWrite, async (req, res) => {
  try {
    const q = s(req.body?.q), refresh = !!req.body?.refresh;
    if (!q) return res.status(400).json({ error: '품의서 URL 또는 문서번호를 입력하세요' });
    const m = q.match(/docId=(\d+)/i) || q.match(/^(\d{4,})$/);
    const docId = m ? parseInt(m[1], 10) : null;
    const fromInbox = r => ({ found: true, source: 'inbox', doc_id: r.doc_id, doc_no: r.doc_no, data: parseJson(r.data, {}), rules: parseJson(r.items, []) });
    if (docId && !refresh) {
      const r = await queryOne("SELECT * FROM gw_inbox WHERE doc_id=? AND kind='firewall'", [docId]);
      if (r && parseJson(r.items, []).length) return res.json(fromInbox(r));
      const f = await queryOne("SELECT * FROM gw_doc_fetch WHERE doc_id=? AND state='done' AND finished_at > NOW() - INTERVAL 1 DAY ORDER BY id DESC LIMIT 1", [docId]);
      if (f) { const x = parseJson(f.result, {}); if (x.rules?.length) return res.json({ found: true, source: 'gw', doc_id: docId, doc_no: x.doc_no, data: x, rules: x.rules }); }
    }
    if (!docId) {
      const r = await queryOne("SELECT * FROM gw_inbox WHERE doc_no=? AND kind='firewall' ORDER BY id DESC LIMIT 1", [q]);
      if (r) return res.json(fromInbox(r));
      const f = await queryOne('SELECT * FROM firewall_requests WHERE doc=? ORDER BY id DESC LIMIT 1', [q]);
      if (f) return res.json({ found: true, source: 'firewall', doc_no: f.doc, data: { title: f.title, dept: f.dept, requester: f.requester, period_from: f.period_from, period_to: f.period_to }, memo: f.memo || '' });
      return res.status(404).json({ error: '그 문서번호를 GW 접수함·방화벽 정책요청에서 찾지 못했습니다 — 품의서 URL(docId가 들어간 주소)을 넣으면 그룹웨어에서 직접 읽어 옵니다' });
    }
    // gw-collector에 요청 (같은 문서 요청이 진행 중이면 그것을 사용)
    const cur = await queryOne("SELECT * FROM gw_doc_fetch WHERE doc_id=? AND state IN ('requested','running') AND created_at > NOW() - INTERVAL 10 MINUTE ORDER BY id DESC LIMIT 1", [docId]);
    if (cur) return res.json({ found: false, fetch_id: cur.id, state: cur.state, doc_id: docId });
    const ins = await dbRun('INSERT INTO gw_doc_fetch (doc_id, requested_by) VALUES (?,?)', [docId, req.user?.name || req.user?.username]);
    res.json({ found: false, fetch_id: ins.insertId, state: 'requested', doc_id: docId });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/gw-doc/fetch/:id', authMiddleware, requireWrite, async (req, res) => {
  try {
    const f = await queryOne('SELECT * FROM gw_doc_fetch WHERE id=?', [req.params.id]);
    if (!f) return res.status(404).json({ error: '요청을 찾을 수 없습니다' });
    const x = parseJson(f.result, null);
    res.json({ id: f.id, state: f.state, message: f.message, doc_id: f.doc_id, created_at: f.created_at,
      ...(f.state === 'done' && x ? { found: true, source: 'gw', doc_no: x.doc_no, data: x, rules: x.rules || [] } : {}) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// gw-collector: 다음 요청 받기 / 결과 보내기
app.get('/api/gw-doc/fetch-next', authMiddleware, async (req, res) => {
  if (!isBot(req)) return res.status(403).json({ error: '수집 계정만 가능합니다' });
  try {
    const f = await queryOne("SELECT * FROM gw_doc_fetch WHERE state='requested' AND created_at > NOW() - INTERVAL 30 MINUTE ORDER BY id LIMIT 1");
    if (!f) return res.json({});
    await dbRun("UPDATE gw_doc_fetch SET state='running' WHERE id=?", [f.id]);
    res.json({ id: f.id, doc_id: f.doc_id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/gw-doc/fetch/:id/result', authMiddleware, async (req, res) => {
  if (!isBot(req)) return res.status(403).json({ error: '수집 계정만 가능합니다' });
  try {
    const { ok, result, message } = req.body || {};
    await dbRun('UPDATE gw_doc_fetch SET state=?, result=?, message=?, finished_at=NOW() WHERE id=?', [ok ? 'done' : 'error', ok ? JSON.stringify(result || {}) : null, s(message).slice(0, 1000), req.params.id]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── 그룹웨어 접수함 API ──────────────────────────────
const parseJson = (v, d) => { try { return JSON.parse(v); } catch { return d; } };
const inboxRow = r => ({ ...r, data: parseJson(r.data, {}), items: parseJson(r.items, []) });

app.get('/api/gw-inbox', authMiddleware, async (req, res) => {
  try {
    const st = req.query.status || 'pending';
    const kind = req.query.kind || 'construction';
    const rows = st === 'all'
      ? await queryAll('SELECT * FROM gw_inbox WHERE kind=? ORDER BY id DESC', [kind])
      : await queryAll('SELECT * FROM gw_inbox WHERE kind=? AND status=? ORDER BY id DESC', [kind, st]);
    res.json(rows.map(inboxRow));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/gw-inbox/count', authMiddleware, async (req, res) => {
  try {
    const rows = await queryAll("SELECT kind, COUNT(*) AS cnt FROM gw_inbox WHERE status='pending' GROUP BY kind");
    const by = Object.fromEntries(rows.map(r => [r.kind, Number(r.cnt)]));
    res.json({ pending: rows.reduce((a, r) => a + Number(r.cnt), 0), construction: by.construction || 0, firewall: by.firewall || 0 });
  }
  catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/gw-inbox/:id', authMiddleware, async (req, res) => {
  const r = await queryOne('SELECT * FROM gw_inbox WHERE id=?', [req.params.id]);
  if (!r) return res.status(404).json({ error: 'Not found' });
  res.json(inboxRow(r));
});

// gw-collector 전용: 방화벽 정책요청에 이미 있는 문서번호인지
app.get('/api/firewall-doc-exists', authMiddleware, async (req, res) => {
  const r = await queryOne('SELECT id FROM firewall_requests WHERE TRIM(doc)=? LIMIT 1', [s(req.query.doc)]);
  res.json({ exists: !!r });
});

// gw-collector 전용: 같은 docId는 한 번만 들어감
app.post('/api/gw-inbox', authMiddleware, requireWrite, async (req, res) => {
  try {
    const d = req.body || {};
    if (!d.doc_id) return res.status(400).json({ error: 'doc_id 필요' });
    const kind = d.kind === 'firewall' ? 'firewall' : 'construction';
    const r = await dbRun('INSERT IGNORE INTO gw_inbox (doc_id, doc_no, kind, data, items) VALUES (?,?,?,?,?)',
      [d.doc_id, s(d.doc_no), kind, JSON.stringify(d.data || {}), JSON.stringify(d.items || [])]);
    res.json({ created: r.affectedRows > 0 });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// 검토 후 등록: body = 수정된 공사 정보
app.post('/api/gw-inbox/:id/approve', authMiddleware, requireWrite, async (req, res) => {
  try {
    const row = await queryOne('SELECT * FROM gw_inbox WHERE id=?', [req.params.id]);
    if (!row) return res.status(404).json({ error: 'Not found' });
    if (row.status === 'approved') return res.status(409).json({ error: '이미 등록된 항목입니다' });
    const result = row.kind === 'firewall'
      ? await insertFirewall(req.body)
      : await insertConstruction({ ...req.body, changed_by: req.user?.name || req.body.changed_by });
    await dbRun("UPDATE gw_inbox SET status='approved', construction_id=?, decided_by=?, decided_at=NOW() WHERE id=?",
      [result.id, req.user?.name || '', req.params.id]);
    res.json(result);
  } catch(e) { console.error('gw-inbox approve error:', e); res.status(500).json({ error: e.message }); }
});

app.post('/api/gw-inbox/:id/reject', authMiddleware, requireWrite, async (req, res) => {
  try {
    await dbRun("UPDATE gw_inbox SET status='rejected', decided_by=?, decided_at=NOW() WHERE id=? AND status='pending'",
      [req.user?.name || '', req.params.id]);
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// 제외 취소 → 다시 대기
app.post('/api/gw-inbox/:id/restore', authMiddleware, requireWrite, async (req, res) => {
  try {
    await dbRun("UPDATE gw_inbox SET status='pending', decided_by=NULL, decided_at=NULL WHERE id=? AND status='rejected'", [req.params.id]);
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── 그룹웨어 결재 진행 상황 API ──────────────────────────────
app.get('/api/gw-status', authMiddleware, async (req, res) => {
  try { res.json(await queryAll('SELECT * FROM gw_doc_status')); }
  catch(e) { res.status(500).json({ error: e.message }); }
});

// gw-collector 전용: { items: [{doc_no, doc_id, title, form_name, status, status_label, step_done, step_total, current_signer, signers, decided_at, found}] }
app.put('/api/gw-status', authMiddleware, requireWrite, async (req, res) => {
  try {
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    for (const it of items) {
      if (!s(it.doc_no)) continue;
      await dbRun(`INSERT INTO gw_doc_status (doc_no,doc_id,title,form_name,status,status_label,step_done,step_total,current_signer,signers,decided_at,found,checked_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,NOW())
        ON DUPLICATE KEY UPDATE doc_id=VALUES(doc_id),title=VALUES(title),form_name=VALUES(form_name),status=VALUES(status),
          status_label=VALUES(status_label),step_done=VALUES(step_done),step_total=VALUES(step_total),current_signer=VALUES(current_signer),
          signers=VALUES(signers),decided_at=VALUES(decided_at),found=VALUES(found),checked_at=NOW()`,
        [s(it.doc_no), it.doc_id || null, s(it.title), s(it.form_name), s(it.status), s(it.status_label),
         it.step_done ?? null, it.step_total ?? null, s(it.current_signer),
         typeof it.signers === 'string' ? it.signers : JSON.stringify(it.signers || []), s(it.decided_at), it.found === false ? 0 : 1]);
      // 수신부서 의견을 읽어 온 경우에만 갱신 (다른 항목은 기존 값 유지)
      if (it.recv_checked) {
        await dbRun('UPDATE gw_doc_status SET recv_opinion=?, amount_total=?, amount_detail=?, recv_checked=1 WHERE doc_no=?',
          [s(it.recv_opinion), it.amount_total ?? null, s(it.amount_detail), s(it.doc_no)]);
      }
    }
    res.json({ success: true, count: items.length });
  } catch(e) { console.error('gw-status error:', e); res.status(500).json({ error: e.message }); }
});

// ── 인증 API ──────────────────────────────────────────
app.post('/api/auth/login', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.status(400).json({ error: '아이디와 비밀번호를 입력하세요' });
  const user = await queryOne('SELECT * FROM users WHERE username=?', [username]);
  if (!user || !bcrypt.compareSync(password, user.password))
    return res.status(401).json({ error: '아이디 또는 비밀번호가 올바르지 않습니다' });
  const token = jwt.sign({ id: user.id, username: user.username, name: user.name, role: user.role }, JWT_SECRET, { expiresIn: '12h' });
  res.json({ token, user: { id: user.id, username: user.username, name: user.name, role: user.role } });
});

app.get('/api/auth/me', authMiddleware, async (req, res) => {
  res.json(req.user);
});

// ── 사용자 관리 API (관리자 전용) ──────────────────────────────────────────
app.get('/api/users', authMiddleware, requireAdmin, async (req, res) => {
  const users = await queryAll('SELECT id, username, name, role, created_at, updated_at FROM users ORDER BY id');
  res.json(users);
});

app.post('/api/users', authMiddleware, requireAdmin, async (req, res) => {
  const { username, password, name, role } = req.body;
  if (!username || !password || !name || !role) return res.status(400).json({ error: '모든 필드를 입력하세요' });
  if (!['read','write','admin'].includes(role)) return res.status(400).json({ error: '올바른 권한을 선택하세요' });
  const exists = await queryOne('SELECT id FROM users WHERE username=?', [username]);
  if (exists) return res.status(409).json({ error: '이미 존재하는 아이디입니다' });
  const hash = bcrypt.hashSync(password, 10);
  await dbRun('INSERT INTO users (username, password, name, role) VALUES (?,?,?,?)', [username, hash, name, role]);
  const newUser = await queryOne('SELECT id, username, name, role, created_at FROM users WHERE username=?', [username]);
  saveDB();
  res.json(newUser);
});

app.put('/api/users/:id', authMiddleware, requireAdmin, async (req, res) => {
  const { name, role, password } = req.body;
  if (!name || !role) return res.status(400).json({ error: '이름과 권한은 필수입니다' });
  if (!['read','write','admin'].includes(role)) return res.status(400).json({ error: '올바른 권한을 선택하세요' });
  // 마지막 관리자 보호
  if (role !== 'admin') {
    const adminCount = await queryOne("SELECT COUNT(*) as cnt FROM users WHERE role='admin' AND id!=?", [req.params.id]);
    if (adminCount.cnt === 0) return res.status(400).json({ error: '관리자 계정이 최소 1개는 있어야 합니다' });
  }
  if (password) {
    const hash = bcrypt.hashSync(password, 10);
    await dbRun("UPDATE users SET name=?, role=?, password=?, updated_at=NOW() WHERE id=?", [name, role, hash, req.params.id]);
  } else {
    await dbRun("UPDATE users SET name=?, role=?, updated_at=NOW() WHERE id=?", [name, role, req.params.id]);
  }
  saveDB();
  res.json({ success: true });
});

app.delete('/api/users/:id', authMiddleware, requireAdmin, async (req, res) => {
  if (parseInt(req.params.id) === req.user.id) return res.status(400).json({ error: '자신의 계정은 삭제할 수 없습니다' });
  const adminCount = await queryOne("SELECT COUNT(*) as cnt FROM users WHERE role='admin' AND id!=?", [req.params.id]);
  if (adminCount.cnt === 0) return res.status(400).json({ error: '관리자 계정이 최소 1개는 있어야 합니다' });
  await dbRun('DELETE FROM users WHERE id=?', [req.params.id]);
  saveDB();
  res.json({ success: true });
});


// ── 공사 요청 API ──────────────────────────────────────────

app.get('/api/conreq', authMiddleware, async (req, res) => {
  const { search, status } = req.query;
  let sql = "SELECT *, DATE_FORMAT(req_date, '%Y-%m-%d') as req_date FROM conreq WHERE 1=1";
  const params = [];
  if (search) {
    sql += ' AND (requester LIKE ? OR dept LIKE ? OR title LIKE ? OR memo LIKE ?)';
    const kw = `%${search}%`;
    params.push(kw,kw,kw,kw);
  }
  if (status) { sql += ' AND status=?'; params.push(status); }
  sql += ' ORDER BY id DESC';
  res.json(await queryAll(sql, params));
});

app.get('/api/conreq/:id', authMiddleware, async (req, res) => {
  const row = await queryOne("SELECT *, DATE_FORMAT(req_date, '%Y-%m-%d') as req_date FROM conreq WHERE id=?", [req.params.id]);
  if (!row) return res.status(404).json({ error: 'Not found' });
  res.json(row);
});

app.post('/api/conreq', authMiddleware, async (req, res) => {
  const { requester, dept, title, due_date, location, qty_office, qty_field, qty_device, qty_phone, memo, pins, floor_img } = req.body;
  if (!requester || !dept || !title) return res.status(400).json({ error: '필수값 누락' });
  const result = await dbRun(`INSERT INTO conreq (requester,dept,title,due_date,location,qty_office,qty_field,qty_device,qty_phone,memo,pins,floor_img)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    [s(requester),s(dept),s(title),s(due_date),s(location),
     parseInt(qty_office)||0, parseInt(qty_field)||0, parseInt(qty_device)||0, parseInt(qty_phone)||0,
     s(memo), pins||null, floor_img||null]);
  saveDB();
  res.json({ id: result.insertId });
});

app.put('/api/conreq/:id', authMiddleware, requireWrite, async (req, res) => {
  const { status } = req.body;
  await dbRun('UPDATE conreq SET status=? WHERE id=?', [status, req.params.id]);
  saveDB();
  res.json({ success: true });
});

app.delete('/api/conreq/:id', authMiddleware, requireWrite, async (req, res) => {
  await dbRun('DELETE FROM conreq WHERE id=?', [req.params.id]);
  saveDB();
  res.json({ success: true });
});

// ── 장애 이력 API ──────────────────────────────────────────

app.get('/api/incidents', authMiddleware, async (req, res) => {
  const { search, year, month, level } = req.query;
  let sql = 'SELECT * FROM incidents WHERE 1=1';
  const params = [];
  if (search) {
    sql += ' AND (summary LIKE ? OR category LIKE ? OR location LIKE ? OR reporter LIKE ? OR content LIKE ? OR cause LIKE ?)';
    const kw = `%${search}%`;
    params.push(kw,kw,kw,kw,kw,kw);
  }
  if (year)  { sql += ' AND YEAR(inc_date)=?'; params.push(year); }
  if (month) { sql += ' AND MONTH(STR_TO_DATE(inc_date, \'%Y-%m-%d\'))=?'; params.push(parseInt(month)); }
  if (level) { sql += ' AND level=?'; params.push(parseInt(level)); }
  sql += ' ORDER BY inc_date DESC, start_time DESC';
  res.json(await queryAll(sql, params));
});

app.get('/api/incidents/stats', authMiddleware, async (req, res) => {
  const monthly = await queryAll(`
    SELECT
      DATE_FORMAT(inc_date, '%Y-%m') as ym,
      COUNT(*) as cnt,
      SUM(duration_min) as total_min
    FROM incidents
    WHERE inc_date IS NOT NULL AND inc_date != '' AND level > 0
    GROUP BY ym ORDER BY ym
  `);
  const total = await queryOne('SELECT COUNT(*) as cnt, SUM(duration_min) as total_min FROM incidents WHERE level > 0');
  res.json({ monthly, total });
});

app.get('/api/incidents/:id', authMiddleware, async (req, res) => {
  const row = await queryOne('SELECT * FROM incidents WHERE id=?', [req.params.id]);
  if (!row) return res.status(404).json({ error: 'Not found' });
  res.json(row);
});

app.post('/api/incidents', authMiddleware, requireWrite, async (req, res) => {
  const d = req.body;
  const lastNo = ((await queryOne('SELECT MAX(no) as m FROM incidents')).m || 0) + 1;
  const result = await dbRun(`INSERT INTO incidents (no,category,summary,inc_date,region,location,reporter,start_time,end_time,duration_min,content,action,cause,memo,level)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [d.no||lastNo,s(d.category),s(d.summary),s(d.inc_date),s(d.region),s(d.location),
     s(d.reporter),s(d.start_time),s(d.end_time),parseInt(d.duration_min)||0,
     s(d.content),s(d.action),s(d.cause),s(d.memo),d.level!=null?parseInt(d.level):3]);
  saveDB();
  res.json({ id: result.insertId });
});

app.put('/api/incidents/:id', authMiddleware, requireWrite, async (req, res) => {
  const d = req.body;
  await dbRun(`UPDATE incidents SET category=?,summary=?,inc_date=?,region=?,location=?,reporter=?,
    start_time=?,end_time=?,duration_min=?,content=?,action=?,cause=?,memo=?,level=?,
    updated_at=NOW() WHERE id=?`,
    [s(d.category),s(d.summary),s(d.inc_date),s(d.region),s(d.location),s(d.reporter),
     s(d.start_time),s(d.end_time),parseInt(d.duration_min)||0,
     s(d.content),s(d.action),s(d.cause),s(d.memo),d.level!=null?parseInt(d.level):3,req.params.id]);
  saveDB();
  res.json({ success: true });
});

app.delete('/api/incidents/:id', authMiddleware, requireWrite, async (req, res) => {
  await dbRun('DELETE FROM incidents WHERE id=?', [req.params.id]);
  saveDB();
  res.json({ success: true });
});

// 엑셀 import
app.post('/api/incidents/import', upload.single('file'), authMiddleware, requireWrite, async (req, res) => {
  try {
    const wb = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1 });
    // 행1: 빈 헤더행, 행2: 컬럼명, 행3~: 데이터
    // col0=NO, col1=장애구분, col2=요약, col3=날짜, col4=지역, col5=위치
    // col6=최초발견자, col7=접수시간, col8=시작시간, col9=완료시간, col10=소요시간
    // col11=장애내용, col12=조치내용, col13=주요원인, col14=비고
    const dataRows = rows.slice(2).filter(r => r[0] !== undefined && r[0] !== null && r[0] !== '');

    const toDateStr = v => {
      if (!v) return '';
      if (v instanceof Date) return `${v.getFullYear()}-${String(v.getMonth()+1).padStart(2,'0')}-${String(v.getDate()).padStart(2,'0')}`;
      if (typeof v === 'string' && v.includes('T')) {
        const d = new Date(v);
        return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
      }
      return String(v);
    };

    const toTimeStr = v => {
      if (!v) return '';
      if (v instanceof Date) return `${String(v.getUTCHours()).padStart(2,'0')}:${String(v.getUTCMinutes()).padStart(2,'0')}`;
      if (typeof v === 'string' && v.includes('T')) {
        const d = new Date(v);
        return `${String(d.getUTCHours()).padStart(2,'0')}:${String(d.getUTCMinutes()).padStart(2,'0')}`;
      }
      return String(v);
    };

    const calcMin = (start, end) => {
      if (!start || !end) return 0;
      const [sh,sm] = start.split(':').map(Number);
      const [eh,em] = end.split(':').map(Number);
      return Math.max(0, (eh*60+em) - (sh*60+sm));
    };

    let inserted = 0, updated = 0;
    for (const row of dataRows) {
      const no = parseInt(row[0]);
      if (!no) continue;
      const startTime = toTimeStr(row[8]);
      const endTime   = toTimeStr(row[9]);
      const durMin    = calcMin(startTime, endTime);
      const fields = {
        no,
        category:   String(row[1]||'').trim(),
        summary:    String(row[2]||'').trim(),
        inc_date:   toDateStr(row[3]),
        region:     String(row[4]||'').trim(),
        location:   String(row[5]||'').trim(),
        reporter:   String(row[6]||'').trim(),
        start_time: startTime,
        end_time:   endTime,
        duration_min: durMin,
        content:    String(row[11]||'').trim(),
        action:     String(row[12]||'').trim(),
        cause:      String(row[13]||'').trim(),
        memo:       String(row[14]||'').trim(),
        level:      3,
      };
      const existing = await queryOne('SELECT id FROM incidents WHERE no=?', [no]);
      if (existing) {
        await dbRun(`UPDATE incidents SET category=?,summary=?,inc_date=?,region=?,location=?,reporter=?,
          start_time=?,end_time=?,duration_min=?,content=?,action=?,cause=?,memo=? WHERE no=?`,
          [fields.category,fields.summary,fields.inc_date,fields.region,fields.location,
           fields.reporter,fields.start_time,fields.end_time,fields.duration_min,
           fields.content,fields.action,fields.cause,fields.memo,no]);
        updated++;
      } else {
        await dbRun(`INSERT INTO incidents (no,category,summary,inc_date,region,location,reporter,start_time,end_time,duration_min,content,action,cause,memo,level)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [fields.no,fields.category,fields.summary,fields.inc_date,fields.region,fields.location,
           fields.reporter,fields.start_time,fields.end_time,fields.duration_min,
           fields.content,fields.action,fields.cause,fields.memo,fields.level]);
        inserted++;
      }
    }
    saveDB();
    res.json({ success: true, inserted, updated });
  } catch(e) { res.status(500).json({ error: '파일 처리 오류: ' + e.message }); }
});



app.get('/api/firewall', authMiddleware, async (req, res) => {
  const { search, status, corp } = req.query;
  let sql = 'SELECT * FROM firewall_requests WHERE 1=1';
  const params = [];
  if (search) {
    sql += ' AND (title LIKE ? OR requester LIKE ? OR dept LIKE ? OR doc LIKE ? OR worker LIKE ? OR memo LIKE ?)';
    const kw = `%${search}%`;
    params.push(kw, kw, kw, kw, kw, kw);
  }
  if (status) { sql += ' AND status=?'; params.push(status); }
  if (corp)   { sql += ' AND corp=?';   params.push(corp); }
  sql += ' ORDER BY id DESC';
  res.json(await queryAll(sql, params));
});

app.get('/api/firewall/:id', authMiddleware, async (req, res) => {
  const row = await queryOne('SELECT * FROM firewall_requests WHERE id=?', [req.params.id]);
  if (!row) return res.status(404).json({ error: 'Not found' });
  res.json(row);
});

// 방화벽 정책요청 1건 등록 (POST /api/firewall, GW 접수함 승인에서 공용)
async function insertFirewall(d) {
  const { req_date, corp, dept, requester, status, title, worker, doc, memo, period_from, period_to } = d;
  const result = await dbRun('INSERT INTO firewall_requests (req_date,corp,dept,requester,status,title,worker,doc,memo,period_from,period_to) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    [s(req_date),s(corp),s(dept),s(requester),status||'결재 대기중',s(title),s(worker),s(doc),s(memo),s(period_from),s(period_to)]);
  saveDB();
  return { id: result.insertId };
}

app.post('/api/firewall', authMiddleware, requireWrite, async (req, res) => {
  res.json(await insertFirewall(req.body));
});

app.put('/api/firewall/:id', authMiddleware, requireWrite, async (req, res) => {
  const { req_date, corp, dept, requester, status, title, worker, doc, memo, period_from, period_to } = req.body;
  await dbRun("UPDATE firewall_requests SET req_date=?,corp=?,dept=?,requester=?,status=?,title=?,worker=?,doc=?,memo=?,period_from=?,period_to=?,updated_at=NOW() WHERE id=?",
    [s(req_date),s(corp),s(dept),s(requester),status||'결재 대기중',s(title),s(worker),s(doc),s(memo),s(period_from),s(period_to),req.params.id]);
  saveDB();
  res.json({ success: true });
});

app.delete('/api/firewall/:id', authMiddleware, requireWrite, async (req, res) => {
  await dbRun('DELETE FROM firewall_requests WHERE id=?', [req.params.id]);
  saveDB();
  res.json({ success: true });
});


// ── 기한 준수 현황 ──────────────────────────────────────────
// 날짜 문자열(26.10.21 / 2026-10-21 / 26/10/21 / 2026.10.21 / 20261021) → Date (KST 자정), 못 읽으면 null
function parseLooseDate(v) {
  const t = String(v || '').trim();
  if (!t) return null;
  let m = t.match(/^(\d{2,4})\s*[.\-\/년]\s*(\d{1,2})\s*[.\-\/월]\s*(\d{1,2})/) || t.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (!m) return null;
  let y = parseInt(m[1], 10); if (y < 100) y += 2000;
  const mo = parseInt(m[2], 10), d = parseInt(m[3], 10);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return new Date(Date.UTC(y, mo - 1, d));
}

// 기한일 미입력 공사는 '준수'로 계산
// 미준수: 완료일 > 기한일 (지연 완료) 또는 완료일 없이 미완료 상태로 오늘이 기한일을 넘김 (기한 초과)
// ── 지출 현황: 공사 이력의 구매품의서별 금액(수신부서 의견 총액)과 결재 상태 ──────────
// 같은 품의서가 여러 공사에 적혀 있어도 한 번만 계산 (처음 나온 공사 기준)
app.get('/api/stats/spending', authMiddleware, async (req, res) => {
  try {
    const DOC_RE = /[가-힣A-Za-z]+-[가-힣A-Za-z]+-\d{2}-\d{3,5}/g;
    const rows = await queryAll('SELECT id, no, gubun, work_name, corp, dept, requester, req_date, status, purchase_doc FROM constructions ORDER BY id');
    const st = Object.fromEntries((await queryAll('SELECT doc_no, doc_id, status, status_label, decided_at, amount_total, amount_detail, recv_checked, found FROM gw_doc_status')).map(r => [r.doc_no, r]));
    const seen = new Set(), items = [];
    for (const r of rows) {
      for (const doc of String(r.purchase_doc || '').match(DOC_RE) || []) {
        if (seen.has(doc)) continue;
        seen.add(doc);
        const g = st[doc] || {};
        let vat = '';
        try { vat = JSON.parse(g.amount_detail || '{}').vat || ''; } catch {}
        items.push({
          doc_no: doc, doc_id: g.doc_id || null,
          construction_id: r.id, no: r.no, gubun: r.gubun, work_name: r.work_name, corp: r.corp, dept: r.dept, requester: r.requester,
          req_date: r.req_date, con_status: r.status,
          gw_status: g.status || '', status_label: g.status_label || '', decided_at: g.decided_at || '',
          amount: g.amount_total != null ? Number(g.amount_total) : null, vat,
          tracked: !!g.doc_no, found: g.found === undefined ? null : !!g.found, recv_checked: !!g.recv_checked,
        });
      }
    }
    res.json(items);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/stats/deadline', authMiddleware, async (req, res) => {
  try {
    const rows = await queryAll('SELECT id, no, gubun, work_name, requester, deadline, complete_date, status FROM constructions');
    const now = new Date(); const today = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
    const DAY = 864e5;
    let noDeadline = 0, badDeadline = 0, withComplete = 0, withDeadline = 0;
    const missed = [];
    for (const r of rows) {
      const hasDl = !!s(r.deadline);
      const dl = parseLooseDate(r.deadline), done = parseLooseDate(r.complete_date);
      if (done) withComplete++;
      if (!hasDl) { noDeadline++; continue; }
      if (!dl) { badDeadline++; continue; }          // 형식을 못 읽은 기한일 → 판정 제외(준수로 계산)
      withDeadline++;
      if (done) {
        if (done > dl) missed.push({ id: r.id, no: r.no, work_name: r.work_name, requester: r.requester, status: r.status, deadline: r.deadline, complete_date: r.complete_date, kind: 'late', days: Math.round((done - dl) / DAY) });
      } else if (r.status !== '완료' && today > dl) {
        missed.push({ id: r.id, no: r.no, work_name: r.work_name, requester: r.requester, status: r.status, deadline: r.deadline, complete_date: '', kind: 'overdue', days: Math.round((today - dl) / DAY) });
      }
    }
    const total = rows.length;
    missed.sort((a, b) => b.days - a.days);
    res.json({
      total, noDeadline, badDeadline, withDeadline, withComplete,
      missed: missed.length, lateDone: missed.filter(m => m.kind === 'late').length, overdue: missed.filter(m => m.kind === 'overdue').length,
      rate: total ? Math.round((total - missed.length) / total * 1000) / 10 : 100,
      list: missed,
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/stats/monthly', authMiddleware, async (req, res) => {
  // req_date 형식: YY.MM.DD (예: 25.03.15)
  const rows = await queryAll(`
    SELECT
      CAST(CONCAT('20', SUBSTRING(req_date, 1, 2)) AS UNSIGNED) as year,
      CAST(SUBSTRING(req_date, 4, 2) AS UNSIGNED) as month,
      gubun,
      COUNT(*) as cnt
    FROM constructions
    WHERE req_date IS NOT NULL AND req_date != '' AND LENGTH(req_date) >= 5
    GROUP BY year, month, gubun
    ORDER BY year, month
  `);
  res.json(rows);
});

app.get('/api/stats', authMiddleware, async (req, res) => {
  const g = async q => (await queryOne(`SELECT COUNT(*) as cnt FROM constructions WHERE ${q}`)).cnt || 0;
  res.json({
    total:      await g('1=1'),
    done:       await g("status='완료'"),
    inprogress: await g("status='진행중'"),
    holding:    await g("status='Holding'"),
    self:       await g("gubun='자체공사'"),
    outsource:  await g("gubun='외주공사'"),
    payment:    await g("gubun='지급'"),
    purchase:   await g("gubun='구매'"),
    temp:       await g("gubun='임시포설'"),
    received:   await g("gubun='접수'"),
    corp_ksm:   await g("corp='KSM'"),
    corp_fksm:  await g("corp='FKSM'"),
    corp_ksmc:  await g("corp='KSMC'"),
    corp_yhe:   await g("corp='YHE'"),
    corp_ksmf:  await g("corp='KSMF'"),
  });
});

app.get('/api/constructions/:id', authMiddleware, async (req, res) => {
  const row = await queryOne('SELECT * FROM constructions WHERE id = ?', [req.params.id]);
  if (!row) return res.status(404).json({ error: 'Not found' });
  res.json(row);
});

// 공사 이력 1건 등록 (POST /api/constructions, GW 접수함 승인에서 공용)
async function insertConstruction(d) {
    const lastNo = ((await queryOne('SELECT MAX(no) as m FROM constructions')).m || 0);
    const result = await dbRun(`INSERT INTO constructions (no,gubun,req_date,corp,dept,requester,work_name,loc_region,loc_dong,loc_floor,loc_detail,move_region,move_dong,move_floor,move_detail,demolish_region,demolish_dong,demolish_floor,demolish_detail,status,scheduled_date,deadline,complete_date,purchase_doc,payment_doc,related_doc,it_manager,worker,memo,doc_url) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [lastNo+1,s(d.gubun),s(d.req_date),s(d.corp),s(d.dept),s(d.requester),s(d.work_name),
       s(d.loc_region),s(d.loc_dong),s(d.loc_floor),s(d.loc_detail),
       s(d.move_region),s(d.move_dong),s(d.move_floor),s(d.move_detail),
       s(d.demolish_region),s(d.demolish_dong),s(d.demolish_floor),s(d.demolish_detail),
       s(d.status),s(d.scheduled_date),s(d.deadline),s(d.complete_date),
       s(d.purchase_doc),s(d.payment_doc),s(d.related_doc),s(d.it_manager),s(d.worker),s(d.memo),s(d.doc_url)]);
    saveDB();
    const newId = result.insertId;
    recordHistory(newId, 'create', d.changed_by, [{ field: 'work_name', label: '공사명', before: '', after: d.work_name }]);
    saveDB();
    return { id: newId, no: lastNo+1 };
}

app.post('/api/constructions', authMiddleware, requireWrite, async (req, res) => {
  try { res.json(await insertConstruction(req.body)); }
  catch(e) { console.error('POST error:', e); res.status(500).json({ error: e.message }); }
});

app.put('/api/constructions/:id', authMiddleware, requireWrite, async (req, res) => {
  try {
    const d = req.body;
    const before = await queryOne('SELECT * FROM constructions WHERE id = ?', [req.params.id]);
    if (d.doc_url === undefined) d.doc_url = before?.doc_url || '';   // 구버전 클라이언트가 보낸 요청에서 값 유지
    const gid = d.hasOwnProperty('group_id') ? (d.group_id ? parseInt(d.group_id) : null) : before?.group_id;
    await dbRun(`UPDATE constructions SET gubun=?,req_date=?,corp=?,dept=?,requester=?,work_name=?,loc_region=?,loc_dong=?,loc_floor=?,loc_detail=?,move_region=?,move_dong=?,move_floor=?,move_detail=?,demolish_region=?,demolish_dong=?,demolish_floor=?,demolish_detail=?,status=?,scheduled_date=?,deadline=?,complete_date=?,purchase_doc=?,payment_doc=?,related_doc=?,it_manager=?,worker=?,memo=?,doc_url=?,group_id=? WHERE id=?`,
      [s(d.gubun),s(d.req_date),s(d.corp),s(d.dept),s(d.requester),s(d.work_name),
       s(d.loc_region),s(d.loc_dong),s(d.loc_floor),s(d.loc_detail),
       s(d.move_region),s(d.move_dong),s(d.move_floor),s(d.move_detail),
       s(d.demolish_region),s(d.demolish_dong),s(d.demolish_floor),s(d.demolish_detail),
       s(d.status),s(d.scheduled_date),s(d.deadline),s(d.complete_date),
       s(d.purchase_doc),s(d.payment_doc),s(d.related_doc),s(d.it_manager),s(d.worker),s(d.memo),s(d.doc_url),gid,req.params.id]);
    const diff = diffRecords(before, d);
    if (diff.length > 0) recordHistory(req.params.id, 'update', d.changed_by, diff);
    saveDB();
    res.json({ success: true });
  } catch(e) { console.error('PUT error:', e); res.status(500).json({ error: e.message }); }
});

app.delete('/api/constructions/:id', authMiddleware, requireWrite, async (req, res) => {
  const row = await queryOne('SELECT * FROM constructions WHERE id = ?', [req.params.id]);
  if (row) {
    const groupId = row.group_id;
    recordHistory(req.params.id, 'delete', null, [{ field: 'work_name', label: '공사명', before: row.work_name, after: '' }]);
    await dbRun('DELETE FROM constructions WHERE id = ?', [req.params.id]);
    // 삭제 후 같은 그룹에 1개만 남으면 자동 해제
    if (groupId) {
      const cnt = await queryOne('SELECT COUNT(*) as cnt FROM constructions WHERE group_id=?', [groupId]);
      if (cnt && cnt.cnt === 1) {
        await dbRun('UPDATE constructions SET group_id=NULL WHERE group_id=?', [groupId]);
      }
    }
  }
  saveDB();
  res.json({ success: true });
});

app.get('/api/history/:id', authMiddleware, async (req, res) => {
  const rows = await queryAll('SELECT * FROM history WHERE construction_id = ? ORDER BY id DESC', [req.params.id]);
  res.json(rows.map(r => ({ ...r, diff: JSON.parse(r.diff || '[]') })));
});


// ── NAC API 헬퍼 ──────────────────────────────────────────

function nacFetch(path) {
  return new Promise((resolve, reject) => {
    const sep = path.includes('?') ? '&' : '?';
    const url = `${NAC_HOST}${path}${sep}apiKey=${NAC_API_KEY}`;
    const agent = new https.Agent({ rejectUnauthorized: false });
    const urlObj = new URL(url);
    const options = {
      hostname: urlObj.hostname,
      port: urlObj.port || 8443,
      path: urlObj.pathname + urlObj.search,
      method: 'GET',
      headers: {
        'accept': 'application/json',
        'Content-Type': 'application/json'
      },
      agent
    };
    const req = https.request(options, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf-8');
        console.log('[NAC] status:', res.statusCode, 'path:', path.split('?')[0]);
        console.log('[NAC] response preview:', raw.slice(0, 200));
        // XML 응답이면 에러 처리
        if (raw.trim().startsWith('<')) {
          reject(new Error('NAC가 XML을 반환했습니다. API 경로나 인증을 확인하세요. 응답: ' + raw.slice(0, 150)));
          return;
        }
        try { resolve(JSON.parse(raw)); }
        catch(e) { reject(new Error('JSON 파싱 실패: ' + raw.slice(0, 150))); }
      });
    });
    req.on('error', e => reject(new Error('NAC 연결 오류: ' + e.message)));
    req.setTimeout(8000, () => { req.destroy(); reject(new Error('NAC 응답 시간 초과 (8초)')); });
    req.end();
  });
}

// NAC API 경로 테스트 (여러 경로 시도)
async function nacFetchAuto(endpoint) {
  const paths = [
    `/mc2/rest/${endpoint}`,
    `/rest/${endpoint}`,
    `/api/rest/${endpoint}`,
  ];
  for (const p of paths) {
    try {
      const result = await nacFetch(p);
      console.log('[NAC] 성공한 경로:', p);
      return result;
    } catch(e) {
      console.log('[NAC] 실패:', p, e.message.slice(0, 80));
    }
  }
  throw new Error('모든 NAC API 경로 실패');
}

// ── IP 대장 API ──────────────────────────────────────────

// 서브넷 목록
app.get('/api/ip/subnets', authMiddleware, async (req, res) => {
  const subnets = await queryAll('SELECT * FROM ip_subnets ORDER BY network');
  const result = await Promise.all(subnets.map(async s => {
    const [used, unused, reserved] = await Promise.all([
      queryOne('SELECT COUNT(*) as cnt FROM ip_assets WHERE subnet_id=? AND status="used"',     [s.id]),
      queryOne('SELECT COUNT(*) as cnt FROM ip_assets WHERE subnet_id=? AND status="unused"',   [s.id]),
      queryOne('SELECT COUNT(*) as cnt FROM ip_assets WHERE subnet_id=? AND status="reserved"', [s.id]),
    ]);
    return {
      ...s,
      total:    Math.pow(2, 32 - s.prefix) - 2,
      used:     used?.cnt     || 0,
      unused:   unused?.cnt   || 0,
      reserved: reserved?.cnt || 0,
    };
  }));
  res.json(result);
});

app.post('/api/ip/subnets', authMiddleware, requireWrite, async (req, res) => {
  const { name, network, prefix, gateway, dns, vlan, description } = req.body;
  if (!name || !network || !prefix) return res.status(400).json({ error: '필수값 누락' });
  const result = await dbRun('INSERT INTO ip_subnets (name,network,prefix,gateway,dns,vlan,description) VALUES (?,?,?,?,?,?,?)',
    [name, network, parseInt(prefix), gateway||'', dns||'', vlan||'', description||'']);
  saveDB();
  res.json({ id: result.insertId });
});

app.put('/api/ip/subnets/:id', authMiddleware, requireWrite, async (req, res) => {
  const { name, network, prefix, gateway, dns, vlan, description } = req.body;
  await dbRun('UPDATE ip_subnets SET name=?,network=?,prefix=?,gateway=?,dns=?,vlan=?,description=? WHERE id=?',
    [name, network, parseInt(prefix), gateway||'', dns||'', vlan||'', description||'', req.params.id]);
  saveDB(); res.json({ success: true });
});

app.delete('/api/ip/subnets/:id', authMiddleware, requireWrite, async (req, res) => {
  await dbRun('DELETE FROM ip_subnets WHERE id=?', [req.params.id]);
  await dbRun('DELETE FROM ip_assets WHERE subnet_id=?', [req.params.id]);
  saveDB(); res.json({ success: true });
});

// IP 목록
app.get('/api/ip/assets', authMiddleware, async (req, res) => {
  const { subnet_id, status, search } = req.query;
  let sql = 'SELECT a.*, t.name as tag_name, t.color as tag_color FROM ip_assets a LEFT JOIN ip_tags t ON a.tag_id=t.id WHERE 1=1';
  const params = [];
  if (subnet_id) { sql += ' AND subnet_id=?'; params.push(subnet_id); }
  if (status && status !== '전체') { sql += ' AND status=?'; params.push(status); }
  if (search) { sql += ' AND (ip LIKE ? OR hostname LIKE ? OR user_name LIKE ? OR dept LIKE ? OR mac LIKE ?)'; const kw = `%${search}%`; params.push(kw,kw,kw,kw,kw); }
  const ipToInt = ip => { const p=(ip||'').split('.').map(Number); return ((p[0]||0)<<24)|((p[1]||0)<<16)|((p[2]||0)<<8)|(p[3]||0); };
  const rows = await queryAll(sql, params);
  rows.sort((a,b) => ipToInt(a.ip) - ipToInt(b.ip));
  res.json(rows);
});

// IP 개별 등록/수정/삭제
app.post('/api/ip/assets', authMiddleware, requireWrite, async (req, res) => {
  const { subnet_id, ip, mac, hostname, user_name, dept, device_type, os, status, location, description } = req.body;
  const tag_id = req.body.tag_id || null;
  if (!ip) return res.status(400).json({ error: 'IP 필수' });
  try {
    const result = await dbRun('INSERT IGNORE INTO ip_assets (subnet_id,ip,mac,hostname,user_name,dept,device_type,os,status,tag_id,location,description) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      [subnet_id||null, s(ip), s(mac), s(hostname), s(user_name), s(dept), s(device_type)||'PC', s(os), status||'used', tag_id, s(location), s(description)]);
    saveDB();
    res.json({ id: result.insertId });
  } catch(e) { res.status(400).json({ error: 'IP 중복 또는 오류: ' + e.message }); }
});

app.put('/api/ip/assets/:id', authMiddleware, requireWrite, async (req, res) => {
  const { mac, hostname, user_name, dept, device_type, os, status, tag_id, location, description } = req.body;
  await dbRun('UPDATE ip_assets SET mac=?,hostname=?,user_name=?,dept=?,device_type=?,os=?,status=?,tag_id=?,location=?,description=?,updated_at=datetime("now","localtime") WHERE id=?',
    [s(mac),s(hostname),s(user_name),s(dept),s(device_type),s(os),status||'used',tag_id||null,s(location),s(description),req.params.id]);
  saveDB(); res.json({ success: true });
});

app.delete('/api/ip/assets/:id', authMiddleware, requireWrite, async (req, res) => {
  await dbRun('DELETE FROM ip_assets WHERE id=?', [req.params.id]);
  saveDB(); res.json({ success: true });
});

// 서브넷 전체 IP 자동 생성
app.post('/api/ip/subnets/:id/generate', authMiddleware, requireWrite, async (req, res) => {
  const subnet = await queryOne('SELECT * FROM ip_subnets WHERE id=?', [req.params.id]);
  if (!subnet) return res.status(404).json({ error: '서브넷 없음' });
  const parts = subnet.network.split('.').map(Number);
  const total = Math.pow(2, 32 - subnet.prefix) - 2;
  let added = 0;
  for (let i = 1; i <= total; i++) {
    const ip = `${parts[0]}.${parts[1]}.${parts[2]}.${parts[3] + i}`;
    try {
      await dbRun('INSERT OR IGNORE INTO ip_assets (subnet_id,ip,status) VALUES (?,?,?)', [subnet.id, ip, 'unused']);
      added++;
    } catch(e) {}
  }
  saveDB();
  res.json({ success: true, added });
});


// NAC API 디버그 - 실제 응답 확인용
app.get('/api/nac/debug', authMiddleware, async (req, res) => {
  const results = {};
  const testPaths = [
    '/mc2/rest/nodes?page=1&pageSize=1&view=node',
    '/mc2/rest/tags?page=1&pageSize=1',
    '/mc2/rest/users?page=1&pageSize=1',
  ];
  for (const p of testPaths) {
    try {
      const data = await nacFetch(p);
      results[p] = { ok: true, sample: JSON.stringify(data).slice(0, 200) };
    } catch(e) {
      results[p] = { ok: false, error: e.message.slice(0, 200) };
    }
  }
  res.json({ nacHost: NAC_HOST, results });
});

// NAC 단말 조회 (IP로 검색)
app.get('/api/nac/node', authMiddleware, async (req, res) => {
  const { ip } = req.query;
  if (!ip) return res.status(400).json({ error: 'IP 필수' });
  if (!NAC_API_KEY) return res.status(503).json({ error: 'NAC API Key 미설정' });
  try {
    const data = await nacFetch(`/mc2/rest/nodes?page=1&pageSize=10&view=node&ip=${ip}`);
    res.json(data);
  } catch(e) {
    res.status(503).json({ error: 'NAC 연결 실패: ' + e.message });
  }
});

// NAC 전체 단말 목록 (페이지)
app.get('/api/nac/nodes', authMiddleware, async (req, res) => {
  const { page = 1, pageSize = 100 } = req.query;
  if (!NAC_API_KEY) return res.status(503).json({ error: 'NAC API Key 미설정' });
  try {
    const data = await nacFetch(`/mc2/rest/nodes?page=${page}&pageSize=${pageSize}&view=node`);
    res.json(data);
  } catch(e) {
    res.status(503).json({ error: 'NAC 연결 실패: ' + e.message });
  }
});

// NAC 동기화 - NAC에서 단말 정보 가져와서 IP 대장 업데이트
app.post('/api/nac/sync', authMiddleware, requireWrite, async (req, res) => {
  if (!NAC_API_KEY) return res.status(503).json({ error: 'NAC API Key 미설정' });
  try {
    // 등록된 서브넷 목록
    const subnets = await queryAll('SELECT * FROM ip_subnets');
    if (!subnets.length) return res.status(400).json({ error: '먼저 서브넷을 등록해주세요' });

    // IP가 등록된 서브넷 대역에 속하는지 확인
    function findSubnet(ip) {
      if (!ip) return null;
      const ipParts = ip.split('.').map(Number);
      if (ipParts.length !== 4) return null;
      const ipInt = ((ipParts[0]<<24)|(ipParts[1]<<16)|(ipParts[2]<<8)|ipParts[3]) >>> 0;
      for (const sn of subnets) {
        const snParts = sn.network.split('.').map(Number);
        const snInt = ((snParts[0]<<24)|(snParts[1]<<16)|(snParts[2]<<8)|snParts[3]) >>> 0;
        const mask = (0xFFFFFFFF << (32 - sn.prefix)) >>> 0;
        if ((ipInt & mask) === (snInt & mask)) return sn.id;
      }
      return null;
    }

    let page = 1, total = 0, synced = 0, skipped = 0;
    while (true) {
      const data = await nacFetch(`/mc2/rest/nodes?page=${page}&pageSize=100&view=node`);
      const nodes = Array.isArray(data) ? data : (data.result || []);
      if (!nodes.length) break;

    for (const node of nodes) {
        const ip = node.NL_IPSTR;
        const mac = node.NL_MAC || '';
        const hostname = node.NL_FQDN || '';
        const user_name = node.NL_AUTHUSERNAME || node.DL_AUTHUSERNAME || '';
        const dept = node.NL_AUTHUSERDEPTNAME || node.DL_AUTHUSERDEPTNAME || '';
        const os = node.NL_OSNAME || '';
        const nacStatus = node.NL_ACTIVE === 1 ? 'UP' : node.NL_ACTIVE === 0 ? 'DOWN' : '';
        const lastSeen = node.NL_LASTACTIVE ? new Date(node.NL_LASTACTIVE).toISOString().slice(0,19).replace('T',' ') : '';

        // 등록된 서브넷 대역에 속하지 않으면 skip
        const matched_subnet_id = findSubnet(ip);
        if (!matched_subnet_id) { skipped++; continue; }
        if (!ip) continue;
        const existing = await queryOne('SELECT id FROM ip_assets WHERE ip=?', [ip]);
        if (existing) {
          await dbRun('UPDATE ip_assets SET subnet_id=COALESCE(subnet_id,?),mac=?,hostname=?,user_name=?,dept=?,os=?,nac_status=?,last_seen=?,status="used",updated_at=datetime("now","localtime") WHERE ip=?',
            [matched_subnet_id, mac, hostname, user_name, dept, os, nacStatus, lastSeen, ip]);
        } else {
          await dbRun('INSERT OR IGNORE INTO ip_assets (subnet_id,ip,mac,hostname,user_name,dept,os,nac_status,last_seen,status) VALUES (?,?,?,?,?,?,?,?,?,"used")',
            [matched_subnet_id, ip, mac, hostname, user_name, dept, os, nacStatus, lastSeen]);
        }
        synced++;
      }
      total += nodes.length;
      if (nodes.length < 100) break;
      page++;
    }
    saveDB();
    res.json({ success: true, total, synced, skipped });
  } catch(e) {
    res.status(503).json({ error: 'NAC 동기화 실패: ' + e.message });
  }
});

// 빈 IP 추천
app.get('/api/ip/available', authMiddleware, async (req, res) => {
  const { subnet_id, count = 5 } = req.query;
  let sql = 'SELECT ip FROM ip_assets WHERE status="unused"';
  const params = [];
  if (subnet_id) { sql += ' AND subnet_id=?'; params.push(subnet_id); }
  sql += " ORDER BY CAST(SUBSTR(ip,1,INSTR(ip,'.')-1) AS INT), CAST(SUBSTR(ip,INSTR(ip,'.')+1,INSTR(ip,'.',INSTR(ip,'.')+1)-INSTR(ip,'.')-1) AS INT), CAST(SUBSTR(ip,INSTR(ip,'.',INSTR(ip,'.')+1)+1,INSTR(ip,'.',INSTR(ip,'.',INSTR(ip,'.')+1)+1)-INSTR(ip,'.',INSTR(ip,'.')+1)-1) AS INT), CAST(SUBSTR(ip,INSTR(ip,'.',INSTR(ip,'.',INSTR(ip,'.')+1)+1)+1) AS INT) LIMIT ?";
  params.push(parseInt(count));
  res.json(await queryAll(sql, params).map(r => r.ip));
});


// IP 태그 관리
app.get('/api/ip/tags', authMiddleware, async (req, res) => {
  const { subnet_id } = req.query;
  let sql = 'SELECT * FROM ip_tags';
  const params = [];
  if (subnet_id) { sql += ' WHERE subnet_id=?'; params.push(subnet_id); }
  res.json(await queryAll(sql + ' ORDER BY id', params));
});

app.post('/api/ip/tags', authMiddleware, requireWrite, async (req, res) => {
  const { subnet_id, name, color } = req.body;
  if (!name) return res.status(400).json({ error: '이름 필수' });
  const result = await dbRun('INSERT INTO ip_tags (subnet_id,name,color) VALUES (?,?,?)', [subnet_id||null, name, color||'#3b82f6']);
  saveDB();
  res.json({ id: result.insertId });
});

app.put('/api/ip/tags/:id', authMiddleware, requireWrite, async (req, res) => {
  const { name, color } = req.body;
  await dbRun('UPDATE ip_tags SET name=?,color=? WHERE id=?', [name, color, req.params.id]);
  saveDB(); res.json({ success: true });
});

app.delete('/api/ip/tags/:id', authMiddleware, requireWrite, async (req, res) => {
  await dbRun('UPDATE ip_assets SET tag_id=NULL WHERE tag_id=?', [req.params.id]);
  await dbRun('DELETE FROM ip_tags WHERE id=?', [req.params.id]);
  saveDB(); res.json({ success: true });
});

// IP에 태그 지정
app.put('/api/ip/assets/:id/tag', authMiddleware, requireWrite, async (req, res) => {
  const { tag_id } = req.body;
  await dbRun('UPDATE ip_assets SET tag_id=? WHERE id=?', [tag_id||null, req.params.id]);
  saveDB(); res.json({ success: true });
});


// IP 태그 범위 관리
app.get('/api/ip/tag-ranges', authMiddleware, async (req, res) => {
  const { subnet_id } = req.query;
  res.json(await queryAll(
    `SELECT r.*, t.name as tag_name, t.color as tag_color
     FROM ip_tag_ranges r JOIN ip_tags t ON r.tag_id=t.id
     WHERE r.subnet_id=? ORDER BY r.ip_start`,
    [subnet_id]
  ));
});

app.post('/api/ip/tag-ranges', authMiddleware, requireWrite, async (req, res) => {
  const { tag_id, subnet_id, ip_start, ip_end } = req.body;
  if (!tag_id || !ip_start || !ip_end) return res.status(400).json({ error: '필수값 누락' });
  const result = await dbRun('INSERT INTO ip_tag_ranges (tag_id,subnet_id,ip_start,ip_end) VALUES (?,?,?,?)',
    [tag_id, subnet_id, ip_start, ip_end]);
  saveDB();
  res.json({ id: result.insertId });
});

app.delete('/api/ip/tag-ranges/:id', authMiddleware, requireWrite, async (req, res) => {
  await dbRun('DELETE FROM ip_tag_ranges WHERE id=?', [req.params.id]);
  saveDB(); res.json({ success: true });
});

// IP 자산 조회 시 범위 태그 자동 반영
app.get('/api/ip/assets-with-tags', authMiddleware, async (req, res) => {
  const { subnet_id, status, search } = req.query;
  let sql = `SELECT a.id, a.subnet_id, a.ip, a.mac, a.hostname, a.user_name, a.dept, a.device_type, a.os, a.status, a.tag_id, a.nac_status, a.last_seen, a.location, a.description, a.created_at, a.updated_at, t.name as tag_name, t.color as tag_color
    FROM ip_assets a LEFT JOIN ip_tags t ON a.tag_id=t.id WHERE 1=1`;
  const params = [];
  if (subnet_id) { sql += ' AND a.subnet_id=?'; params.push(subnet_id); }
  if (status && status !== '전체') { sql += ' AND a.status=?'; params.push(status); }
  if (search) { sql += ' AND (a.ip LIKE ? OR a.hostname LIKE ? OR a.user_name LIKE ? OR a.dept LIKE ? OR a.mac LIKE ?)'; const kw='%'+search+'%'; params.push(kw,kw,kw,kw,kw); }
  const ipToIntA = ip => { const p=(ip||'').split('.').map(Number); return ((p[0]||0)<<24)|((p[1]||0)<<16)|((p[2]||0)<<8)|(p[3]||0); };
  let assets = await queryAll(sql, params);
  assets.sort((a,b) => ipToIntA(a.ip) - ipToIntA(b.ip));

  // 범위 태그 적용 (개별 tag_id 없는 IP에 범위 태그 적용)
  const ranges = await queryAll('SELECT r.*,t.name as tag_name,t.color as tag_color FROM ip_tag_ranges r JOIN ip_tags t ON r.tag_id=t.id WHERE r.subnet_id=?', [subnet_id]);
  assets = assets.map(a => {
    if (a.tag_id) return a; // 개별 태그 우선
    const matched = ranges.find(r => isIpInRange(a.ip, r.ip_start, r.ip_end));
    if (matched) return { ...a, tag_name: matched.tag_name, tag_color: matched.tag_color, range_tag: true };
    return a;
  });
  res.json(assets);
});


// subnet_id null인 IP 자산을 서브넷 대역 기준으로 재매핑
app.post('/api/ip/remap-subnets', authMiddleware, requireWrite, async (req, res) => {
  const subnets = await queryAll('SELECT * FROM ip_subnets');
  const assets = await queryAll('SELECT id, ip FROM ip_assets WHERE subnet_id IS NULL');
  let updated = 0;
  for (const asset of assets) {
    const ipParts = (asset.ip||'').split('.').map(Number);
    if (ipParts.length !== 4) continue;
    const ipInt = ((ipParts[0]<<24)|(ipParts[1]<<16)|(ipParts[2]<<8)|ipParts[3]) >>> 0;
    for (const sn of subnets) {
      const snParts = sn.network.split('.').map(Number);
      const snInt = ((snParts[0]<<24)|(snParts[1]<<16)|(snParts[2]<<8)|snParts[3]) >>> 0;
      const mask = (0xFFFFFFFF << (32 - sn.prefix)) >>> 0;
      if ((ipInt & mask) === (snInt & mask)) {
        await dbRun('UPDATE ip_assets SET subnet_id=? WHERE id=?', [sn.id, asset.id]);
        updated++;
        break;
      }
    }
  }
  saveDB();
  res.json({ success: true, updated });
});


// 서브넷에 속하지 않는 IP 자산 삭제
app.delete('/api/ip/cleanup-unmatched', authMiddleware, requireWrite, async (req, res) => {
  const subnets = await queryAll('SELECT * FROM ip_subnets');
  const assets = await queryAll('SELECT id, ip FROM ip_assets WHERE subnet_id IS NULL');
  let deleted = 0;
  for (const asset of assets) {
    await dbRun('DELETE FROM ip_assets WHERE id=?', [asset.id]);
    deleted++;
  }
  saveDB();
  res.json({ success: true, deleted });
});




// ── 공사 그룹 묶기 API ──────────────────────────────────────────

// 새 group_id 발급 (MAX+1)
app.post('/api/groups/new', authMiddleware, requireWrite, async (req, res) => {
  const row = await queryOne('SELECT MAX(group_id) as m FROM constructions');
  const newGid = (row.m || 0) + 1;
  res.json({ group_id: newGid });
});

// 공사에 group_id 지정
app.put('/api/constructions/:id/group', authMiddleware, requireWrite, async (req, res) => {
  const { group_id } = req.body;
  const oldRow = await queryOne('SELECT group_id FROM constructions WHERE id=?', [req.params.id]);
  const oldGid = oldRow?.group_id;

  await dbRun('UPDATE constructions SET group_id=? WHERE id=?', [group_id || null, req.params.id]);

  // 이전 그룹에서 빠졌을 때 남은 멤버가 1명이면 자동 해제
  if (oldGid && oldGid !== group_id) {
    const cnt = await queryOne('SELECT COUNT(*) as cnt FROM constructions WHERE group_id=?', [oldGid]);
    if (cnt && cnt.cnt === 1) {
      await dbRun('UPDATE constructions SET group_id=NULL WHERE group_id=?', [oldGid]);
    }
  }

  saveDB();
  res.json({ success: true });
});

// 현재 존재하는 그룹 목록 (공사 선택용)
app.get('/api/groups/list', authMiddleware, async (req, res) => {
  const rows = await queryAll('SELECT DISTINCT group_id FROM constructions WHERE group_id IS NOT NULL ORDER BY group_id');
  const GROUP_COLORS = ['#6366f1','#10b981','#f59e0b','#ec4899','#06b6d4','#84cc16','#f97316','#8b5cf6'];
  const result = await Promise.all(rows.map(async (r, i) => ({
    group_id: r.group_id,
    color: GROUP_COLORS[i % GROUP_COLORS.length],
    members: await queryAll('SELECT id, work_name FROM constructions WHERE group_id=?', [r.group_id])
  })));
  res.json(result);
});

// ── 공사 파일 첨부 API ──────────────────────────────────────────

app.get('/api/constructions/:id/files', authMiddleware, async (req, res) => {
  const constr = await queryOne('SELECT group_id FROM constructions WHERE id=?', [req.params.id]);
  const gid = constr?.group_id;

  // 내 파일
  const myFiles = await queryAll('SELECT *, 0 as shared FROM construction_files WHERE construction_id=? ORDER BY file_type, created_at', [req.params.id]);

  // 같은 그룹의 다른 공사 파일 (group_id 있을 때만)
  let sharedFiles = [];
  if (gid) {
    sharedFiles = await queryAll(
      `SELECT f.*, 1 as shared, c.work_name as from_work_name
       FROM construction_files f
       JOIN constructions c ON f.construction_id = c.id
       WHERE c.group_id=? AND f.construction_id!=? AND f.group_id IS NOT NULL
       ORDER BY f.file_type, f.created_at`,
      [gid, req.params.id]
    );
  }

  // 중복 제거 (같은 file_type + filename)
  const seen = new Set(myFiles.map(f => f.filename));
  const deduped = sharedFiles.filter(f => !seen.has(f.filename));

  res.json([...myFiles, ...deduped]);
});

app.post('/api/constructions/:id/files', upload.single('file'), authMiddleware, requireWrite, async (req, res) => {
  if (!req.file) return res.status(400).json({ error: '파일 없음' });
  const { file_type } = req.body;
  // multer는 파일명을 latin1으로 받으므로 utf8로 변환
  const originalName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
  const ext = path.extname(originalName);
  const filename = `${req.params.id}_${file_type}_${Date.now()}${ext}`;
  const dest = path.join(FILES_DIR, filename);
  fs.writeFileSync(dest, req.file.buffer);
  const constr = await queryOne('SELECT group_id FROM constructions WHERE id=?', [req.params.id]);
  const result = await dbRun('INSERT INTO construction_files (construction_id,file_type,original_name,filename,file_size,group_id) VALUES (?,?,?,?,?,?)',
    [req.params.id, file_type, originalName, filename, req.file.size, constr?.group_id || null]);
  saveDB();
  res.json({ id: result.insertId, filename, original_name: originalName });
});

app.get('/api/constructions/files/:filename', authMiddleware, async (req, res) => {
  const filepath = path.join(FILES_DIR, req.params.filename);
  if (!fs.existsSync(filepath)) return res.status(404).json({ error: '파일 없음' });
  const file = await queryOne('SELECT original_name FROM construction_files WHERE filename=?', [req.params.filename]);
  const originalName = file?.original_name || req.params.filename;
  // RFC 5987 방식으로 한글 파일명 인코딩
  const encodedName = encodeURIComponent(originalName).replace(/'/g, '%27');
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${Buffer.from(originalName, 'utf8').toString('latin1')}"; filename*=UTF-8''${encodedName}`);
  res.sendFile(filepath);
});

app.delete('/api/constructions/files/:id', authMiddleware, requireWrite, async (req, res) => {
  const file = await queryOne('SELECT * FROM construction_files WHERE id=?', [req.params.id]);
  if (!file) return res.status(404).json({ error: '파일 없음' });
  const filepath = path.join(FILES_DIR, file.filename);
  if (fs.existsSync(filepath)) fs.unlinkSync(filepath);
  await dbRun('DELETE FROM construction_files WHERE id=?', [req.params.id]);
  saveDB();
  res.json({ success: true });
});

// ── 망 관리 API ──────────────────────────────────────────

app.get('/api/networks', authMiddleware, async (req, res) => res.json(await queryAll('SELECT * FROM networks ORDER BY id')));

app.post('/api/networks', authMiddleware, requireWrite, async (req, res) => {
  const { name, color, shape } = req.body;
  if (!name || !color) return res.status(400).json({ error: '필수값 누락' });
  const result = await dbRun('INSERT INTO networks (name, color, shape) VALUES (?,?,?)', [name.trim().toUpperCase(), color, shape||'circle']);
  saveDB();
  res.json({ id: result.insertId });
});

app.put('/api/networks/:id', authMiddleware, requireWrite, async (req, res) => {
  const { name, color, shape } = req.body;
  await dbRun('UPDATE networks SET name=?,color=?,shape=? WHERE id=?', [name.trim().toUpperCase(), color, shape||'circle', req.params.id]);
  saveDB(); res.json({ success: true });
});

app.delete('/api/networks/:id', authMiddleware, requireWrite, async (req, res) => {
  await dbRun('DELETE FROM networks WHERE id=?', [req.params.id]);
  saveDB(); res.json({ success: true });
});

// ── 선번 관리 API ──────────────────────────────────────────

app.post('/api/floorplan/upload', upload.single('image'), authMiddleware, requireWrite, async (req, res) => {
  try {
    const { region, dong, floor } = req.body;
    if (!req.file) return res.status(400).json({ error: '파일 없음' });
    const origName = req.file.originalname.toLowerCase();
    const base = `${region}_${dong}_${floor}_${Date.now()}`.replace(/[^a-zA-Z0-9_-]/g, '_');
    let finalFilename;
    let dxfCoords = null;
    if (origName.endsWith('.pdf')) {
      const tmpPdf = path.join(FLOOR_IMG_DIR, base + '.pdf');
      fs.writeFileSync(tmpPdf, req.file.buffer);
      execSync(`pdftoppm -r 150 -f 1 -l 1 -png "${tmpPdf}" "${path.join(FLOOR_IMG_DIR, base)}"`);
      fs.unlinkSync(tmpPdf);
      const candidates = fs.readdirSync(FLOOR_IMG_DIR).filter(f => f.startsWith(base) && f.endsWith('.png'));
      if (!candidates.length) throw new Error('PDF 변환 실패');
      finalFilename = base + '.png';
      fs.renameSync(path.join(FLOOR_IMG_DIR, candidates[0]), path.join(FLOOR_IMG_DIR, finalFilename));
    } else if (origName.endsWith('.dxf') || origName.endsWith('.dwg')) {
      const tmpDxf = path.join(FLOOR_IMG_DIR, base + '.dxf');
      const outPng = path.join(FLOOR_IMG_DIR, base + '.png');
      const outJson = path.join(FLOOR_IMG_DIR, base + '_coords.json');
      const pyFile = path.join(FLOOR_IMG_DIR, base + '_convert.py');
      fs.writeFileSync(tmpDxf, req.file.buffer);
      fs.writeFileSync(pyFile, [
        'import ezdxf, json, sys',
        'from ezdxf.addons.drawing import RenderContext, Frontend',
        'from ezdxf.addons.drawing.matplotlib import MatplotlibBackend',
        'import matplotlib','matplotlib.use("Agg")','import matplotlib.pyplot as plt',
        `doc = ezdxf.readfile(r"${tmpDxf}")`,
        'msp = doc.modelspace()',
        '# 좌표 범위 및 텍스트 레이블 추출',
        'pts = []',
        'labels = []',
        'for e in msp:',
        '    try:',
        '        if hasattr(e.dxf,"start"): pts.append(e.dxf.start)',
        '        if hasattr(e.dxf,"end"): pts.append(e.dxf.end)',
        '        if hasattr(e.dxf,"insert"): pts.append(e.dxf.insert)',
        '        if e.dxftype() in ("TEXT","MTEXT"):',
        '            ins = e.dxf.insert',
        '            txt = e.dxf.text if e.dxftype()=="TEXT" else e.text',
        '            txt = txt.strip().replace("\\n"," ")',
        '            if txt: labels.append({"text":txt,"x":float(ins[0]),"y":float(ins[1])})',
        '    except: pass',
        'if pts:',
        '    xs=[p[0] for p in pts]; ys=[p[1] for p in pts]',
        '    coords={"minx":min(xs),"miny":min(ys),"maxx":max(xs),"maxy":max(ys),"labels":labels}',
        'else:',
        '    coords={"minx":0,"miny":0,"maxx":1,"maxy":1,"labels":[]}',
        `with open(r"${outJson}","w",encoding="utf-8") as f: json.dump(coords,f,ensure_ascii=False)`,
        '# PNG 렌더링',
        'fig = plt.figure(figsize=(20,15), dpi=100)',
        'ax = fig.add_axes([0,0,1,1])',
        'ctx = RenderContext(doc)',
        'out = MatplotlibBackend(ax)',
        'Frontend(ctx, out).draw_layout(msp)',
        `fig.savefig(r"${outPng}", dpi=150, bbox_inches="tight", facecolor="white")`,
        'plt.close()',
      ].join('\n'));
      execSync(`python3 "${pyFile}"`);
      fs.unlinkSync(tmpDxf); fs.unlinkSync(pyFile);
      finalFilename = base + '.png';

      // DXF 좌표 데이터 읽기
      if (fs.existsSync(outJson)) {
        try {
          dxfCoords = JSON.parse(fs.readFileSync(outJson, 'utf-8'));
          fs.unlinkSync(outJson);
        } catch(e) { console.error('DXF coords parse error:', e); }
      }
    } else {
      const ext = origName.endsWith('.jpg') || origName.endsWith('.jpeg') ? 'jpg' : 'png';
      finalFilename = base + '.' + ext;
      fs.writeFileSync(path.join(FLOOR_IMG_DIR, finalFilename), req.file.buffer);
    }
    const existing = await queryOne('SELECT id FROM floorplans WHERE region=? AND dong=? AND floor=?', [region, dong, floor]);
    const dxfMin = dxfCoords?.minx, dxfMax = dxfCoords?.maxx;
    const labelsJson = dxfCoords ? JSON.stringify(dxfCoords.labels) : null;

    if (existing) {
      // 신 도면 업로드 시 기존 핀 DXF 좌표로 재매핑
      if (dxfCoords) {
        const oldFp = await queryOne('SELECT * FROM floorplans WHERE id=?', [existing.id]);
        if (oldFp?.dxf_minx !== null && oldFp?.dxf_minx !== undefined) {
          remapCablesToNewDxf(existing.id, oldFp, dxfCoords);
        }
      }
      const dxVals = [
        dxfCoords?.minx ?? null, dxfCoords?.miny ?? null,
        dxfCoords?.maxx ?? null, dxfCoords?.maxy ?? null,
        labelsJson ?? null
      ];
      await dbRun('UPDATE floorplans SET filename=?,dxf_minx=?,dxf_miny=?,dxf_maxx=?,dxf_maxy=?,dxf_labels=? WHERE id=?',
        [finalFilename, ...dxVals, existing.id]);
      res.json({ id: existing.id, filename: finalFilename, dxfCoords: dxfCoords || null });
    } else {
      const dxVals2 = [
        dxfCoords?.minx ?? null, dxfCoords?.miny ?? null,
        dxfCoords?.maxx ?? null, dxfCoords?.maxy ?? null,
        labelsJson ?? null
      ];
      const result = await dbRun('INSERT INTO floorplans (region,dong,floor,filename,dxf_minx,dxf_miny,dxf_maxx,dxf_maxy,dxf_labels) VALUES (?,?,?,?,?,?,?,?,?)',
        [region, dong, floor, finalFilename, ...dxVals2]);
      res.json({ id: result.insertId, filename: finalFilename, dxfCoords: dxfCoords || null });
    }
    saveDB();
  } catch(e) { console.error('Upload error:', e); res.status(500).json({ error: e.message }); }
});

app.get('/api/floorplan', authMiddleware, async (req, res) => {
  const { region, dong, floor } = req.query;
  res.json(await queryOne('SELECT * FROM floorplans WHERE region=? AND dong=? AND floor=?', [region, dong, floor]) || null);
});

app.get('/api/floorplan/image/:filename', authMiddleware, async (req, res) => {
  const filepath = path.join(FLOOR_IMG_DIR, req.params.filename);
  if (!fs.existsSync(filepath)) return res.status(404).json({ error: '없음' });
  res.sendFile(filepath);
});


// 재매핑 후 신 도면을 실제 위치에 저장
app.post('/api/floorplan/remap-finalize', authMiddleware, requireWrite, async (req, res) => {
  try {
    const { tmpId, region, dong, floor } = req.body;
    const tmpFp = await queryOne('SELECT * FROM floorplans WHERE id=?', [tmpId]);
    if (!tmpFp) return res.status(404).json({ error: '임시 도면 없음' });

    // 기존 도면 교체
    const existing = await queryOne('SELECT id FROM floorplans WHERE region=? AND dong=? AND floor=?', [region, dong, floor]);
    if (existing) {
      await dbRun('UPDATE floorplans SET filename=? WHERE id=?', [tmpFp.filename, existing.id]);
      await dbRun('DELETE FROM floorplans WHERE id=?', [tmpId]);
    } else {
      await dbRun('UPDATE floorplans SET region=?,dong=?,floor=? WHERE id=?', [region, dong, floor, tmpId]);
    }
    saveDB();
    res.json({ success: true });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/cables', authMiddleware, async (req, res) => {
  res.json(await queryAll('SELECT * FROM cables WHERE floorplan_id=? ORDER BY id DESC', [req.query.floorplan_id]));
});

app.post('/api/cables', authMiddleware, requireWrite, async (req, res) => {
  const { floorplan_id, cable_no, construction_no, x, y, color, shape, memo } = req.body;

  // DXF 좌표 역산 (픽셀 비율 → DXF 실좌표)
  let dxf_x = null, dxf_y = null;
  const fp = await queryOne('SELECT * FROM floorplans WHERE id=?', [floorplan_id]);
  if (fp?.dxf_minx !== null && fp?.dxf_minx !== undefined) {
    const w = fp.dxf_maxx - fp.dxf_minx;
    const h = fp.dxf_maxy - fp.dxf_miny;
    dxf_x = fp.dxf_minx + x * w;
    dxf_y = fp.dxf_miny + (1 - y) * h; // Y축 반전
  }

  const result = await dbRun('INSERT INTO cables (floorplan_id,cable_no,construction_no,x,y,dxf_x,dxf_y,color,shape,memo) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [floorplan_id, s(cable_no), s(construction_no), x, y, dxf_x, dxf_y, color||'#e74c3c', shape||'circle', s(memo)]);
  saveDB();
  res.json({ id: result.insertId });
});

app.put('/api/cables/:id', authMiddleware, requireWrite, async (req, res) => {
  const { cable_no, construction_no, color, shape, memo, x, y } = req.body;
  if (x !== undefined && y !== undefined) {
    await dbRun('UPDATE cables SET cable_no=?,construction_no=?,color=?,shape=?,memo=?,x=?,y=? WHERE id=?',
      [s(cable_no), s(construction_no), color||'#e74c3c', shape||'circle', s(memo), x, y, req.params.id]);
  } else {
    await dbRun('UPDATE cables SET cable_no=?,construction_no=?,color=?,shape=?,memo=? WHERE id=?',
      [s(cable_no), s(construction_no), color||'#e74c3c', shape||'circle', s(memo), req.params.id]);
  }
  saveDB(); res.json({ success: true });
});

app.delete('/api/cables/:id', authMiddleware, requireWrite, async (req, res) => {
  await dbRun('DELETE FROM cables WHERE id=?', [req.params.id]);
  saveDB(); res.json({ success: true });
});

// ── 위치 관리 API ──────────────────────────────────────────

app.get('/api/locations', authMiddleware, async (req, res) => res.json(await queryAll('SELECT * FROM locations ORDER BY region, dong')));

app.post('/api/locations', authMiddleware, requireWrite, async (req, res) => {
  const { region, dong, floors } = req.body;
  if (!region || !dong || !floors) return res.status(400).json({ error: '필수값 누락' });
  const result = await dbRun('INSERT INTO locations (region, dong, floors) VALUES (?,?,?)', [region.trim(), dong.trim(), JSON.stringify(floors)]);
  saveDB(); res.json({ id: result.insertId });
});

app.put('/api/locations/:id', authMiddleware, requireWrite, async (req, res) => {
  const { region, dong, floors } = req.body;
  await dbRun('UPDATE locations SET region=?,dong=?,floors=? WHERE id=?', [region.trim(), dong.trim(), JSON.stringify(floors), req.params.id]);
  saveDB(); res.json({ success: true });
});

app.delete('/api/locations/:id', authMiddleware, requireWrite, async (req, res) => {
  await dbRun('DELETE FROM locations WHERE id = ?', [req.params.id]);
  saveDB(); res.json({ success: true });
});

// ── 엑셀 ──────────────────────────────────────────

app.get('/api/template', authMiddleware, async (req, res) => {
  const h1 = ['No.','구분','요청일','법인','요청자','','공사명','작업 위치','','','','작업 위치 (이동 전)','','','','완료','','','품의','','','IT관리팀 담당자','작업자','비고'];
  const h2 = ['','','','','부서','이름','','지역','동','층','상세위치','지역','동','층','상세위치','상태','기한일','작업 완료일','구매품의서','지출품의서','연관품의서','','',''];
  const ex = ['','자체공사','26.03.01','KSM','IT관리팀','김준기','HO동 3층 서버실 케이블 포설','대곶','HO','3F','서버실','','','','','완료','26.03.10','26.03.09','경영-구품-26-0001','경영-지품-26-0001','','이준성','김준기, 이준성','특이사항 없음'];
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([h1, h2, ex]);
  ws['!cols'] = h1.map((h,i) => ({ wch: i===6?45:i===23?40:i<7?12:16 }));
  XLSX.utils.book_append_sheet(wb, ws, '공사이력 입력양식');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent('공사이력_입력양식.xlsx')}`);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.send(buf);
});

app.post('/api/import', upload.single('file'), authMiddleware, requireWrite, async (req, res) => {
  try {
    const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1 });
    if (rows.length < 2) return res.json({ success: true, inserted: 0, updated: 0 });

    const dataRows = rows.slice(2).filter(r => r.some(c => c !== undefined && c !== '') && (r[1] || r[6]));
    const g = (row, i) => (row[i] !== undefined && row[i] !== null) ? String(row[i]).trim().replace(/^\t+/, '') : '';

    let inserted = 0, updated = 0;

    for (const row of dataRows) {
      if (!g(row, 1) && !g(row, 6)) continue;

      const no = g(row, 0) ? parseInt(g(row, 0)) : null;
      const fields = {
        gubun:          g(row, 1),
        req_date:       g(row, 2),
        corp:           g(row, 3),
        dept:           g(row, 4),
        requester:      g(row, 5),
        work_name:      g(row, 6),
        loc_region:     g(row, 7),
        loc_dong:       g(row, 8),
        loc_floor:      g(row, 9),
        loc_detail:     g(row, 10),
        demolish_region: g(row, 11),
        demolish_dong:  g(row, 12),
        demolish_floor: g(row, 13),
        demolish_detail: g(row, 14),
        status:         g(row, 15),
        deadline:       g(row, 16),
        complete_date:  g(row, 17),
        purchase_doc:   g(row, 18),
        payment_doc:    g(row, 19),
        related_doc:    g(row, 20),
        it_manager:     g(row, 21),
        worker:         g(row, 22),
        memo:           g(row, 23),
      };

      // No. 값이 있으면 기존 레코드 존재 여부 확인 후 upsert
      if (no) {
        const existing = await queryOne('SELECT id FROM constructions WHERE no = ?', [no]);
        if (existing) {
          // 기존 레코드 업데이트
          const sets = Object.keys(fields).map(k => `${k} = ?`).join(', ');
          await dbRun(`UPDATE constructions SET ${sets} WHERE no = ?`, [...Object.values(fields), no]);
          updated++;
        } else {
          // 신규 삽입 (no 포함)
          const cols = ['no', ...Object.keys(fields)].join(', ');
          const placeholders = Array(Object.keys(fields).length + 1).fill('?').join(', ');
          await dbRun(`INSERT INTO constructions (${cols}) VALUES (${placeholders})`, [no, ...Object.values(fields)]);
          inserted++;
        }
      } else {
        // No. 없는 행 → 공사명으로 중복 체크
        const existing = fields.work_name
          ? await queryOne('SELECT id FROM constructions WHERE work_name = ? AND req_date = ?', [fields.work_name, fields.req_date])
          : null;
        if (existing) {
          const sets = Object.keys(fields).map(k => `${k} = ?`).join(', ');
          await dbRun(`UPDATE constructions SET ${sets} WHERE id = ?`, [...Object.values(fields), existing.id]);
          updated++;
        } else {
          const lastNo = ((await queryOne('SELECT MAX(no) as m FROM constructions')).m || 0) + 1;
          const cols = ['no', ...Object.keys(fields)].join(', ');
          const placeholders = Array(Object.keys(fields).length + 1).fill('?').join(', ');
          await dbRun(`INSERT INTO constructions (${cols}) VALUES (${placeholders})`, [lastNo, ...Object.values(fields)]);
          inserted++;
        }
      }
    }

    saveDB();
    res.json({ success: true, inserted, updated, count: inserted + updated });
  } catch(e) { res.status(500).json({ error: '파일 처리 중 오류: ' + e.message }); }
});

app.get('/api/export', authMiddleware, async (req, res) => {
  const rows = await queryAll('SELECT * FROM constructions ORDER BY no ASC');
  const now = new Date();
  const dateStr = `${now.getFullYear()}_${String(now.getMonth()+1).padStart(2,'0')}_${String(now.getDate()).padStart(2,'0')}`;
  const h1 = ['No.','구분','요청일','법인','요청자','','공사명','작업 위치','','','','작업 위치 (이동 전)','','','','완료','','','품의','','','IT관리팀 담당자','작업자','비고'];
  const h2 = ['','','','','부서','이름','','지역','동','층','상세위치','지역','동','층','상세위치','상태','기한일','작업 완료일','구매품의서','지출품의서','연관품의서','','',''];
  const data = [h1, h2, ...rows.map(r => [r.no,r.gubun,r.req_date,r.corp,r.dept,r.requester,r.work_name,r.loc_region,r.loc_dong,r.loc_floor,r.loc_detail,r.demolish_region,r.demolish_dong,r.demolish_floor,r.demolish_detail,r.status,r.deadline,r.complete_date,r.purchase_doc,r.payment_doc,r.related_doc,r.it_manager,r.worker,r.memo])];
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(data);
  ws['!cols'] = h1.map((h,i) => ({ wch: i===6?45:i===23?40:i<7?12:16 }));
  XLSX.utils.book_append_sheet(wb, ws, '공사이력_전체');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(`${dateStr}_네트워크공사이력.xlsx`)}`);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.send(buf);
});

// ── 네트워크 장비 관리 API ──────────────────────────────────────────

app.get('/api/net-devices/export', authMiddleware, async (req, res) => {
  const rows = await queryAll('SELECT * FROM net_devices ORDER BY id');
  const now = new Date();
  const dateStr = `${now.getFullYear()}_${String(now.getMonth()+1).padStart(2,'0')}_${String(now.getDate()).padStart(2,'0')}`;

  const header = ['No.','장비명','위치','상세위치(랙)','망','IP 주소','제조사','모델','시리얼 번호','MAC 주소','입고일','인터페이스','SNMP Community','SNMP Port','설명','등록일'];
  const data = [header, ...rows.map((r, i) => {
    // 인터페이스 요약
    let ifaceSummary = '';
    try {
      const ifaces = JSON.parse(r.interfaces || '[]');
      ifaceSummary = ifaces.map(f => `${f.count}x${f.portType}(${f.speed})`).join(', ');
    } catch(e) {}
    return [
      i + 1,
      r.name,
      r.location,
      r.location_detail,
      r.network_type,
      r.ip,
      r.vendor,
      r.model,
      r.serial,
      r.mac,
      r.purchase_date,
      ifaceSummary,
      r.snmp_community,
      r.snmp_port,
      r.description,
      (r.created_at || '').substring(0, 10),
    ];
  })];

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(data);

  // 컬럼 너비
  ws['!cols'] = [
    { wch: 5  },  // No.
    { wch: 28 },  // 장비명
    { wch: 18 },  // 위치
    { wch: 16 },  // 상세위치(랙)
    { wch: 10 },  // 망
    { wch: 16 },  // IP
    { wch: 12 },  // 제조사
    { wch: 16 },  // 모델
    { wch: 20 },  // 시리얼
    { wch: 20 },  // MAC
    { wch: 12 },  // 입고일
    { wch: 30 },  // 인터페이스
    { wch: 14 },  // SNMP Community
    { wch: 10 },  // SNMP Port
    { wch: 24 },  // 설명
    { wch: 12 },  // 등록일
  ];

  // 헤더 행 스타일
  const headerRange = XLSX.utils.decode_range(ws['!ref']);
  for (let c = headerRange.s.c; c <= headerRange.e.c; c++) {
    const cell = XLSX.utils.encode_cell({ r: 0, c });
    if (!ws[cell]) continue;
    ws[cell].s = {
      font: { bold: true, color: { rgb: 'FFFFFF' } },
      fill: { fgColor: { rgb: 'C0392B' } },
      alignment: { horizontal: 'center', vertical: 'center' },
    };
  }

  XLSX.utils.book_append_sheet(wb, ws, '네트워크장비');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(`${dateStr}_네트워크장비목록.xlsx`)}`);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.send(buf);
});

app.get('/api/net-devices', authMiddleware, async (req, res) => {
  res.json(await queryAll('SELECT * FROM net_devices ORDER BY id'));
});

app.post('/api/net-devices', authMiddleware, requireWrite, async (req, res) => {
  const { name, ip, snmp_community, snmp_port, location, location_detail, network_type, vendor, model, serial, mac, interfaces, purchase_date, description } = req.body;
  if (!name) return res.status(400).json({ error: '장비명은 필수입니다' });
  const result = await dbRun(
    'INSERT INTO net_devices (name,ip,snmp_community,snmp_port,location,location_detail,network_type,vendor,model,serial,mac,interfaces,purchase_date,description) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [name.trim(), (ip||'').trim(), snmp_community||'public', parseInt(snmp_port)||161, location||'', location_detail||'', network_type||'', vendor||'', model||'', serial||'', mac||'', JSON.stringify(interfaces||[]), purchase_date||'', description||'']
  );
  saveDB();
  res.json({ id: result.insertId });
});

app.put('/api/net-devices/:id', authMiddleware, requireWrite, async (req, res) => {
  const { name, ip, snmp_community, snmp_port, location, location_detail, network_type, vendor, model, serial, mac, interfaces, purchase_date, description } = req.body;
  if (!name) return res.status(400).json({ error: '장비명은 필수입니다' });
  await dbRun(
    'UPDATE net_devices SET name=?,ip=?,snmp_community=?,snmp_port=?,location=?,location_detail=?,network_type=?,vendor=?,model=?,serial=?,mac=?,interfaces=?,purchase_date=?,description=? WHERE id=?',
    [name.trim(), (ip||'').trim(), snmp_community||'public', parseInt(snmp_port)||161, location||'', location_detail||'', network_type||'', vendor||'', model||'', serial||'', mac||'', JSON.stringify(interfaces||[]), purchase_date||'', description||'', req.params.id]
  );
  saveDB();
  res.json({ success: true });
});

app.delete('/api/net-devices/:id', authMiddleware, requireWrite, async (req, res) => {
  await dbRun('DELETE FROM net_devices WHERE id=?', [req.params.id]);
  saveDB();
  res.json({ success: true });
});

// 장비 정보 텍스트 빌더 (공통)
function buildDeviceInfoLines(device) {
  let ifaceSummary = '';
  try {
    const ifaces = JSON.parse(device.interfaces || '[]');
    ifaceSummary = ifaces.map(i => `${i.count}x${i.portType}(${i.speed})`).join(', ');
  } catch(e) {}
  return [
    `장비명: ${device.name}`,
    `위치: ${device.location || '-'}`,
    `망: ${device.network_type || '-'}`,
    device.ip          ? `IP: ${device.ip}`           : null,
    device.vendor      ? `제조사: ${device.vendor}`    : null,
    device.model       ? `모델: ${device.model}`       : null,
    device.serial      ? `S/N: ${device.serial}`       : null,
    device.mac         ? `MAC: ${device.mac}`          : null,
    ifaceSummary       ? `포트: ${ifaceSummary}`        : null,
    device.description ? `설명: ${device.description}` : null,
  ].filter(Boolean);
}

// QR 코드 생성 API  (URL 방식 전용 — 사내망 접속으로 장비 상세페이지 이동)
app.get('/api/net-devices/:id/qr', authMiddleware, async (req, res) => {
  const device = await queryOne('SELECT * FROM net_devices WHERE id=?', [req.params.id]);
  if (!device) return res.status(404).json({ error: '장비를 찾을 수 없습니다' });

  const baseUrl = (req.query.baseUrl || '').replace(/\/$/, '');
  const qrUrl   = baseUrl ? `${baseUrl}/device/${device.id}` : `http://localhost:3000/device/${device.id}`;
  const qrText  = buildDeviceInfoLines(device).join('\n');

  try {
    const qrDataUrl = await QRCode.toDataURL(qrUrl, {
      errorCorrectionLevel: 'M',
      width: 300,
      margin: 2,
      color: { dark: '#000000', light: '#ffffff' },
    });
    res.json({ qrDataUrl, qrText, qrUrl, device });
  } catch(e) {
    res.status(500).json({ error: 'QR 생성 실패: ' + e.message });
  }
});

// QR 일괄 생성
app.post('/api/net-devices/qr-batch', authMiddleware, async (req, res) => {
  const { ids, baseUrl } = req.body;
  if (!ids || !ids.length) return res.status(400).json({ error: 'ids 필요' });

  const cleanBase = (baseUrl || '').replace(/\/$/, '');
  const results = [];
  for (const id of ids) {
    const device = await queryOne('SELECT * FROM net_devices WHERE id=?', [id]);
    if (!device) continue;
    const qrUrl  = cleanBase ? `${cleanBase}/device/${device.id}` : `http://localhost:3000/device/${device.id}`;
    const qrText = buildDeviceInfoLines(device).join('\n');
    try {
      const qrDataUrl = await QRCode.toDataURL(qrUrl, { errorCorrectionLevel: 'M', width: 300, margin: 2 });
      results.push({ device, qrDataUrl, qrText, qrUrl });
    } catch(e) {}
  }
  res.json(results);
});

// 장비 상세 페이지 (URL 모드 QR 스캔 시 열리는 페이지 - 사내망 필요)
app.get('/device/:id', async (req, res) => {
  const device = await queryOne('SELECT * FROM net_devices WHERE id=?', [req.params.id]);
  if (!device) return res.status(404).send(`<!DOCTYPE html><html lang="ko"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>오류</title></head><body style="font-family:sans-serif;padding:32px;text-align:center"><h2 style="color:#c0392b">장비를 찾을 수 없습니다</h2></body></html>`);

  // 인터페이스 테이블 HTML
  let ifaceHtml = '';
  try {
    const ifaces = JSON.parse(device.interfaces || '[]');
    if (ifaces.length) {
      const rows = ifaces.map(i => `<tr><td>${i.count}포트</td><td>${i.portType}</td><td>${i.speed}</td></tr>`).join('');
      ifaceHtml = `<div class="section-title">인터페이스</div>
        <table><thead><tr><th>포트 수</th><th>종류</th><th>속도</th></tr></thead><tbody>${rows}</tbody></table>`;
    }
  } catch(e) {}

  const NET_CODE = {'사무망':'O','현장망':'F','장비망':'E','전화망':'V'};
  const netCode = NET_CODE[device.network_type] || '';
  const netBadge = device.network_type
    ? `<span class="badge">${device.network_type}${netCode ? ' ('+netCode+')' : ''}</span>` : '';

  const infoRows = [
    ['위치',    device.location],
    ['상세위치', device.location_detail],
    ['IP',      device.ip],
    ['제조사',  device.vendor],
    ['모델',    device.model],
    ['시리얼',  device.serial],
    ['MAC',     device.mac],
    ['입고일',  device.purchase_date],
    ['설명',    device.description],
  ].filter(([,v]) => v).map(([k,v]) =>
    `<tr><th>${k}</th><td>${v}</td></tr>`
  ).join('');

  res.send(`<!DOCTYPE html><html lang="ko"><head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${device.name}</title>
    <style>
      *{box-sizing:border-box;margin:0;padding:0}
      body{font-family:'Apple SD Gothic Neo','Malgun Gothic',Arial,sans-serif;background:#f1f5f9;min-height:100vh;padding:16px}
      .wrap{max-width:520px;margin:0 auto;display:flex;flex-direction:column;gap:12px}
      .card{background:#fff;border-radius:14px;box-shadow:0 1px 6px rgba(0,0,0,.08);overflow:hidden}
      .card-head{background:#c0392b;color:#fff;padding:18px 20px}
      .card-head h1{font-size:18px;font-weight:700;word-break:break-all;letter-spacing:-.3px}
      .card-head .sub{font-size:12px;opacity:.75;margin-top:5px;display:flex;gap:8px;align-items:center;flex-wrap:wrap}
      .badge{display:inline-block;background:rgba(255,255,255,.25);color:#fff;font-size:11px;padding:2px 8px;border-radius:10px;font-weight:600}
      table{width:100%;border-collapse:collapse}
      th{width:72px;padding:11px 16px;font-size:12px;color:#6b7280;font-weight:600;text-align:left;background:#f9fafb;border-bottom:1px solid #f3f4f6;white-space:nowrap;vertical-align:top}
      td{padding:11px 16px;font-size:13px;color:#111827;border-bottom:1px solid #f3f4f6;word-break:break-all}
      thead th{background:#f3f4f6;color:#374151;width:auto}
      tr:last-child th,tr:last-child td{border-bottom:none}
      .section-title{font-size:12px;font-weight:700;color:#6b7280;padding:12px 16px 8px;border-bottom:1px solid #f3f4f6;background:#f9fafb;letter-spacing:.3px;text-transform:uppercase}
      .footer{text-align:center;font-size:11px;color:#94a3b8;padding:8px}
    </style>
  </head><body>
    <div class="wrap">
      <div class="card">
        <div class="card-head">
          <h1>${device.name}</h1>
          <div class="sub">
            <span>네트워크 장비</span>
            ${netBadge}
            ${device.ip ? '<span class="badge">'+device.ip+'</span>' : ''}
          </div>
        </div>
        ${infoRows ? `<div class="section-title">기본 정보</div><table><tbody>${infoRows}</tbody></table>` : ''}
        ${ifaceHtml}
      </div>
      <p class="footer">KSM 네트워크 공사 이력 관리 시스템</p>
    </div>
  </body></html>`);
});

// SNMP 조회 API
app.get('/api/net-devices/:id/snmp', authMiddleware, async (req, res) => {
  const device = await queryOne('SELECT * FROM net_devices WHERE id=?', [req.params.id]);
  if (!device) return res.status(404).json({ error: '장비를 찾을 수 없습니다' });

  const session = snmp.createSession(device.ip, device.snmp_community, {
    port: device.snmp_port,
    retries: 1,
    timeout: 5000,
    version: snmp.Version2c,
  });

  const result = {
    device: { id: device.id, name: device.name, ip: device.ip },
    system: {},
    interfaces: [],
    error: null,
  };

  // OIDs
  const SYS_DESCR  = '1.3.6.1.2.1.1.1.0';
  const SYS_UPTIME = '1.3.6.1.2.1.1.3.0';
  const SYS_NAME   = '1.3.6.1.2.1.1.5.0';

  // ifTable OID bases
  const IF_DESCR_BASE  = '1.3.6.1.2.1.2.2.1.2';
  const IF_OPER_BASE   = '1.3.6.1.2.1.2.2.1.8';
  const IF_ADMIN_BASE  = '1.3.6.1.2.1.2.2.1.7';
  const IF_SPEED_BASE  = '1.3.6.1.2.1.2.2.1.5';
  const IF_IN_BASE     = '1.3.6.1.2.1.2.2.1.10';
  const IF_OUT_BASE    = '1.3.6.1.2.1.2.2.1.16';

  function uptimeToString(ticks) {
    const totalSec = Math.floor(ticks / 100);
    const days  = Math.floor(totalSec / 86400);
    const hours = Math.floor((totalSec % 86400) / 3600);
    const mins  = Math.floor((totalSec % 3600) / 60);
    const secs  = totalSec % 60;
    return `${days}일 ${hours}시간 ${mins}분 ${secs}초`;
  }

  // 1단계: 시스템 정보 GET
  session.get([SYS_DESCR, SYS_UPTIME, SYS_NAME], (err, varbinds) => {
    if (err) {
      session.close();
      return res.status(200).json({ ...result, error: `SNMP 연결 실패: ${err.message}` });
    }
    if (!snmp.isVarbindError(varbinds[0])) result.system.sysDescr  = varbinds[0].value.toString();
    if (!snmp.isVarbindError(varbinds[1])) result.system.sysUptime = uptimeToString(varbinds[1].value);
    if (!snmp.isVarbindError(varbinds[2])) result.system.sysName   = varbinds[2].value.toString();

    // 2단계: ifDescr 테이블 walk → 인덱스 수집
    const ifMap = {}; // index → {descr, operStatus, adminStatus, speed, inOctets, outOctets}

    session.subtree(IF_DESCR_BASE, 20, (vb) => {
      if (!snmp.isVarbindError(vb)) {
        const idx = vb.oid.split('.').pop();
        if (!ifMap[idx]) ifMap[idx] = {};
        ifMap[idx].descr = vb.value.toString();
      }
    }, (err2) => {
      if (err2) {
        session.close();
        return res.json({ ...result, error: `인터페이스 조회 실패: ${err2.message}` });
      }

      const indices = Object.keys(ifMap);
      if (indices.length === 0) {
        session.close();
        return res.json(result);
      }

      // 3단계: 각 인터페이스의 OperStatus / AdminStatus / Speed / Octets GET
      const oids = [];
      indices.forEach(idx => {
        oids.push(`${IF_OPER_BASE}.${idx}`);
        oids.push(`${IF_ADMIN_BASE}.${idx}`);
        oids.push(`${IF_SPEED_BASE}.${idx}`);
        oids.push(`${IF_IN_BASE}.${idx}`);
        oids.push(`${IF_OUT_BASE}.${idx}`);
      });

      // net-snmp GET는 한번에 최대 ~60 OID 처리 가능; 분할
      const chunkSize = 50;
      const chunks = [];
      for (let i = 0; i < oids.length; i += chunkSize) chunks.push(oids.slice(i, i + chunkSize));

      let chunkIdx = 0;
      function processChunk() {
        if (chunkIdx >= chunks.length) {
          // 최종 결과 조립
          const STATUS_MAP = { 1: 'up', 2: 'down', 3: 'testing', 4: 'unknown', 5: 'dormant', 6: 'notPresent', 7: 'lowerLayerDown' };
          indices.forEach(idx => {
            const iface = ifMap[idx];
            result.interfaces.push({
              index: parseInt(idx),
              descr: iface.descr || '',
              operStatus: STATUS_MAP[iface.operStatus] || String(iface.operStatus || ''),
              adminStatus: STATUS_MAP[iface.adminStatus] || String(iface.adminStatus || ''),
              speedMbps: iface.speed ? Math.round(iface.speed / 1000000) : 0,
              inOctets: iface.inOctets || 0,
              outOctets: iface.outOctets || 0,
            });
          });
          result.interfaces.sort((a, b) => a.index - b.index);
          session.close();
          return res.json(result);
        }

        session.get(chunks[chunkIdx], (err3, vbs) => {
          if (!err3) {
            vbs.forEach(vb => {
              if (snmp.isVarbindError(vb)) return;
              const parts = vb.oid.split('.');
              const idx = parts.pop();
              const base = parts.join('.');
              if (!ifMap[idx]) ifMap[idx] = {};
              const val = typeof vb.value === 'object' ? vb.value.toNumber ? vb.value.toNumber() : parseInt(vb.value.toString()) : vb.value;
              if (base === IF_OPER_BASE)  ifMap[idx].operStatus  = val;
              if (base === IF_ADMIN_BASE) ifMap[idx].adminStatus = val;
              if (base === IF_SPEED_BASE) ifMap[idx].speed       = val;
              if (base === IF_IN_BASE)    ifMap[idx].inOctets    = val;
              if (base === IF_OUT_BASE)   ifMap[idx].outOctets   = val;
            });
          }
          chunkIdx++;
          processChunk();
        });
      }
      processChunk();
    });
  });
});

// ── 백업 / 복구 ──────────────────────────────────────────

// 백업·복구 대상 테이블 (새 테이블을 만들면 여기에도 추가)
const BACKUP_TABLES = [
  'users', 'locations', 'networks',
  'constructions', 'construction_files', 'history',
  'firewall_requests', 'incidents', 'conreq',
  'ip_subnets', 'ip_assets', 'ip_tags', 'ip_tag_ranges',
  'net_devices',
  'floorplans', 'cables',                        // 선번 관리 (도면·핀)
  'gw_inbox', 'gw_doc_status', 'app_settings',   // GW 접수함, 결재 상태, 설정(그룹웨어 수집 계정 등)
  'fw_devices', 'fw_networks',                   // 방화벽 구성 (방화벽 장비, 대역)
  'azure_fw_queue',                              // Azure 방화벽 정책 대기열
  'farm_fw_queue', 'fw_batches',                               // 서버팜 방화벽 정책 대기열
];

app.get('/api/backup/export', authMiddleware, requireAdmin, async (req, res) => {
  try {
    const backup = {
      version: '1.1',
      exported_at: new Date().toISOString(),
      app: 'KSM-construction-app',
      data: {},
    };
    for (const table of BACKUP_TABLES) {
      try { backup.data[table] = await queryAll(`SELECT * FROM ${table}`); }
      catch(e) { backup.data[table] = []; }
    }
    const json = JSON.stringify(backup, null, 2);
    const filename = `ksm-backup-${new Date().toISOString().slice(0,10)}.json`;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(json);
  } catch(e) {
    res.status(500).json({ error: '백업 실패: ' + e.message });
  }
});

app.post('/api/backup/restore', authMiddleware, requireAdmin, (req, res) => {
  upload.single('file')(req, res, async (err) => {
    if (err) return res.status(400).json({ error: '파일 업로드 실패: ' + err.message });
    if (!req.file) return res.status(400).json({ error: '파일이 없습니다' });
    try {
      const json = req.file.buffer.toString('utf8');
      const backup = JSON.parse(json);
      if (backup.app !== 'KSM-construction-app') {
        return res.status(400).json({ error: '올바른 백업 파일이 아닙니다' });
      }

      // 백업 파일에 없는 테이블(예전 버전 백업)은 건드리지 않음
      const RESTORE_ORDER = BACKUP_TABLES;

      const stats = {}, skippedCols = {};
      const conn = await pool.getConnection();
      await conn.beginTransaction();
      try {
        for (const table of RESTORE_ORDER) {
          const rows = backup.data[table];
          if (!rows || !rows.length) { stats[table] = 0; continue; }
          // 현재 테이블의 컬럼과 형식 확인 (백업에만 있는 컬럼은 버리고, 날짜·바이너리 값은 형식 변환)
          const [colInfo] = await conn.query(`SHOW COLUMNS FROM \`${table}\``);
          const colType = Object.fromEntries(colInfo.map(c => [c.Field, String(c.Type).toLowerCase()]));
          const convert = (col, v) => {
            if (v === undefined || v === null) return null;
            const ty = colType[col];
            // JSON 백업의 날짜는 '2026-11-19T01:10:22.000Z' 형식 → Date로 넘기면 DB 시간대(+09:00)로 맞춰 저장
            if (/^(datetime|timestamp|date)/.test(ty) && typeof v === 'string') {
              if (/^\d{4}-\d{2}-\d{2}T/.test(v)) { const d = new Date(v); return isNaN(d) ? null : d; }
              return v;
            }
            if (v && typeof v === 'object' && v.type === 'Buffer' && Array.isArray(v.data)) return Buffer.from(v.data);
            if (v && typeof v === 'object' && !(v instanceof Buffer)) return JSON.stringify(v);
            return v;
          };
          // ※ ALTER TABLE 같은 DDL은 트랜잭션을 자동 확정(implicit commit)시켜서 실패 시 되돌릴 수 없게 됨 → 사용하지 않음
          //   (id를 그대로 넣으므로 AUTO_INCREMENT는 InnoDB가 알아서 최대값 다음으로 맞춤)
          await conn.query(`DELETE FROM \`${table}\``);
          let inserted = 0;
          for (const row of rows) {
            const cols = Object.keys(row).filter(c => c in colType);
            const extra = Object.keys(row).filter(c => !(c in colType));
            if (extra.length) (skippedCols[table] ||= new Set(extra));
            if (!cols.length) continue;
            const vals = cols.map(c => convert(c, row[c]));
            try {
              await conn.query(
                `INSERT INTO \`${table}\` (${cols.map(c => '`' + c + '`').join(',')}) VALUES (${cols.map(() => '?').join(',')})`, vals);
              inserted++;
            } catch(e) {
              // 한 행이라도 실패하면 전체 되돌림 (테이블이 비는 것 방지)
              throw new Error(`${table} 테이블 ${inserted + 1}번째 행 복구 실패 — ${e.message}`);
            }
          }
          stats[table] = inserted;
        }
        await conn.commit();
      } catch(e) {
        await conn.rollback();
        throw e;
      } finally {
        conn.release();
      }
      const skipped = Object.fromEntries(Object.entries(skippedCols).map(([k, s]) => [k, [...s]]));
      res.json({ success: true, stats, skipped_columns: skipped, exported_at: backup.exported_at });
    } catch(e) {
      console.error('[복구] 실패, 전체 되돌림:', e.message);
      res.status(500).json({ error: '복구 실패 (기존 데이터는 그대로 유지됨): ' + e.message });
    }
  });
});

app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

initDB().then(() => app.listen(PORT, () => console.log(`✅ 서버 실행 중: http://localhost:${PORT}`)));
