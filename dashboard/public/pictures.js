// Pictures pasted or dropped into something the user writes: the chat's input box and the form that starts a task.
const TYPES = /^image\/(png|jpeg|gif|webp)$/
const MAX = 5 * 1024 * 1024

/** `onError(text)` says why one was not taken; `onChange()` follows each change of the list. */
export function createPictures({ h, onError, onChange = () => {} }) {
  let list = [] // { mimeType, data, url }
  const node = h('div', { class: 'pics', hidden: true })

  function set(next) {
    list = next
    node.hidden = list.length === 0
    node.replaceChildren(...list.map((picture, index) => h('span', { class: 'pics__one' }, h('img', { src: picture.url, alt: `Picture ${index + 1}` }), h('button', { type: 'button', 'aria-label': `Remove picture ${index + 1}`, onClick: () => set(list.filter(item => item !== picture)) }, '×'))))
    onChange()
  }

  async function add(files) {
    for (const file of files) {
      if (!TYPES.test(file.type)) onError(`${file.name || 'That'} isn’t a PNG, JPEG, GIF or WebP picture.`)
      else if (file.size > MAX) onError(`${file.name || 'That picture'} is over 5 MB.`)
      else {
        const url = await new Promise((done, fail) => {
          const reader = new FileReader()
          reader.onload = () => done(reader.result)
          reader.onerror = () => fail(reader.error)
          reader.readAsDataURL(file)
        })
        set([...list, { mimeType: file.type, data: url.slice(url.indexOf(',') + 1), url }])
      }
    }
  }

  return {
    node,
    add,
    all: () => list,
    /** Empties the list, and gives what was in it. */
    take() {
      const taken = list
      set([])
      return taken
    },
    putBack: pictures => set([...pictures, ...list]),
    /** What the server takes: without the copy the page shows. */
    body: pictures => pictures.map(({ mimeType, data }) => ({ mimeType, data })),
    listen(element) {
      element.addEventListener('paste', event => {
        const pictures = [...(event.clipboardData?.files ?? [])].filter(file => TYPES.test(file.type))
        if (pictures.length === 0) return
        // Words copied along with a picture are pasted as well.
        if (!event.clipboardData.getData('text/plain')) event.preventDefault()
        add(pictures)
      })
      element.addEventListener('dragover', event => event.preventDefault())
      element.addEventListener('drop', event => {
        if (!event.dataTransfer?.files.length) return // Dropped words go where they are dropped.
        event.preventDefault()
        add([...event.dataTransfer.files])
      })
    },
  }
}
