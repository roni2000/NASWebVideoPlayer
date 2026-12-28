const form = document.querySelector('form');
const input = form.querySelector('input');
const button = form.querySelector('button');
const error = form.querySelector('[role=alert]');

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  button.disabled = true;
  error.textContent = '';
  try {
    const res = await fetch('/api/login', { method: 'POST', body: input.value });
    if (res.ok) {
      location.reload(); // same address, so a link to a folder still opens that folder
      return;
    }
    error.textContent = `${(await res.json()).error}.`;
    input.select();
  } catch {
    error.textContent = 'The server cannot be reached.';
  }
  button.disabled = false;
});
