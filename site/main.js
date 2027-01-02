import { mountSwarm } from './swarm.js'

const copy = document.querySelector('#copy')
const command = document.querySelector('#install')
const feedback = document.querySelector('#feedback')
let clearFeedback

copy.hidden = false
copy.addEventListener('click', async () => {
  clearTimeout(clearFeedback)
  try {
    await navigator.clipboard.writeText(command.textContent)
    feedback.textContent = 'Copied'
  } catch {
    window.getSelection()?.selectAllChildren(command)
    feedback.textContent = 'Selected. Copy it manually.'
  }
  clearFeedback = setTimeout(() => {
    feedback.textContent = ''
  }, 3500)
})

// Without JavaScript the entire example reads in order.
const steps = document.querySelector('[role="tablist"]')
const tabs = [...steps.querySelectorAll('[role="tab"]')]

function selectStep(active) {
  for (const tab of tabs) {
    const selected = tab === active
    tab.setAttribute('aria-selected', String(selected))
    tab.tabIndex = selected ? 0 : -1
    document.getElementById(tab.getAttribute('aria-controls')).hidden = !selected
  }
}

for (const tab of tabs) {
  const panel = document.getElementById(tab.getAttribute('aria-controls'))
  panel.setAttribute('role', 'tabpanel')
  panel.setAttribute('aria-labelledby', tab.id)
  panel.tabIndex = 0
  tab.addEventListener('click', () => selectStep(tab))
}

steps.addEventListener('keydown', (event) => {
  const index = tabs.indexOf(event.target)
  const next = {
    ArrowDown: (index + 1) % tabs.length,
    ArrowUp: (index - 1 + tabs.length) % tabs.length,
    Home: 0,
    End: tabs.length - 1,
  }[event.key]
  if (next === undefined) return
  event.preventDefault()
  selectStep(tabs[next])
  tabs[next].focus()
})

selectStep(tabs[0])
steps.hidden = false
document.querySelector('.hint').hidden = false

const motion = document.querySelector('#motion')
const swarm = mountSwarm(document.querySelector('canvas'))
motion.addEventListener('click', () => {
  const paused = motion.classList.toggle('paused')
  swarm.setPaused(paused)
  motion.setAttribute('aria-label', paused ? 'Resume animation' : 'Pause animation')
})
