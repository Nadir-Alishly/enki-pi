import { createPictures } from './pictures.js'

// The form that starts a task: what the user wants, in their words, and the task's name, which becomes its branch.
// Starting makes the branch and the worktree and starts the first agents, so whatever is in the way shows here.
const NAME = /^(?:[a-z0-9][a-z0-9-]*\/){0,3}[a-z][a-z0-9-]{0,22}$/
const SKIP = new Set('a an and the to of in on for with when that this it its is are be so we i my our please can could should would want need make add'.split(' '))

/** A name from the request's first words, as many as fit. */
export function suggestName(request) {
  const words = request.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replaceAll('ß', 'ss').split('\n').find(line => line.trim())?.split(/[^a-z0-9]+/).filter(Boolean) ?? []
  // A name starts with a letter.
  while (words.length && !/^[a-z]/.test(words[0])) words.shift()
  const useful = words.filter(word => !SKIP.has(word))
  let name = ''
  for (const word of (useful.length ? useful : words).slice(0, 4)) {
    const next = name ? `${name}-${word}` : word
    if (next.length > 23) break
    name = next
  }
  return /^[a-z]/.test(name) ? name : ''
}

export function createStart({ h, getJson, postJson, started }) {
  const stores = new Map()

  /** The page for a project. `on` is the finished task a follow-up continues. */
  function mount(id, name, on = null) {
    if (!stores.has(id)) {
      const s = { id, name, root: h('div', { class: 'startpage' }), options: null, busy: false, named: false }
      stores.set(id, s)
      build(s)
    }
    const s = stores.get(id)
    if (on !== s.follows) {
      s.follows = on
      follow(s)
    }
    refresh(s)
    return s.root
  }

  /** Chooses the task to continue, as its page's button does: seen at once, and still the user's to change. */
  function follow(s) {
    s.els.on.closest('details').open = Boolean(s.follows)
    s.els.title.textContent = s.follows ? `Follow up on ${s.follows}` : 'New task'
    if (s.options) fill(s)
    s.els.on.value = s.follows ?? ''
  }

  const url = s => `/api/projects/${encodeURIComponent(s.id)}/start`

  /** The project's workflows, repos, finished tasks and models: read again on each visit, as they change. */
  async function refresh(s) {
    if (s.loading || Date.now() - (s.at ?? 0) < 10000) return
    s.loading = true
    try {
      s.options = await getJson(url(s))
      s.at = Date.now()
      const first = !s.filled
      s.filled = true
      fill(s)
      if (first && s.follows) s.els.on.value = s.follows
    } catch (error) {
      problem(s, error.message)
    }
    s.loading = false
  }

  const field = (id, label, control, help) => h('div', { class: 'field' }, h('label', { class: 'field__label', for: id }, label), control, help && h('span', { class: 'field__help', id: `${id}-help` }, help))
  const select = id => h('select', { class: 'input', id })

  function problem(s, text) {
    s.els.error.textContent = text ?? ''
    s.els.error.hidden = !text
  }

  function build(s) {
    const els = {
      title: h('h1', {}, 'New task'),
      request: h('textarea', { class: 'input startpage__request', id: 'start-request', rows: 8, required: true, placeholder: 'What should change? Links, file names and examples help. You can paste or drop pictures.' }),
      name: h('input', { class: 'input input--mono', id: 'start-name', required: true, autocomplete: 'off', spellcheck: 'false', 'aria-describedby': 'start-name-help' }),
      workflow: select('start-workflow'),
      about: h('span', { class: 'field__help' }),
      repos: h('div', { class: 'startpage__repos' }),
      on: select('start-on'),
      model: select('start-model'),
      thinking: select('start-thinking'),
      error: h('p', { class: 'field__error startpage__error', role: 'alert', hidden: true }),
      submit: h('button', { class: 'btn btn--primary', type: 'submit' }, 'Start task'),
      state: h('span', { class: 'muted', role: 'status' }),
    }
    s.els = els
    s.pictures = createPictures({ h, onError: text => problem(s, text) })
    els.request.addEventListener('input', () => {
      if (!s.named) els.name.value = suggestName(els.request.value)
    })
    els.name.addEventListener('input', () => {
      s.named = els.name.value !== ''
      problem(s, null)
    })
    els.workflow.addEventListener('change', () => about(s))
    els.words = field('start-request', 'What do you want done?', els.request)
    els.words.append(s.pictures.node)
    s.pictures.listen(els.words)
    const reposField = h('fieldset', { class: 'fieldset field' }, h('legend', { class: 'field__label' }, 'Repos'), els.repos, h('span', { class: 'field__help' }, 'None checked means all of them.'))
    els.reposField = reposField
    s.root.append(
      h('div', { class: 'startpage__head' }, h('div', { class: 'crumbs' }, h('a', { href: `#/p/${encodeURIComponent(s.id)}` }, s.name)), els.title),
      h(
        'form',
        { class: 'form startpage__form', novalidate: true, onSubmit: event => { event.preventDefault(); submit(s) } },
        els.words,
        field('start-name', 'Name', els.name, 'The task’s branch. Lowercase words joined by hyphens, with folders before it if you like, as in fix/login-error.'),
        h('div', { class: 'field' }, h('label', { class: 'field__label', for: 'start-workflow' }, 'Workflow'), els.workflow, els.about),
        h(
          'details',
          { class: 'startpage__more' },
          h('summary', {}, 'More options'),
          h(
            'div',
            { class: 'form' },
            reposField,
            field('start-on', 'Continue an earlier task', els.on, 'Works on that task’s branch, so pushing it updates its pull request.'),
            h('div', { class: 'form__grid' }, field('start-model', 'Orchestrator’s model', els.model, 'Agents without a model of their own use it too.'), field('start-thinking', 'Thinking', els.thinking)),
          ),
        ),
        els.error,
        h('div', { class: 'startpage__actions' }, els.submit, els.state),
      ),
    )
  }

  function fill(s) {
    const { els, options } = s
    const keep = (node, list, fallback) => {
      const value = node.value || fallback
      node.replaceChildren(...list.map(([id, label]) => h('option', { value: id }, label)))
      node.value = list.some(([id]) => id === value) ? value : fallback
    }
    keep(els.workflow, options.workflows.map(item => [item.id, item.id === options.workflow ? `${item.name} (this project’s usual)` : item.name]), options.workflow)
    keep(els.on, [['', 'No, start fresh'], ...options.finished.map(slug => [slug, slug])], '')
    els.on.disabled = !options.worktrees || options.finished.length === 0
    keep(els.model, [['', 'pi’s default'], ...options.models.map(model => [model.id, model.label])], '')
    keep(els.thinking, [['', 'pi’s default'], ...options.efforts.map(level => [level, level])], '')
    els.reposField.hidden = options.repos.length < 2
    const checked = new Set([...els.repos.querySelectorAll('input:checked')].map(box => box.value))
    els.repos.replaceChildren(...options.repos.map(repo => h('label', {}, h('input', { type: 'checkbox', value: repo, checked: checked.has(repo) }), repo)))
    about(s)
  }

  function about(s) {
    s.els.about.textContent = s.options.workflows.find(item => item.id === s.els.workflow.value)?.description ?? ''
  }

  async function submit(s) {
    const { els } = s
    if (s.busy) return
    const request = els.request.value.trim()
    const name = els.name.value.trim()
    if (!request) {
      problem(s, 'Say what you want done.')
      return els.request.focus()
    }
    if (!NAME.test(name)) {
      problem(s, 'The name needs lowercase letters, digits and hyphens, at most 23 characters after any folder, and starts with a letter.')
      return els.name.focus()
    }
    problem(s, null)
    s.busy = true
    els.submit.disabled = true
    els.state.textContent = 'Making the branch and starting the first agents…'
    const result = await postJson(url(s), {
      request,
      images: s.pictures.body(s.pictures.all()),
      name,
      workflow: els.workflow.value || null,
      repos: [...els.repos.querySelectorAll('input:checked')].map(box => box.value),
      on: els.on.value || null,
      model: els.model.value || null,
      thinking: els.thinking.value || null,
    })
    s.busy = false
    els.submit.disabled = false
    els.state.textContent = ''
    if (!result.ok) return problem(s, result.body.error ?? 'The task could not be started.')
    // The next task starts from an empty form.
    stores.delete(s.id)
    started(s.id, result.body.task)
  }

  return { mount, options: id => getJson(`/api/projects/${encodeURIComponent(id)}/start`) }
}
