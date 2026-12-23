// 메모장 시험판 — 편집기 본체
// 외부 라이브러리(TipTap, marked, turndown, html-to-image, jsPDF)는 vendor.js에 묶어 두었다.
import {
  Editor, Extension, Node, TextSelection, Highlight, Plugin, PluginKey, Decoration, DecorationSet, StarterKit, Underline, TextStyle, Color, FontFamily,
  TextAlign, Placeholder, marked, TurndownService, toCanvas, jsPDF
} from './vendor.js'
import { Drive, scriptCode, pendingSecret, validBridgeUrl, decodeLinkCode } from './drive.js'

const $ = id => document.getElementById(id)
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const stripQ = s => (s || '').replace(/['"]/g, '').trim()
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7)
const DEFAULT_FONT = 'Pretendard'
const SIZES = [12, 13, 14, 15, 16, 17, 18, 20, 22, 24, 28, 32, 40, 48]

/* ---------- 저장소: IndexedDB, 안 되면 메모리 ---------- */
const mem = { docs: new Map(), fonts: new Map() }
let idb = null
function openDB() {
  return new Promise(res => {
    try {
      const r = indexedDB.open('memo-docs', 1)
      r.onupgradeneeded = () => {
        const d = r.result
        d.createObjectStore('docs', { keyPath: 'id' })
        d.createObjectStore('fonts', { keyPath: 'id' })
      }
      r.onsuccess = () => res(r.result)
      r.onerror = () => res(null)
      r.onblocked = () => res(null)
    } catch { res(null) }
  })
}
function getAll(store) {
  if (!idb) return Promise.resolve([...mem[store].values()])
  return new Promise(res => {
    try {
      const q = idb.transaction(store).objectStore(store).getAll()
      q.onsuccess = () => res(q.result)
      q.onerror = () => res([...mem[store].values()])
    } catch { res([...mem[store].values()]) }
  })
}
function put(store, v) {
  mem[store].set(v.id, v)
  if (!idb) return Promise.resolve(false)
  return new Promise(res => {
    try {
      const tx = idb.transaction(store, 'readwrite')
      tx.objectStore(store).put(v)
      tx.oncomplete = () => res(true)
      tx.onerror = () => res(false)
    } catch { res(false) }
  })
}
function remove(store, id) {
  mem[store].delete(id)
  if (!idb) return Promise.resolve()
  return new Promise(res => {
    try {
      const tx = idb.transaction(store, 'readwrite')
      tx.objectStore(store).delete(id)
      tx.oncomplete = tx.onerror = () => res()
    } catch { res() }
  })
}

/* ---------- 편집기 확장: 글자 크기, 루비 ---------- */
const FontSize = Extension.create({
  name: 'fontSize',
  addGlobalAttributes() {
    return [{
      types: ['textStyle'],
      attributes: {
        fontSize: {
          default: null,
          parseHTML: el => el.style.fontSize || null,
          renderHTML: a => a.fontSize ? { style: `font-size: ${a.fontSize}` } : {}
        }
      }
    }]
  },
  addCommands() {
    return {
      setFontSize: size => ({ chain }) => chain().setMark('textStyle', { fontSize: size }).run(),
      unsetFontSize: () => ({ chain }) => chain().setMark('textStyle', { fontSize: null }).removeEmptyTextStyle().run()
    }
  }
})

// 루비는 본문 글자(base)와 위 글자(rt)를 속성으로 가진 한 덩어리 글자로 다룬다.
const Ruby = Node.create({
  name: 'ruby',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return { base: { default: '' }, rt: { default: '' } }
  },
  parseHTML() {
    return [{
      tag: 'ruby',
      getAttrs: el => {
        const c = el.cloneNode(true)
        const rt = [...c.querySelectorAll('rt')].map(r => r.textContent).join('')
        c.querySelectorAll('rt,rp').forEach(n => n.remove())
        return { base: c.textContent, rt }
      }
    }]
  },
  renderHTML({ node }) {
    return ['ruby', {}, node.attrs.base, ['rp', {}, '('], ['rt', {}, node.attrs.rt], ['rp', {}, ')']]
  },
  renderText({ node }) {
    return `${node.attrs.base}(${node.attrs.rt})`
  }
})

// 루비 같은 편집 불가 글자가 있으면 브라우저 기본 Home/End가 엉뚱한 곳으로 간다.
// 그래서 화면상 같은 줄의 처음과 끝을 직접 찾아 커서를 옮긴다.
function lineEdge(view, dir, extend) {
  const { state } = view
  const sel = state.selection
  const $h = sel.$head
  if (!$h.parent.isTextblock) return false
  const mid = p => { const c = view.coordsAtPos(p); return (c.top + c.bottom) / 2 }
  const y = mid($h.pos)
  const lim = dir > 0 ? $h.end() : $h.start()
  let best = $h.pos
  for (let p = $h.pos + dir; dir > 0 ? p <= lim : p >= lim; p += dir) {
    if (Math.abs(mid(p) - y) > 10) break
    best = p
  }
  const next = extend ? TextSelection.create(state.doc, sel.anchor, best) : TextSelection.create(state.doc, best)
  view.dispatch(state.tr.setSelection(next).scrollIntoView())
  return true
}
const LineKeys = Extension.create({
  name: 'lineKeys',
  addKeyboardShortcuts() {
    const v = () => this.editor.view
    return {
      End: () => lineEdge(v(), 1, false),
      Home: () => lineEdge(v(), -1, false),
      'Shift-End': () => lineEdge(v(), 1, true),
      'Shift-Home': () => lineEdge(v(), -1, true)
    }
  }
})

/* ---------- 색 계산: 형광펜 위 기본 글자색 ---------- */
const cvs = document.createElement('canvas').getContext('2d')
const rgbCache = new Map()
// 어떤 형식의 색(#hex, rgb(), 이름)이든 [r,g,b]로 바꾼다
function toRGB(c) {
  if (!c) return null
  if (rgbCache.has(c)) return rgbCache.get(c)
  cvs.fillStyle = '#000'
  cvs.fillStyle = c
  const v = cvs.fillStyle
  let out = null
  if (v.startsWith('#')) out = [1, 3, 5].map(i => parseInt(v.slice(i, i + 2), 16))
  else { const m = v.match(/[\d.]+/g); if (m) out = m.slice(0, 3).map(Number) }
  rgbCache.set(c, out)
  return out
}
const lum = rgb => {
  const [r, g, b] = rgb.map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const contrast = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05) }
const hex = rgb => '#' + rgb.map(v => v.toString(16).padStart(2, '0')).join('')

/* ---------- 그라데이션 ----------
   하나의 그라데이션은 아래 모양의 객체로 저장한다 (글자색·형광펜·나중의 종이에 같이 쓴다).
   { type: linear|radial|conic, angle, cx, cy, shape, size, repeat, rep, opacity,
     stops: [{ c: '#hex', a: 0~1, p: 0~100, soft: 0~100, mid: 1~99 }] }
   soft·mid는 그 색과 다음 색 사이 경계의 부드러움과 중간점이다. */
const r2 = v => Math.round(v * 100) / 100
function normGrad(g) {
  if (!g || !Array.isArray(g.stops) || g.stops.length < 2) return null
  const n = (v, d, lo, hi) => { v = Number(v); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d }
  return {
    type: ['linear', 'radial', 'conic'].includes(g.type) ? g.type : 'linear',
    angle: n(g.angle, 90, 0, 359), cx: n(g.cx, 50, 0, 100), cy: n(g.cy, 50, 0, 100),
    shape: g.shape === 'circle' ? 'circle' : 'ellipse',
    size: ['closest-side', 'closest-corner', 'farthest-side', 'farthest-corner'].includes(g.size) ? g.size : 'farthest-corner',
    repeat: !!g.repeat, rep: n(g.rep, 25, 5, 100), opacity: n(g.opacity, 1, 0, 1),
    stops: g.stops.slice(0, 8).map(st => ({ c: toRGB(st.c) ? hex(toRGB(st.c)) : '#000000', a: n(st.a, 1, 0, 1), p: n(st.p, 0, 0, 100), soft: n(st.soft, 100, 0, 100), mid: n(st.mid, 50, 1, 99) }))
  }
}
function gradCSS(g0) {
  const g = normGrad(g0)
  if (!g) return ''
  const st = [...g.stops].sort((a, b) => a.p - b.p)
  const k = g.repeat ? g.rep / 100 : 1
  const col = s => { const [r, gg, b] = toRGB(s.c); return `rgba(${r}, ${gg}, ${b}, ${r2(s.a * g.opacity)})` }
  const parts = [`${col(st[0])} ${r2(st[0].p * k)}%`]
  for (let i = 0; i < st.length - 1; i++) {
    const a = st[i].p, b = st[i + 1].p, soft = st[i].soft / 100, mid = st[i].mid / 100
    const z0 = a + (b - a) * (1 - soft) * mid, z1 = b - (b - a) * (1 - soft) * (1 - mid), m = a + (b - a) * mid
    parts.push(`${col(st[i])} ${r2(z0 * k)}%`)
    if (z1 - z0 > 0.5 && Math.abs(m - (z0 + z1) / 2) > 0.5) parts.push(`${r2(m * k)}%`)
    parts.push(`${col(st[i + 1])} ${r2(z1 * k)}%`)
  }
  parts.push(`${col(st.at(-1))} ${r2(st.at(-1).p * k)}%`)
  const head = g.type === 'linear' ? `${g.angle}deg`
    : g.type === 'radial' ? `${g.shape} ${g.size} at ${g.cx}% ${g.cy}%`
    : `from ${g.angle}deg at ${g.cx}% ${g.cy}%`
  return `${g.repeat ? 'repeating-' : ''}${g.type}-gradient(${head}, ${parts.join(', ')})`
}
const gradJSON = g => JSON.stringify(normGrad(g))
function parseGrad(el) { try { const j = el.getAttribute('data-grad'); return j ? normGrad(JSON.parse(j)) : null } catch { return null } }

