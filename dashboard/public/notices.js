// Desktop notifications for tasks that need the user. Off until they turn them on, as the browser has to ask. They come
// while the dashboard is open in some tab, and only for what is new since the page saw it last.
export function createNotices({ readSetting, saveSetting, onChange }) {
  let seen = null // project/task -> what it needed

  const possible = () => 'Notification' in window
  const blocked = () => possible() && Notification.permission === 'denied'
  const on = () => possible() && Notification.permission === 'granted' && readSetting('notify', false)

  return {
    possible,
    blocked,
    on,
    async toggle() {
      const wanted = !on()
      if (wanted && Notification.permission === 'default') await Notification.requestPermission()
      saveSetting('notify', wanted)
      onChange()
    },
    /** Compares what every project's tasks need with the last look, and says what is new. */
    look(projects, hrefOf) {
      const now = new Map()
      for (const project of projects) for (const task of project.tasks) if (task.needs) now.set(`${project.id}/${task.id}`, { project, task })
      const fresh = seen ? [...now].filter(([id, { task }]) => seen.get(id) !== task.needs) : []
      seen = new Map([...now].map(([id, { task }]) => [id, task.needs]))
      if (!on()) return
      for (const [id, { project, task }] of fresh) {
        const href = hrefOf(project.id, task.id)
        // Whoever has the task in front of them sees it anyway.
        if (document.hasFocus() && location.hash === href) continue
        // One tag for each task: several open tabs, or a later need, replace it instead of piling up.
        const notice = new Notification(`${task.slug} needs you`, { body: `${task.needs}. ${project.name}`, tag: `enki-${id}`, icon: '/favicon.svg' })
        notice.onclick = () => {
          window.focus()
          location.hash = href
          notice.close()
        }
      }
    },
  }
}
