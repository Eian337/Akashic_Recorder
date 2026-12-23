// 구글 드라이브 연결 — 개인 드라이브의 'Akashic_Recorder' 폴더에 문서(.md)와 'fonts' 폴더에 글꼴을 둔다.
// 권한은 drive.file(이 앱이 만든 파일만)이라 드라이브의 다른 파일에는 손대지 않는다.
// 클라이언트 ID는 Planerr와 같은 구글 클라우드 프로젝트의 것을 쓴다(같은 eian337.github.io 주소). secret은 쓰지 않는다.
// 브라우저에서 받는 권한은 1시간 정도면 만료되고, 다시 받으려면 버튼 같은 사용자 동작이 필요하다.

export const CLIENT_ID = '301322035684-upf2r78sk1dtcq2kquttofaf4e9ft15f.apps.googleusercontent.com'
const SCOPE = 'https://www.googleapis.com/auth/drive.file'
const GIS_SRC = 'https://accounts.google.com/gsi/client'
// 시험할 때는 window.AKASHIC_DRIVE_BASE로 가짜 서버 주소를 넣는다
const BASE = () => window.AKASHIC_DRIVE_BASE || 'https://www.googleapis.com'
const TOKEN_KEY = 'akashic.drive.token.v1'
const EVER_KEY = 'akashic.drive.granted.v1'
const FOLDER_KEY = 'akashic.drive.folders.v1'
const FOLDER_MIME = 'application/vnd.google-apps.folder'
const ROOT_NAME = 'Akashic_Recorder'
const FONT_DIR = 'fonts'
const SIMPLE_LIMIT = 5 * 1024 * 1024 // 이보다 큰 파일은 나눠 올리는 방식(resumable)

const err = (message, extra) => Object.assign(new Error(message), extra)
const lsGet = k => { try { return JSON.parse(localStorage.getItem(k)) } catch { return null } }
const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)) } catch { /* 무시 */ } }
const lsDel = k => { try { localStorage.removeItem(k) } catch { /* 무시 */ } }
const q = s => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")

export class Drive {
  constructor() {
    this.token = (() => { const v = lsGet(TOKEN_KEY); return v && v.exp > Date.now() ? v : null })()
    this.folders = lsGet(FOLDER_KEY)
    this.gisReady = null
  }

  get hasToken() { return !!(this.token && this.token.exp > Date.now() + 60000) }
  get everConnected() { return !!lsGet(EVER_KEY) }

  loadGis() {
    if (window.google?.accounts?.oauth2) return Promise.resolve()
    if (!this.gisReady) {
      this.gisReady = new Promise((resolve, reject) => {
        const s = document.createElement('script')
        s.src = GIS_SRC; s.async = true
        s.onload = () => resolve()
        s.onerror = () => { this.gisReady = null; s.remove(); reject(err('구글 연결 도구를 불러오지 못했습니다. 인터넷 연결을 확인해 주세요.', { code: 'gis' })) }
        document.head.appendChild(s)
      })
    }
    return this.gisReady
  }

  // 버튼을 누른 동작 안에서 불러야 브라우저가 로그인 창을 막지 않는다
  authorize() {
    if (window.AKASHIC_DRIVE_FAKE_TOKEN) return Promise.resolve(this.setToken(window.AKASHIC_DRIVE_FAKE_TOKEN, 3600))
    const go = () => new Promise((resolve, reject) => {
      const oauth2 = window.google.accounts.oauth2
      const timer = setTimeout(() => reject(err('구글 연결 창이 응답하지 않습니다.', { code: 'popup' })), 120000)
      const client = oauth2.initTokenClient({
        client_id: CLIENT_ID,
        scope: SCOPE,
        callback: r => {
          clearTimeout(timer)
          if (r.error) return reject(err(r.error_description || r.error, { code: r.error }))
          const ok = oauth2.hasGrantedAnyScope ? oauth2.hasGrantedAnyScope(r, SCOPE) : String(r.scope || '').includes(SCOPE)
          if (!ok) return reject(err('드라이브 권한을 허용하지 않았습니다.', { code: 'scope' }))
          resolve(this.setToken(r.access_token, Number(r.expires_in) || 3600))
        },
        error_callback: e => { clearTimeout(timer); reject(err(e?.message || '구글 연결 창을 열 수 없었습니다.', { code: 'popup', type: e?.type })) }
      })
      client.requestAccessToken({ prompt: this.everConnected ? '' : 'consent' })
    })
    return window.google?.accounts?.oauth2 ? go() : this.loadGis().then(go)
  }

  setToken(v, sec) {
    this.token = { v, exp: Date.now() + sec * 1000 }
    lsSet(TOKEN_KEY, this.token)
    lsSet(EVER_KEY, 1)
    return this.token
  }