// 저장된 색은 건드리지 않고, 화면에 그릴 때만 형광펜 위 기본 글자색을 덧씌운다
// 글자가 실제로 보일 색. 글자색을 지정한 글자는 어디서든 그 색 그대로 둔다(null).
// 지정하지 않은 글자는 화면 모드의 기본색을 따르되, 형광펜 위에서만 검정이나 흰색으로 맞춘다.
function shownColor(color, hl, hlGrad) {
  if (color) return null
  return hl || hlGrad ? autoInk(hl, hlGrad) : null
}
// 내보내기용 종이에도 화면과 같은 처리를 한다 (형광펜 위 기본 글자를 감싸서 색을 덧씌움)
function fixSheetColors(root, paper) {
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const texts = []
  while (w.nextNode()) texts.push(w.currentNode)
  for (const t of texts) {
    if (!t.nodeValue.trim()) continue
    let color = null, hl = null, hlGrad = null, isMark = false
    for (let e = t.parentElement; e && e !== root; e = e.parentElement) {
      if (!isMark && e.tagName === 'MARK') { isMark = true; hl = e.dataset.color || null; hlGrad = parseGrad(e) }
      if (!color && e.tagName !== 'MARK' && (e.style.color || e.dataset.grad)) color = e.style.color || 'grad'
    }
    const out = shownColor(color, hl, hlGrad)
    if (out) { const sp = document.createElement('span'); sp.style.color = out; t.replaceWith(sp); sp.appendChild(t) }
  }
}
const fixKey = new PluginKey('colorFix')
function buildFix(doc, paper) {
  const decos = []
  doc.descendants((node, pos) => {
    if (!node.isInline) return
    const ts = node.marks.find(m => m.type.name === 'textStyle')?.attrs
    const hl = node.marks.find(m => m.type.name === 'highlight')?.attrs
    const out = shownColor(ts?.color || ts?.textGradient, hl?.color, hl?.gradient)
    if (out) decos.push(Decoration.inline(pos, pos + node.nodeSize, { style: `color: ${out}` }))
  })
  return { paper, set: DecorationSet.create(doc, decos) }
}
const ColorFix = Extension.create({
  name: 'colorFix',
  addProseMirrorPlugins() {
    return [new Plugin({
      key: fixKey,
      state: {
        init: (_, state) => buildFix(state.doc, null),
        apply(tr, old) {
          const m = tr.getMeta(fixKey)
          if (m !== undefined) return buildFix(tr.doc, m)
          return tr.docChanged ? buildFix(tr.doc, old.paper) : old
        }
      },
      props: { decorations(state) { return fixKey.getState(state).set } }
    })]
  }
})

