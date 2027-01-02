const form = document.querySelector('#echo-form')
const input = document.querySelector('#message')
const status = document.querySelector('#status')

async function handleSubmit() {
  if (!input || !status) return
  const reply = await window.forgeBridge.echo(input.value)
  status.textContent = `Echo (${reply.layout}): ${reply.echoed}`
  console.log('forge-ipc-replied', reply.echoed)
}

if (form) {
  form.addEventListener('submit', (event) => {
    event.preventDefault()
    void handleSubmit()
  })
}
