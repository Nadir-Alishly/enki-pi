// The panel beside a task: its orchestrator's conversation, with an input box that works as pi's own does. The panel is
// one element that stays while the page around it re-renders, so nothing typed or scrolled is lost. The spec or plan
// that waits for the user is drawn here too, for the task page to show in its wide part.
import { renderMarkdown } from './markdown.js'
import { createPictures } from './pictures.js'

const OTHER = 'Type my own answer'
const APPROVE_HINT = 'Read it on the left, then approve it or ask for changes.'
const MIN = 340
const BUILT_IN = [
  { name: 'model', description: 'Switch the orchestrator to another model' },
  { name: 'thinking', description: 'Set how much it thinks' },
  { name: 'compact', description: 'Summarize the conversation to make room' },
]
const BUSY = { stop: 'Stopping…', resume: 'Resuming…', abandon: 'Abandoning…', adopt: 'Continuing here…' }
const wide = window.matchMedia('(min-width: 1201px)')

/** What a tool call works on, for its folded line. */
function targetOf(args) {
  if (!args || typeof args !== 'object') return ''
  const value = args.command ?? args.path ?? args.file_path ?? args.pattern ?? (Array.isArray(args.args) ? args.args.join(' ') : undefined) ?? Object.values(args).find(item => typeof item === 'string')
  return typeof value === 'string' ? short(value.replace(/\s+/g, ' ')).slice(0, 200) : ''
}

