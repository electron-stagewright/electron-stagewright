const form = document.querySelector('#ping-form')
const input = document.querySelector('#label')
const status = document.querySelector('#status')

async function handleSubmit() {
  if (!input || !status) return
  const reply = await window.api.ping(input.value)
  status.textContent = `Pong (${reply.mode}): ${reply.reply}`
  console.log('electron-vite-pong', reply.mode, reply.reply)
}

if (form) {
  form.addEventListener('submit', (event) => {
    event.preventDefault()
    void handleSubmit()
  })
}