// 형광펜(배경색): 칠한 색은 그대로 두고, 글자색을 지정하지 않은 글자만 그 위에서 검정이나 흰색으로 보이게 한다
// 형광펜이 단색이든 그라데이션이든, 그 위에서 가장 잘 읽히는 쪽(검정/흰색)을 고른다
const autoInk = (bg, grad) => {
  const cols = grad ? normGrad(grad)?.stops.map(s => toRGB(s.c)) : [toRGB(bg)]
  if (!cols?.length || cols.some(c => !c)) return null
  const dark = [13, 13, 13], light = [255, 255, 254]
  const worst = ink => Math.min(...cols.map(c => contrast(ink, c)))
  return worst(dark) >= worst(light) ? '#0d0d0d' : '#fffffe'
}
// 그라데이션 글자에는 밑줄·커서용 color가 같이 붙는데, 다시 읽을 때 그것을 글자색으로 착각하지 않게 한다
const TextColor = Color.extend({
  addGlobalAttributes() {
    return [{
      types: this.options.types,
      attributes: {
        color: {
          default: null,
          parseHTML: el => el.dataset.grad ? null : (el.style.color?.replace(/['"]+/g, '') || null),
          renderHTML: a => a.color ? { style: `color: ${a.color}` } : {}
        }
      }
    }]
  }
})
const BgColor = Highlight.extend({
  // 글자색 묶음(textStyle, 101)보다 바깥에 두어야 그라데이션 글자가 형광펜에 가려지지 않는다
  priority: 110,
  addAttributes() {
    return {
      color: {
        default: null,
        parseHTML: el => el.getAttribute('data-color') || (el.getAttribute('data-grad') ? null : el.style.backgroundColor) || null,
        renderHTML: a => a.color ? { 'data-color': a.color, style: `background-color: ${a.color}` } : {}
      },
      gradient: {
        default: null,
        parseHTML: el => parseGrad(el),
        renderHTML: a => a.gradient ? { 'data-grad': gradJSON(a.gradient), style: `background-image: ${gradCSS(a.gradient)}` } : {}
      }
    }
  }
}).configure({ multicolor: true })

// 글자 테두리: { w: 두께 px, c: '#hex', a: 0~1, pos: 'out'(바깥쪽) | 'center'(선 가운데) }
// 바깥쪽은 테두리를 글자 밑에 그려 안쪽 절반이 가려지므로 두 배 두께(--sf)로 그린다. 루비 윗글자는 절반 두께(index.html의 rt 규칙).
function normStroke(t) {
  if (!t) return null
  const w = Math.min(10, Math.max(0.5, Number(t.w) || 1))
  const c = toRGB(t.c) ? hex(toRGB(t.c)) : '#0d0d0d'
  const a = Math.min(1, Math.max(0, t.a == null ? 1 : Number(t.a)))
  return { w, c, a, pos: t.pos === 'center' ? 'center' : 'out' }
}
function strokeCSS(t0) {
  const t = normStroke(t0)
  if (!t) return ''
  const [rr, gg, bb] = toRGB(t.c)
  return `--sw: ${t.w}px; --sf: ${t.pos === 'out' ? 2 : 1}; --sc: rgba(${rr}, ${gg}, ${bb}, ${t.a});${t.pos === 'out' ? ` --so: url(#${outlineFilterId(t)});` : ''} -webkit-text-stroke-width: calc(var(--sw) * var(--sf)); -webkit-text-stroke-color: var(--sc); paint-order: ${t.pos === 'out' ? 'stroke fill' : 'normal'}`
}
// 그라데이션 글자의 바깥쪽 테두리: 글자 속이 투명해 일반 테두리가 그라데이션을 덮으므로,
// 글자 모양을 두께만큼 넓힌(dilate) 그림을 글자 밑에 깔아 주는 SVG 필터를 두께·색마다 하나씩 만들어 쓴다.
const SVGNS = 'http://www.w3.org/2000/svg'
const outlineDefs = document.createElementNS(SVGNS, 'svg')
outlineDefs.setAttribute('aria-hidden', 'true')
outlineDefs.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden'
outlineDefs.appendChild(document.createElementNS(SVGNS, 'defs'))
document.body.appendChild(outlineDefs)
function outlineFilterId(t) {
  const id = `so-${Math.round(t.w * 10)}-${t.c.slice(1)}-${Math.round(t.a * 100)}`
  if (!outlineDefs.querySelector('#' + id)) {
    const f = document.createElementNS(SVGNS, 'filter')
    f.id = id
    for (const [k, v] of Object.entries({ x: '-0.5', y: '-0.5', width: '2', height: '2', 'color-interpolation-filters': 'sRGB' })) f.setAttribute(k, v)
    f.innerHTML = `<feMorphology in="SourceAlpha" operator="dilate" radius="${t.w}" result="d"/><feFlood flood-color="${t.c}" flood-opacity="${t.a}"/><feComposite in2="d" operator="in" result="o"/><feMerge><feMergeNode in="o"/><feMergeNode in="SourceGraphic"/></feMerge>`
    outlineDefs.firstChild.appendChild(f)
  }
  return id
}
function parseStroke(el) { try { const j = el.getAttribute('data-stroke'); return j ? normStroke(JSON.parse(j)) : null } catch { return null } }
const TextStroke = Extension.create({
  name: 'textStroke',
  addGlobalAttributes() {
    return [{
      types: ['textStyle'],
      attributes: {
        textStroke: {
          default: null,
          parseHTML: el => parseStroke(el),
          renderHTML: a => { const t = normStroke(a.textStroke); return t ? { 'data-stroke': JSON.stringify(t), style: strokeCSS(t) } : {} }
        }
      }
    }]
  }
})

// 그라데이션 글자: 배경을 글자 모양으로 잘라 보이게 한다. color는 밑줄·커서용으로 첫 색을 둔다.
const TextGradient = Extension.create({
  name: 'textGradient',
  addGlobalAttributes() {
    return [{
      types: ['textStyle'],
      attributes: {
        textGradient: {
          default: null,
          parseHTML: el => parseGrad(el),
          renderHTML: a => {
            const g = normGrad(a.textGradient)
            if (!g) return {}
            const first = [...g.stops].sort((x, y) => x.p - y.p)[0].c
            return { 'data-grad': JSON.stringify(g), style: `background-image: ${gradCSS(g)}; -webkit-background-clip: text; background-clip: text; -webkit-text-fill-color: transparent; color: ${first}` }
          }
        }
      }
    }]
  }
})

// 글자 크기: Ctrl+] 키우기, Ctrl+[ 줄이기 (1px씩)
function stepSize(d) {
  const ts = editor.getAttributes('textStyle')
  const now = parseFloat(ts.fontSize) || cur?.meta?.size || 17
  const next = Math.min(200, Math.max(6, Math.round(now) + d))
  return editor.chain().focus().setFontSize(next + 'px').run()
}
const SizeKeys = Extension.create({
  name: 'sizeKeys',
  addKeyboardShortcuts() {
    return { 'Mod-]': () => stepSize(1), 'Mod-[': () => stepSize(-1) }
  }
})

/* ---------- 화면 모드와 종이 ---------- */
// 종이는 문서의 속성이다. 지금은 'theme'(화면 모드를 따름)만 쓰고, 나중에 색·이미지를 더한다.
const MODE_KEY = 'memo-mode'
let modePref = 'auto'
try { modePref = localStorage.getItem(MODE_KEY) || 'auto' } catch {}
const darkMQ = matchMedia('(prefers-color-scheme: dark)')
function effectiveMode() {
  if (modePref === 'light' || modePref === 'dark') return modePref
  const t = document.documentElement.dataset.theme
  if (t === 'dark' || t === 'light') return t
  return darkMQ.matches ? 'dark' : 'light'
}
function paperColor(meta) {
  const p = meta?.paper
  if (p?.type === 'color' && p.value) return p.value
  return getComputedStyle(document.documentElement).getPropertyValue('--paper').trim() || '#fffffe'
}
function applyMode() {
  document.documentElement.dataset.mode = effectiveMode()
  document.querySelectorAll('#modeSeg [data-mode]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.mode === modePref)))
  applyPaper()
}
function applyPaper() {
  if (!editor || !cur) return
  const p = cur.meta?.paper
  document.querySelector('.paper').style.background = p?.type === 'color' ? p.value : ''
  const paper = paperColor(cur.meta)
  if (fixKey.getState(editor.state)?.paper !== paper) editor.view.dispatch(editor.state.tr.setMeta(fixKey, paper))
}
darkMQ.addEventListener?.('change', applyMode)
new MutationObserver(applyMode).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
document.getElementById('modeSeg').addEventListener('click', e => {
  const b = e.target.closest('[data-mode]')
  if (!b) return
  modePref = b.dataset.mode
  try { localStorage.setItem(MODE_KEY, modePref) } catch {}
  applyMode()
})

/* ---------- 상태 ---------- */
let docs = []        // {id,title,json,meta:{font,size},updated}
let fonts = []       // {id,family,file,dataUrl}
let cur = null
let saveTimer = null
let loading = false

const EXTENSIONS = () => [
  StarterKit,
  Underline, BgColor, TextStyle, TextColor, TextGradient, TextStroke, FontFamily, FontSize, SizeKeys,
  TextAlign.configure({ types: ['heading', 'paragraph'] }),
  Placeholder.configure({ placeholder: '여기에 쓰기 시작' }),
  Ruby, LineKeys, ColorFix
]
let editor
editor = new Editor({
  element: $('editor'),
  extensions: EXTENSIONS(),
  content: '',
  onUpdate: () => { if (!loading) dirty() },
  onTransaction: () => syncBar()
})

/* ---------- 문서 다루기 ---------- */
const sampleDoc = () => ({
  type: 'doc',
  content: [
    { type: 'paragraph', content: [{ type: 'text', text: '기능을 시험해 보는 예시 문서입니다. 마음대로 고치거나 지워도 됩니다.' }] },
    { type: 'paragraph' },
    { type: 'paragraph', content: [
      { type: 'text', text: '그날 우리가 나눈 ' },
      { type: 'ruby', attrs: { base: '약속', rt: '저주' } },
      { type: 'text', text: '은 아직 끝나지 않았다.' }
    ] },
    { type: 'paragraph', content: [
      { type: 'text', marks: [{ type: 'textStyle', attrs: { color: '#d9376e' } }], text: '“어디까지 왔어?”' }
    ] },
    { type: 'paragraph', content: [
      { type: 'text', text: '대답 대신 ' },
      { type: 'text', marks: [{ type: 'underline' }], text: '발소리' },
      { type: 'text', text: '만 ' },
      { type: 'text', marks: [{ type: 'italic' }], text: '천천히' },
      { type: 'text', text: ' 가까워졌다.' }
    ] }
  ]
})

function newDocObj(title = '', json = null) {
  return { id: uid(), title, json: json || { type: 'doc', content: [{ type: 'paragraph' }] }, meta: { font: DEFAULT_FONT, size: 17, paper: { type: 'theme' } }, updated: Date.now() }
}

function openDoc(d) {
  if (cur && saveTimer) flushSave()
  cur = d
  loading = true
  editor.commands.setContent(d.json, false)
  loading = false
  // 문서를 바꿀 때는 되돌리기 기록을 새로 시작한다
  resetHistory()
  syncBar()
  $('title').value = d.title || ''
  applyDocMeta()
  applyPaper()
  renderDocs()
  setState('저장됨')
  closeDrawer()
  $('scrollArea').scrollTop = 0
}

function resetHistory() {
  const { state } = editor.view
  const fresh = state.constructor.create({ doc: state.doc, plugins: state.plugins, selection: state.selection })
  editor.view.updateState(fresh)
}

function applyDocMeta() {
  const m = cur.meta || {}
  const ed = $('editor')
  ed.style.setProperty('--doc-font', fontCss(m.font || DEFAULT_FONT))
  ed.style.setProperty('--doc-size', (m.size || 17) + 'px')
  $('docFont').value = m.font || DEFAULT_FONT
  $('docSize').value = String(m.size || 17)
}

function fontCss(family) { return `"${family.replace(/["\\]/g, '')}"` }

function dirty() {
  if (!cur) return
  setState('저장 중')
  clearTimeout(saveTimer)
  saveTimer = setTimeout(flushSave, 500)
}

async function flushSave() {
  clearTimeout(saveTimer); saveTimer = null
  if (!cur) return
  cur.json = editor.getJSON()
  cur.title = $('title').value.trim()
  cur.updated = Date.now()
  delete cur.sample
  const ok = await put('docs', cur)
  setState(ok ? '저장됨' : '이 브라우저에 저장할 수 없어 창을 닫으면 사라집니다')
  renderDocs()
  scheduleSync()
}

function setState(t) { $('state').textContent = t }


function sortDocs() { docs.sort((a, b) => b.updated - a.updated) }

function fmtDate(t) {
  return new Date(t).toLocaleString('ko-KR', { month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}

function docName(d) { return d.title || firstLine(d.json) || '제목 없음' }
function firstLine(json) {
  for (const b of json?.content || []) {
    const t = (b.content || []).map(n => n.text || n.attrs?.base || '').join('').trim()
    if (t) return t.slice(0, 40)
  }
  return ''
}

function renderDocs() {
  sortDocs()
  $('docList').innerHTML = docs.map(d => `
    <li class="item${d === cur ? ' cur' : ''}">
      <button data-open="${esc(d.id)}"><b>${esc(docName(d))}</b><small>${esc(fmtDate(d.updated))}</small></button>
      <button class="x" data-del="${esc(d.id)}" aria-label="${esc(docName(d))} 지우기" title="지우기"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    </li>`).join('')
}

$('docList').addEventListener('click', e => {
  const o = e.target.closest('[data-open]')
  const x = e.target.closest('[data-del]')
  if (x) {
    const d = docs.find(v => v.id === x.dataset.del)
    if (d) ask(`“${docName(d)}”을 지울까요?`, d.sync?.fileId ? '이 기기에서 지워지고, 드라이브에서는 휴지통으로 옮겨집니다.' : '이 기기에서 완전히 지워지고 되돌릴 수 없습니다.', async () => {
      if (d.sync?.fileId) addTomb({ kind: 'doc', id: d.id, fileId: d.sync.fileId })
      await remove('docs', d.id)
      docs = docs.filter(v => v !== d)
      if (cur === d) { cur = null; docs.length ? openDoc(docs[0]) : createDoc() }
      else renderDocs()
      scheduleSync(500)
    })
    return
  }
  if (o) { const d = docs.find(v => v.id === o.dataset.open); if (d && d !== cur) openDoc(d) }
})

async function createDoc(title = '', json = null) {
  const d = newDocObj(title, json)
  docs.push(d)
  await put('docs', d)
  openDoc(d)
  if (!json) editor.commands.focus()
  return d
}
$('newDoc').onclick = () => createDoc()

$('title').addEventListener('input', () => dirty())
$('title').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); editor.commands.focus('start') } })

/* ---------- 글꼴 ---------- */
function fontOptions(withDefaultLabel) {
  const list = [{ v: DEFAULT_FONT, t: withDefaultLabel ? '기본 (Pretendard)' : 'Pretendard' }, ...fonts.map(f => ({ v: f.family, t: f.family }))]
  return list.map(o => `<option value="${esc(o.v)}">${esc(o.t)}</option>`).join('')
}

function renderFonts() {
  $('fontList').innerHTML = fonts.length ? fonts.map(f => `
    <div class="font-row"><span style="font-family:${esc(fontCss(f.family))},sans-serif">${esc(f.family)}</span>
    <button class="x" data-delfont="${esc(f.id)}" aria-label="${esc(f.family)} 지우기" title="지우기"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>`).join('')
    : '<p class="note" style="margin-top:0">아직 올린 글꼴이 없습니다.</p>'
  $('fontSel').innerHTML = '<option value="">글꼴</option>' + fontOptions(false)
  $('docFont').innerHTML = fontOptions(true)
  if (cur) applyDocMeta()
  $('userFonts').textContent = fonts.map(f => `@font-face{font-family:${fontCss(f.family)};src:url(${f.dataUrl});font-display:swap}`).join('\n')
  syncBar()
}

$('fontList').addEventListener('click', e => {
  const x = e.target.closest('[data-delfont]')
  if (!x) return
  const f = fonts.find(v => v.id === x.dataset.delfont)
  if (f) ask(`“${f.family}” 글꼴을 지울까요?`, '이 글꼴을 쓴 글자는 기본 글꼴로 보이게 됩니다.', async () => {
    if (f.sync?.fileId) addTomb({ kind: 'font', id: f.id, fileId: f.sync.fileId })
    await remove('fonts', f.id)
    fonts = fonts.filter(v => v !== f)
    renderFonts()
    scheduleSync(500)
  })
})

const MIME = { ttf: 'font/ttf', otf: 'font/otf', woff: 'font/woff', woff2: 'font/woff2' }
$('addFont').onclick = () => $('fontIn').click()
$('fontIn').onchange = async e => {
  const file = e.target.files[0]
  e.target.value = ''
  if (file) await addFontFile(file)
}

async function addFontFile(file) {
  const ext = (file.name.split('.').pop() || '').toLowerCase()
  if (!MIME[ext]) return toast('ttf, otf, woff, woff2 파일만 올릴 수 있습니다.')
  const buf = await file.arrayBuffer()
  let family = file.name.replace(/\.[^.]+$/, '').replace(/["\\;{}<>]/g, '').trim() || '내 글꼴'
  while (fonts.some(f => f.family === family) || family === DEFAULT_FONT) family += ' 2'
  try {
    await new FontFace(family, buf.slice(0)).load()
  } catch {
    return toast('글꼴 파일을 읽지 못했습니다. 파일이 손상됐거나 지원하지 않는 형식입니다.')
  }
  const dataUrl = `data:${MIME[ext]};base64,${toB64(buf)}`
  const f = { id: uid(), family, file: file.name, dataUrl }
  fonts.push(f)
  await put('fonts', f)
  renderFonts()
  await document.fonts.load(`16px ${fontCss(family)}`).catch(() => {})
  toast(`“${family}” 글꼴을 추가했습니다.`)
  scheduleSync(500)
}

function toB64(buf) {
  const bytes = new Uint8Array(buf)
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

$('docFont').onchange = e => { cur.meta.font = e.target.value; applyDocMeta(); dirty() }
$('docSize').onchange = e => { cur.meta.size = +e.target.value; applyDocMeta(); dirty() }

/* ---------- 도구 막대 ---------- */
$('sizePresets').innerHTML = SIZES.map(s => `<button data-size="${s}">${s}</button>`).join('')
$('docSize').innerHTML = SIZES.map(s => `<option value="${s}">${s}px</option>`).join('')

$('bar').addEventListener('mousedown', e => {
  // 버튼을 눌러도 편집 영역의 선택이 풀리지 않게 한다 (select는 제외)
  if (e.target.closest('button')) e.preventDefault()
})

$('bar').addEventListener('click', e => {
  const b = e.target.closest('button')
  if (!b) return
  const c = editor.chain().focus()
  if (b.dataset.mark) {
    const m = b.dataset.mark
    ;({ bold: () => c.toggleBold(), italic: () => c.toggleItalic(), underline: () => c.toggleUnderline(), strike: () => c.toggleStrike() })[m]().run()
  } else if (b.dataset.cmd) {
    const m = b.dataset.cmd
    ;({ undo: () => c.undo(), redo: () => c.redo(), bulletList: () => c.toggleBulletList(), orderedList: () => c.toggleOrderedList(), blockquote: () => c.toggleBlockquote() })[m]().run()
  } else if (b.dataset.align) {
    c.setTextAlign(b.dataset.align).run()
  }
})

$('blockSel').onchange = e => {
  const v = e.target.value
  const c = editor.chain().focus()
  v === 'p' ? c.setParagraph().run() : c.setHeading({ level: +v }).run()
}
$('fontSel').onchange = e => {
  const v = e.target.value
  const c = editor.chain().focus()
  v ? c.setFontFamily(fontCss(v)).run() : c.unsetFontFamily().run()
}
function applySize(raw) {
  const t = String(raw).trim()
  if (!t) return editor.chain().focus().unsetFontSize().run()
  const n = Math.round(parseFloat(t) * 2) / 2
  if (!(n >= 6 && n <= 200)) { toast('글자 크기는 6에서 200 사이 숫자로 적어 주세요.'); syncBar(); return }
  editor.chain().focus().setFontSize(n + 'px').run()
}
$('sizeIn').addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); applySize(e.target.value) }
  else if (e.key === 'Escape') { syncBar(); editor.view.focus() }
  else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); stepSize(e.key === 'ArrowUp' ? 1 : -1); $('sizeIn').focus() }
})
$('sizeIn').addEventListener('blur', e => { if (e.target.dataset.shown !== e.target.value) applySize(e.target.value) })
$('sizeMenuBtn').onclick = () => togglePop('sizePop', $('sizeMenuBtn'))
$('sizePop').addEventListener('click', e => {
  const b = e.target.closest('[data-size]')
  if (b) { editor.chain().focus().setFontSize(b.dataset.size + 'px').run(); closePops() }
  if (e.target.closest('#sizeReset')) { editor.chain().focus().unsetFontSize().run(); closePops() }
})

