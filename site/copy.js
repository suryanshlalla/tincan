// Copies the setup instructions. No tracking, no other script on the page.
document.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-copy]')
  if (!btn) return
  const src = document.getElementById(btn.dataset.copy)
  if (!src) return
  const label = btn.textContent
  try {
    await navigator.clipboard.writeText(src.textContent.trim())
    btn.textContent = 'Copied'
  } catch {
    btn.textContent = 'Press Cmd+C'
    src.hidden = false
    const r = document.createRange()
    r.selectNodeContents(src)
    const s = window.getSelection()
    s.removeAllRanges()
    s.addRange(r)
  }
  btn.classList.add('done')
  setTimeout(() => { btn.textContent = label; btn.classList.remove('done') }, 1800)
})