  disconnect() {
    try { if (this.token && window.google?.accounts?.oauth2) window.google.accounts.oauth2.revoke(this.token.v, () => {}) } catch { /* 무시 */ }
    this.token = null
    this.folders = null
    for (const k of [TOKEN_KEY, EVER_KEY, FOLDER_KEY]) lsDel(k)
  }

  async raw(path, opts = {}) {
    if (!this.hasToken) throw err('드라이브 연결이 만료됐습니다.', { status: 401 })
    const res = await fetch(BASE() + path, { ...opts, headers: { Authorization: `Bearer ${this.token.v}`, ...(opts.headers || {}) } })
    if (!res.ok) {
      if (res.status === 401) { this.token = null; lsDel(TOKEN_KEY) }
      let data = null
      try { data = await res.json() } catch { /* 본문 없음 */ }
      throw err(data?.error?.message || `드라이브 요청 실패 (HTTP ${res.status})`, { status: res.status })
    }
    return res
  }
  async json(path, opts) { const r = await this.raw(path, opts); return r.status === 204 ? null : r.json() }

  async list(query, fields = 'id,name,version,modifiedTime,appProperties') {
    const out = []
    let page = ''
    do {
      const p = new URLSearchParams({ q: query, fields: `nextPageToken,files(${fields})`, pageSize: '1000', spaces: 'drive' })
      if (page) p.set('pageToken', page)
      const r = await this.json(`/drive/v3/files?${p}`)
      out.push(...(r.files || []))
      page = r.nextPageToken || ''
    } while (page)
    return out
  }

  async findOrCreateFolder(name, parent) {
    const query = `mimeType='${FOLDER_MIME}' and name='${q(name)}' and trashed=false` + (parent ? ` and '${q(parent)}' in parents` : '')
    const found = await this.list(query, 'id,name')
    if (found.length) return found[0].id
    const meta = { name, mimeType: FOLDER_MIME, ...(parent ? { parents: [parent] } : {}) }
    const r = await this.json('/drive/v3/files?fields=id', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(meta) })
    return r.id
  }

  // 저장해 둔 폴더가 지워졌을 수 있으니 확인하고, 없으면 다시 찾거나 만든다
  async ensureFolders() {
    if (this.folders) {
      try {
        const r = await this.json(`/drive/v3/files/${this.folders.root}?fields=id,trashed`)
        if (r && !r.trashed) return this.folders
      } catch (e) { if (e.status !== 404) throw e }
    }
    const root = await this.findOrCreateFolder(ROOT_NAME)
    const fonts = await this.findOrCreateFolder(FONT_DIR, root)
    this.folders = { root, fonts }
    lsSet(FOLDER_KEY, this.folders)
    return this.folders
  }

  listKind(folder, kind) {
    return this.list(`'${q(folder)}' in parents and trashed=false and appProperties has { key='kind' and value='${kind}' }`)
  }

  // 새 파일이면 만들고(fileId 없음), 있으면 내용·이름을 바꾼다. 돌려받는 값: { id, version, modifiedTime }
  async upload({ fileId, name, parent, mime, appProperties, data }) {
    const blob = data instanceof Blob ? data : new Blob([data], { type: mime })
    const meta = fileId ? { name, appProperties } : { name, mimeType: mime, parents: [parent], appProperties }
    const fields = 'id,version,modifiedTime'
    const path = fileId ? `/upload/drive/v3/files/${fileId}` : '/upload/drive/v3/files'
    const method = fileId ? 'PATCH' : 'POST'
    if (blob.size <= SIMPLE_LIMIT) {
      const boundary = 'akashic' + Math.random().toString(36).slice(2)
      const body = new Blob([
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`,
        `--${boundary}\r\nContent-Type: ${mime}\r\n\r\n`, blob, `\r\n--${boundary}--`
      ])
      return this.json(`${path}?uploadType=multipart&fields=${fields}`, { method, headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body })
    }
    const start = await this.raw(`${path}?uploadType=resumable&fields=${fields}`, {
      method, headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': mime, 'X-Upload-Content-Length': String(blob.size) }, body: JSON.stringify(meta)
    })
    const loc = start.headers.get('Location')
    if (!loc) throw err('큰 파일 올리기를 시작하지 못했습니다.', { code: 'resumable' })
    const res = await fetch(loc, { method: 'PUT', headers: { 'Content-Type': mime }, body: blob })
    if (!res.ok) throw err(`큰 파일을 올리지 못했습니다 (HTTP ${res.status})`, { status: res.status })
    return res.json()
  }

  async text(fileId) { return (await this.raw(`/drive/v3/files/${fileId}?alt=media`)).text() }
  async blob(fileId) { return (await this.raw(`/drive/v3/files/${fileId}?alt=media`)).blob() }

  async trash(fileId) {
    try {
      await this.json(`/drive/v3/files/${fileId}?fields=id`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true }) })
    } catch (e) { if (e.status !== 404) throw e }
  }
}
