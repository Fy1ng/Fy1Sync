import probeUrl from './emptyEditProbe.mp4?inline'

// An 80 ms, 48 kHz silent AAC fragment made with FFmpeg -output_ts_offset 4
// -movflags +empty_moov+frag_keyframe+delay_moov+default_base_moof. Its first
// edit is empty. MSE versions differ on whether the buffered range starts at 0 or ~4s.
async function probeEmptyEdit(): Promise<boolean> {
  const media = new MediaSource()
  const url = URL.createObjectURL(media)
  const element = document.createElement('audio')
  const events = new AbortController()
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    return await new Promise<boolean>((resolve, reject) => {
      const options = { signal: events.signal, once: true }
      const fail = () => reject(Error('Could not determine MSE audio edit timing'))
      timeout = setTimeout(fail, 3000)
      element.addEventListener('error', fail, options)
      media.addEventListener('sourceclose', fail, options)
      media.addEventListener('sourceopen', () => {
        try {
          const sb = media.addSourceBuffer('audio/mp4;codecs="mp4a.40.2"')
          sb.addEventListener('error', fail, options)
          sb.addEventListener('abort', fail, options)
          sb.addEventListener('updateend', () => {
            if (!sb.buffered.length) return fail()
            const start = sb.buffered.start(0)
            if (start < 0.1) resolve(false)
            else if (start > 3.8 && start < 4.2) resolve(true)
            else fail()
          }, options)
          const encoded = probeUrl.slice(probeUrl.indexOf(',') + 1)
          sb.appendBuffer(Uint8Array.from(atob(encoded), c => c.charCodeAt(0)))
        } catch { fail() }
      }, options)
      element.preload = 'auto'
      element.src = url
    })
  } finally {
    clearTimeout(timeout)
    events.abort()
    element.removeAttribute('src')
    element.load()
    URL.revokeObjectURL(url)
  }
}

let measured: Promise<boolean> | undefined
export function mseAppliesEmptyEdit(): Promise<boolean> {
  return measured ??= probeEmptyEdit().catch(error => {
    measured = undefined
    throw error
  })
}
