// 구글 드라이브 상시 연결 — 개인 구글 계정의 Apps Script를 다리로 쓴다(Planerr 캘린더와 같은 구조).
// 브라우저가 구글에서 직접 받는 권한은 1시간이면 만료되지만, Apps Script는 계정 주인의 권한으로 계속 실행되므로
// 한 번 설정해 두면 어느 기기에서든 로그인 창 없이 자동으로 맞춰진다.
// 앱 → (POST, 비밀 값 포함) → Apps Script 웹 앱 → 드라이브의 'Akashic_Recorder' 폴더(문서), 그 안 'fonts' 폴더(글꼴)
// 요청은 text/plain으로 보내 브라우저의 사전 확인(preflight)을 피한다(Apps Script는 OPTIONS를 받지 못함).
// 스크립트는 자기 폴더 안의 파일만 읽고 쓴다. 폴더 밖 파일 ID를 보내면 거절한다.

const CFG_KEY = 'akashic.bridge.v1'          // { url, secret } — 이 기기의 연결 설정
const PENDING_KEY = 'akashic.bridge.pending.v1' // 처음 설정 중인 비밀 값(창을 닫았다 열어도 같은 값)

const err = (message, extra) => Object.assign(new Error(message), extra)
const lsGet = k => { try { return JSON.parse(localStorage.getItem(k)) } catch { return null } }
const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)) } catch { /* 무시 */ } }
const lsDel = k => { try { localStorage.removeItem(k) } catch { /* 무시 */ } }

export function makeSecret() {
  const a = new Uint8Array(24)
  crypto.getRandomValues(a)
  return [...a].map(b => b.toString(16).padStart(2, '0')).join('')
}
export function pendingSecret() {
  let s = lsGet(PENDING_KEY)
  if (!s) { s = makeSecret(); lsSet(PENDING_KEY, s) }
  return s
}

// 웹 앱 주소 확인: script.google.com의 /exec 주소만 받는다(시험할 때만 localhost 허용)
export function validBridgeUrl(u) {
  if (/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec\/?$/.test(u)) return true
  return location.hostname === 'localhost' && /^http:\/\/localhost:\d+\//.test(u)
}

// 다른 기기에 옮길 연결 코드: 주소와 비밀 값을 한 줄로 묶는다
const b64u = s => btoa(unescape(encodeURIComponent(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const unb64u = s => decodeURIComponent(escape(atob(s.replace(/-/g, '+').replace(/_/g, '/'))))
export function encodeLinkCode(cfg) { return 'AR1.' + b64u(JSON.stringify({ u: cfg.url, s: cfg.secret })) }
export function decodeLinkCode(code) {
  const m = String(code || '').trim().match(/^AR1\.([\w-]+)$/)
  if (!m) return null
  try { const j = JSON.parse(unb64u(m[1])); return j.u && j.s ? { url: j.u, secret: j.s } : null } catch { return null }
}

function toB64(buf) {
  const bytes = new Uint8Array(buf)
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000))
  return btoa(s)
}
function fromB64(b64, type) {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new Blob([bytes], { type })
}

export class Drive {
  constructor() { this.cfg = lsGet(CFG_KEY) }

  get connected() { return !!(this.cfg && this.cfg.url && this.cfg.secret) }
  get linkCode() { return this.connected ? encodeLinkCode(this.cfg) : '' }

  async call(op, payload = {}, cfg = this.cfg) {
    if (!cfg) throw err('드라이브가 연결되어 있지 않습니다.', { code: 'off' })
    let res
    try {
      res = await fetch(cfg.url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ ...payload, op, secret: cfg.secret }),
        redirect: 'follow'
      })
    } catch {
      throw err("Apps Script에 연결하지 못했습니다. 인터넷 연결과, 배포할 때 액세스 권한을 '모든 사용자'로 했는지 확인해 주세요.", { code: 'net' })
    }
    const text = await res.text()
    let j = null
    try { j = JSON.parse(text) } catch { /* 아래에서 안내 */ }
    if (!j) throw err("Apps Script 응답을 읽지 못했습니다. 웹 앱 주소가 /exec로 끝나는지, 액세스 권한이 '모든 사용자'인지 확인해 주세요.", { code: 'resp' })
    if (!j.ok) {
      if (j.error === 'secret') throw err('비밀 값이 맞지 않습니다. 연결 설정을 다시 해 주세요.', { code: 'secret' })
      throw err(`Apps Script 오류: ${j.error}`, { code: 'script' })
    }
    return j
  }

  // 새 설정을 시험해 보고, 되면 이 기기에 저장한다
  async connect(cfg) {
    const r = await this.call('ping', {}, cfg)
    this.cfg = { url: cfg.url, secret: cfg.secret }
    this.folders = r.folders
    lsSet(CFG_KEY, this.cfg)
    lsDel(PENDING_KEY)
    return r
  }
  disconnect() { this.cfg = null; this.folders = null; lsDel(CFG_KEY) }

  async ensureFolders() { const r = await this.call('ping'); this.folders = r.folders; return r.folders }
  // 한 번의 요청으로 폴더와 문서·글꼴 목록을 받는다(Apps Script 요청은 한 번에 1~2초 걸려서 묶음)
  async state() { const r = await this.call('state'); this.folders = r.folders; return r }
  async listKind(folder, kind) { return (await this.call('list', { folder, kind })).files || [] }

  // 새 파일이면 만들고(fileId 없음), 있으면 내용·이름을 바꾼다. 돌려받는 값: { id, version, modifiedTime }
  async upload({ fileId, name, parent, mime, appProperties, data }) {
    const body = { id: fileId || null, folder: parent, name, mime, appProperties }
    if (data instanceof Blob) body.b64 = toB64(await data.arrayBuffer())
    else body.text = String(data)
    return (await this.call('put', body)).file
  }
  async text(fileId) { return (await this.call('get', { id: fileId })).text }
  async blob(fileId, type = 'application/octet-stream') { return fromB64((await this.call('get', { id: fileId, binary: true })).b64, type) }
  async trash(fileId) { await this.call('trash', { id: fileId }) }
}

