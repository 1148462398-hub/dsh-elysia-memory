/**
 * DSH-elysia / client.js
 *
 * 客户端半边：左侧边栏「DSH-elysia」页签 + 主面板。三个视图：
 *   记忆 —— 各分区（含 docs）的查看 / 区内搜索 / 编辑 / 保存
 *   设置 —— 质疑度、注入档位、存储位置、流水 TTL、维护动作
 *   索引 —— 关键词索引 / 归档 / 方法库的统计
 *
 * 数据全部走宿主侧 webui.js 暴露的同源 HTTP 接口。
 * 这个文件是 **经典脚本**（不是 ESM），由 module loader 用
 * window.__ModuleLoader__.load({ id, factory }) 注册；不依赖任何 @deepseek-ai/* 包。
 */

window.__ModuleLoader__.load({
  id: 'dsh-elysia-memory',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement

    const PLUGIN_ID = 'dsh-elysia-memory'
    const API = '/dsh-shared-memory'
    const PANEL_LABEL = 'DSH-elysia'

    const SECTION_TITLES = {
      persona: '人设',
      requirements: '要求',
      corrections: '指正',
      lessons: '教训',
      methods: '方法',
      methodbook: '方法库',
      requests: '请求',
      sessions: '会话',
      docs: '文档'
    }
    const SECTION_ORDER = [
      'persona',
      'requirements',
      'corrections',
      'lessons',
      'methods',
      'methodbook',
      'requests',
      'sessions',
      'docs'
    ]
    /* 每个分区是干什么的——统计页把它显示在筛选旁边，省得看不懂 */
    const SECTION_HINTS = {
      persona: '人设提示词，我每次开口前都要读的一段。',
      requirements: '你说过、要我长期记住的要求和偏好。',
      corrections: '你纠正过我的地方，我记着不再犯。',
      lessons: '我自己踩过的坑和教训。',
      methods: '试出来更好用的做法。',
      methodbook: '质疑度和「最佳方法」索引。',
      requests: '你每次让我做的事，插件自动记的流水。',
      sessions: '每次开/恢复会话的时间地点，纯自动。',
      docs: '我导入进来的长文档，只进检索、不进上下文。'
    }

    /* 统计页的快速分组：自动流水（requests/sessions）整个不进统计，所以这里只有非流水分组 */
    const SECTION_GROUPS = [
      {
        id: 'notable',
        label: '值得记的',
        keys: ['persona', 'requirements', 'corrections', 'lessons', 'methods'],
        hint: '值得记的：人设、要求、指正、教训、方法——这些是我真该记住的。'
      },
      {
        id: 'docs',
        label: '文档',
        keys: ['docs', 'methodbook'],
        hint: '文档与方法库：导入进来的长文档，加上质疑度/最佳方法索引。'
      }
    ]

    /* 自动流水分区：统计口径里一律排除（后端已排除，前端再兜一层，老接口也不漏） */
    const FLOW_SECTIONS = ['requests', 'sessions']

    /*
     * 「整段铺进提示词」的那几块正文（stats.texts[].id）。
     * 目前只有 identity / persona，以后可能增加，所以只做映射、不写死列表：
     * 认不出来的 id 直接显示 id 本身。
     */
    const TEXT_TITLES = {
      identity: '自我记忆（记忆包）',
      persona: '人设'
    }

    const PROFILES = [
      { id: 'lean', label: '省 token', hint: '预算 ×0.55，每区 5 条' },
      { id: 'standard', label: '标准', hint: '预算 ×1，每区 8 条' },
      { id: 'rich', label: '详尽', hint: '预算 ×1.7，每区 14 条' }
    ]

    const C = {
      dim: 'rgba(127,127,127,0.85)',
      line: 'rgba(127,127,127,0.32)',
      soft: 'rgba(127,127,127,0.12)',
      acc: 'rgba(91,140,255,0.95)',
      ok: 'rgba(62,207,142,0.95)',
      warn: 'rgba(245,165,36,0.95)'
    }

    const S = {
      root: {
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minHeight: 0,
        color: 'inherit',
        font: '13px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif'
      },
      head: {
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        flexWrap: 'wrap',
        padding: '10px 14px',
        borderBottom: `1px solid ${C.line}`
      },
      title: { fontSize: 14, fontWeight: 600, margin: 0 },
      pill: (tone) => ({
        fontSize: 11,
        padding: '1px 8px',
        border: `1px solid ${tone === 'ok' ? 'rgba(62,207,142,0.45)' : tone === 'warn' ? 'rgba(245,165,36,0.45)' : C.line}`,
        borderRadius: 999,
        color: tone === 'ok' ? C.ok : tone === 'warn' ? C.warn : C.dim,
        whiteSpace: 'nowrap'
      }),
      tabs: { display: 'flex', gap: 4, padding: '8px 14px 0', borderBottom: `1px solid ${C.line}` },
      tab: (on) => ({
        padding: '6px 14px',
        border: 0,
        borderBottom: `2px solid ${on ? C.acc : 'transparent'}`,
        background: 'transparent',
        color: on ? 'inherit' : C.dim,
        cursor: 'pointer',
        font: 'inherit',
        fontWeight: on ? 600 : 400
      }),
      body: { display: 'flex', flex: 1, minHeight: 0 },
      nav: {
        width: 128,
        flex: '0 0 auto',
        borderRight: `1px solid ${C.line}`,
        padding: '8px 6px',
        overflowY: 'auto'
      },
      navItem: (on) => ({
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 6,
        width: '100%',
        padding: '6px 8px',
        marginBottom: 2,
        border: `1px solid ${on ? C.acc : 'transparent'}`,
        borderRadius: 7,
        background: on ? C.soft : 'transparent',
        color: 'inherit',
        cursor: 'pointer',
        font: 'inherit',
        textAlign: 'left'
      }),
      count: { fontSize: 11, color: C.dim },
      main: {
        flex: 1,
        minWidth: 0,
        display: 'flex',
        flexDirection: 'column',
        padding: '10px 14px',
        gap: 8,
        minHeight: 0,
        overflowY: 'auto'
      },
      toolbar: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' },
      input: {
        flex: 1,
        minWidth: 120,
        padding: '5px 9px',
        border: `1px solid ${C.line}`,
        borderRadius: 7,
        background: 'transparent',
        color: 'inherit',
        font: 'inherit'
      },
      num: {
        width: 62,
        padding: '4px 8px',
        border: `1px solid ${C.line}`,
        borderRadius: 7,
        background: 'transparent',
        color: 'inherit',
        font: 'inherit'
      },
      mono: {
        flex: 1,
        minWidth: 180,
        padding: '5px 9px',
        border: `1px solid ${C.line}`,
        borderRadius: 7,
        background: 'transparent',
        color: 'inherit',
        font: '11.5px/1.4 ui-monospace,SFMono-Regular,Consolas,monospace'
      },
      btn: (primary) => ({
        padding: '5px 12px',
        border: primary ? '1px solid transparent' : `1px solid ${C.line}`,
        borderRadius: 7,
        background: primary ? C.acc : 'transparent',
        color: primary ? '#fff' : 'inherit',
        cursor: 'pointer',
        font: 'inherit',
        whiteSpace: 'nowrap'
      }),
      editor: {
        flex: 1,
        minHeight: 180,
        width: '100%',
        resize: 'vertical',
        padding: '10px 12px',
        border: `1px solid ${C.line}`,
        borderRadius: 9,
        background: 'rgba(0,0,0,0.12)',
        color: 'inherit',
        font: '12.5px/1.7 ui-monospace,SFMono-Regular,Consolas,monospace'
      },
      card: { border: `1px solid ${C.line}`, borderRadius: 10, padding: '10px 12px', marginBottom: 10 },
      cardTitle: { fontSize: 12.5, fontWeight: 600, marginBottom: 6 },
      hint: { fontSize: 11.5, color: C.dim, lineHeight: 1.65 },
      row: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginTop: 6 },
      msg: { fontSize: 11.5, color: C.dim },
      grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(150px,1fr))', gap: 8 },
      stat: { border: `1px solid ${C.line}`, borderRadius: 8, padding: '8px 10px' },
      statLabel: { fontSize: 11, color: C.dim },
      statValue: { fontSize: 16, fontWeight: 600, lineHeight: 1.3 },
      path: { fontSize: 11, color: C.dim, wordBreak: 'break-all' },
      match: {
        listStyle: 'none',
        margin: '6px 0 0',
        padding: 0,
        maxHeight: 160,
        overflowY: 'auto',
        border: `1px solid ${C.line}`,
        borderRadius: 8
      },
      matchItem: { padding: '5px 9px', borderBottom: `1px solid ${C.line}`, fontSize: 12 },

      /* ---- 统计页（StatsView）专用 ---- */
      bars: {
        display: 'flex',
        alignItems: 'flex-end',
        gap: 2,
        height: 90,
        padding: '4px 0',
        borderBottom: `1px solid ${C.line}`
      },
      barWrap: {
        flex: '1 1 0',
        minWidth: 2,
        height: '100%',
        display: 'flex',
        alignItems: 'flex-end'
      },
      barFill: (on) => ({
        width: '100%',
        minHeight: 1,
        background: on ? C.acc : C.soft,
        borderRadius: '2px 2px 0 0'
      }),
      barLabels: { display: 'flex', gap: 2, marginTop: 3 },
      barLabel: {
        flex: '1 1 0',
        minWidth: 2,
        fontSize: 9,
        color: C.dim,
        textAlign: 'center',
        overflow: 'hidden',
        whiteSpace: 'nowrap'
      },
      tableRow: {
        display: 'grid',
        gridTemplateColumns: '56px 44px 44px 44px 58px 1fr',
        gap: 6,
        alignItems: 'center',
        padding: '4px 0',
        borderBottom: `1px solid ${C.line}`,
        fontSize: 11.5
      },
      tag: {
        fontSize: 10,
        padding: '0 6px',
        border: `1px solid ${C.line}`,
        borderRadius: 999,
        color: C.dim,
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis'
      },
      track: { height: 4, background: C.soft, borderRadius: 2, overflow: 'hidden' },
      trackFill: (pct) => ({
        width: Math.max(0, Math.min(100, Number(pct) || 0)) + '%',
        height: '100%',
        background: C.acc
      }),
      ellipsis: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },

      /* ---- 统计页 v2：chip / SVG 图表 / 条目卡 ---- */
      chip: (on) => ({
        fontSize: 11,
        padding: '2px 9px',
        borderRadius: 999,
        border: `1px solid ${on ? C.acc : C.line}`,
        background: on ? C.soft : 'transparent',
        color: on ? C.acc : 'inherit',
        cursor: 'pointer',
        whiteSpace: 'nowrap'
      }),
      select: {
        fontSize: 11,
        padding: '2px 6px',
        borderRadius: 6,
        border: `1px solid ${C.line}`,
        background: 'transparent',
        color: 'inherit',
        maxWidth: 150
      },
      chart: { display: 'block', width: '100%', height: 'auto' },
      chartBox: {
        marginTop: 6,
        padding: '6px 4px 0',
        border: `1px solid ${C.line}`,
        borderRadius: 8
      },
      legend: { display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 },
      legendRow: (on) => ({
        display: 'grid',
        gridTemplateColumns: '10px 1fr 52px 44px',
        gap: 6,
        alignItems: 'center',
        padding: '2px 5px',
        borderRadius: 6,
        fontSize: 11,
        background: on ? C.soft : 'transparent'
      }),
      dot: (color, opacity) => ({
        width: 8,
        height: 8,
        borderRadius: 999,
        background: color,
        opacity: opacity
      }),
      entryCard: {
        display: 'flex',
        flexDirection: 'column',
        gap: 3,
        padding: '8px 0',
        borderBottom: `1px solid ${C.line}`
      },
      entryText: { fontSize: 13, lineHeight: 1.55, whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
      entryNote: {
        fontSize: 11,
        lineHeight: 1.4,
        color: C.dim,
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word'
      },
      entryMeta: {
        display: 'flex',
        gap: 6,
        flexWrap: 'wrap',
        alignItems: 'center',
        fontSize: 10.5,
        color: C.dim
      },
      /* 「人设 / 自我记忆 的引用频率」卡：一行一个 text，底下挂 30 天迷你条 */
      textCard: {
        marginTop: 8,
        padding: '10px 12px',
        border: '1px solid ' + C.line,
        borderRadius: 8,
        background: C.soft
      },
      textHead: { display: 'flex', gap: 12, alignItems: 'flex-start' },
      textName: { fontSize: 13, fontWeight: 600, color: 'inherit' },
      textBig: { fontSize: 20, fontWeight: 700, lineHeight: 1.1, color: 'inherit' },
      textSide: { textAlign: 'right', whiteSpace: 'nowrap', minWidth: 108 },
      spark: { display: 'flex', alignItems: 'flex-end', gap: 2, height: 26, marginTop: 8 },
      sparkBar: { flex: 1, minWidth: 0, borderRadius: 1, background: C.line },
      sparkBarOn: { flex: 1, minWidth: 0, borderRadius: 1, background: C.acc }
    }

    function MemoryIcon(props) {
      const size = Number(props && props.size) || 18
      const active = Boolean(props && props.active)
      return h(
        'svg',
        {
          viewBox: '0 0 24 24',
          width: size,
          height: size,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: active ? 2 : 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          style: { display: 'block' }
        },
        h('path', { d: 'M4 6.5C4 5.1 5.6 4 7.5 4S11 5.1 11 6.5v11C11 16.1 9.4 15 7.5 15S4 16.1 4 17.5v-11Z' }),
        h('path', { d: 'M11 6.5C11 5.1 12.6 4 14.5 4S18 5.1 18 6.5v11c0 1.4-1.6 2.5-3.5 2.5S11 19.4 11 18' }),
        h('line', { x1: 20, y1: 8, x2: 20, y2: 16 })
      )
    }

    /* ---------------- 统计页的格式化小工具 ---------------- */

    function pad2(n) {
      const v = Number(n) || 0
      return (v < 10 ? '0' : '') + v
    }

    function fmtBytes(n) {
      const b = Number(n) || 0
      if (b < 1024) return b + ' B'
      if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB'
      return (b / 1024 / 1024).toFixed(2) + ' MB'
    }

    /* 整数千分位：61903 → '61,903'（字数用，别拿 fmtBytes 冒充字数） */
    function fmtNum(n) {
      const v = Math.round(Number(n) || 0)
      const s = String(Math.abs(v))
      let out = ''
      let count = 0
      for (let i = s.length - 1; i >= 0; i--) {
        out = s[i] + out
        count++
        if (count % 3 === 0 && i > 0) out = ',' + out
      }
      return (v < 0 ? '-' : '') + out
    }

    function fmtWhen(iso) {
      const s = String(iso || '')
      if (!s) return '从未'
      return s.slice(0, 16).replace('T', ' ')
    }

    /* 'YYYY-MM-DD' → 'MM-DD' */
    function fmtDay(date) {
      const s = String(date || '')
      return s.length >= 10 ? s.slice(5) : s
    }

    /* ISO 时间戳 → 'YYYY-MM-DD' */
    function fmtDate(iso) {
      const s = String(iso || '')
      return s.length >= 10 ? s.slice(0, 10) : s
    }

    function parseDay(date) {
      const m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(String(date || ''))
      if (!m) return null
      const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
      return isNaN(d.getTime()) ? null : d
    }

    function dayKeyOf(d) {
      return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
    }

    /*
     * 把 usage.days 补成连续 span 天（没记录的日子补 0），末位对齐「今天」。
     * 只画有数据的天会把时间轴骗住——所以必须按日历连续补。
     */
    function buildDailySeries(days, span) {
      const map = Object.create(null)
      let end = null
      const list = Array.isArray(days) ? days : []
      list.forEach((item) => {
        const d = parseDay(item && item.date)
        if (!d) return
        const key = dayKeyOf(d)
        map[key] = (map[key] || 0) + (Number(item && item.n) || 0)
        if (!end || d.getTime() > end.getTime()) end = d
      })
      const today = new Date()
      today.setHours(0, 0, 0, 0)
      if (!end || today.getTime() > end.getTime()) end = today
      const out = []
      for (let i = span - 1; i >= 0; i--) {
        const d = new Date(end.getTime() - i * 86400000)
        const key = dayKeyOf(d)
        out.push({ date: key, n: map[key] || 0 })
      }
      return out
    }

    /* 纵轴取整成 1/2/4/5/10/20/50/100… 这类好读的刻度 */
    function niceMax(n) {
      const v = Math.max(1, Math.ceil(Number(n) || 0))
      if (v <= 4) return 4
      const step = Math.pow(10, Math.floor(Math.log10(v)))
      const ratio = v / step
      const mult = ratio <= 1 ? 1 : ratio <= 2 ? 2 : ratio <= 5 ? 5 : 10
      return mult * step
    }

    const CHART = { w: 720, h: 180, l: 40, r: 10, t: 12, b: 24 }

    /* 近 30 天：SVG 面积折线（渐变填充 + 折线 + 每天一个圆点 + 每 7 天一个日期刻度） */
    function dailyTrendSvg(series) {
      const w = CHART.w
      const hh = CHART.h
      const left = CHART.l
      const right = CHART.r
      const top = CHART.t
      const bottom = CHART.b
      const iw = w - left - right
      const ih = hh - top - bottom
      const n = series.length
      const maxN = series.reduce((m, d) => Math.max(m, d.n), 0)
      const yMax = niceMax(maxN)
      const px = (i) => left + (n <= 1 ? iw / 2 : (i / (n - 1)) * iw)
      const py = (v) => top + ih - (Math.max(0, Math.min(v, yMax)) / yMax) * ih
      const baseY = top + ih
      const pts = series.map((d, i) => px(i) + ',' + py(d.n))
      const area =
        'M ' + px(0) + ' ' + baseY + ' L ' + pts.join(' L ') + ' L ' + px(n - 1) + ' ' + baseY + ' Z'
      const grid = [0, 1, 2].map((k) => {
        const v = (yMax / 2) * k
        const yy = py(v)
        return h(
          'g',
          { key: 'gy' + k },
          h('line', {
            x1: left,
            y1: yy,
            x2: w - right,
            y2: yy,
            stroke: C.line,
            strokeWidth: 1,
            strokeDasharray: k === 0 ? null : '3 3'
          }),
          h(
            'text',
            { x: left - 6, y: yy + 3, fill: C.dim, fontSize: 9, textAnchor: 'end' },
            String(Math.round(v))
          )
        )
      })
      const xTicks = series
        .map((d, i) => {
          if (i % 7 !== 0 && i !== n - 1) return null
          return h(
            'text',
            { key: 'gx' + i, x: px(i), y: hh - 7, fill: C.dim, fontSize: 9, textAnchor: 'middle' },
            fmtDay(d.date)
          )
        })
        .filter(Boolean)
      const dots = series.map((d, i) =>
        h(
          'circle',
          {
            key: 'dot' + i,
            cx: px(i),
            cy: py(d.n),
            r: d.n > 0 ? 2.6 : 1.6,
            fill: d.n > 0 ? C.acc : C.dim,
            stroke: 'none'
          },
          h('title', null, fmtDay(d.date) + '：' + d.n + ' 次')
        )
      )
      return h(
        'svg',
        { viewBox: '0 0 ' + w + ' ' + hh, style: S.chart, role: 'img' },
        h(
          'defs',
          null,
          h(
            'linearGradient',
            { id: 'dsh-elysia-area', x1: 0, y1: 0, x2: 0, y2: 1 },
            h('stop', { offset: '0%', stopColor: C.acc, stopOpacity: 0.38 }),
            h('stop', { offset: '100%', stopColor: C.acc, stopOpacity: 0.02 })
          )
        ),
        ...grid,
        h('path', { d: area, fill: 'url(#dsh-elysia-area)', stroke: 'none' }),
        h('polyline', {
          points: pts.join(' '),
          fill: 'none',
          stroke: C.acc,
          strokeWidth: 1.6,
          strokeLinejoin: 'round',
          strokeLinecap: 'round'
        }),
        ...dots,
        ...xTicks
      )
    }

    /* 近 12 个月：SVG 柱状图 */
    function monthsSvg(months) {
      const w = CHART.w
      const hh = CHART.h
      const left = CHART.l
      const right = CHART.r
      const top = CHART.t
      const bottom = CHART.b
      const iw = w - left - right
      const ih = hh - top - bottom
      const list = Array.isArray(months) ? months : []
      const maxN = list.reduce((m, x) => Math.max(m, Number(x && x.n) || 0), 0)
      const yMax = niceMax(maxN)
      const slot = iw / Math.max(1, list.length)
      const bw = Math.min(44, slot * 0.58)
      const bars = list.map((item, i) => {
        const val = Number(item && item.n) || 0
        const bh = val > 0 ? Math.max(2, (val / yMax) * ih) : 1
        const x = left + slot * i + (slot - bw) / 2
        return h(
          'g',
          { key: 'mb' + i },
          h(
            'rect',
            {
              x: x,
              y: top + ih - bh,
              width: bw,
              height: bh,
              rx: 2,
              fill: val > 0 ? C.acc : C.soft
            },
            h('title', null, String((item && item.month) || '') + '：' + val + ' 次')
          ),
          h(
            'text',
            { x: x + bw / 2, y: hh - 7, fill: C.dim, fontSize: 9, textAnchor: 'middle' },
            String((item && item.month) || '').slice(2)
          )
        )
      })
      return h(
        'svg',
        { viewBox: '0 0 ' + w + ' ' + hh, style: S.chart, role: 'img' },
        h('line', {
          x1: left,
          y1: top + ih,
          x2: w - right,
          y2: top + ih,
          stroke: C.line,
          strokeWidth: 1
        }),
        h('text', { x: left - 6, y: top + 8, fill: C.dim, fontSize: 9, textAnchor: 'end' }, String(yMax)),
        h('text', { x: left - 6, y: top + ih + 3, fill: C.dim, fontSize: 9, textAnchor: 'end' }, '0'),
        ...bars
      )
    }

    /* 环形图配色：只用 C.* 的色 + 透明度做区分，不写死魔法色值 */
    const DONUT_COLORS = [
      { c: C.acc, o: 1 },
      { c: C.ok, o: 1 },
      { c: C.warn, o: 1 },
      { c: C.dim, o: 1 },
      { c: C.acc, o: 0.62 },
      { c: C.ok, o: 0.62 },
      { c: C.warn, o: 0.62 },
      { c: C.dim, o: 0.55 },
      { c: C.acc, o: 0.34 }
    ]

    /* 分区占比环形图：circle + stroke-dasharray，图例行 hover 高亮对应扇段 */
    function SectionDonut(props) {
      const p = props || {}
      const items = Array.isArray(p.items) ? p.items : []
      const [hover, setHover] = React.useState(-1)
      const size = 180
      const radius = 66
      const sw = 22
      const c0 = size / 2
      const circ = 2 * Math.PI * radius
      const total = items.reduce((m, x) => m + x.value, 0)
      let acc = 0
      const arcs = items.map((item, i) => {
        const len = total > 0 ? (item.value / total) * circ : 0
        const offset = -acc
        acc += len
        const dimmed = hover >= 0 && hover !== i
        return h(
          'circle',
          {
            key: 'arc' + i,
            cx: c0,
            cy: c0,
            r: radius,
            fill: 'none',
            stroke: item.color,
            strokeWidth: hover === i ? sw + 4 : sw,
            strokeOpacity: dimmed ? 0.22 : item.opacity,
            strokeDasharray: len + ' ' + Math.max(0.001, circ - len),
            strokeDashoffset: offset,
            transform: 'rotate(-90 ' + c0 + ' ' + c0 + ')'
          },
          h('title', null, item.label + '：' + item.countText + ' · ' + item.pct.toFixed(1) + '%')
        )
      })
      const legend = items.map((item, i) =>
        h(
          'div',
          {
            key: 'lg' + i,
            style: S.legendRow(hover === i),
            onMouseEnter: () => setHover(i),
            onMouseLeave: () => setHover(-1)
          },
          h('span', { style: S.dot(item.color, item.opacity) }),
          h('span', { style: S.ellipsis, title: item.label }, item.label),
          h('span', { style: { textAlign: 'right', whiteSpace: 'nowrap' } }, item.countText),
          h('span', { style: { textAlign: 'right', whiteSpace: 'nowrap' } }, item.pct.toFixed(1) + '%')
        )
      )
      return h(
        'div',
        { style: { display: 'flex', gap: 14, alignItems: 'center', flexWrap: 'wrap', marginTop: 4 } },
        h(
          'div',
          { style: { position: 'relative', width: size, height: size, flex: '0 0 auto' } },
          h(
            'svg',
            { viewBox: '0 0 ' + size + ' ' + size, width: size, height: size },
            h('circle', { cx: c0, cy: c0, r: radius, fill: 'none', stroke: C.soft, strokeWidth: sw }),
            ...arcs
          ),
          h(
            'div',
            {
              style: {
                position: 'absolute',
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                pointerEvents: 'none',
                gap: 1
              }
            },
            h('div', { style: { fontSize: 18, fontWeight: 600, lineHeight: 1.2 } }, String(total)),
            h('div', { style: { fontSize: 10, color: C.dim } }, String(p.centerLabel || ''))
          )
        ),
        h('div', { style: { ...S.legend, flex: '1 1 220px' } }, ...legend)
      )
    }

    /* 每条记忆的排序方式（默认按近 30 天，最近真在用的一眼就排前面） */
    const ENTRY_SORTS = [
      { id: 'recent30', label: '近 30 天', metric: 'recent' },
      { id: 'search', label: '搜索命中', metric: 'searchHits' },
      { id: 'rate', label: '平均频率', metric: 'rate' },
      { id: 'hits', label: '全时段', metric: 'hits' }
    ]

    /*
     * 每条记忆的浏览区：分组 chip → 分区下拉 → 关键词 → 排序 → 分页。
     * 带 hooks 单独成组件，StatsView 本身保持无状态，降级分支才能安全早退。
     */
    function EntriesExplorer(props) {
      const p = props || {}
      const items = Array.isArray(p.items) ? p.items : []
      const [group, setGroup] = React.useState('notable')
      const [section, setSection] = React.useState('')
      const [query, setQuery] = React.useState('')
      const [sort, setSort] = React.useState('recent30')
      const [limit, setLimit] = React.useState(60)

      const groupDef = SECTION_GROUPS.filter((g) => g.id === group)[0] || null
      const q = String(query || '').trim().toLowerCase()
      const rows = items
        .filter((e) => {
          const sec = String((e && e.section) || '')
          if (FLOW_SECTIONS.indexOf(sec) > -1) return false   // 自动流水整个不进列表
          if (groupDef && groupDef.keys.indexOf(sec) === -1) return false
          if (section && sec !== section) return false
          if (q) {
            const hay = (String((e && e.text) || '') + ' ' + String((e && e.note) || '') + ' ' + String((e && e.key) || '')).toLowerCase()
            if (hay.indexOf(q) === -1) return false
          }
          return true
        })
        .map((e) => {
          const raw = String((e && e.text) || '')
          let text = raw
          let note = String((e && e.note) || '')
          /* 老数据没有 note：把尾巴上的「｜机器注记」拆出来，别让 session=/cwd= 糊住正文 */
          if (!note && text.indexOf('｜') > -1) {
            const cut = text.indexOf('｜')
            note = text.slice(cut + 1).trim()
            text = text.slice(0, cut)
          }
          const hits = Number(e && e.hits) || 0
          const searchHits = Number(e && e.searchHits) || 0
          const injHits = (e && e.injHits != null) ? Number(e.injHits) || 0 : Math.max(0, hits - searchHits)
          return {
            section: String((e && e.section) || ''),
            key: String((e && e.key) || ''),
            text: text.trim(),
            note: note,
            hits: hits,
            injHits: injHits,
            searchHits: searchHits,
            recent: Number(e && e.recent) || 0,
            rate: Number(e && e.rate) || 0,
            lastHit: String((e && e.lastHit) || ''),
            created: String((e && e.created) || ''),
            chars: (e && e.chars != null) ? Number(e.chars) : text.length,
            scope: String((e && e.scope) || '')
          }
        })

      const sortDef = ENTRY_SORTS.filter((s) => s.id === sort)[0] || ENTRY_SORTS[0]
      const metric = sortDef.metric
      const maxMetric = rows.reduce((m, r) => Math.max(m, Number(r[metric]) || 0), 0) || 1
      const sorted = rows.slice().sort((a, b) => {
        const d = (Number(b[metric]) || 0) - (Number(a[metric]) || 0)
        return d !== 0 ? d : (b.lastHit || '').localeCompare(a.lastHit || '')
      })
      const shown = sorted.slice(0, limit)

      const chips = [{ id: 'all', label: '全部' }]
        .concat(SECTION_GROUPS.map((g) => ({ id: g.id, label: g.label })))
        .map((g) =>
          h(
            'button',
            {
              key: 'chip' + g.id,
              style: S.chip(group === g.id),
              onClick: () => {
                setGroup(g.id)
                setLimit(60)
              }
            },
            g.label
          )
        )

      const hintText = section
        ? SECTION_HINTS[section] || ''
        : groupDef
          ? groupDef.hint
          : '这里只统计值得记的分区；自动流水（requests / sessions）已经不参与了。'

      const bodyEls = shown.length
        ? shown.map((r, i) =>
            h(
              'div',
              { key: 'ent' + r.section + '#' + i, style: S.entryCard },
              h('div', { style: S.entryText }, r.text || '（空）'),
              r.note ? h('div', { style: S.entryNote }, r.note) : null,
              h(
                'div',
                { style: S.entryMeta },
                h('span', { style: S.tag }, SECTION_TITLES[r.section] || r.section || '?'),
                h('span', null, '引用 ' + r.hits + ' 次（注入 ' + r.injHits + ' · 搜索 ' + r.searchHits + '）'),
                h('span', null, '近 30 天 ' + r.recent + ' 次'),
                h('span', null, '约 ' + r.rate.toFixed(2) + ' 次/天'),
                h('span', null, r.lastHit ? '最近 ' + fmtDate(r.lastHit) : '从未被引用'),
                r.scope ? h('span', null, r.scope) : null
              ),
              h(
                'div',
                { style: { ...S.track, marginTop: 2 } },
                h('div', { style: S.trackFill(((Number(r[metric]) || 0) / maxMetric) * 100) })
              )
            )
          )
        : [h('div', { key: 'empty', style: S.msg }, '当前筛选下没有条目，换个分组或清空关键词试试。')]

      return h(
        'div',
        { style: { marginTop: 4 } },
        h('div', { style: { ...S.row, marginTop: 0, gap: 6 } }, ...chips),
        h(
          'div',
          { style: { ...S.row, marginTop: 6, gap: 6 } },
          h(
            'select',
            {
              style: S.select,
              value: section,
              onChange: (ev) => {
                const next = ev.target.value
                setSection(next)
                /* 选中的分区不在当前大组里时，自动放开到大组「全部」，否则会空列表让人以为没数据 */
                if (next && groupDef && groupDef.keys.indexOf(next) === -1) setGroup('all')
                setLimit(60)
              }
            },
            h('option', { value: '' }, '全部分区'),
            ...SECTION_ORDER.map((k) => h('option', { key: k, value: k }, SECTION_TITLES[k] || k))
          ),
          h('input', {
            style: { ...S.input, flex: '1 1 120px', minWidth: 100 },
            placeholder: '搜正文 / 注记',
            value: query,
            onChange: (ev) => {
              setQuery(ev.target.value)
              setLimit(60)
            }
          }),
          ...ENTRY_SORTS.map((s) =>
            h(
              'button',
              { key: s.id, style: S.chip(sort === s.id), onClick: () => setSort(s.id) },
              s.label
            )
          )
        ),
        h(
          'div',
          { style: { ...S.hint, marginTop: 6 } },
          hintText + '　筛出 ' + rows.length + ' / ' + items.length + ' 条'
        ),
        ...bodyEls,
        sorted.length > shown.length
          ? h(
              'button',
              {
                style: { ...S.btn(false), marginTop: 8 },
                onClick: () => setLimit(limit + 60)
              },
              '再显示 60 条（还有 ' + (sorted.length - shown.length) + ' 条）'
            )
          : null
      )
    }

    /*
     * 统计页
     *
     * 纯呈现组件：不自己发请求（数据由 MemoryPanel 传进来），自身不持状态，
     * 所以「拿不到数据」的早退分支不会破坏 hooks 顺序。
     *
     * 字段一律按后端 GET /api/stats 的契约直取，缺哪个就用兜底值渲染，
     * 绝不让 undefined 直接铺到界面上：
     *   file.{primaryPath,mirrorPath,bytes,mirrorBytes,inSync,mtime,revision,updated}
     *   totals.{chars,entries,hits,idle,used,sections,archived,flowEntries,flowChars,excluded}
     *   sections[].{key,chars,entries,hits,idle,kind}（只有 7 个非流水分区）
     *   entries[].{section,key,text,note,chars,hits,injHits,searchHits,recent,rate,
     *              lastHit,lastInject,lastSearch,created,scope}
     *   usage.{total,today,week,month,activeDays,days[].{date,n},months[].{month,n},
     *          sessions[].{id,n,lastAt,share},sessionTotal,exclude}
     *   history[].{name,bytes,mtime}
     *   texts[].{id,total,today,week,month,activeDays,injectedChars,availableChars,
     *            firstAt,lastAt,days[].{date,n}}
     *
     * 口径：hits 是引用次数（注入 + 搜索），不是字数也不是条数；
     * 自动流水（requests / sessions）已被后端排除，前端再兜一层 FLOW_SECTIONS。
     */
    function StatsView(props) {
      const p = props || {}
      const data = p.data || null
      const busy = Boolean(p.busy)
      const note = String(p.msg || '')
      const refresh = typeof p.onRefresh === 'function' ? p.onRefresh : () => {}

      const head = h(
        'div',
        { style: { ...S.row, marginTop: 0 } },
        h('div', { style: S.cardTitle }, '📊 记忆统计'),
        h('span', { style: { flex: 1 } }),
        h('button', { style: S.btn(true), disabled: busy, onClick: refresh }, busy ? '读取中…' : '刷新')
      )
      const scopeNote = h(
        'div',
        { style: S.hint },
        '命中 = 被注入提示词或被搜索命中；2026-11 之前的命中没有日账本。'
      )
      /* 还没拿到数据：接口没就绪 / 正在读 / 读失败，都走这个分支，不白屏。 */
      if (!data) {
        return h(
          'div',
          { style: { ...S.main, display: 'block', overflowY: 'auto' } },
          h(
            'div',
            { style: S.card },
            head,
            scopeNote,
            h('div', { style: { ...S.msg, marginTop: 8 } }, busy ? '读取中…' : note || '读取中…')
          )
        )
      }

      const file = data.file || {}
      const totals = data.totals || {}
      const usage = data.usage || {}
      const sections = Array.isArray(data.sections) ? data.sections : []
      const entries = Array.isArray(data.entries) ? data.entries : []
      const history = Array.isArray(data.history) ? data.history : []

      const entriesTotal = Number(totals.entries) || 0
      const usedTotal = Number(totals.used) || 0
      const hitsTotal = Number(totals.hits) || 0
      /* 人设 / 自我记忆这类「整段注入」的引用次数不在条目 hits 里，后端单独给 textHits */
      const textHitsTotal = Number(totals.textHits) || 0
      const idleTotal = Number(totals.idle) || 0
      const todayN = Number(usage.today) || 0
      const weekN = Number(usage.week) || 0
      const monthN = Number(usage.month) || 0
      const activeD = Number(usage.activeDays) || 0
      const pct = (a, b) => (b > 0 ? Math.max(0, Math.min(1, a / b)) : 0)
      /* 自动流水条数（后端 totals.flowEntries）；老接口没这字段就按 0 显示，不硬编造 */
      const flowEntries = Number(totals.flowEntries) || 0
      const flowChars = Number(totals.flowChars) || 0
      /* 搜索命中合计只在前 200 条里算，界面必须写明，别让人以为是全库 */
      const searchSum = entries.reduce((m, e) => m + (Number(e && e.searchHits) || 0), 0)

      /* ---- 概览卡片（每张卡下面一根迷你条，纯数字也能看出相对量） ---- */
      const overview = [
        ['记忆条数', String(entriesTotal), '其中用过 ' + usedTotal + ' 条', pct(usedTotal, entriesTotal)],
        [
          '引用总次数',
          String(hitsTotal),
          '注入 + 搜索，已排除自动流水',
          pct(hitsTotal, hitsTotal + idleTotal)
        ],
        [
          '正文注入',
          String(textHitsTotal),
          textHitsTotal > 0 ? '人设 + 自我记忆的轮数' : '账本从这版才开始记',
          pct(textHitsTotal, Math.max(hitsTotal, 1))
        ],
        ['搜索命中', String(searchSum), '只统计前 ' + entries.length + ' 条', pct(searchSum, Math.max(hitsTotal, 1))],
        [
          '文件大小',
          fmtBytes(file.bytes),
          file.mirrorPath ? '镜像 ' + fmtBytes(file.mirrorBytes) : '未配置镜像',
          pct(Number(file.bytes) || 0, 1024 * 1024)
        ],
        ['今日', String(todayN), '次引用', pct(todayN, Math.max(monthN, 1))],
        ['近 7 天', String(weekN), '次引用', pct(weekN, Math.max(monthN, 1))],
        ['近 30 天', String(monthN), '次引用', pct(monthN, Math.max(Number(usage.total) || monthN, 1))],
        ['活跃天数', String(activeD), '天有引用记录', pct(activeD, 30)]
      ]
      const overviewCards = overview.map(([label, value, hint, ratio]) =>
        h(
          'div',
          { key: label, style: S.stat },
          h('div', { style: S.statLabel }, label),
          h('div', { style: S.statValue }, value),
          h('div', { style: S.statLabel }, hint),
          h('div', { style: { ...S.track, marginTop: 6 } }, h('div', { style: S.trackFill(ratio * 100) }))
        )
      )

      /* ---- 近 30 天趋势 ---- */
      const daily = buildDailySeries(usage.days, 30)
      const last30 = daily.reduce((m, d) => m + d.n, 0)
      const activeIn30 = daily.filter((d) => d.n > 0).length

      /* ---- 近 12 个月 ---- */
      const months = Array.isArray(usage.months) ? usage.months : []

      /* ---- 分区占比（按字数，环形图最多 9 段） ---- */
      let donutItems = sections.map((s) => ({
        label: SECTION_TITLES[s.key] || String(s.key || ''),
        value: Number(s.chars) || Number(s.entries) || 0,
        countText: s.kind === 'text' ? '正文' : String(s.entries ?? 0) + ' 条'
      }))
      donutItems.sort((a, b) => b.value - a.value)
      if (donutItems.length > 9) {
        const rest = donutItems.slice(8)
        donutItems = donutItems.slice(0, 8).concat([
          {
            label: '其它',
            value: rest.reduce((m, x) => m + x.value, 0),
            countText: rest.length + ' 个分区'
          }
        ])
      }
      const donutTotal = donutItems.reduce((m, x) => m + x.value, 0) || 1
      donutItems = donutItems.map((item, i) => ({
        label: item.label,
        value: item.value,
        countText: item.countText,
        pct: (item.value / donutTotal) * 100,
        color: DONUT_COLORS[i % DONUT_COLORS.length].c,
        opacity: DONUT_COLORS[i % DONUT_COLORS.length].o
      }))

      /* ---- 分区表（命中占比横条） ---- */
      const hitsMax = sections.reduce((m, s) => Math.max(m, Number(s && s.hits) || 0), 0) || 1
      const sectionHeadRow = h(
        'div',
        { style: { ...S.tableRow, ...S.statLabel, borderBottom: '1px solid ' + C.line } },
        h('div', null, '分区'),
        h('div', null, '条数'),
        h('div', null, '命中'),
        h('div', null, '闲置'),
        h('div', null, '字数'),
        h('div', null, '命中占比')
      )
      const sectionRows = sections.map((s) =>
        h(
          'div',
          { key: 'sec' + String(s.key || ''), style: S.tableRow },
          h('div', { style: S.ellipsis }, SECTION_TITLES[s.key] || String(s.key || '')),
          h('div', null, s.kind === 'text' ? '正文' : String(s.entries ?? 0)),
          h('div', null, String(s.hits ?? 0)),
          h('div', null, s.kind === 'text' ? '—' : String(s.idle ?? 0)),
          h('div', null, String(s.chars ?? 0)),
          h('div', { style: S.track }, h('div', { style: S.trackFill(((Number(s.hits) || 0) / hitsMax) * 100) }))
        )
      )

      /* ---- 历史快照 ---- */
      const historyRows = history.map((item) =>
        h(
          'div',
          {
            key: 'hist' + String(item.name || ''),
            style: { ...S.path, display: 'flex', gap: 8, justifyContent: 'space-between' }
          },
          h('span', { style: S.ellipsis, title: String(item.name || '') }, String(item.name || '')),
          h('span', { style: { whiteSpace: 'nowrap' } }, fmtBytes(item.bytes) + ' · ' + fmtWhen(item.mtime))
        )
      )

      /* ---- 各会话记忆使用占比：同一会话里记忆被重复引用的比重 ---- */
      const sessionList = Array.isArray(usage.sessions) ? usage.sessions.slice(0, 12) : []
      const sessionRows = sessionList.map((s) => {
        const id = String((s && s.id) || '')
        const n = Number(s && s.n) || 0
        const share = Number(s && s.share) || 0
        return h(
          'div',
          { key: 'sess' + id, style: { marginTop: 6 } },
          h(
            'div',
            {
              style: { ...S.row, marginTop: 0, gap: 8, fontSize: 11.5, justifyContent: 'space-between' },
              title: id + '：' + n + ' 次'
            },
            h('span', { style: S.ellipsis }, '会话 ' + (id.length > 4 ? '…' + id.slice(-4) : id)),
            h('span', { style: S.statLabel }, n + ' 次 · ' + (share * 100).toFixed(1) + '%')
          ),
          h(
            'div',
            { style: { ...S.track, marginTop: 2 } },
            h('div', { style: S.trackFill(Math.max(0, Math.min(1, share)) * 100) })
          )
        )
      })

      /* ---- 备份信息 ---- */
      const backupCard = h(
        'div',
        { style: S.card },
        h('div', { style: S.cardTitle }, '备份与文件'),
        h('div', { style: S.path }, '主文件：' + String(file.primaryPath || '')),
        h('div', { style: S.path }, '镜像：' + (file.mirrorPath ? String(file.mirrorPath) : '（未配置）')),
        h(
          'div',
          { style: S.row },
          h('span', { style: S.pill(file.inSync ? 'ok' : 'warn') }, file.inSync ? '双备份一致' : '双备份不一致'),
          h('span', { style: S.pill() }, 'revision ' + (file.revision ?? '?')),
          h('span', { style: S.pill() }, fmtBytes(file.mirrorBytes) + ' 镜像'),
          h('span', { style: S.pill() }, '更新 ' + fmtWhen(file.mtime || file.updated)),
          h('span', { style: S.pill() }, '生成 ' + fmtWhen(data.generatedAt))
        )
      )

      /*
       * ---- 人设 / 自我记忆 的引用频率 ----
       * 这两块是整段铺进提示词的正文，所以「次数」= 被用上的轮数。
       * texts 缺失 / 空 / 字段缺失都要能看：认不出的 id 直接显示 id，
       * 数字一律 Number(...) || 0，days 缺失当空数组。
       */
      const texts = Array.isArray(data.texts) ? data.texts : []
      const textRows = texts.map((item) => {
        const tid = String((item && item.id) || '')
        const title = TEXT_TITLES[tid] || tid || '（未命名）'
        const tTotal = Number(item && item.total) || 0
        const tToday = Number(item && item.today) || 0
        const tWeek = Number(item && item.week) || 0
        const tMonth = Number(item && item.month) || 0
        const tActive = Number(item && item.activeDays) || 0
        const tInjected = Number(item && item.injectedChars) || 0
        const tAvail = Number(item && item.availableChars) || 0
        const spark = buildDailySeries(Array.isArray(item && item.days) ? item.days : [], 30)
        const sparkMax = spark.reduce((m, p) => Math.max(m, Number(p && p.n) || 0), 0) || 1
        const sparkBars = spark.map((p) => {
          const n = Number(p && p.n) || 0
          const base = n > 0 ? S.sparkBarOn : S.sparkBar
          return h('div', {
            key: 'sp' + p.date,
            title: fmtDay(p.date) + '：' + n + ' 次',
            style: {
              ...base,
              height: (n > 0 ? Math.max(2, Math.round((n / sparkMax) * 100)) : 1) + '%'
            }
          })
        })
        return h(
          'div',
          { key: 'txt' + tid, style: S.textCard },
          h(
            'div',
            { style: S.textHead },
            h(
              'div',
              { style: { flex: 1, minWidth: 0 } },
              h('div', { style: S.textName }, title),
              h(
                'div',
                { style: { ...S.statLabel, marginTop: 2 } },
                '今天 ' +
                  tToday +
                  ' · 近 7 天 ' +
                  tWeek +
                  ' · 近 30 天 ' +
                  tMonth +
                  ' · 活跃 ' +
                  tActive +
                  ' 天'
              )
            ),
            h(
              'div',
              { style: { textAlign: 'right', whiteSpace: 'nowrap' } },
              h('div', { style: S.textBig }, String(tTotal)),
              h('div', { style: S.statLabel }, '次')
            ),
            h(
              'div',
              { style: S.textSide },
              h('div', { style: S.statLabel }, '每轮注入 ' + fmtNum(tInjected) + ' 字'),
              h('div', { style: S.statLabel }, '分区原文 ' + fmtNum(tAvail) + ' 字')
            )
          ),
          h('div', { style: S.spark }, ...sparkBars)
        )
      })
      const textsCard = h(
        'div',
        { style: { ...S.card, marginTop: 10 } },
        h('div', { style: S.cardTitle }, '人设 / 自我记忆 的引用频率'),
        h(
          'div',
          { style: { ...S.hint, marginTop: -2, marginBottom: 2 } },
          '这两块每轮都会整段铺进提示词，所以次数 = 被用上的轮数。'
        ),
        ...(textRows.length
          ? textRows
          : [h('div', { style: S.msg }, '人设与自我记忆的账本从这版才开始记，重启后聊一轮就有啦')])
      )

      const flowNote = h(
        'div',
        { style: S.hint },
        '自动流水（requests / sessions，共 ' + flowEntries + ' 条' +
          (flowChars ? ' / ' + flowChars + ' 字' : '') +
          '）已从所有统计里排除。'
      )

      return h(
        'div',
        { style: { ...S.main, display: 'block', overflowY: 'auto' } },
        h('div', { style: S.card }, head, scopeNote, flowNote),
        h('div', { style: S.grid }, ...overviewCards),
        textsCard,
        h(
          'div',
          { style: { ...S.card, marginTop: 10 } },
          h('div', { style: S.cardTitle }, '近 30 天趋势'),
          h('div', { style: S.chartBox }, dailyTrendSvg(daily)),
          h(
            'div',
            { style: { ...S.hint, marginTop: 4 } },
            fmtDay(daily[0].date) +
              ' → ' +
              fmtDay(daily[daily.length - 1].date) +
              '　合计 ' +
              last30 +
              ' 次　有命中 ' +
              activeIn30 +
              ' 天'
          )
        ),
        h(
          'div',
          { style: S.card },
          h('div', { style: S.cardTitle }, '近 12 个月'),
          h('div', { style: S.chartBox }, monthsSvg(months)),
          months.length ? null : h('div', { style: S.msg }, '还没有月度数据')
        ),
        h(
          'div',
          { style: S.card },
          h('div', { style: S.cardTitle }, '分区占比（按字数）'),
          h(SectionDonut, { items: donutItems, centerLabel: '总字数' }),
          sections.length ? sectionHeadRow : h('div', { style: S.msg }, '没有分区'),
          ...sectionRows
        ),
        h(
          'div',
          { style: S.card },
          h('div', { style: S.cardTitle }, '各会话记忆使用占比'),
          h(
            'div',
            { style: { ...S.hint, marginTop: -2, marginBottom: 4 } },
            '同一个会话里记忆被重复引用的比重，越高说明那轮对话越依赖记忆。'
          ),
          ...(sessionRows.length
            ? sessionRows
            : [h('div', { style: S.msg }, '会话账本从这版才开始记，多聊几轮就有了')])
        ),
        h(
          'div',
          { style: S.card },
          h('div', { style: S.cardTitle }, '每条记忆'),
          h(EntriesExplorer, { items: entries })
        ),
        h(
          'div',
          { style: S.card },
          h('div', { style: S.cardTitle }, '历史快照'),
          ...(historyRows.length ? historyRows : [h('div', { style: S.msg }, '（还没有历史快照）')])
        ),
        backupCard,
        note ? h('div', { style: { ...S.msg, marginTop: 8 } }, note) : null
      )
    }

    function MemoryPanel() {
      const [state, setState] = React.useState(null)
      const [tab, setTab] = React.useState('stats')
      const [section, setSection] = React.useState('persona')
      const [draft, setDraft] = React.useState('')
      const [dirty, setDirty] = React.useState(false)
      const [msg, setMsg] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [query, setQuery] = React.useState('')
      const [skep, setSkep] = React.useState({ level: 5, auto: true, decayAfter: 3 })
      const [paths, setPaths] = React.useState({ primary: '', mirror: '' })
      const [ttl, setTtl] = React.useState({ requests: 0, sessions: 0 })
      const [history, setHistory] = React.useState([])
      const [diff, setDiff] = React.useState(null)
      /* 统计页：数据由 GET /api/stats 现算，切到「统计」时拉一次。 */
      const [statsData, setStatsData] = React.useState(null)
      const [statsMsg, setStatsMsg] = React.useState('')
      const [statsBusy, setStatsBusy] = React.useState(false)

      const applyState = React.useCallback((next, sec) => {
        setState(next)
        setDraft(next && next.sections ? (next.sections[sec] ?? '') : '')
        setDirty(false)
        const settings = next && next.settings
        if (settings && settings.skepticism) {
          setSkep({
            level: settings.skepticism.level ?? 5,
            auto: settings.skepticism.auto !== false,
            decayAfter: settings.skepticism.decayAfter ?? 3
          })
        }
        if (settings && settings.ttlBySection) {
          setTtl({
            requests: settings.ttlBySection.requests ?? 0,
            sessions: settings.ttlBySection.sessions ?? 0
          })
        }
        setPaths({ primary: (next && next.primaryPath) || '', mirror: (next && next.mirrorPath) || '' })
      }, [])

      const load = async () => {
        setMsg('读取中…')
        try {
          const res = await fetch(API + '/api/state')
          if (!res.ok) throw new Error('HTTP ' + res.status)
          const json = await res.json()
          applyState(json, 'persona')
          setMsg('')
        } catch (err) {
          setMsg('读取失败：' + ((err && err.message) || err))
        }
      }

      React.useEffect(() => {
        void load()
      }, [])

      /*
       * 统计接口可能还没就绪（宿主没重启时是旧的 webui，直接 404）。
       * 拿不到也不能把面板写崩：只留一行提示 + 刷新按钮，其余 tab 照常能用。
       */
      const loadStats = React.useCallback(async () => {
        setStatsBusy(true)
        setStatsMsg('')
        try {
          const res = await fetch(API + '/api/stats')
          const json = await res.json().catch(() => ({}))
          if (!res.ok) throw new Error((json && json.error) || 'HTTP ' + res.status)
          if (!json || typeof json !== 'object' || json.error) {
            throw new Error((json && json.error) || 'bad payload')
          }
          setStatsData(json)
        } catch {
          setStatsData(null)
          setStatsMsg('统计接口还没就绪（重启 DSH 后可用）')
        }
        setStatsBusy(false)
      }, [])

      React.useEffect(() => {
        if (tab === 'stats') void loadStats()
      }, [tab, loadStats])

      const post = async (path, body) => {
        const res = await fetch(API + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-dsh-memory': '1' },
          body: JSON.stringify(body || {})
        })
        const json = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error((json && json.error) || 'HTTP ' + res.status)
        return json
      }

      const run = async (label, fn) => {
        setBusy(true)
        setMsg(label + '…')
        try {
          const note = await fn()
          setMsg(note || '完成')
        } catch (err) {
          setMsg('失败：' + ((err && err.message) || err))
        } finally {
          setBusy(false)
        }
      }

      const saveSection = () =>
        run('保存中', async () => {
          /* 面板只开放 persona 分区编辑：section 写死，不再跟随任何切换。 */
          const json = await post('/api/save', { section: 'persona', text: draft })
          applyState(json.state, 'persona')
          return '已保存到主文件与镜像（revision ' + ((json.state.meta && json.state.meta.revision) ?? '?') + '）'
        })

      const saveSkep = () =>
        run('保存质疑度', async () => {
          const json = await post('/api/skepticism', {
            level: Number(skep.level),
            auto: !!skep.auto,
            decayAfter: Number(skep.decayAfter)
          })
          applyState(json.state, section)
          const lv = (json.state.settings && json.state.settings.skepticism.level) ?? '?'
          return '质疑度已设为 ' + lv + ' / 10'
        })

      const saveProfile = (id) =>
        run('切换档位', async () => {
          const json = await post('/api/profile', { profile: id })
          applyState(json.state, section)
          return '注入档位：' + id
        })

      const savePaths = () =>
        run('迁移保存位置', async () => {
          const json = await post('/api/paths', {
            primaryPath: String(paths.primary || '').trim(),
            mirrorPath: String(paths.mirror || '').trim()
          })
          applyState(json.state, section)
          return '保存位置已迁移并双写'
        })

      const saveTtl = () =>
        run('保存 TTL', async () => {
          const json = await post('/api/ttl', {
            requests: Number(ttl.requests),
            sessions: Number(ttl.sessions)
          })
          applyState(json.state, section)
          return '流水过期时间已更新'
        })

      const rebalance = () =>
        run('按命中频率重分层', async () => {
          const json = await post('/api/rebalance', {})
          applyState(json.state, section)
          const moved = (json.results || []).reduce((n, r) => n + (r.dropped || 0), 0)
          return '重分层完成，转入归档 ' + moved + ' 条'
        })

      const reconcile = () =>
        run('对账回补', async () => {
          const json = await post('/api/reconcile', {})
          applyState(json.state, section)
          return '对账完成：' + (json.action || 'ok')
        })

      /* ---------- 表情包：侧边栏导入 / 删除 ---------- */
      const toBase64 = async (file) => {
        const bytes = new Uint8Array(await file.arrayBuffer())
        let binary = ''
        for (let i = 0; i < bytes.length; i += 0x8000) {
          binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000))
        }
        return btoa(binary)
      }

      const uploadStickers = (fileList) =>
        run('导入表情包', async () => {
          const files = Array.from(fileList || []).filter((f) => /\.(webp|png|gif|jpe?g)$/i.test(f.name || ''))
          if (!files.length) return '没有可导入的图片（webp/png/gif/jpg）'
          let ok = 0
          for (const file of files) {
            const json = await post('/api/sticker/upload', { name: file.name, data: await toBase64(file) })
            ok += 1
            if (json.state) applyState(json.state, section)
          }
          return '已导入 ' + ok + ' 张表情包'
        })

      const deleteSticker = (name) =>
        run('删除表情包', async () => {
          const json = await post('/api/sticker/delete', { name })
          if (json.state) applyState(json.state, section)
          return '已删除 ' + name
        })

      const loadHistory = () =>
        run('读取历史版本', async () => {
          const res = await fetch(API + '/api/history')
          const json = await res.json()
          setHistory(json.versions || [])
          setDiff(null)
          return '最近 ' + (json.versions || []).length + ' 个版本'
        })

      const showDiff = (name) =>
        run('对比版本', async () => {
          const res = await fetch(API + '/api/history?from=' + encodeURIComponent(name))
          const json = await res.json()
          setDiff(json.diff)
          const added = (json.diff && json.diff.added && json.diff.added.length) || 0
          const removed = (json.diff && json.diff.removed && json.diff.removed.length) || 0
          return '与当前对比：+' + added + ' / -' + removed
        })

      const counts = (state && state.counts) || {}
      const settings = (state && state.settings) || {}
      const matches = React.useMemo(() => {
        const text = String(query || '').trim().toLowerCase()
        if (!text || !draft) return []
        return draft
          .split('\n')
          .map((line, index) => ({ line, number: index + 1 }))
          .filter((item) => item.line.toLowerCase().includes(text))
          .slice(0, 40)
      }, [query, draft])

      const meta = (state && state.meta) || {}
      const inSync = Boolean(state && state.inSync)
      const profile = settings.profile || 'standard'
      const archive = settings.archive || {}
      const indexStats = settings.index || {}
      const skepState = settings.skepticism || {}

      const headBar = h(
        'div',
        { style: S.head },
        h('h2', { style: S.title }, PANEL_LABEL),
        h('span', { style: S.pill() }, 'revision ' + (meta.revision ?? '?')),
        h(
          'span',
          { style: S.pill(inSync ? 'ok' : 'warn') },
          state ? (state.mirrorPath ? (inSync ? '双备份一致' : '双备份不一致') : '未配置镜像') : '读取中'
        ),
        h('span', { style: S.pill() }, profile),
        h('span', { style: S.pill() }, '质疑度 ' + (skepState.level ?? '?') + '/10'),
        h('span', { style: { flex: 1 } }),
        h('button', { style: S.btn(false), onClick: () => void load(), disabled: busy }, '刷新'),
        h(
          'a',
          {
            href: API,
            target: '_blank',
            rel: 'noreferrer',
            style: { ...S.btn(false), textDecoration: 'none', color: 'inherit' }
          },
          '独立页面'
        )
      )

      /*
       * 四个 tab：人设 / 统计 / 设置 / 语音。
       * 「记忆」「记忆包」「索引」不再是独立 tab —— 记忆包并进人设页，
       * 索引与维护并进设置页，剩下的九个分区改成只读统计（统计 tab）。
       */
      const tabBar = h(
        'div',
        { style: S.tabs },
        ...[
          ['persona', '人设'],
          ['stats', '统计'],
          ['settings', '设置'],
          ['voice', '语音']
        ].map(([id, label]) =>
          h('button', { key: id, style: S.tab(tab === id), onClick: () => setTab(id) }, label)
        )
      )

      /*
       * 人设页正文：只编辑 persona 分区。
       * 原来那一排分区按钮（nav）整体删掉——其余八个分区在面板里不可编辑，
       * 想看它们有多少内容、被用过几次，去「统计」页看。
       */
      const personaEditorView = h(
        'div',
        { style: { padding: '10px 14px' } },
        h(
          'div',
          { style: S.row },
          h('div', { style: S.cardTitle }, '🌸 人设（persona）'),
          h('span', { style: S.msg }, dirty ? '未保存' : draft ? draft.length + ' 字符' : ''),
          h('span', { style: { flex: 1 } }),
          h('button', { style: S.btn(true), onClick: saveSection, disabled: busy || !dirty }, '保存到双备份')
        ),
        h('input', {
          style: { ...S.input, width: '100%', marginTop: 6 },
          placeholder: '在人设里搜关键词（留空=编辑）',
          value: query,
          onChange: (e) => setQuery(e.target.value)
        }),
        matches.length
          ? h(
              'div',
              null,
              h('div', { style: S.hint }, '命中 ' + matches.length + ' 行（行号 → 内容）'),
              h(
                'ul',
                { style: S.match },
                ...matches.map((item) =>
                  h('li', { key: item.number, style: S.matchItem }, 'L' + item.number + '  ' + item.line)
                )
              )
            )
          : h('textarea', {
              style: S.editor,
              value: draft,
              spellCheck: false,
              onChange: (e) => {
                setDraft(e.target.value)
                setDirty(true)
              }
            }),
        h('div', { style: S.hint }, '只改人设正文即可，分隔标记由插件维护；保存后下一轮提示词就用新内容。')
      )

      /* ---------------- 记忆包面板 ---------------- */
      //
      // 默认不安装：进来是「未安装」，用户点「安装」才写 identity + persona。
      // 装之前插件会自动备份到 .packs-backup/，卸载能还回原来那份。
      const [packs, setPacks] = React.useState(null)
      const [packBusy, setPackBusy] = React.useState('')
      const [packMsg, setPackMsg] = React.useState('')
      const [packPreview, setPackPreview] = React.useState({})

      const loadPacks = React.useCallback(async () => {
        setPackMsg('读取中…')
        try {
          const res = await fetch(API + '/api/packs')
          const j = await res.json().catch(() => ({}))
          if (!res.ok) throw new Error(j.error || 'HTTP ' + res.status)
          setPacks(j)
          setPackMsg('')
        } catch (e) {
          setPacks({ packs: [] })
          setPackMsg('读取失败：' + e.message)
        }
      }, [])

      React.useEffect(() => {
        if (tab === 'persona' && !packs) loadPacks()
      }, [tab, packs, loadPacks])

      const doPack = React.useCallback(
        async (id, action) => {
          setPackBusy(id + ':' + action)
          setPackMsg('')
          try {
            if (action === 'preview') {
              const res = await fetch(API + '/api/packs/' + encodeURIComponent(id) + '/preview')
              const j = await res.json().catch(() => ({}))
              if (!res.ok) throw new Error(j.error || 'HTTP ' + res.status)
              setPackPreview((prev) => ({ ...prev, [id]: j }))
              setPackMsg('')
            } else {
              // 安装 / 卸载都是「先问再发」：确认框在前端弹，请求直接带 confirm:true。
              // 后端不返回 needsConfirm，它只认 confirm 字段。
              if (action === 'install') {
                const ok = window.confirm(
                  '安装「' + id + '」？\n\n' +
                    '会覆盖 identity 和 persona 两个分区（装前自动备份到 .packs-backup/，可卸载恢复）。\n' +
                    '其它分区不会被碰。'
                )
                if (!ok) {
                  setPackMsg('已取消')
                  setPackBusy('')
                  return
                }
              } else {
                const ok = window.confirm(
                  '卸载「' + id + '」？\n\n' +
                    'identity / persona 会从安装前的备份恢复；没有备份则复位为默认占位。'
                )
                if (!ok) {
                  setPackMsg('已取消')
                  setPackBusy('')
                  return
                }
              }
              const res = await fetch(
                API + '/api/packs/' + encodeURIComponent(id) + '/' + action,
                {
                  method: 'POST',
                  headers: { 'content-type': 'application/json', 'x-dsh-memory': '1' },
                  body: JSON.stringify({ confirm: true })
                }
              )
              const j = await res.json().catch(() => ({}))
              if (!res.ok) throw new Error(j.error || 'HTTP ' + res.status)
              setPackMsg(j.message || '完成')
              await loadPacks()
              setPackPreview({})
            }
          } catch (e) {
            setPackMsg('失败：' + e.message)
          }
          setPackBusy('')
        },
        [loadPacks]
      )

      const packsView = h(
        'div',
        { style: { ...S.main, display: 'block', overflowY: 'auto' } },
        h(
          'div',
          { style: S.card },
          h('div', { style: S.cardTitle }, '📦 记忆包'),
          h(
            'div',
            { style: S.msg },
            '插件自带的整份角色记忆与人设（13 位英桀 + 芽衣 + 爱莉希雅）。默认不启用：点「安装」才会写入 identity + persona（装前自动备份，可卸载恢复）。其它分区不会被碰。'
          ),
          h(
            'div',
            { style: S.msg },
            '同一时间只能装一个角色——换角色就是再点一次「安装」，它会先备份当前这份，再覆盖。想换回原来的，卸载即恢复。'
          ),
          h(
            'div',
            { style: S.row },
            h('button', { style: S.btn(false), onClick: loadPacks }, '重新读取')
          )
        ),
        !packs
          ? h('div', { style: S.msg }, '读取中…')
          : (packs.packs || []).length === 0
            ? h('div', { style: S.msg }, '没有可用的记忆包（插件 packs/ 目录为空）。')
            : [...(packs.packs || [])]
                .sort((a, b) => {
                  /* 按逐火十三英桀的位次排；不是英桀的（芽衣）排最后 */
                  const rank = (x) => (Number(x.rank) > 0 ? Number(x.rank) : 99)
                  return rank(a) - rank(b)
                })
                .map((pk) => {
                const pv = packPreview[pk.id]
                const busy = packBusy.startsWith(pk.id + ':')
                return h(
                  'div',
                  { key: pk.id, style: S.card },
                  h(
                    'div',
                    { style: { ...S.cardTitle, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
                    pk.name,
                    Number(pk.rank) > 0
                      ? h('span', { style: S.pill('ok') }, '第 ' + pk.rank + ' 位' + (pk.epitaph ? ' · ' + pk.epitaph : ''))
                      : null,
                    h('span', { style: S.pill(pk.installed ? 'ok' : undefined) }, pk.installed ? '已安装' : '未安装')
                  ),
                  pk.description ? h('div', { style: S.msg }, pk.description) : null,
                  h(
                    'div',
                    { style: S.msg },
                    'identity ' +
                      (pk.sections && pk.sections.identity
                        ? pk.sections.identity.packChars ?? pk.sections.identity.currentChars ?? 0
                        : 0) +
                      ' 字 · persona ' +
                      (pk.sections && pk.sections.persona
                        ? pk.sections.persona.packChars ?? pk.sections.persona.currentChars ?? 0
                        : 0) +
                      ' 字'
                  ),
                  h(
                    'div',
                    { style: S.row },
                    h(
                      'button',
                      { style: S.btn(false), disabled: busy, onClick: () => doPack(pk.id, 'preview') },
                      pv ? '收起预览' : '预览'
                    ),
                    h(
                      'button',
                      {
                        style: S.btn(true),
                        disabled: busy,
                        onClick: () => doPack(pk.id, pk.installed ? 'uninstall' : 'install')
                      },
                      busy ? '处理中…' : pk.installed ? '卸载' : '安装'
                    ),
                    pk.installed
                      ? h('span', { style: S.msg }, '卸载会从备份恢复原来的 identity / persona')
                      : null
                  ),
                  pv
                    ? h(
                        'div',
                        { style: { marginTop: 8, maxHeight: 260, overflowY: 'auto', fontSize: 11, whiteSpace: 'pre-wrap', color: C.dim } },
                        (pv.preview
                          ? Object.keys(pv.preview)
                              .map((k) => {
                                const info = pv.preview[k]
                                return (
                                  '=== ' + k + '（' + info.chars + ' 字' +
                                  (info.truncated ? '，只显示前 2000 字' : '') + '）===\n' +
                                  (info.head || '')
                                )
                              })
                              .join('\n\n')
                          : '')
                      )
                    : null
                )
              }),
        packMsg ? h('div', { style: { ...S.msg, marginTop: 8 } }, packMsg) : null
      )

      /*
       * 人设页 = 人设编辑器 + 注入档位 + 记忆包。
       * 档位和记忆包都直接影响 persona/identity 这两块，放在同一页才不会来回翻。
       */
      const profileCard = h(
        'div',
        { style: S.card },
        h('div', { style: S.cardTitle }, '注入档位'),
        h(
          'div',
          { style: S.row },
          ...PROFILES.map((item) =>
            h(
              'button',
              {
                key: item.id,
                style: S.btn(item.id === profile),
                onClick: () => saveProfile(item.id),
                disabled: busy
              },
              item.label
            )
          ),
          h('span', { style: S.hint }, (PROFILES.find((x) => x.id === profile) || {}).hint || '')
        )
      )

      const personaView = h(
        'div',
        { style: { ...S.main, display: 'block', overflowY: 'auto', padding: 0 } },
        personaEditorView,
        profileCard,
        packsView,
        msg ? h('div', { style: { ...S.msg, padding: '0 14px 10px' } }, msg) : null
      )

      /* ---------------- 语音面板 ---------------- */
      const [voice, setVoice] = React.useState(null)
      const [voiceMsg, setVoiceMsg] = React.useState('')
      const [voiceBusy, setVoiceBusy] = React.useState(false)
      // 音量和语速：面板上直接调，存进 state.json（不是记忆文件）
      const [voiceVolume, setVoiceVolume] = React.useState(0)
      /*
       * 语速。null = 跟随角色（不覆盖每个角色各自调好的值）。
       * 以前默认 0.86 且总往后端传，等于把 13 个角色逐个搜出来的
       * 0.88~1.00 全盖成 0.86，白调。
       */
      const [voiceSpeed, setVoiceSpeed] = React.useState(null)

      const loadVoice = React.useCallback(async () => {
        try {
          const res = await fetch(API + '/api/voice')
          const j = await res.json().catch(() => ({}))
          if (!res.ok) throw new Error(j.error || 'HTTP ' + res.status)
          setVoice(j)
          // 顺带把存下来的音量和语速读回面板
          if (Number.isFinite(j.volume)) setVoiceVolume(j.volume)
          if (Number.isFinite(j.speed) && j.speed > 0) setVoiceSpeed(j.speed)
        } catch (e) {
          setVoice({ enabled: false })
          setVoiceMsg('读取失败：' + e.message)
        }
      }, [])

        /* ---- 音量/语速：防抖保存 ----
         *
         * 拖动滑条会连发几十次事件，不能每次都打接口。
         * 停止拖动 400ms 后存一次。
         *
         * ⚠️ 之前的问题：onChange 只 setVoiceVolume，从不发请求。
         * 切走面板 → 组件卸载 → 回来重新 loadVoice() → 服务器还是旧值 → 滑条跳回。
         */
        const saveTimerRef = React.useRef(null)
        const scheduleSave = React.useCallback((patch) => {
          if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
          saveTimerRef.current = setTimeout(async () => {
            try {
              const res = await fetch(API + '/api/voice', {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-dsh-memory': '1' },
                body: JSON.stringify(patch)
              })
              const j = await res.json().catch(() => ({}))
              if (!res.ok) throw new Error(j.error || 'HTTP ' + res.status)
              if (Number.isFinite(j.volume)) setVoiceVolume(j.volume)
              if (Number.isFinite(j.speed)) setVoiceSpeed(j.speed)
              setVoiceMsg('已保存')
            } catch (e) {
              setVoiceMsg('保存失败：' + e.message)
            }
          }, 400)
        }, [])

      React.useEffect(() => {
        if (tab === 'voice' && !voice) loadVoice()
      }, [tab, voice, loadVoice])

      /* ---- 嗓子（多角色语音）----
       *
       * 清单来自 /api/voice/roles，源头是插件目录 voices/voice_roles.json
       * （由 _voiceprobe/install_voices.py 生成）。usable=false 的条目也列出来，
       * 只是点不动——比「装好了却找不到」好，能看出是权重没训还是文件被删了。
       */
      const [roles, setRoles] = React.useState(null)
      const [roleMsg, setRoleMsg] = React.useState('')

      const loadRoles = React.useCallback(async () => {
        try {
          const res = await fetch(API + '/api/voice/roles')
          const j = await res.json().catch(() => ({}))
          if (!res.ok) throw new Error(j.error || 'HTTP ' + res.status)
          setRoles(j)
        } catch (e) {
          setRoles({ voices: [], total: 0, usable: 0 })
          setRoleMsg('嗓子清单读取失败：' + e.message)
        }
      }, [])

      const chooseRole = React.useCallback(
        async (id) => {
          setRoleMsg('切换中…')
          try {
            const res = await fetch(API + '/api/voice/role', {
              method: 'POST',
              headers: { 'content-type': 'application/json', 'x-dsh-memory': '1' },
              body: JSON.stringify({ role: id })
            })
            const j = await res.json().catch(() => ({}))
            if (!res.ok) throw new Error(j.error || 'HTTP ' + res.status)
            if (j.roleError) {
              setRoleMsg(j.roleError)
            } else {
              setRoleMsg('')
              if (j && typeof j === 'object' && j.speed !== undefined) setVoice(j)
            }
            await loadRoles()
          } catch (e) {
            setRoleMsg('切换失败：' + e.message)
          }
        },
        [loadRoles]
      )

      React.useEffect(() => {
        if (tab === 'voice' && !roles) loadRoles()
      }, [tab, roles, loadRoles])

      const setVoicePower = React.useCallback(async (want) => {
        if (voiceBusy) return
        setVoiceBusy(true)
        const enabling = Boolean(want)
        setVoiceMsg(
          enabling
            ? (voice && voice.enabled ? '正在重新启动口播引擎…' : '正在开启语音并启动引擎…')
            : '正在关闭…'
        )
        try {
          const res = await fetch(API + '/api/voice', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-dsh-memory': '1' },
            body: JSON.stringify({ enabled: enabling })
          })
          const j = await res.json().catch(() => ({}))
          if (!res.ok) throw new Error(j.error || 'HTTP ' + res.status)
          setVoice(j)
          if (!j.enabled) {
            setVoiceMsg('已关闭。')
          } else if (j.engineStarting) {
            setVoiceMsg('正在启动口播引擎…首次加载约 1–3 分钟，回退 CPU 时会更慢，请稍候。')
          } else if (j.engineReady === true) {
            setVoiceMsg('已开启，口播引擎已就绪。')
          } else {
            setVoiceMsg('已开启，但引擎未就绪：' + (j.engineError || '原因未知'))
          }
        } catch (e) {
          setVoiceMsg('失败：' + e.message)
        } finally {
          setVoiceBusy(false)
        }
      }, [voice, voiceBusy])

      /* 开启后后台启动引擎：请求立即返回，这里轮询到就绪或失败为止 */
      React.useEffect(() => {
        if (tab !== 'voice' || !voice || !voice.enabled || !voice.engineStarting) return undefined
        let stopped = false
        const poll = async () => {
          try {
            const res = await fetch(API + '/api/voice')
            const j = await res.json().catch(() => ({}))
            if (stopped || !res.ok) return
            setVoice(j)
            if (!j.engineStarting) {
              if (j.engineReady === true) setVoiceMsg('口播引擎已就绪，语音已开启。')
              else setVoiceMsg('口播引擎启动失败：' + (j.engineError || '原因未知'))
            }
          } catch {
            /* 单次轮询失败不打断，下一次再取状态 */
          }
        }
        const timer = setInterval(poll, 1500)
        return () => {
          stopped = true
          clearInterval(timer)
        }
      }, [tab, voice && voice.enabled, voice && voice.engineStarting])


      /* 设备：auto → cuda → cpu 循环切换。只写 state.json，重启引擎后才生效 */
      const cycleDevice = React.useCallback(async () => {
        const order = ['auto', 'cuda', 'cpu']
        // 用 devicePref：device 是实际在用的（可能是被回退出来的 cpu），拿它循环就永远到不了 cuda
        const cur = order.indexOf(String((voice && voice.devicePref) || 'auto'))
        const next = order[(cur + 1) % order.length]
        setVoiceMsg('切换设备…')
        try {
          const res = await fetch(API + '/api/voice/device', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-dsh-memory': '1' },
            body: JSON.stringify({ device: next })
          })
          const j = await res.json().catch(() => ({}))
          if (!res.ok) throw new Error(j.error || 'HTTP ' + res.status)
          setVoice(j)
          setVoiceMsg('设备已设为 ' + next + '；重启引擎后生效')
        } catch (e) {
          setVoiceMsg('切换失败：' + e.message)
        }
      }, [voice])

      /* ---- 环境检测（引导式安装）---- */
      const [doctor, setDoctor] = React.useState(null)
      const [doctorBusy, setDoctorBusy] = React.useState(false)
      const [promptMsg, setPromptMsg] = React.useState('')

      const runDoctor = React.useCallback(async () => {
        setDoctorBusy(true)
        setVoiceMsg('正在检测…')
        try {
          const res = await fetch(API + '/api/voice/doctor')
          const j = await res.json().catch(() => ({}))
          if (!res.ok) throw new Error(j.error || 'HTTP ' + res.status)
          setDoctor(j)
          setPromptMsg('')
          setVoiceMsg(
            j.ok
              ? '全部必需环境都已就绪，语音可以直接用。'
              : '发现 ' + (j.blockers || []).length + ' 项必需环境未就绪；可自动修复的项会由「一键修复」处理，硬件/引擎本体按下方指引处理。'
          )
        } catch (e) {
          setVoiceMsg('检测失败：' + e.message)
        }
        setDoctorBusy(false)
      }, [])

      const copyManualPrompt = React.useCallback(async () => {
        const text = (doctor && doctor.manualPrompt) || ''
        if (!text) return
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(text)
          } else {
            const ta = document.getElementById('dsh-voice-manual-prompt')
            if (!ta) throw new Error('prompt box missing')
            ta.focus()
            ta.select()
            if (!document.execCommand('copy')) throw new Error('copy rejected')
          }
          setPromptMsg('已复制，可以粘贴到另一个会话来安装了。')
        } catch {
          const ta = document.getElementById('dsh-voice-manual-prompt')
          if (ta) {
            ta.focus()
            ta.select()
          }
          setPromptMsg('自动复制没成功，已在框中选中文字，请按 Ctrl+C 手动复制。')
        }
      }, [doctor])

      /* ---- 试听 ---- */
      const doTest = React.useCallback(async () => {
        setVoiceMsg('试听中…')
        try {
          const res = await fetch(API + '/api/voice/test', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-dsh-memory': '1' },
            body: JSON.stringify({ volume: voiceVolume })
          })
          const j = await res.json().catch(() => ({}))
          if (!res.ok) throw new Error(j.error || 'HTTP ' + res.status)
          setVoiceMsg(j.message || '已播放')
        } catch (e) {
          setVoiceMsg('试听失败：' + e.message)
        }
      }, [voiceVolume])

      /* ---- 立刻停止播放 ---- */
      const doStop = React.useCallback(async () => {
        try {
          const res = await fetch(API + '/api/voice/stop', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-dsh-memory': '1' },
            body: '{}'
          })
          const j = await res.json().catch(() => ({}))
          if (!res.ok) throw new Error(j.error || 'HTTP ' + res.status)
          setVoiceMsg(j.message || '已停止')
          // 刷新一下状态（playing 可能变了）
          loadVoice()
        } catch (e) {
          setVoiceMsg('停止失败：' + e.message)
        }
      }, [loadVoice])

      /* ---- 一键安装语音资产 ---- */
      const [inst, setInst] = React.useState(null) // { info, status }
      const [instMsg, setInstMsg] = React.useState('')

      const loadInstall = React.useCallback(async () => {
        try {
          const r = await fetch(API + '/api/voice/install')
          const j = await r.json().catch(() => null)
          if (r.ok && j) setInst(j)
        } catch {
          /* 拉不到就保持 */
        }
      }, [])

      // 有安装在跑时高频轮询，空闲时低频
      React.useEffect(() => {
        loadInstall()
        const running = inst && inst.status && inst.status.running
        const t = setInterval(loadInstall, running ? 900 : 15000)
        return () => clearInterval(t)
      }, [loadInstall, inst && inst.status && inst.status.running])

      const doInstall = React.useCallback(async () => {
        setInstMsg('正在启动安装…')
        try {
          const res = await fetch(API + '/api/voice/install', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-dsh-memory': '1' },
            body: '{}'
          })
          const j = await res.json().catch(() => ({}))
          if (j.ok) {
            setInstMsg('修复流程完成：已补齐缺失资产并保存路径' + (voice && voice.enabled ? '；正在按需启动引擎。' : '。'))
            loadVoice()
            loadInstall()
            if (doctor) runDoctor()
          } else {
            setInstMsg('安装失败：' + (j.error || '未知原因'))
            loadInstall()
          }
        } catch (e) {
          setInstMsg('安装失败：' + e.message)
        }
      }, [loadVoice, loadInstall, doctor, runDoctor, voice && voice.enabled])

      const doInstallCancel = React.useCallback(async () => {
        try {
          await fetch(API + '/api/voice/install/cancel', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-dsh-memory': '1' },
            body: '{}'
          })
          setInstMsg('已请求取消')
        } catch {
          /* 忽略 */
        }
      }, [])

      /* 卸载插件装进去的 9 个文件（约 200 MB）。引擎本体是用户自己装的，不碰。 */
      const doUninstall = React.useCallback(async () => {
        if (!window.confirm('卸载语音资产？\n\n会把插件放进去的 9 个文件删掉（约 200 MB）：\n2 个权重、6 个脚本、1 个参考音频。\n\n**引擎本体（约 27 GB）不会动**，语音会顺手关掉。')) return
        setInstMsg('正在卸载…')
        try {
          const res = await fetch(API + '/api/voice/uninstall', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-dsh-memory': '1' },
            body: '{}'
          })
          const j = await res.json().catch(() => ({}))
          if (j.ok) {
            setInstMsg(`卸干净了：删掉 ${(j.removed || []).length} 个文件，引擎本体还在`)
          } else {
            const bad = (j.failed || []).map((f) => f.rel).join('、')
            setInstMsg('卸载没完全成功：' + (bad || j.error || '未知原因'))
          }
          loadVoice()
          loadInstall()
        } catch (e) {
          setInstMsg('卸载失败：' + e.message)
        }
      }, [loadVoice, loadInstall])

      /*
       * 徽章只认磁盘。以前它读安装任务的 phase，那个值只记得
       * 「这次启动跑过安装没有」——换台机器进来是 idle（明明装好了却显示未安装），
       * 本机装完删了文件又还是 done（明明没了却显示已安装）。两头都会撒谎。
       *
       * present / missing 都做兜底：万一拿到的是旧结构（没有这两个数组），
       * 也不能让整个面板白屏。
       */
      const diskState = (inst && inst.status && inst.status.disk) || null
      const diskPresent = (diskState && Array.isArray(diskState.present) ? diskState.present : []) || []
      const diskMissing = (diskState && Array.isArray(diskState.missing) ? diskState.missing : []) || []
      const diskTotal = (diskState && Number(diskState.total)) || diskPresent.length + diskMissing.length
      const installRunning = Boolean(inst && inst.status && inst.status.running)
      const installedLabel = installRunning
        ? '安装中'
        : diskState && diskState.installed === 'full'
          ? '已安装'
          : diskState && diskState.installed === 'partial'
            ? '部分安装'
            : '未安装'
      const installedPill = diskState && diskState.installed === 'full' && !installRunning ? 'ok' : 'warn'
      const canUninstall = diskPresent.length > 0 && !installRunning
      const repairLabel = installRunning
        ? '正在修复…'
        : diskState && diskState.installed === 'full'
          ? '一键修复（检查并启动）'
          : '一键安装缺失资产'

      const voiceEnabled = Boolean(voice && voice.enabled)
      const voiceStarting = voiceEnabled && Boolean(voice && voice.engineStarting)
      const voiceReady = Boolean(voice && voice.engineReady === true)
      const primaryVoiceLabel = voiceStarting
        ? '正在启动引擎…'
        : !voiceEnabled
          ? '开启语音'
          : voiceReady
            ? '关闭语音'
            : '启动引擎'

      const voiceView = h(
        'div',
        { style: { ...S.main, display: 'block', overflowY: 'auto' } },
        h(
          'div',
          { style: S.card },
          h(
            'div',
            { style: { ...S.cardTitle, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
            '🔊 语音朗读',
            h(
              'span',
              { style: S.pill(voice && voice.playing ? 'warn' : voice && voice.enabled ? 'ok' : undefined) },
              voice && voice.playing ? '🔊 正在播' : voice && voice.enabled ? '已开启' : '已关闭'
            )
          ),
          h(
            'div',
            { style: S.msg },
            '用本机的 GPT-SoVITS 引擎把回复合成成语音。点「开启语音」会自动启动本机 API；首次加载约 1–3 分钟，设备不可用时回退 CPU 会更慢，面板会一直显示进度。引擎没装好或启动失败时会给出原因，不会只显示已开启却一直不出声。'
          ),
          h(
            'div',
            { style: S.row },
            h(
              'button',
              {
                style: S.btn(true),
                disabled: voiceBusy || voiceStarting,
                onClick: () => {
                  if (voiceStarting) return
                  if (!voiceEnabled || !voiceReady) setVoicePower(true)
                  else setVoicePower(false)
                }
              },
              primaryVoiceLabel
            ),
            voiceEnabled && (voiceStarting || !voiceReady)
              ? h('button', { style: S.btn(false), disabled: voiceBusy, onClick: () => setVoicePower(false) }, '关闭语音')
              : null,
            h(
              'span',
              { style: { ...S.pill(voice && voice.cpu ? 'warn' : undefined), marginRight: 6 } },
              '设备：' +
                ((voice && voice.devicePref) || 'auto') +
                (voice && voice.deviceActual ? ' → ' + voice.deviceActual : '') +
                (voice && voice.cpu ? '（约 1.15× 实时）' : '')
            ),
            h('button', { style: S.btn(false), onClick: cycleDevice }, '切换设备'),
            h('button', { style: S.btn(false), onClick: loadVoice }, '刷新状态'),
            h('button', { style: S.btn(false), disabled: doctorBusy, onClick: runDoctor }, doctorBusy ? '检测中…' : '环境检测'),
            h(
              'button',
              { style: S.btn(false), onClick: doStop },
              voice && voice.playing ? '⏹ 停止播放' : '停止播放'
            )
          )
        ),
        /* ---- 换电脑 / 别人装：语音资产说明 ---- */
        /* ---- 换电脑 / 别人装：一键安装语音资产 ---- */
        h(
          'div',
          { style: S.card },
          h(
            'div',
            { style: { ...S.cardTitle, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
            '📦 一键装好她的声音',
            h('span', { style: S.pill(installedPill) }, installedLabel)
          ),
          h(
            'div',
            { style: { ...S.path, marginBottom: 8 } },
            '先检测缺什么，再只补缺的：语音资产（权重、脚本、参考音频，约 200 MB）会自动下载，磁盘上完整且体积达标的文件直接跳过不覆盖。' +
              '有文件缺失或缩水时只补这些文件；资产齐全时按钮只做环境复检并尝试启动引擎。'
          ),
          /* 前置条件说明 */
          h(
            'div',
            { style: { ...S.path, marginBottom: 6 } },
            h('span', { style: { color: C.warn } }, '⚠️ 需要：'),
            '需要已装好的 GPT-SoVITS v5 引擎；NVIDIA 显卡强烈推荐，没有时仍可用 CPU（更慢）'
          ),
          /* 磁盘实况：缺哪几个、差几个 */
          diskState
            ? h(
                'div',
                { style: { ...S.path, marginBottom: 6 } },
                diskState.installed === 'full'
                  ? `磁盘上 ${diskTotal} 个文件都在。`
                  : `磁盘上 ${diskPresent.length}/${diskTotal} 个文件在位，缺 ${diskMissing.length} 个` +
                    (diskMissing.length
                      ? '（' + diskMissing.slice(0, 2).map((m) => m.rel).join('、') +
                        (diskMissing.length > 2 ? ' 等' : '') + '）'
                      : '')
              )
            : null,
          /* 按钮行 */
          h(
            'div',
            { style: S.row },
            h(
              'button',
              {
                style: S.btn(true),
                disabled: Boolean(inst && inst.status && inst.status.running),
                onClick: doInstall
              },
              repairLabel
            ),
            inst && inst.status && inst.status.running
              ? h('button', { style: S.btn(false), onClick: doInstallCancel }, '取消')
              : null,
            /* 卸载：只在磁盘上真有东西时才出现 */
            canUninstall && !installRunning
              ? h('button', { style: S.btn(false), onClick: doUninstall }, '卸载')
              : null,
            h('button', { style: S.btn(false), onClick: loadInstall }, '刷新')
          ),
          /* 进度条 */
          inst && inst.status && (inst.status.running || inst.status.phase === 'done' || inst.status.phase === 'failed')
            ? h(
                'div',
                { style: { marginTop: 10 } },
                h(
                  'div',
                  {
                    style: {
                      height: 6,
                      borderRadius: 3,
                      background: 'rgba(127,127,127,0.18)',
                      overflow: 'hidden'
                    }
                  },
                  h('div', {
                    style: {
                      height: '100%',
                      width: Math.max(0, Math.min(100, Number(inst.status.percent) || 0)) + '%',
                      background:
                        inst.status.phase === 'failed'
                          ? C.warn
                          : inst.status.phase === 'done'
                            ? C.ok
                            : C.acc,
                      transition: 'width 0.3s'
                    }
                  })
                ),
                h(
                  'div',
                  { style: { ...S.path, marginTop: 5 } },
                  (inst.status.message || '') +
                    (inst.status.detail ? '  ·  ' + inst.status.detail : '') +
                    (inst.status.percent ? '  (' + inst.status.percent + '%)' : '')
                ),
                inst.status.error
                  ? h('div', { style: { ...S.path, color: C.warn, marginTop: 4 } }, '原因：' + inst.status.error)
                  : null
              )
            : null,
          instMsg ? h('div', { style: { ...S.msg, marginTop: 8 } }, instMsg) : null,
          /* 折叠的技术说明 */
          h(
            'div',
            { style: { ...S.path, marginTop: 10, color: C.dim } },
            '会放这些文件：权重 → 引擎的 SoVITS_weights_v5turbo/ 和 GPT_weights_v2/；' +
              '脚本与参考音频 → 工作区根目录；配置自动写入 engineDir / scriptPath / model / ref。'
          )
        ),
        /* ---- 手动安装提示：只有环境检测发现插件不会自动装的项时才生成 ---- */
        doctor && doctor.manualPrompt
          ? h(
              'div',
              { style: S.card },
              h(
                'div',
                { style: { ...S.cardTitle, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
                '需要手动安装的项目',
                h('span', { style: S.pill('warn') }, '可复制提示词')
              ),
              h(
                'div',
                { style: { ...S.path, marginBottom: 8 } },
                '先点上面的「一键修复」，让插件把语音资产、可回退的配置和引擎启动这些能自动做的先做完；剩下的引擎本体、运行时依赖、显卡驱动或磁盘空间需要手动处理。下面这段提示词已按本次检测结果生成，复制到另一个会话即可让它接手并验证到可直接口播。'
              ),
              h('textarea', {
                id: 'dsh-voice-manual-prompt',
                readOnly: true,
                value: doctor.manualPrompt,
                rows: 18,
                onFocus: (e) => {
                  try { e.target.select() } catch { /* 忽略 */ }
                },
                style: {
                  width: '100%',
                  boxSizing: 'border-box',
                  resize: 'vertical',
                  padding: '10px 12px',
                  borderRadius: 8,
                  border: '1px solid rgba(127,127,127,0.28)',
                  background: 'rgba(127,127,127,0.06)',
                  color: 'inherit',
                  fontFamily: 'Consolas, "Microsoft YaHei", monospace',
                  fontSize: 12,
                  lineHeight: 1.65,
                  whiteSpace: 'pre-wrap'
                }
              }),
              h(
                'div',
                { style: { ...S.row, marginTop: 8, alignItems: 'center' } },
                h('button', { style: S.btn(true), onClick: copyManualPrompt }, promptMsg.startsWith('已复制') ? '已复制 ✓' : '复制提示词'),
                h(
                  'a',
                  {
                    href: 'https://github.com/RVC-Boss/GPT-SoVITS',
                    target: '_blank',
                    rel: 'noreferrer',
                    style: { color: C.acc, wordBreak: 'break-all' }
                  },
                  '→ GPT-SoVITS 官方仓库'
                ),
                promptMsg
                  ? h('span', { style: { ...S.path, color: promptMsg.startsWith('已复制') ? C.ok : C.warn } }, promptMsg)
                  : h('span', { style: { ...S.path, color: C.dim } }, '点复制后直接粘贴到另一个会话；检测结果变了，提示词会跟着更新。')
              )
            )
          : doctor
            ? h(
                'div',
                { style: S.card },
                h(
                  'div',
                  { style: { ...S.cardTitle, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
                  '手动安装提示',
                  h('span', { style: S.pill('ok') }, '当前无需手动安装')
                ),
                h(
                  'div',
                  { style: S.path },
                  '环境检测没有发现需要手动安装的项目。缺失的语音资产、可回退的配置和未启动的引擎都可以由「一键修复」自动处理；以后检测到引擎本体、驱动或磁盘空间问题时，这里会自动出现可复制的提示词。'
                )
              )
            : h(
                'div',
                { style: S.card },
                h('div', { style: S.cardTitle }, '手动安装提示'),
                h(
                  'div',
                  { style: { ...S.path, marginBottom: 6 } },
                  '先点「环境检测」。如果发现 GPT-SoVITS 本体、运行时依赖、显卡驱动或磁盘空间需要手动处理，这里会自动生成一段可直接复制到其他会话的提示词。'
                ),
                h(
                  'div',
                  { style: S.row },
                  h(
                    'a',
                    {
                      href: 'https://github.com/RVC-Boss/GPT-SoVITS',
                      target: '_blank',
                      rel: 'noreferrer',
                      style: { color: C.acc, wordBreak: 'break-all' }
                    },
                    '→ GPT-SoVITS 官方仓库'
                  )
                )
              ),
        /* ---- 检测结果 ---- */
        doctor
          ? h(
              'div',
              { style: S.card },
              h(
                'div',
                { style: { ...S.cardTitle, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
                '环境检测',
                h('span', { style: S.pill(doctor.ok ? 'ok' : 'warn') }, doctor.ok ? '齐全' : '有待处理')
              ),
              ...(doctor.items || []).map((it, i) =>
                h(
                  'div',
                  { key: i, style: { ...S.path, marginBottom: 4 } },
                  h('span', { style: { color: it.ok ? C.ok : it.level === 'optional' ? C.dim : C.warn } }, it.ok ? '✅ ' : it.level === 'optional' ? '⚪ ' : it.level === 'warn' ? '⚠️ ' : '❌ '),
                  h('span', { style: { fontWeight: 600 } }, it.label + '：'),
                  h('span', null, it.detail),
                  it.ok ? null : h('span', { style: { color: C.dim } }, it.required ? '　[必需]' : '　[可选/建议]'),
                  it.hint ? h('div', { style: { color: C.dim, marginLeft: 18, marginTop: 2 } }, '↳ ' + it.hint) : null
                )
              )
            )
          : null,
        /* ---- 装不装得上：引导 ---- */
        h(
          'div',
          { style: S.card },
          h('div', { style: S.cardTitle }, '还没装引擎？按这个来'),
          h(
            'div',
            { style: S.msg },
            '语音引擎本体约 10–27 GB，体积和授权都不适合塞进插件自动下载，因此这一项仍需手动安装；' +
              '装好后，其余缺失的语音权重、脚本、参考音频、配置和启动都可以由插件检测并自动补齐。'
          ),
          ...(doctor && doctor.steps ? doctor.steps : []).map((st) =>
            h(
              'div',
              { key: st.n, style: { ...S.path, marginTop: 8, lineHeight: 1.7 } },
              h('span', { style: { fontWeight: 600 } }, `${st.n}. ${st.title}`),
              h('div', { style: { color: C.dim, marginLeft: 12 } }, st.desc),
              st.cmd
                ? h('div', { style: { marginLeft: 12, fontFamily: 'Consolas,monospace', color: C.acc, wordBreak: 'break-all' } }, st.cmd)
                : null,
              st.url
                ? h('div', { style: { marginLeft: 12, color: C.acc, wordBreak: 'break-all' } }, st.url)
                : null,
              st.note ? h('div', { style: { marginLeft: 12, color: C.dim } }, st.note) : null
            )
          )
        ),
        /* ---- 音量 ---- */
        h(
          'div',
          { style: S.card },
          h('div', { style: S.cardTitle }, '音量'),
          h(
            'div',
            { style: S.msg },
            '只改波形幅度，不动系统音量。+6 dB 约两倍响，−6 dB 约一半。峰值超了会自动软限幅，不会爆音。'
          ),
          h(
            'div',
            { style: { ...S.row, marginTop: 10 } },
            h('input', {
              type: 'range',
              min: -12,
              max: 12,
              step: 1,
              value: voiceVolume,
              style: { flex: '1 1 200px', minWidth: 140 },
                onChange: (e) => {
                    const v = Number(e.target.value)
                    setVoiceVolume(v)
                    scheduleSave({ volume: v })
                  }
            }),
            h('span', { style: { ...S.path, minWidth: 70, textAlign: 'right' } },
              (voiceVolume > 0 ? '+' : '') + voiceVolume + ' dB'),
            h(
              'button',
              {
                style: S.btn(false),
                onClick: async () => {
                  setVoiceMsg('试听中…')
                  try {
                    const res = await fetch(API + '/api/voice/test', {
                      method: 'POST',
                      headers: { 'content-type': 'application/json', 'x-dsh-memory': '1' },
                      body: JSON.stringify({ volume: voiceVolume })
                    })
                    const j = await res.json().catch(() => ({}))
                    if (!res.ok) throw new Error(j.error || 'HTTP ' + res.status)
                    setVoiceMsg(j.message || '已播放')
                  } catch (e) {
                    setVoiceMsg('试听失败：' + e.message)
                  }
                }
              },
              '试听'
            )
          )
        ),
        /* ---- 语速 ---- */
        h(
          'div',
          { style: S.card },
          h('div', { style: S.cardTitle }, '语速'),
          h('div', { style: S.path },
            '不拖就「跟随角色」——每个角色的语速是照他自己参考音频的韵律一个个搜出来的，' +
            '差异不小（格蕾修 0.88、凯文/苏/樱 1.00、其余 0.92~0.96）。拖动会盖掉那个值。'),
          h(
            'div',
            { style: S.row },
            h('input', {
              type: 'range',
              min: 0.6,
              max: 1.4,
              step: 0.01,
              value: Number.isFinite(voiceSpeed) ? voiceSpeed : 1.0,
              style: { flex: '1 1 200px', minWidth: 140 },
              onChange: (e) => {
                    const v = Number(e.target.value)
                    setVoiceSpeed(v)
                    scheduleSave({ speed: v })
                  }
            }),
            h('span', { style: { ...S.path, minWidth: 70, textAlign: 'right' } },
              Number.isFinite(voiceSpeed) ? voiceSpeed.toFixed(2) + '×' : '跟随角色'),
            h('button', {
              type: 'button',
              style: { marginLeft: 8 },
              onClick: () => {
                // 清掉覆盖：存 0 表示「不指定」，后端会退回跟随角色
                setVoiceSpeed(null)
                scheduleSave({ speed: null })
              }
            }, '跟随角色')
          )
        ),
        /* ---- 嗓子：用谁的声音 ---- */
        h(
          'div',
          { style: S.card },
          h('div', { style: S.cardTitle }, '嗓子'),
          h(
            'div',
            { style: S.path },
            '留空就跟着记忆包走——装了谁的人设就用谁的声音。也可以在这里手动指定，覆盖掉这个跟随。'
          ),
          (() => {
            const list = (roles && roles.voices) || []
            if (!list.length) {
              return h(
                'div',
                { style: S.msg },
                roleMsg || '还没读到嗓子清单。角色语音要等训练完、切进插件 voices/ 之后才会出现在这里。'
              )
            }
            const current = String((voice && voice.role) || '')
            const installed = String((voice && voice.installedRole) || '')
            /*
             * 手动指定的嗓子跟当前人设不是一个人时，要说出来。
             * 用户实测报告过：「音色没跟随记忆包切换」——其实是被点过的角色钉住了，
             * 面板却只显示「手动指定 sakura」，看不出该改回跟随。
             */
            const nameOf = (id) => {
              if (!id) return '爱莉希雅（内置）'
              const hit = list.find((x) => String(x.id) === id)
              return (hit && hit.name) || id
            }
            const mismatch = current && installed && current !== installed
            const rows = [
              h(
                'button',
                {
                  key: '__follow',
                  style: S.btn(!current),
                  onClick: () => chooseRole('')
                },
                '跟随记忆包' +
                  (!current ? '（当前：' + nameOf(installed) + '）' : '')
              )
            ]
            for (const item of list) {
              const id = String(item.id || '')
              const on = current === id || (id === 'elysia' && current === '')
              const label = (item.name || id) + (on ? '（当前）' : '')
              if (!item.usable) {
                rows.push(
                  h(
                    'span',
                    {
                      key: id,
                      style: { ...S.pill(), cursor: 'not-allowed', opacity: 0.6 },
                      title: item.reason || '还不可用'
                    },
                    label + '　' + (item.reason || '不可用')
                  )
                )
                continue
              }
              rows.push(
                h(
                  'button',
                  { key: id, style: S.btn(on), onClick: () => chooseRole(id) },
                  label
                )
              )
            }
            return h(
              'div',
              null,
              h(
                'div',
                { style: { display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 } },
                rows
              ),
              mismatch
                ? h(
                    'div',
                    { style: { ...S.path, marginTop: 6, color: C.warn } },
                    '现在念的是「' + nameOf(current) + '」，但人设装的是「' + nameOf(installed) +
                      '」——想让嗓子跟着人设走，点上面那个「跟随记忆包」。'
                  )
                : null
            )
          })(),
          h(
            'div',
            { style: { ...S.path, marginTop: 8 } },
            '清单：' + ((roles && roles.total) || 0) + ' 个角色，可用 ' + ((roles && roles.usable) || 0) + ' 个' +
              (roles && roles.file ? '　（' + roles.file + '）' : '')
          ),
          roleMsg ? h('div', { style: { ...S.msg, marginTop: 6 } }, roleMsg) : null
        ),
        voice
          ? h(
              'div',
              { style: S.card },
              h('div', { style: S.cardTitle }, '当前状态'),
              h('div', { style: S.path }, '引擎：' + (voice.engineUrl || '')),
              h(
                'div',
                { style: { ...S.path, color: voice.engineReady === false && !voice.engineStarting ? C.warn : undefined } },
                '引擎状态：' +
                  (voice.engineStarting
                    ? '启动中…'
                    : voice.engineReady === true
                      ? '运行中'
                      : voice.engineReady === false
                        ? '未运行' + (voice.engineError ? '（' + voice.engineError + '）' : '')
                        : '未探测')
              ),
              h('div', { style: S.path }, '模型：' + (voice.model || '') + '　参考：' + (voice.ref || '')),
              h(
                'div',
                { style: S.path },
                '嗓子：' +
                  (voice.roleNow
                    ? voice.roleNow
                    : '爱莉希雅（内置）') +
                  (voice.role
                    ? '（手动指定' + (voice.installedRole && voice.role !== voice.installedRole ? '，人设是 ' + voice.installedRole : '') + '）'
                    : '（跟随记忆包）')
              ),
              h('div', { style: S.path }, '失败连击：' + (voice.failStreak || 0)),
              voice.cooldownUntil
                ? h('div', { style: { ...S.path, color: C.warn } }, '熔断至：' + voice.cooldownUntil)
                : null,
              voice.lastAt ? h('div', { style: S.path }, '上次朗读：' + voice.lastAt) : null
            )
          : null,
        h(
          'div',
          { style: S.card },
          h('div', { style: S.cardTitle }, '怎么用'),
          h(
            'div',
            { style: S.path },
            '对话里：memory_file_voice({action:"enable"}) 开 · check 探活 · say 直接合成 · clean 只看清洗效果'
          ),
          h(
            'div',
            { style: S.msg },
            '这一页只管开关。真正合成走 elysia_say.py（带后处理链），网页不重复实现。'
          )
        ),
        voiceMsg ? h('div', { style: { ...S.msg, marginTop: 8 } }, voiceMsg) : null
      )

      const settingsView = h(
        'div',
        { style: { ...S.main, display: 'block' } },
        h(
          'div',
          { style: S.card },
          h('div', { style: S.cardTitle }, '质疑度'),
          h(
            'div',
            { style: S.row },
            h('input', {
              type: 'range',
              min: 0,
              max: 10,
              step: 1,
              value: skep.level,
              style: { flex: 1, minWidth: 160 },
              onChange: (e) => setSkep({ ...skep, level: e.target.value })
            }),
            h('strong', null, String(skep.level)),
            h('span', { style: S.hint }, '/ 10')
          ),
          h(
            'div',
            { style: S.row },
            h(
              'label',
              { style: { display: 'flex', gap: 6, alignItems: 'center' } },
              h('input', {
                type: 'checkbox',
                checked: skep.auto !== false,
                onChange: (e) => setSkep({ ...skep, auto: e.target.checked })
              }),
              '连续未更优自动降档'
            ),
            h('span', { style: S.hint }, '阈值'),
            h('input', {
              type: 'number',
              min: 1,
              max: 10,
              style: S.num,
              value: skep.decayAfter,
              onChange: (e) => setSkep({ ...skep, decayAfter: e.target.value })
            }),
            h('span', { style: S.hint }, '次'),
            h('button', { style: S.btn(true), onClick: saveSkep, disabled: busy }, '保存质疑度')
          ),
          h(
            'div',
            { style: S.hint },
            '当前 ' +
              (skepState.level ?? '?') +
              '/10，连续未更优 ' +
              (skepState.noGainStreak ?? 0) +
              '/' +
              (skepState.decayAfter ?? 3) +
              ' 次。质疑度越高，检索时越容易去翻归档。'
          )
        ),
        h(
          'div',
          { style: S.card },
          h('div', { style: S.cardTitle }, '注入档位'),
          h(
            'div',
            { style: S.row },
            ...PROFILES.map((item) =>
              h(
                'button',
                {
                  key: item.id,
                  style: S.btn(item.id === profile),
                  onClick: () => saveProfile(item.id),
                  disabled: busy
                },
                item.label
              )
            ),
            h('span', { style: S.hint }, (PROFILES.find((p) => p.id === profile) || {}).hint || '')
          )
        ),
        h(
          'div',
          { style: S.card },
          h('div', { style: S.cardTitle }, '存储位置（双硬盘分区镜像）'),
          h(
            'div',
            { style: S.row },
            h('span', { style: S.hint }, '主文件'),
            h('input', {
              style: S.mono,
              value: paths.primary,
              spellCheck: false,
              onChange: (e) => setPaths({ ...paths, primary: e.target.value })
            })
          ),
          h(
            'div',
            { style: S.row },
            h('span', { style: S.hint }, '镜像'),
            h('input', {
              style: S.mono,
              value: paths.mirror,
              spellCheck: false,
              placeholder: '留空=不启用镜像',
              onChange: (e) => setPaths({ ...paths, mirror: e.target.value })
            }),
            h('button', { style: S.btn(false), onClick: savePaths, disabled: busy }, '迁移')
          ),
          h('div', { style: S.hint }, '迁移会把记忆文件搬到新位置并双写；旧位置文件会被删除。')
        ),
        h(
          'div',
          { style: S.card },
          h('div', { style: S.cardTitle }, '流水过期（TTL）'),
          h(
            'div',
            { style: S.row },
            h('span', { style: S.hint }, 'requests'),
            h('input', {
              type: 'number',
              min: 0,
              style: S.num,
              value: ttl.requests,
              onChange: (e) => setTtl({ ...ttl, requests: e.target.value })
            }),
            h('span', { style: S.hint }, '天'),
            h('span', { style: S.hint }, 'sessions'),
            h('input', {
              type: 'number',
              min: 0,
              style: S.num,
              value: ttl.sessions,
              onChange: (e) => setTtl({ ...ttl, sessions: e.target.value })
            }),
            h('span', { style: S.hint }, '天'),
            h('button', { style: S.btn(false), onClick: saveTtl, disabled: busy }, '保存')
          ),
          h('div', { style: S.hint }, '过期后不再注入提示词，但仍可检索到（标「已过期」）；0 = 不过期。')
        ),
        h(
          'div',
          { style: S.card },
          h('div', { style: S.cardTitle }, '备份与版本'),
          h(
            'div',
            { style: S.row },
            h(
              'a',
              {
                href: API + '/api/export',
                target: '_blank',
                rel: 'noreferrer',
                style: { ...S.btn(false), textDecoration: 'none', color: 'inherit' }
              },
              '导出 JSON'
            ),
            h('button', { style: S.btn(false), onClick: loadHistory, disabled: busy }, '查看历史版本')
          ),
          history.length
            ? h(
                'ul',
                { style: S.match },
                ...history.slice(0, 8).map((item) =>
                  h(
                    'li',
                    { key: item.name, style: S.matchItem },
                    h(
                      'button',
                      {
                        style: { ...S.btn(false), padding: '2px 8px', fontSize: 11 },
                        onClick: () => showDiff(item.name),
                        disabled: busy
                      },
                      item.name.slice(0, 28) + ' · ' + (item.bytes / 1024).toFixed(1) + ' KB'
                    )
                  )
                )
              )
            : null,
          diff
            ? h(
                'div',
                { style: { ...S.hint, maxHeight: 170, overflowY: 'auto', marginTop: 6 } },
                '对比 ' + diff.from + ' → ' + diff.to + '：+' + diff.added.length + ' / -' + diff.removed.length,
                ...diff.added.slice(0, 5).map((line, i) => h('div', { key: 'a' + i, style: { color: C.ok } }, '+ ' + line)),
                ...diff.removed.slice(0, 5).map((line, i) => h('div', { key: 'r' + i, style: { color: C.warn } }, '- ' + line))
              )
            : null
        ),
        (() => {
          const st = (state && state.stickers) || { count: 0, dir: '', items: [] }
          return h(
            'div',
            { style: S.card },
            h('div', { style: S.cardTitle }, '表情包（' + (st.count || 0) + ' 张）'),
            h('div', { style: S.hint }, st.dir || '（目录未就绪）'),
            h(
              'div',
              { style: S.row },
              h(
                'label',
                { style: { ...S.btn(true), cursor: 'pointer', display: 'inline-block' } },
                '导入图片',
                h('input', {
                  type: 'file',
                  accept: 'image/*',
                  multiple: true,
                  style: { display: 'none' },
                  onChange: (e) => {
                    void uploadStickers(e.target.files)
                    e.target.value = ''
                  }
                })
              ),
              h('button', { style: S.btn(false), onClick: () => void load(), disabled: busy }, '刷新')
            ),
            h(
              'div',
              {
                style: {
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(72px, 1fr))',
                  gap: 6,
                  marginTop: 8
                }
              },
              ...(st.items || []).slice(0, 60).map((item) =>
                h(
                  'div',
                  { key: item.file, style: { position: 'relative', borderRadius: 6, overflow: 'hidden', background: 'rgba(0,0,0,.06)' } },
                  h('img', {
                    src: item.url,
                    alt: item.file,
                    title: item.file + ' [' + (item.moods || []).join('/') + ']',
                    style: { width: '100%', height: 72, objectFit: 'cover', display: 'block' }
                  }),
                  h(
                    'button',
                    {
                      style: {
                        position: 'absolute',
                        top: 2,
                        right: 2,
                        border: 'none',
                        borderRadius: 4,
                        background: 'rgba(0,0,0,.55)',
                        color: '#fff',
                        fontSize: 10,
                        padding: '1px 4px',
                        cursor: 'pointer'
                      },
                      onClick: () => void deleteSticker(item.file)
                    },
                    '×'
                  )
                )
              )
            )
          )
        })(),
        h(
          'div',
          { style: S.card },
          h('div', { style: S.cardTitle }, '维护'),
          h(
            'div',
            { style: S.row },
            h('button', { style: S.btn(false), onClick: reconcile, disabled: busy }, '对账回补'),
            h('button', { style: S.btn(false), onClick: rebalance, disabled: busy }, '按命中频率重分层'),
            h('button', { style: S.btn(false), onClick: () => void load(), disabled: busy }, '重新读取')
          )
        ),
        h('div', { style: S.msg }, msg)
      )

      const indexView = h(
        'div',
        { style: { ...S.main, display: 'block' } },
        h(
          'div',
          { style: S.grid },
          h(
            'div',
            { style: S.stat },
            h('div', { style: S.statLabel }, '关键词索引'),
            h('div', { style: S.statValue }, String(indexStats.count ?? 0)),
            h('div', { style: S.statLabel }, '条记录')
          ),
          h(
            'div',
            { style: S.stat },
            h('div', { style: S.statLabel }, '命中合计'),
            h('div', { style: S.statValue }, String(indexStats.hits ?? 0)),
            h('div', { style: S.statLabel }, '从未命中 ' + (indexStats.idle ?? 0))
          ),
          h(
            'div',
            { style: S.stat },
            h('div', { style: S.statLabel }, '联想词'),
            h('div', { style: S.statValue }, String(indexStats.coocTerms ?? 0)),
            h('div', { style: S.statLabel }, '来自共现统计')
          ),
          h(
            'div',
            { style: S.stat },
            h('div', { style: S.statLabel }, '归档'),
            h('div', { style: S.statValue }, String(archive.count ?? 0)),
            h('div', { style: S.statLabel }, ((archive.bytes ?? 0) / 1024).toFixed(1) + ' KB')
          ),
          h(
            'div',
            { style: S.stat },
            h('div', { style: S.statLabel }, '最佳方法库'),
            h('div', { style: S.statValue }, String(settings.methodbooks ?? 0)),
            h('div', { style: S.statLabel }, '个任务')
          ),
          h(
            'div',
            { style: S.stat },
            h('div', { style: S.statLabel }, '分区上限'),
            h('div', { style: S.statValue }, String(settings.entryCap ?? 200)),
            h('div', { style: S.statLabel }, '保护期 ' + (settings.graceDays ?? 3) + ' 天')
          )
        ),
        h(
          'div',
          { style: { ...S.card, marginTop: 10 } },
          h('div', { style: S.cardTitle }, '归档分区'),
          h(
            'div',
            { style: S.hint },
            (archive.sections && archive.sections.length ? archive.sections.join('、') : '（还没有条目进归档）') +
              '  · 归档不注入提示词，主文件命中不足时按质疑度兜底检索'
          )
        ),
        h(
          'div',
          { style: S.card },
          h('div', { style: S.cardTitle }, '安装自检'),
          settings.selfTest
            ? h(
                'div',
                { style: S.hint },
                (settings.selfTest.ok ? '✅ 通过' : '⚠️ 未通过') +
                  ' · ' +
                  (settings.selfTest.mode || '?') +
                  ' · ' +
                  (settings.selfTest.entries ?? 0) +
                  '/' +
                  (settings.selfTest.expected ?? 0) +
                  ' 条 · ' +
                  (settings.selfTest.ms ?? 0) +
                  'ms · v' +
                  (settings.selfTest.version || settings.version || '?') +
                  (settings.selfTest.detail ? ' · ' + settings.selfTest.detail : '')
              )
            : h('div', { style: S.hint }, '本版本尚未跑过自检（首次启用时自动执行，只写临时目录）')
        ),
        h(
          'div',
          { style: S.card },
          h('div', { style: S.cardTitle }, '文件位置'),
          h('div', { style: S.path }, '主文件：' + (state ? state.primaryPath : '')),
          h('div', { style: S.path }, '镜像：' + (state && state.mirrorPath ? state.mirrorPath : '（未配置）'))
        ),
        h('div', { style: S.msg }, msg)
      )

      /*
       * 设置页 = 原来的设置视图 + 索引/维护视图，纵向叠在一列滚动里。
       * 两块内容各自完整保留，只是不再占两个 tab。
       */
      const settingsTabView = h(
        'div',
        { style: { ...S.main, display: 'block', overflowY: 'auto', padding: 0 } },
        settingsView,
        indexView
      )

      return h(
        'div',
        { style: S.root },
        headBar,
        tabBar,
        tab === 'stats'
          ? h(StatsView, {
              data: statsData,
              busy: statsBusy,
              msg: statsMsg,
              onRefresh: loadStats
            })
          : tab === 'persona'
            ? personaView
            : tab === 'voice'
              ? voiceView
              : settingsTabView
      )
    }

    /*
     * 微信式口播气泡：头像 + 名字 + 粉色气泡（口播文字）+ 可点击语音条。
     * 数据来自 host 侧 /api/voice/latest（最近一条口播的文本 + 音频文件名）。
     *
     * 挂在 conversation.chat.turnTail 槽位，每一轮结束后出现在对话流末尾，
     * 模拟微信「对方发来一条消息」的样式。
     */
    /*
     * ⚠️ turnTail 是**每个 Turn 一个节点**，不是「整个对话只一个」。
     *
     * DSH 的 TurnTailNodeView 对每个 turn-tail 节点都 renderSlot 一次，
     * 而我们读的是 host 侧「最近一条口播」这个全局值 —— 结果是：
     * 跑完 N 轮，历史上每个轮尾都挂着**同一条**最新气泡，每一条还各自 1.5s 轮询。
     *
     * 这里用「已挂载实例里 seq 最大的那个才显示」来收敛成一条。
     * seq 没传（老版本宿主）时退化成原来的行为，不额外制造空白。
     */
    /* 气泡数据的共享轮询：一个定时器 + 一组订阅者（见 SpeechBubble） */
    const bubbleListeners = new Set()
    let bubbleTimer = null
    /* 每个会话各存一份最新的口播——气泡不能串窗口 */
    const bubbleLatest = new Map()
    /*
     * 当前可见会话上报：同一会话可能有多个轮尾气泡组件，按 sid 计数，
     * 只有最后一个组件卸载/换会话时才告诉服务端“离开”，避免误停。
     */
    const activeSpeechViews = new Map()
    let reportedSpeechSid = '__unset__'
    function reportActiveSpeechSession(sid) {
      if (!sid) return
      activeSpeechViews.set(sid, (activeSpeechViews.get(sid) || 0) + 1)
      if (reportedSpeechSid === sid) return
      reportedSpeechSid = sid
      try {
        void fetch(API + '/api/voice/active', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-dsh-memory': '1' },
          body: JSON.stringify({ sessionId: sid })
        }).catch(() => {})
      } catch {
        /* 网络失败不拖垮气泡 */
      }
    }
    function releaseActiveSpeechSession(sid) {
      if (!sid) return
      const left = (activeSpeechViews.get(sid) || 0) - 1
      if (left > 0) {
        activeSpeechViews.set(sid, left)
        return
      }
      activeSpeechViews.delete(sid)
      if (reportedSpeechSid !== sid) return
      // 理论上同一时刻只有一个会话视图；若还有别的（过渡挂载），切到它
      const next = Array.from(activeSpeechViews.keys()).pop() || ''
      reportedSpeechSid = next
      try {
        void fetch(API + '/api/voice/active', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-dsh-memory': '1' },
          body: JSON.stringify({ sessionId: next })
        }).catch(() => {})
      } catch {
        /* 忽略 */
      }
    }

    /*
     * 拉口播要带 ?session=。
     *
     * 原来这里拉的是全局唯一一条 lastSpeech，而 turnTail 槽位的 scope 是
     * session —— 于是 A 窗口念的那句话会挂在 B 窗口的轮尾上。用户原话：
     * 「总结口播会在所有会话窗口出现，按道理应该只能在当前会话窗口出现」。
     *
     * 现在按「当前挂载的订阅者所属会话」逐个拉，一次定时器发 N 个请求
     * （N 通常就是 1，只有多开窗口时才会 >1）。
     */
    async function bubblePoll() {
      const sids = new Set()
      bubbleListeners.forEach((sub) => {
        if (sub.sessionId) sids.add(sub.sessionId)
      })
      if (!sids.size) sids.add('')
      await Promise.all(
        Array.from(sids).map(async (sid) => {
          try {
            const qs = sid ? '?session=' + encodeURIComponent(sid) : ''
            const r = await fetch(API + '/api/voice/latest' + qs)
            const j = await r.json().catch(() => null)
            if (!r.ok || !j || !j.text) return
            bubbleLatest.set(sid, j)
            bubbleListeners.forEach((sub) => {
              if (sub.sessionId !== sid) return
              try {
                sub.fn(j)
              } catch {
                /* 单个订阅者出错不影响其它人 */
              }
            })
          } catch {
            /* 拉不到就保持现状 */
          }
        })
      )
    }

    function subscribeBubble(fn, sessionId) {
      const sub = { fn, sessionId: String(sessionId ?? '') }
      bubbleListeners.add(sub)
      const cached = bubbleLatest.get(sub.sessionId)
      if (cached) {
        try {
          fn(cached)
        } catch {
          /* 忽略 */
        }
      }
      if (!bubbleTimer) {
        void bubblePoll()
        bubbleTimer = setInterval(() => {
          void bubblePoll()
        }, 1500)
      }
      return () => {
        bubbleListeners.delete(sub)
        if (!bubbleListeners.size && bubbleTimer) {
          clearInterval(bubbleTimer)
          bubbleTimer = null
          bubbleLatest.clear()
        }
      }
    }
    const mountedTails = new Set()

    function SpeechBubble(props) {
      const [latest, setLatest] = React.useState(null)
      const [playing, setPlaying] = React.useState(false)
      const audioRef = React.useRef(null)
      const seq = props && props.seq !== undefined && props.seq !== null ? props.seq : null

      React.useEffect(() => {
        if (seq === null) return undefined
        mountedTails.add(seq)
        return () => {
          mountedTails.delete(seq)
        }
      }, [seq])

      /*
       * 全插件**共用一个轮询**，但要按会话分开取。
       *
       * 原来每个 turnTail 实例各起一个 1.5 秒定时器：跑过 20 轮的会话里，
       * 屏幕上每个历史轮尾都还挂着组件，20 × 2/3 次/秒 ≈ 每秒 13 个请求，
       * 全打在自己身上。现在只有一个定时器，结果按 sessionId 广播。
       */
      const sid = String((props && props.sessionId) || '')
      React.useEffect(() => subscribeBubble(setLatest, sid), [sid])
      React.useEffect(() => {
        if (!sid) return undefined
        reportActiveSpeechSession(sid)
        return () => releaseActiveSpeechSession(sid)
      }, [sid])
      // 手动点语音条播放的浏览器 Audio 也必须随窗口卸载而停，不能切到别的会话还在响
      React.useEffect(
        () => () => {
          const audio = audioRef.current
          if (audio) {
            try { audio.pause() } catch { /* 忽略 */ }
            audioRef.current = null
          }
        },
        [sid]
      )

      if (!latest || !latest.text) return null

      /*
       * 双保险：服务端已经按 ?session= 过滤过一遍，这里再比一次。
       * 只靠服务端的话，一旦哪次请求漏了参数（老版本宿主、
       * 或者 proactiveSay 那种没有会话上下文的广播），气泡又会串窗口。
       */
      const latestSid = String(latest.sessionId || '')
      if (sid && latestSid && latestSid !== sid) return null

      // 只有最靠后的那个轮尾显示，历史上每个轮尾不再重复同一条
      if (seq !== null) {
        let maxSeq = seq
        mountedTails.forEach((s) => {
          if (s > maxSeq) maxSeq = s
        })
        if (seq !== maxSeq) return null
      }

      const audioUrl = latest.file ? API + '/api/voice/audio/' + encodeURIComponent(latest.file) : ''

      const togglePlay = () => {
        if (!audioUrl) return
        if (playing) {
          audioRef.current && audioRef.current.pause()
          setPlaying(false)
        } else {
          if (!audioRef.current) {
            audioRef.current = new Audio(audioUrl)
            audioRef.current.onended = () => setPlaying(false)
            audioRef.current.onerror = () => setPlaying(false)
          }
          audioRef.current.src = audioUrl
          audioRef.current.play().catch(() => setPlaying(false))
          setPlaying(true)
        }
      }

      const row = {
        display: 'flex',
        alignItems: 'flex-start',
        gap: 10,
        padding: '10px 4px',
        margin: '2px 0'
      }
      const avatar = {
        width: 36,
        height: 36,
        borderRadius: '50%',
        flexShrink: 0,
        objectFit: 'cover',
        background: 'linear-gradient(135deg,#ff9ec4,#ff6ba9)',
        display: 'block'
      }
      const nameStyle = {
        fontSize: 12,
        color: 'rgba(127,127,127,0.9)',
        marginBottom: 4
      }
      const bubble = {
        display: 'inline-block',
        maxWidth: '72%',
        padding: '9px 13px',
        borderRadius: 12,
        borderTopLeftRadius: 2,
        background: 'rgba(255,158,196,0.18)',
        color: 'inherit',
        fontSize: 14,
        lineHeight: 1.5,
        wordBreak: 'break-word'
      }
      const voiceRow = {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        marginTop: 6,
        padding: '5px 10px',
        borderRadius: 8,
        background: 'rgba(127,127,127,0.10)',
        cursor: 'pointer',
        fontSize: 13
      }
      // 没合成出音频（换电脑没装引擎 / 引擎没起 / 合成失败）时的说明文字
      const silentHint = {
        marginTop: 6,
        fontSize: 11,
        lineHeight: 1.4,
        color: 'rgba(127,127,127,0.65)'
      }

      /*
       * 名字与头像跟着当前角色走。
       *
       * 服务端在口播里带 role（装了哪个记忆包/指定了哪个嗓子），
       * 也带 name（已解析好的中文名）。头像走 /api/voice/avatar?role=，
       * 换角色就是换一张脸——原来固定一张粉色圆，换谁看着都一样。
       */
      const speakerName = latest.name || '爱莉希雅'
      const avatarSrc =
        API + '/api/voice/avatar' + (latest.role ? '?role=' + encodeURIComponent(latest.role) : '')

      return h(
        'div',
        { style: row },
        h('img', {
          src: avatarSrc,
          alt: speakerName,
          style: avatar,
          onError: (e) => {
            // 头像取不到就退回粉色圆，别出现破图
            e.target.style.visibility = 'hidden'
          }
        }),
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start', maxWidth: '100%' } },
          h('div', { style: nameStyle }, speakerName),
          h('div', { style: bubble }, latest.text),
          /* 表情包：跟口播语义配的图，气泡里贴一张 */
          latest.stickerUrl
            ? h('img', {
                src: latest.stickerUrl,
                alt: latest.mood || '表情',
                title: latest.mood ? '情绪：' + latest.mood : '',
                style: {
                  display: 'block',
                  maxWidth: 120,
                  maxHeight: 120,
                  marginTop: 6,
                  borderRadius: 8,
                  objectFit: 'contain'
                },
                onError: (e) => {
                  e.target.style.display = 'none'
                }
              })
            : null,
          /*
           * 有音频才显示播放条；没有就只留一句很淡的说明。
           *
           * 原来无论有没有音频都渲染这一条（灰掉、点了没反应），
           * 换一台没装引擎的电脑看起来像坏了。现在干脆分开：
           * 没引擎 = 一条安静的「只显示文字」，气泡本身照常出现。
           */
          audioUrl
            ? h(
                'div',
                { style: voiceRow, onClick: togglePlay, title: '播放语音' },
                h('span', null, playing ? '⏸ ' : '▶ '),
                h(
                  'span',
                  null,
                  playing
                    ? '正在播放…'
                    : '语音 ' + Math.round((latest.text.length / 5) * 10) / 10 + '″'
                )
              )
            : h('div', { style: silentHint }, '只显示文字 · 这台机器没有语音引擎')
        )
      )
    }

    /**
     * 设置 → 「B 站待审」。
     *
     * 只做三件事：开关、抓一次、逐条过目。
     * **这里没有「发布」按钮，也不该有**——采集是只读的，
     * 最后一步永远由你自己在账号里完成，插件不碰发布。
     */
    function BiliSettings() {
      const [data, setData] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [msg, setMsg] = React.useState('')

      const load = React.useCallback(async () => {
        try {
          const res = await fetch(API + '/api/bili')
          const json = await res.json().catch(() => ({}))
          setData(json)
        } catch (error) {
          setMsg('读取失败：' + ((error && error.message) || error))
        }
      }, [])

      React.useEffect(() => {
        void load()
      }, [load])

      const post = async (body) => {
        const res = await fetch(API + '/api/bili', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-dsh-memory': '1' },
          body: JSON.stringify(body || {})
        })
        const json = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error((json && json.error) || 'HTTP ' + res.status)
        return json
      }

      const act = async (label, fn) => {
        setBusy(true)
        setMsg(label + '…')
        try {
          const r = await fn()
          if (r && r.ok === false) setMsg('没成功：' + (r.reason || '未知原因'))
          else if (r && (r.added !== undefined || r.scanned !== undefined)) {
            setMsg('扫了 ' + (r.scanned ?? 0) + ' 条，新增 ' + (r.added ?? 0) + ' 条草稿')
          } else setMsg(label + '完成')
          await load()
        } catch (error) {
          setMsg('失败：' + ((error && error.message) || error))
        } finally {
          setBusy(false)
        }
      }

      /* ---- 扫码登录 ---- */
      const [qr, setQr] = React.useState(null)
      const [loginMsg, setLoginMsg] = React.useState('')
      const timerRef = React.useRef(null)

      const postPath = async (p, payload) => {
        const res = await fetch(API + p, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-dsh-memory': '1' },
          body: JSON.stringify(payload || {})
        })
        const json = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error((json && json.error) || 'HTTP ' + res.status)
        return json
      }

      const stopPoll = () => {
        if (timerRef.current) {
          clearInterval(timerRef.current)
          timerRef.current = null
        }
      }
      React.useEffect(() => () => stopPoll(), [])

      const beginLogin = async () => {
        try {
          setLoginMsg('正在要二维码…')
          const r = await postPath('/api/bili/login/start', {})
          if (!r || r.ok !== true) {
            setLoginMsg('没起来：' + ((r && r.reason) || '未知原因'))
            return
          }
          setQr(r)
          setLoginMsg(r.svg ? '用手机 B 站扫一下就好' : (r.qrNote || '二维码画不出来，用下面的链接吧'))
          stopPoll()
          timerRef.current = setInterval(async () => {
            try {
              const p = await postPath('/api/bili/login/poll', { qrcodeKey: r.qrcodeKey })
              if (!p || p.ok !== true) { setLoginMsg('查询没成功，会自动重试'); return }
              if (p.status === 'success') {
                stopPoll()
                setQr(null)
                setLoginMsg('登录成功啦')
                await load()
              } else if (p.status === 'expired') {
                stopPoll()
                setQr(null)
                setLoginMsg('二维码过期了，再点一次吧')
              } else if (p.status === 'scanned') {
                setLoginMsg('扫到了，手机上点一下确认')
              }
            } catch {
              /* 网络抖动，下一轮继续 */
            }
          }, 2000)
        } catch (error) {
          setLoginMsg('失败：' + ((error && error.message) || error))
        }
      }

      /* 每张卡片各自的「评论」结果 */
      const [comments, setComments] = React.useState({})

      const peekComments = async (id, oid) => {
        setComments((prev) => ({ ...prev, [id]: { loading: true } }))
        try {
          const r = await postPath('/api/bili/comments', { oid })
          setComments((prev) => ({ ...prev, [id]: r }))
        } catch (error) {
          setComments((prev) => ({ ...prev, [id]: { ok: false, reason: (error && error.message) || String(error) } }))
        }
      }
      const logout = async () => {
        stopPoll()
        setQr(null)
        try {
          await postPath('/api/bili/logout', {})
          setLoginMsg('已经退出登录了')
          await load()
        } catch {
          setLoginMsg('退出没成功')
        }
      }

      const items = (data && data.items) || []
      const stats = (data && data.stats) || {}
      const enabled = Boolean(data && data.enabled)
      const when = data && data.lastRunAt ? new Date(data.lastRunAt).toLocaleString('zh-CN', { hour12: false }) : '还没跑过'

      const box = { border: `1px solid ${C.line}`, borderRadius: 10, padding: '12px 14px', marginBottom: 12 }
      const row = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }
      const btn = (primary) => ({
        cursor: busy ? 'default' : 'pointer',
        padding: '5px 12px',
        borderRadius: 8,
        border: `1px solid ${primary ? C.acc : C.line}`,
        background: primary ? 'rgba(91,140,255,0.14)' : 'transparent',
        color: 'inherit',
        font: 'inherit',
        opacity: busy ? 0.55 : 1
      })
      const small = { fontSize: 11.5, color: C.dim }
      const draftLine = {
        margin: '6px 0 4px',
        padding: '8px 10px',
        borderRadius: 8,
        background: C.soft,
        whiteSpace: 'pre-wrap',
        lineHeight: 1.55
      }

      return h(
        'div',
        { style: { padding: '4px 2px', maxWidth: 860 } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 12, marginBottom: 10 } },
          h('img', {
            src: API + '/api/bili/elf',
            alt: '妖精爱莉',
            title: '武装人偶 · 妖精爱莉',
            style: { width: 72, height: 72, borderRadius: 12, objectFit: 'cover', objectPosition: 'top', border: `1px solid ${C.line}` },
            onError: (e) => { e.target.style.display = 'none' }
          }),
          h(
            'div',
            null,
            h('h3', { style: { fontSize: 15, margin: '0 0 2px' } }, '妖精爱莉 · B 站跑腿'),
            h('div', { style: { ...small } }, '她替你去评论区看，回来只跟你一个人说。')
          )
        ),
        h(
          'div',
          { style: { ...small, marginBottom: 12 } },
          '只读采集：抓公开热门 → 生成草稿 → 你过目。发布永远由你手动完成，插件不登录、不点赞、不发帖。'
        ),


        h(
          'div',
          { style: box },
          (data && data.login && data.login.loggedIn)
            ? h(
                'div',
                { style: row },
                h('span', null, '🟢 已登录 B 站' + (data.login.uid ? '（UID ' + data.login.uid + '）' : '')),
                h('span', { style: { flex: 1 } }),
                h('button', { style: btn(false), disabled: busy, onClick: logout }, '退出登录')
              )
            : h(
                'div',
                null,
                h(
                  'div',
                  { style: row },
                  h('span', null, '⚪ 还没登录（不登录也能看热门，读评论要登录）'),
                  h('span', { style: { flex: 1 } }),
                  h('button', { style: btn(true), disabled: busy || Boolean(qr), onClick: beginLogin }, qr ? '等扫码…' : '登录 B 站')
                ),
                qr && qr.svg
                  ? h('div', {
                      style: { marginTop: 10, width: 180, height: 180, background: '#fff', padding: 8, borderRadius: 10 },
                      dangerouslySetInnerHTML: { __html: qr.svg }
                    })
                  : qr && qr.url
                    ? h('div', { style: { ...small, marginTop: 8 } }, h('a', { href: qr.url, target: '_blank', rel: 'noreferrer', style: { color: C.acc } }, '二维码链接（需要手机 B 站扫）'))
                    : null,
                loginMsg ? h('div', { style: { ...small, marginTop: 6 } }, loginMsg) : null
              )
        ),
        h(
          'div',
          { style: box },
          h(
            'div',
            { style: row },
            h('span', null, enabled ? '🟢 自动刷已开' : '⚪ 自动刷已关'),
            h(
              'button',
              {
                style: btn(!enabled),
                disabled: busy,
                onClick: () => act(enabled ? '关闭' : '开启', () => post({ action: 'enable', enabled: !enabled }))
              },
              enabled ? '关掉' : '打开'
            ),
            h('span', { style: { flex: 1 } }),
            h(
              'button',
              {
                style: btn(true),
                disabled: busy,
                onClick: () => act('抓取', () => post({ action: 'run' }))
              },
              '立刻抓一次'
            )
          ),
          h(
            'div',
            { style: { ...small, marginTop: 8 } },
            '待审 ' + (stats.draft ?? items.length) + ' · 已同意 ' + (stats.approved ?? 0) +
              ' · 已发布 ' + (stats.posted ?? 0) + ' · 已拒绝 ' + (stats.rejected ?? 0) +
              ' · 上次：' + when
          ),
          data && data.lastError ? h('div', { style: { ...small, color: C.warn, marginTop: 4 } }, '上次报错：' + data.lastError) : null,
          msg ? h('div', { style: { ...small, marginTop: 4 } }, msg) : null
        ),

        items.length === 0
          ? h('div', { style: { ...small, padding: '8px 2px' } }, '队列是空的。点「立刻抓一次」看看能不能捞到点什么。')
          : items.map((it) =>
              h(
                'div',
                { key: String(it.id), style: box },
                h(
                  'div',
                  { style: row },
                  h('span', { style: { ...small } }, '#' + it.id + ' · ' + (it.kind === 'reply' ? '想回复' : '想推荐')),
                  h('span', { style: { flex: 1 } }),
                  h(
                    'button',
                    { style: btn(false), disabled: busy, onClick: () => act('同意', () => post({ action: 'status', id: it.id, status: 'approved' })) },
                    '同意'
                  ),
                  h(
                    'button',
                    { style: btn(false), disabled: busy, onClick: () => act('拒绝', () => post({ action: 'status', id: it.id, status: 'rejected' })) },
                    '拒绝'
                  ),
                  h(
                    'button',
                    { style: btn(false), disabled: busy, onClick: () => act('标记已发布', () => post({ action: 'status', id: it.id, status: 'posted' })) },
                    '已发布'
                  ),
                  h(
                    'button',
                    { style: btn(false), disabled: busy, onClick: () => peekComments(it.id, it.oid || it.aid) },
                    comments[it.id] && comments[it.id].loading ? '翻评论…' : '看评论'
                  )
                ),
                h('div', { style: { marginTop: 6, fontWeight: 600 } }, it.title || '(无标题)'),
                h('div', { style: draftLine }, it.draft || ''),
                comments[it.id] && !comments[it.id].loading
                  ? comments[it.id].ok === false
                    ? h('div', { style: { ...small, marginTop: 6, color: C.warn } }, '看评论没成功：' + (comments[it.id].reason || '未知原因'))
                    : (comments[it.id].picked || []).length === 0
                      ? h('div', { style: { ...small, marginTop: 6 } }, '翻了 ' + (comments[it.id].total ?? 0) + ' 条，没挑出值得说的')
                      : h('div', { style: { marginTop: 6 } },
                          (comments[it.id].picked || []).map((cm, i) =>
                            h('div', { key: i, style: { ...small, marginTop: 4, paddingLeft: 8, borderLeft: `2px solid ${C.line}` } },
                              '「' + cm.text + '」',
                              cm.name ? h('span', { style: { marginLeft: 6 } }, '— ' + cm.name + (cm.like ? ' · ' + cm.like + ' 赞' : '')) : null
                            )
                          )
                        )
                  : null,
                h('div', { style: small }, '为什么：' + (it.why || '—')),
                it.url
                  ? h(
                      'a',
                      { href: it.url, target: '_blank', rel: 'noreferrer', style: { ...small, color: C.acc } },
                      it.url
                    )
                  : null
              )
            ),

        h(
          'div',
          { style: { ...small, marginTop: 4 } },
          '草稿都带「（AI 生成）」标识；发出去的时候请留着它。队列文件：' + ((data && data.queueFile) || '（记忆目录/review/queue.json）')
        )
      )
    }

    function apply(ctx) {
      ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PLUGIN_ID }, MemoryPanel))
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register(
          { name: 'sidebar.panellist', id: PLUGIN_ID, order: 25, label: () => PANEL_LABEL },
          MemoryIcon
        )
      )
      // 微信式口播气泡：挂在每轮对话末尾（turnTail 槽位，kind=list，需 id + order）
      ctx.slots.inject('conversation.chat.turnTail', () =>
        ctx.slots.register({ name: 'conversation.chat.turnTail', id: PLUGIN_ID + '-bubble', order: 5 }, SpeechBubble)
      )
      /*
       * 设置 → 侧边栏里加一页「B 站待审」。
       *
       * id 用自己的（不复用系统那几页），order 45 排在 Market(40) 之后，
       * 这样不会挤到「通用 / 模型 / 插件」旁边。
       */
      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          { name: 'settings.section', id: PLUGIN_ID + '-bili', order: 45, label: () => 'B 站待审' },
          BiliSettings
        )
      )
    }

    const plugin = { name: PLUGIN_ID, inject: ['slots'], apply }
    // 只返回插件对象：loader 消费 factory 的返回值。
    // 不要写 module.exports —— 浏览器里没有 CommonJS 的 module。
    return plugin
  }
})