function syncBar() {
  if (!editor || !$('bar')) return
  const on = (sel, v) => document.querySelectorAll(sel).forEach(el => el.classList.toggle('on', v(el)))
  on('[data-mark]', el => editor.isActive(el.dataset.mark))
  on('[data-cmd=bulletList],[data-cmd=orderedList],[data-cmd=blockquote]', el => editor.isActive(el.dataset.cmd))
  on('[data-align]', el => editor.isActive({ textAlign: el.dataset.align }))
  document.querySelector('[data-cmd=undo]').disabled = !editor.can().undo()
  document.querySelector('[data-cmd=redo]').disabled = !editor.can().redo()
  const h = [1, 2, 3].find(l => editor.isActive('heading', { level: l }))
  $('blockSel').value = h ? String(h) : 'p'
  const ts = editor.getAttributes('textStyle')
  const fam = stripQ(ts.fontFamily)
  $('fontSel').value = fonts.some(f => f.family === fam) || fam === DEFAULT_FONT ? fam : ''
  const si = $('sizeIn')
  if (document.activeElement !== si) {
    si.value = ts.fontSize ? String(parseFloat(ts.fontSize)) : ''
    si.dataset.shown = si.value
    si.placeholder = String(cur?.meta?.size || 17)
  }
  $('colorBar').style.background = ts.textGradient ? gradCSS(ts.textGradient) : (ts.color || 'var(--ink)')
  const hla = editor.getAttributes('highlight')
  $('hlSwatch').style.background = hla.gradient ? gradCSS(hla.gradient) : (hla.color || 'transparent')
  $('hlSwatch').style.color = hla.color || hla.gradient ? autoInk(hla.color, hla.gradient) : ''
  $('hlBtn').classList.toggle('on', !!(hla.color || hla.gradient))
  const st = normStroke(ts.textStroke)
  $('strokeIcon').style.webkitTextStrokeColor = st ? st.c : ''
  $('strokeBtn').classList.toggle('on', !!st)
  $('rubyBtn').classList.toggle('on', editor.isActive('ruby'))
}

/* ---------- 글자색 ---------- */
const SW_KEY = 'memo-swatches'
let swatches = []
try { swatches = JSON.parse(localStorage.getItem(SW_KEY) || '[]') } catch { swatches = [] }
function saveSwatches() { try { localStorage.setItem(SW_KEY, JSON.stringify(swatches)) } catch {} }
function renderSwatches() {
  $('swatches').innerHTML = swatches.length
    ? swatches.map(c => `<button style="background:${esc(c)}" data-c="${esc(c)}" title="${esc(c)} (길게 누르거나 오른쪽 클릭하면 지움)" aria-label="${esc(c)} 적용"></button>`).join('')
    : '<span class="note" style="margin:0">자주 쓰는 색을 저장해 두면 여기에 나옵니다.</span>'
}
const validHex = v => /^#[0-9a-f]{6}$/i.test(v)

let colorTarget = 'fg'  // fg: 글자색, bg: 형광펜
function curFill() {
  if (colorTarget === 'fg') { const a = editor.getAttributes('textStyle'); return { color: a.color, grad: a.textGradient } }
  const a = editor.getAttributes('highlight'); return { color: a.color, grad: a.gradient }
}
function openColor(target, anchor) {
  const already = !$('colorPop').hidden && colorTarget === target
  colorTarget = target
  const { color: c, grad } = curFill()
  const h = c && toRGB(c) ? hex(toRGB(c)) : (target === 'fg' ? '#2a2a2a' : '#ffe8a3')
  $('colorPick').value = h
  $('colorHex').value = h
  $('colorTitle').textContent = target === 'fg' ? '글자색' : '형광펜'
  $('colorClear').textContent = target === 'fg' ? '지정 안 함 (기본색)' : '형광펜 지우기'
  G = normGrad(grad) || defaultGrad(c)
  gSel = 0
  setTab(grad ? 'grad' : 'solid')
  renderSwatches()
  renderGrad()
  if (already) return closePops()
  closePops()
  togglePop('colorPop', anchor)
}
$('colorBtn').onclick = () => openColor('fg', $('colorBtn'))
$('hlBtn').onclick = () => openColor('bg', $('hlBtn'))
function setTab(t) {
  $('tabSolid').setAttribute('aria-selected', String(t === 'solid'))
  $('tabGrad').setAttribute('aria-selected', String(t === 'grad'))
  $('solidPane').hidden = t !== 'solid'
  $('gradPane').hidden = t !== 'grad'
  fitPop($('colorPop'))
}
$('tabSolid').onclick = () => setTab('solid')
$('tabGrad').onclick = () => { setTab('grad'); renderGrad() }

$('colorPick').oninput = e => { $('colorHex').value = e.target.value }
$('colorPick').onchange = e => applyColor(e.target.value)
$('colorHex').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('colorApply').click() } })
$('colorApply').onclick = () => {
  let v = $('colorHex').value.trim()
  if (!v.startsWith('#')) v = '#' + v
  if (!validHex(v)) return toast('색 코드는 #ff8e3c처럼 # 뒤에 여섯 자리로 적어 주세요.')
  $('colorPick').value = v
  applyColor(v)
}
// 단색과 그라데이션은 한쪽을 칠하면 다른 쪽이 지워진다
function applyColor(v) {
  colorTarget === 'fg'
    ? editor.chain().setMark('textStyle', { color: v, textGradient: null }).run()
    : editor.chain().setHighlight({ color: v, gradient: null }).run()
}
function applyGrad(g) {
  const n = normGrad(g)
  colorTarget === 'fg'
    ? editor.chain().setMark('textStyle', { color: null, textGradient: n }).run()
    : editor.chain().setHighlight({ color: null, gradient: n }).run()
}
$('colorClear').onclick = () => {
  colorTarget === 'fg'
    ? editor.chain().setMark('textStyle', { color: null, textGradient: null }).removeEmptyTextStyle().run()
    : editor.chain().unsetHighlight().run()
  closePops(); editor.view.focus()
}
$('swatchAdd').onclick = () => {
  const v = $('colorPick').value
  if (!swatches.includes(v)) { swatches.push(v); saveSwatches(); renderSwatches() }
}
$('swatches').addEventListener('click', e => {
  const b = e.target.closest('[data-c]')
  if (b) { applyColor(b.dataset.c); $('colorPick').value = b.dataset.c; $('colorHex').value = b.dataset.c }
})
$('swatches').addEventListener('contextmenu', e => {
  const b = e.target.closest('[data-c]')
  if (!b) return
  e.preventDefault()
  swatches = swatches.filter(c => c !== b.dataset.c); saveSwatches(); renderSwatches()
})

/* ---------- 그라데이션 편집기 ---------- */
let G = null, gSel = 0
// 처음 여는 그라데이션: 지금 색(없으면 팔레트 강조색)에서 팔레트 3차색으로
function defaultGrad(c) {
  const from = c && toRGB(c) ? hex(toRGB(c)) : '#ff8e3c'
  return normGrad({ type: 'linear', angle: 90, stops: [{ c: from, p: 0 }, { c: from === '#d9376e' ? '#ff8e3c' : '#d9376e', p: 100 }] })
}
const sortedIdx = () => G.stops.map((s, i) => i).sort((a, b) => G.stops[a].p - G.stops[b].p)
const DIRS = [0, 45, 90, 135, 180, 225, 270, 315]
$('gDirs').innerHTML = DIRS.map(d => `<button data-ang="${d}" aria-label="${d}도 방향" title="${d}°"><svg viewBox="0 0 24 24" style="transform:rotate(${d}deg)"><path d="M12 19V5M6 11l6-6 6 6"/></svg></button>`).join('')

function renderGrad() {
  if (!G) return
  const css = gradCSS(G)
  const prev = $('gPrev'), txt = $('gText')
  txt.style.cssText = ''
  if (colorTarget === 'fg') {
    prev.classList.remove('hl')
    txt.style.cssText = `background-image:${css};-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;color:transparent`
  } else {
    prev.classList.add('hl')
    txt.style.backgroundImage = css
    txt.style.color = autoInk(null, G) || ''
  }
  // 막대에는 모양과 상관없이 색의 순서를 왼쪽에서 오른쪽으로 보여준다
  $('gBarFill').style.backgroundImage = gradCSS({ ...G, type: 'linear', angle: 90, repeat: false })
  $('gBar').querySelectorAll('.gh').forEach(h => h.remove())
  G.stops.forEach((st, i) => {
    const h = document.createElement('button')
    h.className = 'gh'
    h.dataset.i = i
    h.style.left = st.p + '%'
    h.style.setProperty('--c', st.c)
    h.setAttribute('aria-pressed', String(i === gSel))
    h.setAttribute('aria-label', `${i + 1}번째 색, 위치 ${Math.round(st.p)}%`)
    $('gBar').appendChild(h)
  })
  const st = G.stops[gSel]
  $('gC').value = st.c; if (document.activeElement !== $('gHex')) $('gHex').value = st.c
  setR('gA', Math.round(st.a * 100), '%'); setR('gP', Math.round(st.p), '%')
  const order = sortedIdx(), k = order.indexOf(gSel)
  $('gEdge').hidden = k === order.length - 1
  setR('gSoft', st.soft, '%'); setR('gMid', st.mid, '%')
  $('gDel').disabled = G.stops.length <= 2
  $('gType').value = G.type
  $('gRep').checked = G.repeat
  $('gRepRow').hidden = !G.repeat
  setR('gRepSize', G.rep, '%')
  $('gAngRow').hidden = G.type === 'radial'
  $('gAngLabel').textContent = G.type === 'conic' ? '시작 각도' : '방향'
  setR('gAng', G.angle, '°')
  $('gRadRow').hidden = G.type !== 'radial'
  $('gShape').value = G.shape; $('gSize').value = G.size
  $('gCenterRow').hidden = G.type === 'linear'
  setR('gCx', G.cx, '%'); setR('gCy', G.cy, '%')
  setR('gOp', Math.round(G.opacity * 100), '%')
}
function setR(id, v, unit) { $(id).value = v; $(id + 'o').textContent = v + unit }