// script.google.com에 붙여 넣을 코드. 비밀 값이 들어간 채로 만든다.
export function scriptCode(secret) {
  return `// Akashic Recorder 드라이브 다리 (Google Apps Script)
// Akashic Recorder 앱이 보낸 요청에 따라 내 드라이브의 'Akashic_Recorder' 폴더와 그 안 'fonts' 폴더만 읽고 씁니다.
// 폴더 밖의 파일은 열지도, 고치지도 않습니다. 아래 SECRET은 앱과 맞춰져 있으니 앱에서 복사한 그대로 쓰세요.
// 1) 위쪽 함수 목록에서 setup 을 골라 실행 → 권한 허용
//    ('Google에서 확인하지 않은 앱' 경고가 나오면 고급 → (안전하지 않음)으로 이동. 내가 만든 스크립트라 나오는 경고입니다)
// 2) 배포 → 새 배포 → 유형: 웹 앱, 실행: 나, 액세스 권한: 모든 사용자 → 배포 → 웹 앱 URL을 앱에 붙여 넣기
// 코드를 고친 뒤에는 배포 관리 → 수정 → 새 버전으로 다시 배포해야 반영됩니다.

var SECRET = '${secret}';
var API = 'https://www.googleapis.com/drive/v3';
var UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
var FOLDER = 'application/vnd.google-apps.folder';
var FIELDS = 'id,name,version,modifiedTime,appProperties';

function setup() {
  DriveApp.getRootFolder(); // 드라이브 권한을 받기 위한 줄
  Logger.log('권한 허용 완료. 이제 배포하세요.');
}

function doGet() { return out({ ok: true, app: 'akashic-bridge' }); }

function doPost(e) {
  try {
    var req = JSON.parse(e.postData.contents);
    if (!req || req.secret !== SECRET) return out({ ok: false, error: 'secret' });
    var f = folders();
    if (req.op === 'ping') return out({ ok: true, folders: f });
    if (req.op === 'state') return out({ ok: true, folders: f, docs: list(f.root, 'doc'), fonts: list(f.fonts, 'font') });
    if (req.op === 'list') return out({ ok: true, files: list(owned(f, req.folder), req.kind) });
    if (req.op === 'get') return out(get(f, req.id, req.binary));
    if (req.op === 'put') return out({ ok: true, file: put(f, req) });
    if (req.op === 'trash') { trash(f, req.id); return out({ ok: true }); }
    return out({ ok: false, error: 'op' });
  } catch (err) {
    return out({ ok: false, error: String((err && err.message) || err) });
  }
}

function out(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

function api(method, url, payload, contentType, headers) {
  var opt = { method: method, headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true };
  if (headers) for (var k in headers) opt.headers[k] = headers[k];
  if (payload !== undefined) {
    opt.contentType = contentType || 'application/json';
    opt.payload = contentType ? payload : JSON.stringify(payload);
  }
  var r = UrlFetchApp.fetch(url, opt), code = r.getResponseCode();
  if (code >= 300) { var e = new Error('HTTP ' + code + ' ' + r.getContentText().slice(0, 300)); e.status = code; throw e; }
  return r;
}
function json(method, url, payload, contentType) { var t = api(method, url, payload, contentType).getContentText(); return t ? JSON.parse(t) : null; }
function esc(s) { return String(s).replace(/\\\\/g, '\\\\\\\\').replace(/'/g, "\\\\'"); }

function findOrCreate(name, parent) {
  var query = "mimeType='" + FOLDER + "' and name='" + esc(name) + "' and trashed=false and '" + esc(parent) + "' in parents";
  var r = json('get', API + '/files?q=' + encodeURIComponent(query) + '&fields=' + encodeURIComponent('files(id)') + '&spaces=drive');
  if (r.files && r.files.length) return r.files[0].id;
  return json('post', API + '/files?fields=id', { name: name, mimeType: FOLDER, parents: [parent] }).id;
}

// 앱 폴더: 한 번 정하면 스크립트에 기억해 두고, 지워졌으면 다시 찾거나 만든다
function folders() {
  var p = PropertiesService.getScriptProperties(), root = p.getProperty('root'), fonts = p.getProperty('fonts');
  if (root && fonts) {
    try {
      var a = json('get', API + '/files/' + root + '?fields=trashed'), b = json('get', API + '/files/' + fonts + '?fields=trashed');
      if (!a.trashed && !b.trashed) return { root: root, fonts: fonts };
    } catch (e) { if (e.status !== 404) throw e; }
  }
  root = findOrCreate('Akashic_Recorder', 'root');
  fonts = findOrCreate('fonts', root);
  p.setProperties({ root: root, fonts: fonts });
  return { root: root, fonts: fonts };
}

function owned(f, folder) { if (folder !== f.root && folder !== f.fonts) throw new Error('folder'); return folder; }
// 앱 폴더 안의 파일인지 확인(밖이면 거절)
function inside(f, id) {
  var m = json('get', API + '/files/' + encodeURIComponent(id) + '?fields=parents');
  var ps = m.parents || [];
  if (ps.indexOf(f.root) < 0 && ps.indexOf(f.fonts) < 0) throw new Error('outside');
}

function list(folder, kind) {
  var query = "'" + esc(folder) + "' in parents and trashed=false and appProperties has { key='kind' and value='" + esc(kind) + "' }";
  var files = [], page = '';
  do {
    var r = json('get', API + '/files?q=' + encodeURIComponent(query) + '&fields=' + encodeURIComponent('nextPageToken,files(' + FIELDS + ')') + '&pageSize=1000&spaces=drive' + (page ? '&pageToken=' + encodeURIComponent(page) : ''));
    files = files.concat(r.files || []);
    page = r.nextPageToken || '';
  } while (page);
  return files;
}

function get(f, id, binary) {
  inside(f, id);
  var r = api('get', API + '/files/' + encodeURIComponent(id) + '?alt=media');
  return binary ? { ok: true, b64: Utilities.base64Encode(r.getContent()) } : { ok: true, text: r.getContentText('UTF-8') };
}

// 올리기: 이어 올리기(resumable) 세션 하나로 이름·속성과 내용을 함께 보낸다.
// 단순 올리기(uploadType=media)는 5MB 이하용이라 큰 글꼴이 막힐 수 있어서 쓰지 않는다.
function put(f, req) {
  var meta = { name: req.name, appProperties: req.appProperties || {} }, id = req.id, url, method;
  if (id) { inside(f, id); method = 'patch'; url = UPLOAD + '/files/' + encodeURIComponent(id); }
  else { meta.mimeType = req.mime; meta.parents = [owned(f, req.folder)]; method = 'post'; url = UPLOAD + '/files'; }
  var blob = req.b64 != null ? Utilities.newBlob(Utilities.base64Decode(req.b64), req.mime) : Utilities.newBlob('', req.mime).setDataFromString(req.text || '', 'UTF-8');
  var start = api(method, url + '?uploadType=resumable&fields=' + encodeURIComponent(FIELDS), meta, undefined, { 'X-Upload-Content-Type': req.mime });
  var h = start.getHeaders(), session = h.Location || h.location;
  if (!session) throw new Error('올리기 세션 주소를 받지 못했습니다');
  var file = json('put', session, blob, req.mime);
  if (!file || file.version == null) file = json('get', API + '/files/' + encodeURIComponent(file.id) + '?fields=' + encodeURIComponent(FIELDS));
  return file;
}

function trash(f, id) {
  try { inside(f, id); } catch (e) { if (e.status === 404) return; throw e; }
  json('patch', API + '/files/' + encodeURIComponent(id) + '?fields=id', { trashed: true });
}
`
}