/** A command without the folder it starts by going to, and a brief without its long path: the end is what tells them apart. */
const short = text => text.replace(/^cd \S+ (?:&&|;) /, '').replace(/\/\S*\/briefs\//g, '')

export function createChat({ h, getJson, postJson, readSetting, saveSetting, models, onChange }) {
  const root = h('aside', { class: 'chat', 'aria-label': 'Chat with the orchestrator', hidden: true })
  const doc = h('section', { class: 'section doc', 'aria-labelledby': 'doc-h' })
  const sure = h('section', { class: 'section', 'aria-labelledby': 'sure-h' })
  const drafts = new Map() // task -> what was typed and not sent
  const opened = new Map() // task -> whether the user opened or closed it, where that isn't the usual
  let unlocked = false
  let s = null

  const width = () => Math.min(Math.max(readSetting('chatWidth', 440), MIN), Math.max(MIN, window.innerWidth - 700))
  const applyWidth = value => document.documentElement.style.setProperty('--chat-w', `${value}px`)

  const isOpen = () => {
    if (!s) return false
    if (opened.has(s.id)) return opened.get(s.id)
    return !s.finished && wide.matches && !readSetting('chatClosed', false)
  }
  function setOpen(open) {
    opened.set(s.id, open)
    // On a wide screen the choice is for every unfinished task. A covering panel is opened when it's wanted.
    if (!s.finished && wide.matches) {
      saveSetting('chatClosed', !open)
      opened.delete(s.id)
    }
    place()
    onChange()
    if (open) s.els.input?.focus()
  }
  function place() {
    root.hidden = !isOpen()
    applyWidth(width())
  }

  const base = task => `/api/projects/${encodeURIComponent(task.project)}/tasks/${encodeURIComponent(task.id)}/chat`
  const post = body => postJson(base(s), body)

  // ---------- following the conversation ----------

  function show(project, task) {
    const finished = task.status === 'done' || task.status === 'abandoned'
    if (s?.id === task.id && s.project === project) {
      if (s.finished !== finished) {
        // It ends while the orchestrator still tells how it went: whoever was reading goes on reading.
        if (finished && isOpen()) opened.set(s.id, true)
        s.finished = finished
        place()
      }
      return
    }
    hide()
    s = { project, id: task.id, finished, items: [], start: 0, total: -1, rev: -1, key: null, data: null, calls: new Map(), openLive: new Set(), history: null, menu: null, sending: null, error: null, decided: null, busy: null, sure: false, stop: new AbortController(), els: {} }
    build()
    place()
    if (unlocked) follow(s)
  }

  function hide() {
    if (!s) return
    drafts.set(s.id, s.els.input?.value ?? '')
    s.stop.abort()
    s = null
    root.hidden = true
    root.replaceChildren()
    doc.replaceChildren()
    sure.replaceChildren()
  }

  const visible = () => (document.hidden ? new Promise(done => document.addEventListener('visibilitychange', done, { once: true })) : null)

  /** Asks for what is new, over and over: each answer waits on the server until there is something. */
  async function follow(task) {
    const { signal } = task.stop
    while (s === task) {
      // A tab nobody looks at would hold one of the browser's few connections.
      await visible()
      if (s !== task) return
      try {
        const query = new URLSearchParams({ from: task.total, rev: task.rev, ...(task.key === null ? {} : { key: task.key }) })
        const data = await getJson(`${base(task)}?${query}`, { signal })
        if (s !== task) return
        task.lost = false
        take(data)
        if (data.done && data.mode === 'terminal') await new Promise(done => setTimeout(done, 5000))
      } catch (error) {
        if (s !== task || signal.aborted) return
        if (error.status === 403) return lock()
        task.lost = true
        paintFoot()
        await new Promise(done => setTimeout(done, 2000))
      }
    }
  }

  function take(data) {
    const { log } = s.els
    const pinned = log.scrollHeight - log.scrollTop - log.clientHeight < 60
    const before = s.data
    if (data.reset) {
      s.items = []
      s.calls.clear()
      s.start = data.start
      s.els.items.replaceChildren()
    }
    for (const item of data.items) {
      s.items.push(item)
      const node = itemNode(item)
      if (node) s.els.items.append(node)
    }
    Object.assign(s, { total: data.total, rev: data.rev, key: data.key, data: { ...data, items: null } })
    if (data.chat?.status === 'working' || data.items.length) s.error = null
    if (s.decided && (data.document?.report !== s.decided.report || data.chat?.notice?.kind === 'error')) s.decided = null
    s.els.earlier.hidden = s.start === 0
    s.els.empty.hidden = s.items.length > 0 || Boolean(data.chat?.live)
    paintLive()
    paintHead()
    paintFoot()
    paintDoc()
    if (pinned || data.reset) log.scrollTop = log.scrollHeight
    if (['stopped', 'mode', 'done', 'terminal'].some(name => before?.[name] !== data[name]) || Boolean(before?.document) !== Boolean(data.document)) onChange()
  }

  async function earlier() {
    const task = s
    const { log, items } = s.els
    const older = await getJson(`${base(s)}?before=${s.start}`).catch(() => null)
    if (!older || s !== task) return
    const from = log.scrollHeight - log.scrollTop
    s.start = older.start
    s.items.unshift(...older.items)
    // Calls first, so each result finds the call it answers.
    items.prepend(...older.items.map(itemNode).filter(Boolean))
    s.els.earlier.hidden = s.start === 0
    log.scrollTop = log.scrollHeight - from
  }

  // ---------- messages ----------

  const md = text => h('div', { class: 'md' }, renderMarkdown(h, text))
  const pictures = list => list?.length > 0 && h('div', { class: 'chat__pics' }, list.map(src => h('img', { src, alt: 'Attached picture' })))

  function fold(cls, summary, body, open = false) {
    return h('details', { class: `fold ${cls}`, open }, h('summary', {}, summary), body)
  }

  function toolNode(block) {
    const target = targetOf(block.args)
    const state = h('span', { class: 'fold__state' }, '…')
    const output = h('pre', { class: 'fold__out', hidden: true })
    const node = fold('fold--tool', [h('span', { class: 'fold__name' }, block.name), h('span', { class: 'fold__target' }, target), state], [
      block.args && Object.keys(block.args).length > 0 && h('pre', { class: 'fold__args' }, typeof block.args.command === 'string' ? block.args.command : JSON.stringify(block.args, null, 2)),
      output,
    ])
    return { node, state, output }
  }

  function finish(call, result) {
    call.state.textContent = result.failed ? 'failed' : ''
    call.node.classList.toggle('fold--failed', result.failed)
    call.output.textContent = result.text || '(no output)'
    call.output.hidden = false
    if (result.images.length) call.node.append(pictures(result.images))
  }

  function blockNodes(blocks) {
    return blocks.map(block => {
      if (block.type === 'text') return md(block.text)
      if (block.type === 'thinking') return fold('fold--thinking', 'Thinking', md(block.text))
      const call = toolNode(block)
      s.calls.set(block.id, call)
      return call.node
    })
  }

  function itemNode(item) {
    switch (item.kind) {
      case 'user':
        return h('div', { class: 'msg msg--user' }, h('span', { class: 'sr-only' }, 'You: '), item.skill && h('span', { class: 'msg__skill' }, `skill: ${item.skill}`), item.text && h('div', { class: 'msg__plain' }, item.text), item.aside && fold('fold--note', 'Added for the orchestrator', h('p', { class: 'msg__note' }, item.aside)), pictures(item.images))
      case 'assistant':
        if (item.blocks.length === 0 && !item.error) return null
        return h('div', { class: 'msg' }, blockNodes(item.blocks), item.error && h('p', { class: `msg__error${item.aborted ? ' msg__error--quiet' : ''}` }, item.error))
      case 'result': {
        const call = s.calls.get(item.call)
        if (call) {
          finish(call, item)
          return null
        }
        const alone = toolNode({ name: item.name, args: null })
        finish(alone, item)
        return h('div', { class: 'msg' }, alone.node)
      }
      case 'bash':
        return h('div', { class: 'msg' }, fold('fold--tool', [h('span', { class: 'fold__name' }, item.quiet ? '!!' : '!'), h('span', { class: 'fold__target' }, item.command), h('span', { class: 'fold__state' }, item.code ? `exit ${item.code}` : '')], h('pre', { class: 'fold__out' }, item.text || '(no output)'), true))
      case 'note': {
        const [first, ...rest] = item.text.split('\n')
        const body = rest.join('\n').trim()
        return h('div', { class: 'msg' }, body ? fold('fold--note', h('span', { class: 'fold__target' }, short(first)), h('pre', { class: 'fold__out' }, body)) : h('p', { class: 'msg__note' }, first))
      }
      case 'divider':
        return h('div', { class: 'chat__divider', role: 'separator' }, h('span', {}, item.text))
      default:
        return null
    }
  }

  /** The reply being written. It is redrawn as it grows: what the user unfolded in it stays so. */
  function paintLive() {
    const chat = s.data?.chat
    const parts = []
    const remember = (node, key) => {
      if (s.openLive.has(key)) node.open = true
      node.addEventListener('toggle', () => (node.open ? s.openLive.add(key) : s.openLive.delete(key)))
      return node
    }
    if (chat?.live) {
      parts.push(...chat.live.blocks.map((block, index) => {
        if (block.type === 'text') return md(block.text)
        if (block.type === 'thinking') return remember(fold('fold--thinking', 'Thinking', md(block.text)), `thinking-${index}`)
        return remember(toolNode(block).node, block.id)
      }))
    }
    for (const tool of chat?.tools ?? []) {
      const call = s.calls.get(tool.id)
      if (call && tool.output) {
        call.output.textContent = tool.output
        call.output.hidden = false
      }
    }
    if (chat?.bash) parts.push(fold('fold--tool', [h('span', { class: 'fold__name' }, '!'), h('span', { class: 'fold__target' }, chat.bash.command), h('span', { class: 'fold__state' }, '…')], h('pre', { class: 'fold__out' }, chat.bash.output), true))
    if (!chat?.live) s.openLive.clear()
    s.els.live.replaceChildren(...parts)
    s.els.live.hidden = parts.length === 0
  }

  // ---------- the frame ----------

  function build() {
    const input = h('textarea', { class: 'chat__input', rows: 1, 'aria-label': 'Message the orchestrator', 'aria-describedby': 'chat-hint', 'aria-autocomplete': 'list', 'aria-controls': 'chat-menu', spellcheck: 'true' })
    input.value = drafts.get(s.id) ?? ''
    const els = {
      status: h('span', { class: 'chat__status', role: 'status' }),
      stop: h('button', { type: 'button', class: 'btn btn--secondary chat__small', hidden: true, title: 'Interrupt the orchestrator (Esc). The agents keep working.', onClick: () => abort() }, 'Interrupt'),
      earlier: h('button', { type: 'button', class: 'btn btn--secondary chat__small chat__earlier', hidden: true, onClick: () => earlier() }, 'Show earlier messages'),
      empty: h('p', { class: 'muted chat__empty' }, unlocked ? 'Loading the conversation…' : ''),
      items: h('div', { class: 'chat__items' }),
      live: h('div', { class: 'msg', hidden: true }),
      above: h('div', { class: 'chat__above' }),
      question: h('div', { class: 'chat__question', hidden: true }),
      menu: h('div', { class: 'chat__menu', id: 'chat-menu', role: 'listbox', hidden: true }),
      input,
      hint: h('p', { class: 'chat__hint', id: 'chat-hint' }),
      box: h('div', { class: 'chat__box' }),
    }
    s.els = els
    s.pictures = createPictures({
      h,
      onError: text => {
        s.error = text
        paintFoot()
      },
    })
    els.box.append(els.menu, s.pictures.node, input)
    els.log = h('div', { class: 'chat__log', tabindex: 0, 'aria-label': 'Conversation' }, els.earlier, els.empty, els.items, els.live)
    els.foot = h('div', { class: 'chat__foot' }, els.question, els.above, els.box, els.hint)
    root.replaceChildren(
      grip(),
      h('header', { class: 'chat__head' }, h('div', { class: 'chat__title' }, h('h2', {}, 'Orchestrator'), els.status), els.stop, h('button', { type: 'button', class: 'btn btn--icon', 'aria-label': 'Close the chat', title: 'Close the chat', onClick: () => setOpen(false) }, '×')),
      els.log,
      els.foot,
    )
    input.addEventListener('input', () => {
      s.history = null
      grow()
      suggest()
    })
    input.addEventListener('keydown', keydown)
    s.pictures.listen(els.foot)
    paintHead()
    paintFoot()
    paintDoc()
    if (!unlocked) lock()
    requestAnimationFrame(grow)
  }

  function grip() {
    const set = value => {
      saveSetting('chatWidth', Math.round(value))
      applyWidth(width())
      node.setAttribute('aria-valuenow', width())
    }
    const node = h('div', {
      class: 'chat__grip', role: 'separator', tabindex: 0, 'aria-orientation': 'vertical', 'aria-label': 'Chat width', 'aria-valuemin': MIN, 'aria-valuemax': 1200, 'aria-valuenow': width(),
      onPointerdown: event => {
        node.setPointerCapture(event.pointerId)
        event.preventDefault()
      },
      onPointermove: event => node.hasPointerCapture(event.pointerId) && set(window.innerWidth - event.clientX),
      onKeydown: event => {
        const by = { ArrowLeft: 24, ArrowRight: -24 }[event.key]
        if (!by) return
        event.preventDefault()
        set(width() + by)
      },
    })
    return node
  }

  function lock() {
    s.els.empty.hidden = false
    s.els.empty.replaceChildren('This browser can only look. To read the chat and steer the task, unlock it once: run ', h('code', {}, 'enki dashboard --open'), ' in a pi session, as ', h('code', {}, '! enki dashboard --open'), '.')
    s.els.foot.hidden = true
  }

  const working = () => s.data?.chat?.status === 'working' || Boolean(s.data?.chat?.bash)

  function paintHead() {
    const { data } = s
    const chat = data?.chat
    const word = !data ? '' : s.busy ? BUSY[s.busy] : data.done && !working() ? 'Finished' : data.mode === 'terminal' ? (data.terminal === 'closed' ? 'Its terminal is closed' : 'In a terminal') : data.stopped ? 'Stopped' : chat.dialog ? 'Waiting for you' : chat.activity ?? (working() ? 'Working' : 'Ready')
    const model = chat?.model && !data.stopped ? ` · ${chat.model.replace(/^[^/]+\//, '')}${chat.thinking && chat.thinking !== 'off' ? `, ${chat.thinking}` : ''}` : ''
    if (s.els.status.textContent !== word + model) s.els.status.textContent = word + model
    s.els.status.dataset.state = chat?.dialog ? 'asks' : working() ? 'works' : 'rests'
    s.els.stop.hidden = !working() || Boolean(s.busy)
  }

  function paintFoot() {
    const { data, els } = s
    if (!unlocked || !data) return
    const { chat } = data
    const talk = data.mode === 'dashboard' && !data.done
    els.box.hidden = !talk
    els.empty.hidden = s.items.length > 0 || Boolean(chat?.live)
    if (!els.empty.hidden) els.empty.textContent = talk ? 'Nothing has been said yet.' : 'This conversation is no longer on disk.'
    const lines = []
    const line = (kind, text) => lines.push(h('p', { class: `chat__line chat__line--${kind}`, role: kind === 'error' ? 'alert' : null }, text))
    if (s.lost) line('error', 'The dashboard can’t be reached. Trying again…')
    if (chat?.notice) line(chat.notice.kind === 'error' ? 'error' : 'info', chat.notice.text)
    if (s.error) line('error', s.error)
    if (talk && data.stopped && chat?.error) line('error', chat.error)
    for (const [mode, texts] of [['Next', chat?.queue.steering ?? []], ['After this', chat?.queue.followUp ?? []]]) for (const text of texts) line('queued', `${mode}: ${text}`)
    if (s.sending) line('queued', `Sending: ${s.sending}`)
    if (talk && data.stopped && !s.busy && !s.sending) lines.push(h('div', { class: 'chat__stopped' }, h('p', { class: 'chat__line' }, 'Nothing is running. Say what should change, or carry on as it was.'), h('button', { type: 'button', class: 'btn btn--primary chat__small', onClick: () => lifecycle('resume') }, 'Resume')))
    if (adoptable(data) && !s.busy) lines.push(h('div', { class: 'chat__stopped' }, h('p', { class: 'chat__line' }, data.terminal === 'closed' ? 'The terminal that ran this task is closed.' : 'This task was started in a terminal.'), h('button', { type: 'button', class: 'btn btn--primary chat__small', onClick: adopt }, 'Continue here')))
    els.above.replaceChildren(...lines)
    els.hint.textContent = !talk
      ? data.done ? 'This task is finished.' : adoptable(data) ? 'A new conversation takes over from the task’s files. This one stays above it.' : data.terminal === 'herdr' ? 'This task and its agents run in herdr. You can read along here, and answer it there.' : 'This task’s orchestrator runs in a terminal. You can read along here, and answer it there. Close it to continue here.'
      : chat?.queue && chat.queue.steering.length + chat.queue.followUp.length > 0 ? 'Alt+Up brings waiting messages back' : 'Enter sends · Shift+Enter new line · @ files · / commands · ! shell'
    paintQuestion(talk ? chat?.dialog ?? null : null)
  }

  function paintQuestion(dialog) {
    const { question, input } = s.els
    if ((s.question?.id ?? null) === (dialog?.id ?? null)) return
    s.question = dialog
    input.placeholder = ''
    question.hidden = !dialog
    if (!dialog) return question.replaceChildren()
    const answer = value => reply({ value })
    const close = h('button', { type: 'button', class: 'chat__link', onClick: () => reply({ cancelled: true }) }, 'Close without answering')
    if (dialog.approval) return question.replaceChildren(h('p', { class: 'chat__asks' }, `The ${s.data.document?.kind ?? 'document'} is ready. ${APPROVE_HINT}`), h('button', { type: 'button', class: 'btn btn--secondary chat__small', onClick: () => { if (!wide.matches) setOpen(false); doc.scrollIntoView({ block: 'start' }) } }, 'Go to it'))
    const own = dialog.method !== 'select' || dialog.options.includes(OTHER)
    const options = dialog.method === 'confirm' ? [['Yes', true], ['No', false]] : (dialog.options ?? []).filter(option => option !== OTHER).map(option => [option, option])
    question.replaceChildren(
      h('p', { class: 'chat__asks' }, dialog.title, dialog.message && ` ${dialog.message}`),
      options.length > 0 && h('div', { class: 'chat__options' }, options.map(([text, value]) => {
        const [label, ...more] = String(text).split('\n')
        return h('button', { type: 'button', class: 'chat__option', onClick: () => answer(value) }, h('span', {}, label), more.length > 0 && h('span', { class: 'muted' }, more.join(' ')))
      })),
      close,
    )
    if (own && dialog.method !== 'confirm') input.placeholder = options.length ? 'Or type your own answer' : 'Type your answer'
    if (dialog.prefill && !input.value) {
      input.value = dialog.prefill
      grow()
    }
  }

  // ---------- the input box ----------

  function grow() {
    const input = s?.els.input
    if (!input) return
    input.style.height = 'auto'
    input.style.height = `${Math.min(input.scrollHeight + 2, 260)}px`
  }

  function setText(text) {
    s.els.input.value = text
    s.els.input.setSelectionRange(text.length, text.length)
    grow()
  }

  async function reply(answer) {
    const task = s
    const id = s.question?.id
    const result = await post({ action: 'answer', id, ...answer })
    if (s !== task || result.ok) return
    s.error = result.body.error ?? 'That answer could not be sent.'
    paintFoot()
  }

  async function submit(followUp = false) {
    const task = s
    const text = s.els.input.value
    if (!text.trim() && s.pictures.all().length === 0) return
    const asked = s.question && !s.question.approval ? s.question : null
    s.error = null
    closeMenu()
    // Words typed while a question is open answer it, as they would in the terminal.
    if (asked && text.trim() && asked.method !== 'confirm' && (asked.method !== 'select' || asked.options.includes(OTHER))) {
      setText('')
      return reply(asked.method === 'select' ? { value: OTHER, then: text.trim() } : { value: text })
    }
    setText('')
    const images = s.pictures.take()
    s.sending = text.trim() || 'a picture'
    paintFoot()
    const result = await post({ action: 'send', text, followUp, images: s.pictures.body(images) })
    if (s !== task) return
    s.sending = null
    if (!result.ok) {
      // Nothing typed is lost: it comes back to be sent again.
      s.error = result.body.error ?? 'That could not be sent.'
      setText(s.els.input.value ? `${text}\n${s.els.input.value}` : text)
      s.pictures.putBack(images)
    }
    paintFoot()
  }

  async function takeBack(action) {
    const task = s
    const result = await post({ action })
    if (s !== task) return
    if (!result.ok) s.error = result.body.error
    const queued = result.body.queued ?? []
    if (queued.length) setText([...queued, s.els.input.value].filter(Boolean).join('\n'))
    paintFoot()
  }
  const abort = () => takeBack('abort')

  function browse(step) {
    const { input } = s.els
    const said = s.items.filter(item => item.kind === 'user' && item.text && !item.skill).map(item => item.text)
    if (said.length === 0) return false
    if (!s.history) {
      if (step > 0) return false
      s.history = { at: said.length, draft: input.value }
    }
    const at = Math.min(Math.max(s.history.at + step, 0), said.length)
    setText(at === said.length ? s.history.draft : said[at])
    s.history = at === said.length ? null : { ...s.history, at }
    return true
  }

  function keydown(event) {
    const { input } = s.els
    if (event.isComposing) return
    if (s.menu && !event.altKey) {
      const { items } = s.menu
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        s.menu.at = (s.menu.at + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
        return paintMenu()
      }
      if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey)) {
        const item = items[s.menu.at]
        // Typed out in full already: Enter sends it.
        if (event.key === 'Tab' || input.value.trim() !== item.insert.trim()) {
          event.preventDefault()
          return choose(item)
        }
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        return closeMenu()
      }
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      if (working() || s.question) abort()
    } else if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      submit(event.altKey)
    } else if (event.key === 'ArrowUp' && event.altKey) {
      event.preventDefault()
      takeBack('unqueue')
    } else if (event.key === 'ArrowUp' && !event.shiftKey && !input.value.slice(0, input.selectionStart).includes('\n')) {
      if (browse(-1)) event.preventDefault()
    } else if (event.key === 'ArrowDown' && !event.shiftKey && s.history && !input.value.slice(input.selectionEnd).includes('\n')) {
      if (browse(1)) event.preventDefault()
    }
  }

  // ---------- / and @ ----------

  let asked = 0
  async function suggest() {
    const task = s
    const ticket = ++asked
    const { input } = s.els
    const before = input.value.slice(0, input.selectionStart)
    const current = () => s === task && ticket === asked
    const setting = /^\/(model|thinking)\s+(\S*)$/.exec(before)
    const command = /^\/(\S*)$/.exec(before)
    const file = /(?:^|\s)@(\S*)$/.exec(before)
    let items = []
    if (setting) {
      const options = await models(s.project).catch(() => ({ models: [], efforts: [] }))
      const list = setting[1] === 'model' ? options.models.map(model => ({ label: model.id, value: model.id })) : options.efforts.map(level => ({ label: level, value: level }))
      items = list.filter(item => item.value.toLowerCase().includes(setting[2].toLowerCase())).map(item => ({ label: item.label, insert: `/${setting[1]} ${item.value}`, from: 0 }))
    } else if (command) {
      if (!s.commands && s.data?.chat?.alive) {
        const result = await post({ action: 'commands' })
        if (!current()) return
        if (result.ok) s.commands = result.body.commands
      }
      const wanted = command[1].toLowerCase()
      items = [...BUILT_IN, ...(s.commands ?? [])]
        .filter(item => item.name.toLowerCase().includes(wanted))
        .sort((a, b) => Number(b.name.toLowerCase().startsWith(wanted)) - Number(a.name.toLowerCase().startsWith(wanted)))
        .map(item => ({ label: `/${item.name}`, note: item.description, insert: `/${item.name} `, from: 0 }))
    } else if (file) {
      const found = await getJson(`/api/projects/${encodeURIComponent(s.project)}/files?q=${encodeURIComponent(file[1])}`).catch(() => ({ files: [] }))
      items = found.files.map(path => ({ label: path, insert: `${path} `, from: before.length - file[1].length - 1 }))
    }
    if (!current()) return
    s.menu = items.length ? { items: items.slice(0, 50), at: 0 } : null
    paintMenu()
  }

  function closeMenu() {
    asked += 1
    s.menu = null
    paintMenu()
  }

  function choose(item) {
    const { input } = s.els
    const after = input.value.slice(input.selectionStart)
    const text = input.value.slice(0, item.from) + item.insert
    input.value = text + after
    input.setSelectionRange(text.length, text.length)
    input.focus()
    closeMenu()
    grow()
    // /model and /thinking go on to their own list.
    if (/^\/(model|thinking) $/.test(text)) suggest()
  }

  function paintMenu() {
    const { menu, input } = s.els
    menu.hidden = !s.menu
    input.setAttribute('aria-expanded', String(Boolean(s.menu)))
    if (!s.menu) {
      input.removeAttribute('aria-activedescendant')
      return menu.replaceChildren()
    }
    menu.replaceChildren(...s.menu.items.map((item, index) =>
      h('div', { class: 'chat__choice', id: `chat-choice-${index}`, role: 'option', 'aria-selected': String(index === s.menu.at), onPointerdown: event => { event.preventDefault(); choose(item) } }, h('span', {}, item.label), item.note && h('span', { class: 'muted' }, item.note)),
    ))
    input.setAttribute('aria-activedescendant', `chat-choice-${s.menu.at}`)
    menu.children[s.menu.at].scrollIntoView({ block: 'nearest' })
  }

  // ---------- stopping, resuming, abandoning ----------

  async function lifecycle(action, more = {}) {
    const task = s
    if (s.busy) return
    Object.assign(s, { busy: action, sure: false, error: null })
    const show = () => {
      paintHead()
      paintFoot()
      onChange()
    }
    show()
    const result = await post({ action, ...more })
    if (s !== task) return
    s.busy = null
    if (!result.ok) s.error = result.body.error ?? 'That didn’t work.'
    show()
  }

  const SURE = {
    abandon: { title: 'Abandon this task?', text: 'Everything it has running stops, and the task can’t be reopened. What was done so far is committed to a branch as unfinished work, so nothing written is lost.', go: 'Abandon the task', cls: 'btn--danger', no: 'Keep it', act: () => lifecycle('abandon') },
    adopt: { title: 'Is its terminal closed?', text: 'Enki can’t tell whether the pi session that runs this task is still open. If it is, close it first: two orchestrators would give the agents conflicting work.', go: 'It’s closed, continue here', cls: 'btn--primary', no: 'Cancel', act: () => lifecycle('adopt', { sure: true }) },
  }

  /** Continues a terminal's task here: at once when its terminal is known to be closed, else once the user says so. */
  const adopt = () => (s.data.terminal === 'closed' ? lifecycle('adopt') : askSure('adopt'))
  const adoptable = data => data?.mode === 'terminal' && !data.done && ['closed', 'unknown'].includes(data.terminal)

  function askSure(what) {
    s.sure = Boolean(what)
    if (what) {
      const { title, text, go: label, cls, no, act } = SURE[what]
      const go = h('button', { type: 'button', class: `btn ${cls}`, onClick: act }, label)
      sure.replaceChildren(h('div', { class: `sure${what === 'abandon' ? ' sure--danger' : ''}`, role: 'group', 'aria-labelledby': 'sure-h' }, h('h2', { id: 'sure-h' }, title), h('p', {}, text), h('div', { class: 'doc__actions' }, go, h('button', { type: 'button', class: 'btn btn--secondary', onClick: () => askSure(null) }, no))))
      onChange()
      go.focus()
    } else onChange()
  }

  // ---------- the spec or plan that waits ----------

  function paintDoc() {
    const document_ = s?.data?.document
    if (!document_) {
      s.doc = null
      return doc.replaceChildren()
    }
    const { chat, mode } = s.data
    const mine = mode === 'dashboard'
    // The orchestrator asks for the decision when it gets there: until then it is reading the same file.
    const ready = mine && (chat?.dialog?.approval || !chat?.alive || (chat.status === 'idle' && !chat.dialog))
    if (s.doc?.report !== document_.report) {
      s.doc = { report: document_.report, change: null, error: null, body: md(document_.text), bar: h('div', { class: 'doc__bar' }), state: '' }
      doc.replaceChildren(h('h2', { id: 'doc-h' }, `The ${document_.kind} is ready for your approval`), h('div', { class: 'panel doc__text' }, s.doc.body), s.doc.bar)
    }
    const state = JSON.stringify([ready, mine, s.doc.change, s.doc.error, s.decided])
    if (state === s.doc.state) return
    s.doc.state = state
    const { bar, change } = s.doc
    const go = async (decision, note) => {
      const task = s
      s.doc.error = null
      s.decided = { report: document_.report, decision }
      paintDoc()
      const result = await post({ action: 'decide', decision, report: document_.report, note })
      if (s !== task || result.ok) return
      s.decided = null
      if (s.doc) s.doc.error = result.body.error ?? 'That could not be recorded.'
      paintDoc()
    }
    const ask = what => {
      s.doc.change = what
      paintDoc()
      bar.querySelector('textarea')?.focus()
    }
    const error = s.doc.error && h('p', { class: 'field__error', role: 'alert' }, s.doc.error)
    if (!mine) return bar.replaceChildren(h('p', { class: 'muted' }, `Approve it, or ask for changes, in the orchestrator’s terminal.`))
    if (s.decided) return bar.replaceChildren(h('p', { class: 'muted', role: 'status' }, s.decided.decision === 'approve' ? 'Approved. Passing it on…' : 'Passing your changes on…'))
    if (change) {
      const note = h('textarea', { class: 'input doc__note', rows: 4, 'aria-label': `What should change in the ${change === 'change-plan' ? 'plan' : 'spec'}?`, placeholder: 'What should change?' })
      return bar.replaceChildren(note, ...[error].filter(Boolean), h('div', { class: 'doc__actions' }, h('button', { type: 'button', class: 'btn btn--primary', onClick: () => go(change, note.value) }, `Send changes to the ${change === 'change-plan' ? 'plan' : 'spec'}`), h('button', { type: 'button', class: 'btn btn--secondary', onClick: () => ask(null) }, 'Cancel')))
    }
    bar.replaceChildren(
      ...[error].filter(Boolean),
      h('div', { class: 'doc__actions' },
        h('button', { type: 'button', class: 'btn btn--primary', disabled: !ready, onClick: () => go('approve') }, `Approve the ${document_.kind}`),
        document_.kind === 'plan' && h('button', { type: 'button', class: 'btn btn--secondary', disabled: !ready, onClick: () => ask('change-plan') }, 'Change the plan'),
        h('button', { type: 'button', class: 'btn btn--secondary', disabled: !ready, onClick: () => ask('change-spec') }, 'Change the spec'),
        !ready && h('span', { class: 'muted' }, 'The orchestrator is still working: it asks in a moment.'),
      ),
    )
  }

  wide.addEventListener('change', () => {
    if (!s) return
    place()
    onChange()
  })
  window.addEventListener('resize', () => applyWidth(width()))

  return {
    root,
    show,
    hide,
    /** The spec or plan that waits, for the task page: the same element each time, so what is typed in it stays. */
    document: () => (s?.data?.document ? doc : null),
    /** The task's Stop, Resume and Abandon, for its header. Null for a task the dashboard doesn't run. */
    controls() {
      const { data, busy } = s ?? {}
      if (!data || !unlocked || data.done) return null
      if (busy) return h('span', { class: 'muted', role: 'status' }, BUSY[busy])
      if (data.mode === 'terminal') return adoptable(data) ? h('button', { type: 'button', class: 'btn btn--primary', onClick: adopt }, 'Continue here') : null
      return [
        data.stopped
          ? h('button', { type: 'button', class: 'btn btn--primary', onClick: () => lifecycle('resume') }, 'Resume')
          : h('button', { type: 'button', class: 'btn btn--secondary', title: 'Stops the orchestrator, the agents and any test run where they are', onClick: () => lifecycle('stop') }, 'Stop'),
        h('button', { type: 'button', class: 'btn btn--secondary', onClick: () => askSure('abandon') }, 'Abandon'),
      ]
    },
    /** The question before a task is abandoned or taken over, while it is open. */
    confirming: () => (s?.sure ? sure : null),
    /** Opens the panel. Null while it is open. */
    opener: () => (s && !isOpen() ? h('button', { type: 'button', class: 'btn btn--secondary', onClick: () => setOpen(true) }, 'Open chat') : null),
    unlock(value) {
      if (value === unlocked) return
      unlocked = value
      const task = s
      if (!task) return
      hide()
      show(task.project, { id: task.id, status: task.finished ? 'done' : 'running' })
    },
  }
}