// 손잡이 끌기, 막대 눌러 색 추가
let drag = null
$('gBar').addEventListener('pointerdown', e => {
  const rect = $('gBar').getBoundingClientRect()
  const pct = Math.min(100, Math.max(0, (e.clientX - rect.left) / rect.width * 100))
  const h = e.target.closest('.gh')
  if (h) {
    gSel = +h.dataset.i
    drag = { id: e.pointerId }
    $('gBar').setPointerCapture(e.pointerId)
  } else {
    if (G.stops.length >= 8) return toast('그라데이션 색은 8개까지 넣을 수 있습니다.')
    G.stops.push({ ...G.stops[gSel], p: pct })
    gSel = G.stops.length - 1
  }
  e.preventDefault()
  renderGrad()
})
$('gBar').addEventListener('pointermove', e => {
  if (!drag || drag.id !== e.pointerId) return
  const rect = $('gBar').getBoundingClientRect()
  G.stops[gSel].p = Math.round(Math.min(100, Math.max(0, (e.clientX - rect.left) / rect.width * 100)))
  renderGrad()
})
const endDrag = () => { drag = null }
$('gBar').addEventListener('pointerup', endDrag)
$('gBar').addEventListener('pointercancel', endDrag)
$('gBar').addEventListener('keydown', e => {
  // 손잡이에 초점이 있을 때 좌우 화살표로 위치 조절
  const h = e.target.closest('.gh')
  if (!h || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return
  e.preventDefault()
  gSel = +h.dataset.i
  G.stops[gSel].p = Math.min(100, Math.max(0, G.stops[gSel].p + (e.key === 'ArrowRight' ? 1 : -1)))
  renderGrad()
  $('gBar').querySelector(`.gh[data-i="${gSel}"]`)?.focus()
})

const gInputs = {
  gC: v => { G.stops[gSel].c = v; $('gHex').value = v },
  gA: v => { G.stops[gSel].a = v / 100 }, gP: v => { G.stops[gSel].p = +v },
  gSoft: v => { G.stops[gSel].soft = +v }, gMid: v => { G.stops[gSel].mid = +v },
  gRepSize: v => { G.rep = +v }, gAng: v => { G.angle = +v },
  gCx: v => { G.cx = +v }, gCy: v => { G.cy = +v }, gOp: v => { G.opacity = v / 100 }
}
for (const [id, fn] of Object.entries(gInputs)) $(id).addEventListener('input', e => { fn(e.target.value); renderGrad() })
$('gHex').addEventListener('change', e => {
  let v = e.target.value.trim()
  if (!v.startsWith('#')) v = '#' + v
  if (!validHex(v)) return toast('색 코드는 #ff8e3c처럼 # 뒤에 여섯 자리로 적어 주세요.')
  G.stops[gSel].c = v.toLowerCase(); renderGrad()
})
$('gDel').onclick = () => { if (G.stops.length > 2) { G.stops.splice(gSel, 1); gSel = 0; renderGrad() } }
$('gType').onchange = e => { G.type = e.target.value; renderGrad(); fitPop($('colorPop')) }
$('gRep').onchange = e => { G.repeat = e.target.checked; renderGrad() }
$('gShape').onchange = e => { G.shape = e.target.value; renderGrad() }
$('gSize').onchange = e => { G.size = e.target.value; renderGrad() }
$('gDirs').addEventListener('click', e => { const b = e.target.closest('[data-ang]'); if (b) { G.angle = +b.dataset.ang; renderGrad() } })
$('gApply').onclick = () => applyGrad(G)

const GS_KEY = 'memo-gradients'
let gSaved = []
try { gSaved = (JSON.parse(localStorage.getItem(GS_KEY) || '[]') || []).map(normGrad).filter(Boolean) } catch { gSaved = [] }
function renderGSaved() {
  $('gSaved').innerHTML = gSaved.length
    ? gSaved.map((g, i) => `<button data-g="${i}" style="background-image:${esc(gradCSS(g))}" title="불러오기 (오른쪽 클릭하면 지움)" aria-label="저장한 그라데이션 ${i + 1} 불러오기"></button>`).join('')
    : '<span class="note" style="margin:0">자주 쓰는 그라데이션을 저장해 두면 여기에 나옵니다.</span>'
}
$('gSave').onclick = () => {
  gSaved.push(normGrad(G))
  try { localStorage.setItem(GS_KEY, JSON.stringify(gSaved)) } catch {}
  renderGSaved()
}
$('gSaved').addEventListener('click', e => {
  const b = e.target.closest('[data-g]')
  if (b) { G = normGrad(gSaved[+b.dataset.g]); gSel = 0; renderGrad() }
})
$('gSaved').addEventListener('contextmenu', e => {
  const b = e.target.closest('[data-g]')
  if (!b) return
  e.preventDefault()
  gSaved.splice(+b.dataset.g, 1)
  try { localStorage.setItem(GS_KEY, JSON.stringify(gSaved)) } catch {}
  renderGSaved()
})
renderGSaved()

/* ---------- 글자 테두리 ---------- */
let S = null
function renderStroke() {
  $('sPick').value = S.c
  if (document.activeElement !== $('sHex')) $('sHex').value = S.c
  setR('sW', S.w, 'px')
  setR('sA', Math.round(S.a * 100), '%')
  $('sPos').querySelectorAll('[data-pos]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.pos === S.pos)))
  // 미리보기는 지금 고른 글자의 색이나 그라데이션을 함께 보여준다
  const ts = editor.getAttributes('textStyle')
  const p = $('sPrev')
  p.style.cssText = (ts.textGradient ? `background-image:${gradCSS(ts.textGradient)};-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;` : (ts.color ? `color:${ts.color};` : '')) + strokeCSS(S)
  $('sSwatches').innerHTML = swatches.length
    ? swatches.map(c => `<button style="background:${esc(c)}" data-c="${esc(c)}" aria-label="${esc(c)} 고르기"></button>`).join('')
    : '<span class="note" style="margin:0">글자색 창에서 저장한 색이 여기에도 나옵니다.</span>'
}
$('strokeBtn').onclick = () => {
  const already = !$('strokePop').hidden
  closePops()
  if (already) return
  S = normStroke(editor.getAttributes('textStyle').textStroke) || normStroke({ w: 2, c: '#0d0d0d', a: 1, pos: 'out' })
  renderStroke()
  togglePop('strokePop', $('strokeBtn'))
}
$('sPick').addEventListener('input', e => { S.c = e.target.value; renderStroke() })
$('sHex').addEventListener('change', e => {
  let v = e.target.value.trim()
  if (!v.startsWith('#')) v = '#' + v
  if (!validHex(v)) return toast('색 코드는 #0d0d0d처럼 # 뒤에 여섯 자리로 적어 주세요.')
  S.c = v.toLowerCase(); renderStroke()
})
$('sW').addEventListener('input', e => { S.w = +e.target.value; renderStroke() })
$('sA').addEventListener('input', e => { S.a = e.target.value / 100; renderStroke() })
$('sPos').addEventListener('click', e => { const b = e.target.closest('[data-pos]'); if (b) { S.pos = b.dataset.pos; renderStroke() } })
$('sSwatches').addEventListener('click', e => { const b = e.target.closest('[data-c]'); if (b) { S.c = b.dataset.c; renderStroke() } })
$('sApply').onclick = () => editor.chain().setMark('textStyle', { textStroke: normStroke(S) }).run()
$('sClear').onclick = () => {
  editor.chain().setMark('textStyle', { textStroke: null }).removeEmptyTextStyle().run()
  closePops(); editor.view.focus()
}

/* ---------- 루비 ---------- */
let rubyCtx = null
$('rubyBtn').onclick = () => openRuby()
editor.view.dom.addEventListener('dblclick', e => {
  const el = e.target.closest('ruby')
  if (!el) return
  e.preventDefault()
  const pos = rubyPosOf(el)
  if (pos != null) editor.commands.setNodeSelection(pos)
  openRuby()
})
// 화면의 <ruby> 요소가 문서의 몇 번째 위치인지 찾는다
function rubyPosOf(el) {
  const { doc } = editor.state
  let p = editor.view.posAtDOM(el, 0)
  for (const c of [p, p - 1, p + 1]) if (c >= 0 && doc.nodeAt(c)?.type.name === 'ruby') return c
  return null
}

function openRuby() {
  const { state } = editor
  const sel = state.selection
  if (sel.node && sel.node.type.name === 'ruby') {
    rubyCtx = { mode: 'edit', pos: sel.from, node: sel.node }
    $('rubyBase').value = sel.node.attrs.base
    $('rubyRt').value = sel.node.attrs.rt
  } else {
    const { from, to, empty } = sel
    if (!empty && sel.$from.parent !== sel.$to.parent) return toast('루비는 한 문단 안의 글자에만 달 수 있습니다.')
    let hasRuby = false
    state.doc.nodesBetween(from, to, n => { if (n.type.name === 'ruby') hasRuby = true })
    if (hasRuby) return toast('이미 루비가 있는 글자를 함께 골랐습니다. 루비가 달린 글자는 두 번 눌러 고칩니다.')
    const first = empty ? null : state.doc.nodeAt(from)
    rubyCtx = { mode: 'new', from, to, marks: (first?.marks || sel.$from.marks()).map(m => m.toJSON()) }
    $('rubyBase').value = empty ? '' : state.doc.textBetween(from, to, '')
    $('rubyRt').value = ''
  }
  $('rubyTitle').textContent = rubyCtx.mode === 'edit' ? '루비 고치기' : '루비 달기'
  $('rubyRemove').hidden = rubyCtx.mode !== 'edit'
  rubyPreview()
  $('rubyModal').hidden = false
  ;($('rubyBase').value ? $('rubyRt') : $('rubyBase')).focus()
}
function rubyPreview() {
  const b = $('rubyBase').value || '본문', r = $('rubyRt').value || '위 글자'
  $('rubyPreview').innerHTML = `<ruby>${esc(b)}<rt>${esc(r)}</rt></ruby>`
}
$('rubyBase').oninput = $('rubyRt').oninput = rubyPreview
function closeRuby() {
  $('rubyModal').hidden = true
  rubyCtx = null
  // 키 입력이 숨은 버튼으로 가지 않도록 바로 편집 영역으로 돌려보낸다
  document.activeElement?.blur?.()
  editor.view.focus()
}
$('rubyCancel').onclick = closeRuby
$('rubyModal').addEventListener('keydown', e => { if (e.key === 'Escape') closeRuby() })
$('rubyForm').onsubmit = e => {
  e.preventDefault()
  if (!rubyCtx) return
  const base = $('rubyBase').value, rt = $('rubyRt').value
  if (!base.trim()) return toast('본문 글자를 적어 주세요.')
  if (!rt.trim()) return toast('위에 달 글자를 적어 주세요.')
  const ctx = rubyCtx
  if (ctx.mode === 'edit') {
    editor.chain().focus().command(({ tr }) => { tr.setNodeMarkup(ctx.pos, undefined, { base, rt }); return true }).run()
  } else {
    editor.chain().focus().insertContentAt({ from: ctx.from, to: ctx.to }, { type: 'ruby', attrs: { base, rt }, marks: ctx.marks }).run()
  }
  closeRuby()
}
$('rubyRemove').onclick = () => {
  const ctx = rubyCtx
  if (ctx?.mode !== 'edit') return
  editor.chain().focus().command(({ tr, state }) => {
    tr.replaceWith(ctx.pos, ctx.pos + ctx.node.nodeSize, state.schema.text(ctx.node.attrs.base, ctx.node.marks))
    return true
  }).run()
  closeRuby()
}

/* ---------- 팝업 공통 ---------- */
function togglePop(id, anchor) {
  const p = $(id)
  const wasOpen = !p.hidden
  closePops()
  if (wasOpen) return
  p.hidden = false
  const r = anchor.getBoundingClientRect()
  const w = p.offsetWidth
  p.style.top = (r.bottom + 6) + 'px'
  p.style.left = Math.max(8, Math.min(r.left, innerWidth - w - 8)) + 'px'
  fitPop(p)
}
// 화면 아래로 넘치지 않게 높이를 맞춘다
function fitPop(p) {
  if (p.hidden) return
  p.style.maxHeight = Math.max(200, innerHeight - p.getBoundingClientRect().top - 8) + 'px'
}
function closePops() {
  const open = [...document.querySelectorAll('.pop')].some(p => !p.hidden && p.contains(document.activeElement))
  document.querySelectorAll('.pop').forEach(p => p.hidden = true)
  if (open) editor.view.focus()
}
document.addEventListener('mousedown', e => {
  if (!e.target.closest('.pop') && !e.target.closest('#colorBtn,#hlBtn,#strokeBtn,#exportBtn,#sizeMenuBtn')) closePops()
})
document.addEventListener('keydown', e => { if (e.key === 'Escape') closePops() })
$('bar').addEventListener('scroll', closePops)

/* ---------- 확인 창, 알림 ---------- */
let askFn = null
function ask(title, text, fn, yes = '지우기') {
  $('askTitle').textContent = title
  $('askText').textContent = text
  $('askYes').hidden = !fn
  $('askYes').textContent = yes
  $('askNo').textContent = fn ? '취소' : '닫기'
  askFn = fn
  $('askModal').hidden = false
  $('askNo').focus()
}
$('askNo').onclick = () => { $('askModal').hidden = true; askFn = null }
$('askYes').onclick = async () => { $('askModal').hidden = true; const f = askFn; askFn = null; if (f) await f() }
$('askModal').addEventListener('keydown', e => { if (e.key === 'Escape') $('askNo').click() })

let toastT
function toast(t, action) {
  const el = $('toast')
  el.textContent = t
  if (action) {
    const b = document.createElement('button')
    b.textContent = action.label
    b.onclick = () => { el.hidden = true; action.run() }
    el.appendChild(b)
  }
  el.hidden = false
  clearTimeout(toastT)
  toastT = setTimeout(() => el.hidden = true, action ? 10000 : 3200)
}

/* ---------- 사이드바(좁은 화면) ---------- */
function closeDrawer() { $('app').classList.remove('open') }
$('menuBtn').onclick = () => $('app').classList.add('open')
$('scrim').onclick = closeDrawer

/* ---------- 파일 열기 ---------- */
$('openFile').onclick = () => $('fileIn').click()
$('fileIn').onchange = async e => {
  const f = e.target.files[0]
  e.target.value = ''
  if (f) await openTextFile(f)
}

async function openTextFile(file) {
  if (saveTimer) await flushSave()
  const name = file.name
  const ext = (name.split('.').pop() || '').toLowerCase()
  if (['ttf', 'otf', 'woff', 'woff2'].includes(ext)) return addFontFile(file)
  if (!['md', 'markdown', 'txt'].includes(ext)) return toast('txt나 md 파일을 열 수 있습니다.')
  const text = await file.text()
  let title = name.replace(/\.[^.]+$/, '')
  let json, meta = null
  if (ext === 'txt') {
    json = txtToDoc(text)
  } else {
    // 이 앱이 드라이브에 저장한 md면 맨 위 머리말에서 제목·글꼴·종이를 읽는다
    const parsed = parseFrontMatter(text)
    if (parsed.meta.title) title = parsed.meta.title
    meta = metaFromFront(parsed.meta)
    json = mdToJson(parsed.body)
  }
  const d = await createDoc(title, json)
  if (meta) { d.meta = meta; applyDocMeta(); applyPaper(); await put('docs', d) }
  toast(`“${name}”을 새 문서로 열었습니다.`)
}

function txtToDoc(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  return { type: 'doc', content: lines.map(l => l ? { type: 'paragraph', content: [{ type: 'text', text: l }] } : { type: 'paragraph' }) }
}

// 끌어다 놓기
let dragN = 0
addEventListener('dragenter', e => { if (e.dataTransfer?.types?.includes('Files')) { dragN++; $('drop').hidden = false } })
addEventListener('dragleave', () => { if (--dragN <= 0) { dragN = 0; $('drop').hidden = true } })
addEventListener('dragover', e => { if (e.dataTransfer?.types?.includes('Files')) e.preventDefault() })
addEventListener('drop', async e => {
  if (!e.dataTransfer?.files?.length) return
  e.preventDefault()
  dragN = 0; $('drop').hidden = true
  for (const f of e.dataTransfer.files) await openTextFile(f)
})

/* ---------- 내보내기 ---------- */
const td = new TurndownService({ headingStyle: 'atx', bulletListMarker: '-', codeBlockStyle: 'fenced', emDelimiter: '*', hr: '---' })
const baseEscape = td.escape.bind(td)
td.escape = s => baseEscape(s).replace(/</g, '&lt;')
td.addRule('ruby', {
  filter: 'ruby',
  replacement: (c, n) => {
    const k = n.cloneNode(true)
    const rt = [...k.querySelectorAll('rt')].map(r => r.textContent).join('')
    k.querySelectorAll('rt,rp').forEach(x => x.remove())
    return `<ruby>${esc(k.textContent)}<rt>${esc(rt)}</rt></ruby>`
  }
})
td.addRule('underline', { filter: 'u', replacement: c => c ? `<u>${c}</u>` : '' })
td.addRule('bgColor', {
  filter: 'mark',
  replacement: (c, n) => {
    if (!c) return ''
    if (n.dataset.grad) return `<mark style="${esc(n.getAttribute('style') || '')}" data-grad="${esc(n.dataset.grad)}">${c}</mark>`
    const bg = n.getAttribute('data-color') || n.style.backgroundColor
    return bg ? `<mark style="background-color: ${esc(bg)}">${c}</mark>` : `<mark>${c}</mark>`
  }
})
td.addRule('strike', { filter: ['s', 'del', 'strike'], replacement: c => c ? `~~${c}~~` : '' })
td.addRule('styledSpan', {
  filter: n => n.nodeName === 'SPAN' && n.getAttribute('style'),
  replacement: (c, n) => c ? `<span style="${esc(n.getAttribute('style'))}"${['grad', 'stroke'].map(k => n.dataset[k] ? ` data-${k}="${esc(n.dataset[k])}"` : '').join('')}>${c}</span>` : ''
})
td.addRule('emptyP', {
  filter: n => n.nodeName === 'P' && !n.textContent && !n.querySelector('ruby'),
  replacement: () => '\n\n<p></p>\n\n'
})
td.addRule('alignedBlock', {
  filter: n => /^(P|H[1-6])$/.test(n.nodeName) && /text-align/.test(n.getAttribute('style') || ''),
  replacement: (c, n) => '\n\n' + n.outerHTML + '\n\n'
})

const htmlToMd = html => td.turndown(html).replace(/\n{3,}/g, '\n\n') + '\n'
function toMarkdown() { return htmlToMd(editor.getHTML()) }

/* ---------- md 변환 (화면에 열지 않은 문서용) ----------
   화면 편집기와 같은 확장을 가진 보이지 않는 편집기로 JSON ↔ md를 바꾼다. */
let conv = null
const convEditor = () => conv || (conv = new Editor({ extensions: EXTENSIONS(), content: '' }))
function jsonToMd(json) { const c = convEditor(); c.commands.setContent(json, false); return htmlToMd(c.getHTML()) }
function jsonToText(json) { const c = convEditor(); c.commands.setContent(json, false); return c.getText({ blockSeparator: '\n' }) }
function mdToJson(md) { const c = convEditor(); c.commands.setContent(marked.parse(md, { gfm: true, breaks: false }), false); return c.getJSON() }

// 머리말: 파일 맨 위 '---' 사이의 '이름: 값' 줄. 값은 JSON으로 적어 따옴표·특수문자가 깨지지 않게 한다.
const FRONT_KEYS = ['arId', 'title', 'font', 'size', 'paper', 'updated']
function buildFrontMatter(meta) {
  return '---\n' + FRONT_KEYS.filter(k => meta[k] !== undefined).map(k => `${k}: ${JSON.stringify(meta[k])}`).join('\n') + '\n---\n\n'
}
function parseFrontMatter(text) {
  const t = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const m = t.match(/^---\n([\s\S]*?)\n---\n?/)
  if (!m) return { meta: {}, body: t }
  const meta = {}
  for (const line of m[1].split('\n')) {
    const i = line.indexOf(':')
    if (i < 1) continue
    const k = line.slice(0, i).trim(), v = line.slice(i + 1).trim()
    try { meta[k] = JSON.parse(v) } catch { meta[k] = v }
  }
  return { meta, body: t.slice(m[0].length).replace(/^\n/, '') }
}
function metaFromFront(fm) {
  return {
    font: typeof fm.font === 'string' && fm.font ? fm.font : DEFAULT_FONT,
    size: Number(fm.size) >= 6 && Number(fm.size) <= 200 ? Number(fm.size) : 17,
    paper: fm.paper && typeof fm.paper === 'object' ? fm.paper : { type: 'theme' }
  }
}
function toText() { return editor.getText({ blockSeparator: '\n' }) + '\n' }

function fileBase() {
  const t = ($('title').value.trim() || firstLine(editor.getJSON()) || '메모').slice(0, 60)
  return t.replace(/[^\p{L}\p{N} ._-]/gu, '').replace(/\s+/g, ' ').trim() || '메모'
}

$('exportBtn').onclick = () => togglePop('exportPop', $('exportBtn'))
$('exportPop').addEventListener('click', async e => {
  const b = e.target.closest('[data-exp]')
  if (!b) return
  closePops()
  const kind = b.dataset.exp
  if (saveTimer) await flushSave()
  try {
    if (kind === 'md') await saveFile(fileBase() + '.md', toMarkdown())
    else if (kind === 'txt') await saveFile(fileBase() + '.txt', toText())
    else if (kind === 'png') await exportPng()
    else if (kind === 'pdf') await exportPdf()
  } catch (err) {
    console.error(err)
    toast('내보내지 못했습니다. ' + (err?.message || ''))
  }
})

// 파일 저장: 아이폰·아이패드에서는 공유 시트('파일에 저장' 등)를, 그 밖에서는 일반 다운로드를 쓴다.
// 공유 시트는 누른 직후에만 열 수 있어서, 만드는 데 시간이 걸려 막히면 알림의 버튼으로 다시 열게 한다.
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
const MIME_OF = { md: 'text/markdown', txt: 'text/plain', png: 'image/png', pdf: 'application/pdf', json: 'application/json' }
async function saveFile(name, data) {
  const ext = name.split('.').pop()
  const blob = data instanceof Blob ? data : new Blob([data], { type: MIME_OF[ext] || 'application/octet-stream' })
  if (isIOS && navigator.canShare) {
    const file = new File([blob], name, { type: blob.type || MIME_OF[ext] })
    if (navigator.canShare({ files: [file] })) {
      const share = async () => {
        try { await navigator.share({ files: [file] }); return true }
        catch (e) { if (e?.name === 'AbortError') { toast('저장을 취소했습니다.'); return true } return false }
      }
      if (await share()) return
      return toast(`“${name}” 파일이 준비됐습니다.`, { label: '저장하기', run: share })
    }
  }
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(a.href), 4000)
  toast(`“${name}” 파일을 저장했습니다.`)
}

// 내보내기용 종이: A4 폭(794px)에 문서 서식을 그대로 입힌다
const A4 = { w: 794, h: 1123, pad: 72 }
function makeSheet(html) {
  const s = document.createElement('div')
  s.className = 'doc'
  const paper = paperColor(cur.meta)
  s.style.cssText = `position:fixed;left:-20000px;top:0;width:${A4.w}px;padding:${A4.pad}px;background:${paper};box-sizing:border-box`
  s.style.setProperty('--doc-font', fontCss(cur.meta.font || DEFAULT_FONT))
  s.style.setProperty('--doc-size', (cur.meta.size || 17) + 'px')
  s.innerHTML = html
  // 화면에서처럼 어두운 종이에서는 안 보이는 글자색을 보정한다 (내보내는 그림에만 적용)
  fixSheetColors(s, paper)
  if (s.querySelector('[data-grad][data-stroke]')) s.appendChild(outlineDefs.cloneNode(true))
  document.body.appendChild(s)
  return s
}

let pretendardData = null
async function fontEmbedCSS(htmlUsed) {
  const parts = []
  if (!pretendardData) {
    try {
      const b = await (await fetch('fonts/PretendardVariable.woff2')).arrayBuffer()
      pretendardData = 'data:font/woff2;base64,' + toB64(b)
    } catch { pretendardData = '' }
  }
  if (pretendardData) parts.push(`@font-face{font-family:"Pretendard";src:url(${pretendardData}) format("woff2");font-weight:45 920}`)
  const used = (cur.meta.font || '') + ' ' + htmlUsed
  for (const f of fonts) if (used.includes(f.family)) parts.push(`@font-face{font-family:${fontCss(f.family)};src:url(${f.dataUrl})}`)
  return parts.join('\n')
}

async function render(node, ratio) {
  await document.fonts.ready
  return toCanvas(node, {
    pixelRatio: ratio, backgroundColor: paperColor(cur.meta), cacheBust: false,
    fontEmbedCSS: await fontEmbedCSS(node.innerHTML),
    // 화면 밖에 둔 종이를 원래 자리로 돌려서 그린다
    style: { position: 'static', left: '0', top: '0', margin: '0' }
  })
}

async function exportPng() {
  toast('이미지를 만드는 중입니다.')
  const s = makeSheet(editor.getHTML())
  try {
    const h = s.offsetHeight
    // 아이패드 사파리의 캔버스 크기 한도(약 1,600만 화소)를 넘지 않게 배율을 낮춘다
    const ratio = Math.max(0.5, Math.min(2, Math.sqrt(16e6 / (A4.w * h))))
    const canvas = await render(s, ratio)
    const blob = await new Promise(r => canvas.toBlob(r, 'image/png'))
    await saveFile(fileBase() + '.png', blob)
  } finally { s.remove() }
}

// 블록 단위로 끊어 A4 쪽을 나눈다. 한 쪽보다 긴 블록은 그 쪽 아래가 잘린다.
function paginate(sheet) {
  const avail = A4.h - A4.pad * 2
  const kids = [...sheet.children]
  const pages = []
  let page = [], start = null
  for (const k of kids) {
    const top = k.offsetTop
    const cs = getComputedStyle(k)
    const bottom = top + k.offsetHeight + parseFloat(cs.marginBottom || 0)
    if (start === null) start = top - parseFloat(cs.marginTop || 0)
    if (page.length && bottom - start > avail) {
      pages.push(page)
      page = []
      start = top
    }
    page.push(k)
  }
  if (page.length) pages.push(page)
  return pages
}

async function exportPdf() {
  toast('PDF를 만드는 중입니다.')
  const measure = makeSheet(editor.getHTML())
  const pages = paginate(measure).map(p => p.map(k => k.outerHTML))
  measure.remove()
  const pdf = new jsPDF({ unit: 'pt', format: 'a4', compress: true })
  const pw = pdf.internal.pageSize.getWidth(), ph = pdf.internal.pageSize.getHeight()
  for (let i = 0; i < pages.length; i++) {
    const s = makeSheet(pages[i].join(''))
    s.style.height = A4.h + 'px'
    s.style.overflow = 'hidden'
    const first = s.firstElementChild
    if (first) first.style.marginTop = '0'
    try {
      const canvas = await render(s, 2)
      if (i) pdf.addPage()
      pdf.addImage(canvas, 'PNG', 0, 0, pw, ph, undefined, 'FAST')
    } finally { s.remove() }
  }
  await saveFile(fileBase() + '.pdf', pdf.output('arraybuffer'))
}

/* ---------- 구글 드라이브 동기화 ----------
   문서는 'Akashic_Recorder' 폴더에 .md(맨 위 머리말에 제목·글꼴·종이)로, 글꼴은 그 안 'fonts' 폴더에 둔다.
   각 문서에 sync = { fileId, version, hash }를 둔다. hash는 마지막으로 맞췄을 때의 파일 내용, version은 그때 드라이브의 판 번호.
   이 기기에서만 바뀌었으면 올리고, 드라이브에서만 바뀌었으면 받고, 둘 다 바뀌었으면 어느 쪽을 남길지 묻는다. */
const drive = new Drive()
const TOMB_KEY = 'akashic.tombstones.v1'
let tombs = []
try { tombs = JSON.parse(localStorage.getItem(TOMB_KEY) || '[]') || [] } catch { tombs = [] }
const saveTombs = () => { try { localStorage.setItem(TOMB_KEY, JSON.stringify(tombs)) } catch {} }
function addTomb(t) { tombs.push(t); saveTombs() }

function fnv(str) {
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) }
  return (h >>> 0).toString(36)
}
const driveName = s => (s || '제목 없음').replace(/[\\/:*?"<>|\n\r]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || '제목 없음'
// 드라이브에 올릴 파일 내용. 비교용 hash에서는 수정 시각을 뺀다(내용이 같으면 같은 hash).
function docFile(d) {
  const body = jsonToMd(d.json)
  const base = { arId: d.id, title: d.title || '', font: d.meta?.font || DEFAULT_FONT, size: d.meta?.size || 17, paper: d.meta?.paper || { type: 'theme' } }
  return { text: buildFrontMatter({ ...base, updated: new Date(d.updated || Date.now()).toISOString() }) + body, hash: fnv(buildFrontMatter(base) + body) }
}
function docFromText(text, fallback = {}) {
  const { meta, body } = parseFrontMatter(text)
  return {
    id: typeof meta.arId === 'string' && meta.arId ? meta.arId : (fallback.id || uid()),
    title: typeof meta.title === 'string' ? meta.title : (fallback.title || ''),
    json: mdToJson(body),
    meta: metaFromFront(meta),
    updated: Date.parse(meta.updated) || Date.now()
  }
}

let syncing = false, syncAgain = false, syncTimer = null, lastSync = 0, syncError = ''
function scheduleSync(ms = 4000) {
  if (!drive.connected) return renderDrive()
  clearTimeout(syncTimer)
  syncTimer = setTimeout(() => runSync(), ms)
}

async function runSync({ manual = false } = {}) {
  if (!drive.connected) { renderDrive(); return }
  if (!navigator.onLine) { syncError = '인터넷 연결 없음'; renderDrive(); return }
  if (syncing) { syncAgain = true; return }
  syncing = true; syncError = ''
  renderDrive()
  try {
    if (saveTimer) await flushSave()
    const st = await drive.state()
    const { root, fonts: fontDir } = st.folders
    // 1) 이 기기에서 지운 것을 드라이브 휴지통으로
    for (const t of [...tombs]) { await drive.trash(t.fileId); tombs = tombs.filter(x => x !== t); saveTombs() }
    // 2) 문서
    const remote = st.docs || []
    const byId = new Map(remote.map(f => [f.appProperties?.arId, f]))
    const seen = new Set()
    for (const d of [...docs]) {
      if (d.sample && !d.sync) continue
      const r = byId.get(d.id) || remote.find(f => f.id === d.sync?.fileId)
      const local = docFile(d)
      if (!r) {
        if (d.sync?.fileId && local.hash === d.sync.hash) { await dropLocalDoc(d); continue } // 다른 기기에서 지움
        await pushDoc(d, local, null, root)
        continue
      }
      seen.add(r.id)
      const localChanged = local.hash !== d.sync?.hash
      const remoteChanged = r.version !== d.sync?.version || r.id !== d.sync?.fileId
      if (!localChanged && !remoteChanged) {
        if (r.name !== driveName(d.title) + '.md') await pushDoc(d, local, r.id, root)
        continue
      }
      if (localChanged && !remoteChanged) { await pushDoc(d, local, r.id, root); continue }
      const text = await drive.text(r.id)
      const incoming = docFromText(text, { id: d.id, title: d.title })
      const incomingHash = docFile({ ...incoming, id: d.id }).hash
      if (!localChanged || incomingHash === local.hash) { await pullDoc(d, incoming, r); continue }
      const choice = await askConflict(d, incoming, r)
      if (choice === 'local') await pushDoc(d, local, r.id, root)
      else if (choice === 'remote') await pullDoc(d, incoming, r)
      else {
        // 둘 다: 드라이브 판은 새 문서로 따로 두고, 이 기기 판을 원래 파일에 올린다
        const copy = { ...incoming, id: uid(), title: (incoming.title || docName(d)) + ' (드라이브 판)', updated: Date.now() }
        docs.push(copy); await put('docs', copy)
        await pushDoc(d, docFile(d), r.id, root)
        await pushDoc(copy, docFile(copy), null, root)
      }
    }
    // 3) 드라이브에만 있는 문서 받기
    for (const r of remote) {
      if (seen.has(r.id) || docs.some(d => d.sync?.fileId === r.id)) continue
      const incoming = docFromText(await drive.text(r.id), { id: r.appProperties?.arId })
      if (docs.some(d => d.id === incoming.id)) incoming.id = uid()
      docs.push(incoming)
      await pullDoc(incoming, incoming, r)
    }
    // 4) 글꼴
    await syncFonts(fontDir, st.fonts || [])
    lastSync = Date.now()
    renderDocs()
  } catch (e) {
    console.error(e)
    syncError = e.message || '드라이브와 맞추지 못했습니다'
    if (manual || e.code === 'secret') toast('드라이브와 맞추지 못했습니다. ' + (e.message || ''))
  } finally {
    syncing = false
    renderDrive()
    if (syncAgain) { syncAgain = false; scheduleSync(800) }
  }
}

async function pushDoc(d, local, fileId, root) {
  const r = await drive.upload({ fileId, name: driveName(d.title) + '.md', parent: root, mime: 'text/markdown', appProperties: { kind: 'doc', arId: d.id }, data: local.text })
  d.sync = { fileId: r.id, version: r.version, hash: local.hash }
  await put('docs', d)
}
async function pullDoc(d, incoming, r) {
  // 화면에 열린 문서를 지금 치고 있으면 이번에는 건너뛰고 다음에 맞춘다
  if (d === cur && saveTimer) { syncAgain = true; return }
  d.title = incoming.title; d.json = incoming.json; d.meta = incoming.meta; d.updated = incoming.updated
  d.sync = { fileId: r.id, version: r.version, hash: docFile(d).hash }
  await put('docs', d)
  if (d === cur) {
    loading = true
    editor.commands.setContent(d.json, false)
    loading = false
    resetHistory()
    $('title').value = d.title || ''
    applyDocMeta(); applyPaper(); syncBar()
  }
}
async function dropLocalDoc(d) {
  await remove('docs', d.id)
  docs = docs.filter(v => v !== d)
  if (cur === d) { cur = null; docs.length ? openDoc(docs[0]) : await createDoc() }
}

async function syncFonts(fontDir, remote) {
  const byId = new Map(remote.map(f => [f.appProperties?.arId, f]))
  for (const f of [...fonts]) {
    const r = byId.get(f.id)
    if (r) { if (f.sync?.fileId !== r.id) { f.sync = { fileId: r.id }; await put('fonts', f) } continue }
    if (f.sync?.fileId) { // 다른 기기에서 지움
      await remove('fonts', f.id); fonts = fonts.filter(v => v !== f); continue
    }
    const blob = await (await fetch(f.dataUrl)).blob()
    const ext = (f.file || '').split('.').pop().toLowerCase()
    const res = await drive.upload({ name: f.file || `${f.family}.${ext || 'ttf'}`, parent: fontDir, mime: blob.type || MIME[ext] || 'application/octet-stream', appProperties: { kind: 'font', arId: f.id, family: f.family }, data: blob })
    f.sync = { fileId: res.id }
    await put('fonts', f)
  }
  for (const r of remote) {
    if (fonts.some(f => f.id === r.appProperties?.arId)) continue
    const blob = await drive.blob(r.id)
    const ext = (r.name.split('.').pop() || '').toLowerCase()
    const dataUrl = await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = rej; fr.readAsDataURL(blob) })
    const fixed = dataUrl.replace(/^data:[^;]*;/, `data:${MIME[ext] || 'font/ttf'};`)
    const f = { id: r.appProperties.arId, family: r.appProperties.family || r.name.replace(/\.[^.]+$/, ''), file: r.name, dataUrl: fixed, sync: { fileId: r.id } }
    fonts.push(f)
    await put('fonts', f)
  }
  renderFonts()
}

// 두 곳에서 따로 고친 문서: 어느 쪽을 남길지 고른다 ('local' | 'remote' | 'both')
function askConflict(d, incoming, r) {
  return new Promise(resolve => {
    const fmt = t => new Date(t).toLocaleString('ko-KR', { month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' })
    const preview = json => { const t = jsonToText(json).trim(); return t.length > 600 ? t.slice(0, 600) + '…' : (t || '(빈 문서)') }
    $('cfTitle').textContent = `“${docName(d)}”이 두 곳에서 따로 고쳐졌습니다`
    $('cfLocalTime').textContent = fmt(d.updated) + ' 수정'
    $('cfRemoteTime').textContent = fmt(Date.parse(r.modifiedTime) || incoming.updated) + ' 수정'
    $('cfLocalText').textContent = preview(d.json)
    $('cfRemoteText').textContent = preview(incoming.json)
    $('conflictModal').hidden = false
    const done = v => { $('conflictModal').hidden = true; for (const id of ['cfKeepLocal', 'cfKeepRemote', 'cfKeepBoth']) $(id).onclick = null; resolve(v) }
    $('cfKeepLocal').onclick = () => done('local')
    $('cfKeepRemote').onclick = () => done('remote')
    $('cfKeepBoth').onclick = () => done('both')
    $('cfKeepBoth').focus()
  })
}

function renderDrive() {
  const on = drive.connected
  $('driveConnect').hidden = on
  $('driveSync').hidden = !on
  $('driveCode').hidden = !on
  $('driveOff').hidden = !on
  const t = lastSync ? new Date(lastSync).toLocaleTimeString('ko-KR', { hour: 'numeric', minute: '2-digit' }) : ''
  const msg = syncing ? '드라이브와 맞추는 중'
    : !on ? '연결하면 문서와 글꼴이 개인 구글 드라이브의 Akashic_Recorder 폴더에 저장되고, 기기끼리 자동으로 맞춰집니다.'
    : syncError ? `맞추지 못함: ${syncError}`
    : t ? `${t}에 드라이브와 맞춤` : '연결됨'
  $('driveState').textContent = msg
  $('driveBadge').textContent = syncing ? '· 드라이브 맞추는 중' : (on && lastSync && !syncError ? '· 드라이브 반영됨' : '')
}

// 연결 설정 창: 처음 설정(스크립트 코드 붙여 넣기 → 웹 앱 주소) 또는 다른 기기의 연결 코드 붙여 넣기
function setBridgeTab(t) {
  $('bmTabNew').setAttribute('aria-selected', String(t === 'new'))
  $('bmTabCode').setAttribute('aria-selected', String(t === 'code'))
  $('bmNewPane').hidden = t !== 'new'
  $('bmCodePane').hidden = t !== 'code'
  $('bridgeModal').dataset.tab = t
}
$('driveConnect').onclick = () => {
  $('bmScript').value = scriptCode(pendingSecret())
  $('bmUrl').value = ''
  $('bmCodeIn').value = ''
  $('bmMsg').textContent = ''
  setBridgeTab('new')
  $('bridgeModal').hidden = false
}
$('bmTabNew').onclick = () => setBridgeTab('new')
$('bmTabCode').onclick = () => setBridgeTab('code')
$('bmCancel').onclick = () => { $('bridgeModal').hidden = true }
$('bridgeModal').addEventListener('keydown', e => { if (e.key === 'Escape') $('bmCancel').click() })
$('bmCopyScript').onclick = async () => {
  try { await navigator.clipboard.writeText($('bmScript').value); toast('스크립트 코드를 복사했습니다.') }
  catch { $('bmScript').select(); toast('복사가 막혀 있습니다. 코드 칸을 길게 눌러 직접 복사해 주세요.') }
}
$('bmConnect').onclick = async () => {
  let cfg
  if ($('bridgeModal').dataset.tab === 'code') {
    cfg = decodeLinkCode($('bmCodeIn').value)
    if (!cfg) return ($('bmMsg').textContent = '연결 코드 형식이 맞지 않습니다. AR1. 로 시작하는 코드 전체를 붙여 넣어 주세요.')
  } else {
    const url = $('bmUrl').value.trim()
    if (!validBridgeUrl(url)) return ($('bmMsg').textContent = '웹 앱 주소는 https://script.google.com/macros/s/… 로 시작하고 /exec 로 끝나야 합니다.')
    cfg = { url, secret: pendingSecret() }
  }
  $('bmMsg').textContent = '연결을 확인하는 중입니다…'
  $('bmConnect').disabled = true
  try {
    await drive.connect(cfg)
    $('bridgeModal').hidden = true
    toast('드라이브에 연결했습니다.')
    renderDrive()
    await runSync({ manual: true })
  } catch (e) {
    $('bmMsg').textContent = e.message || '연결하지 못했습니다.'
  } finally { $('bmConnect').disabled = false }
}
$('driveCode').onclick = async () => {
  const code = drive.linkCode
  try { await navigator.clipboard.writeText(code); toast('다른 기기 연결 코드를 복사했습니다. 남에게 보내지 마세요.') }
  catch { ask('다른 기기 연결 코드', code, null) }
}
$('driveSync').onclick = () => runSync({ manual: true })
$('driveOff').onclick = () => ask('이 기기의 드라이브 연결을 끊을까요?', '이 기기의 문서와 드라이브의 파일은 그대로 남습니다. 다시 연결하려면 연결 코드가 필요합니다.', async () => {
  drive.disconnect(); lastSync = 0; renderDrive()
})
addEventListener('online', () => scheduleSync(1000))
document.addEventListener('visibilitychange', () => { if (!document.hidden) scheduleSync(1500) })

/* ---------- 시작 ---------- */
async function start() {
  idb = await openDB()
  if (!idb) setTimeout(() => toast('이 브라우저에서는 문서를 저장할 수 없어 창을 닫으면 사라집니다.'), 600)
  ;[docs, fonts] = await Promise.all([getAll('docs'), getAll('fonts')])
  docs.forEach(d => { d.meta ||= { font: DEFAULT_FONT, size: 17 }; d.meta.paper ||= { type: 'theme' } })
  applyMode()
  renderFonts()
  renderSwatches()
  sortDocs()
  if (!docs.length) {
    const d = newDocObj('첫 메모', sampleDoc())
    d.sample = true  // 손대지 않은 예시 문서는 드라이브에 올리지 않는다
    docs.push(d)
    await put('docs', d)
  }
  openDoc(docs[0])
  renderDrive()
  if (drive.connected) runSync()
}

addEventListener('pagehide', () => { if (saveTimer) flushSave() })
document.addEventListener('visibilitychange', () => { if (document.hidden && saveTimer) flushSave() })

start()

/* ---------- 앱 설치·오프라인 (서비스 워커) ---------- */
// 새 버전이 설치되면 치던 내용을 먼저 저장하고 한 번만 다시 불러온다.
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  const hadController = !!navigator.serviceWorker.controller
  let reloading = false
  navigator.serviceWorker.addEventListener('controllerchange', async () => {
    if (!hadController || reloading) return
    reloading = true
    if (saveTimer) await flushSave()
    location.reload()
  })
  navigator.serviceWorker.register('./sw.js').catch(err => console.warn('서비스 워커 등록 실패', err))
}
