export function createImagesScreen({ $, element, action, api, confirmWithAuthenticator, getSession }) {
  let images = [];
  let selected = new Set();
  let request = 0;
  let filter = 'all';
  const key = image => `${image.id}|${image.ref || ''}`;

  function setStatus(text, error = false) {
    const status = $('#images-status');
    status.textContent = text;
    status.className = error ? 'error' : 'hint';
  }

  async function refreshImages() {
    const requestId = ++request;
    const session = getSession();
    setStatus('Loading images…');
    try {
      const list = await api('/api/images');
      if (getSession() !== session || requestId !== request) return;
      images = list;
      const keys = new Set(images.map(key));
      selected = new Set([...selected].filter(item => keys.has(item)));
      setStatus('');
      render();
    } catch (error) {
      if (getSession() === session && requestId === request) setStatus(error.message, true);
    }
  }

  function visible() {
    return images.filter(image => filter === 'all' || (filter === 'unused' ? !image.used : filter === 'used' ? image.used : image.dangling));
  }

  function render() {
    const body = $('#images-body');
    body.replaceChildren();
    const rows = visible();
    const unused = images.filter(image => !image.used).length;
    $('#images-summary').textContent = `${images.length} image${images.length === 1 ? '' : 's'} · ${unused} unused · ${images.filter(image => image.dangling).length} untagged`;
    if (!rows.length) {
      const row = document.createElement('tr');
      const cell = element('td', 'hint', 'No images match this filter.');
      cell.colSpan = 6;
      row.append(cell);
      body.append(row);
    }
    for (const image of rows) {
      const row = document.createElement('tr');
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.checked = selected.has(key(image));
      check.disabled = image.used;
      check.title = image.used ? `In use by ${image.containers.join(', ')}` : 'Select for removal';
      check.setAttribute('aria-label', `Select ${image.ref || image.id}`);
      check.addEventListener('change', () => {
        if (check.checked) selected.add(key(image)); else selected.delete(key(image));
        updateRemove();
      });
      const pick = document.createElement('td');
      pick.append(check);
      const name = document.createElement('td');
      name.append(element('strong', '', image.ref || '<none>'), element('div', 'hint', image.id.slice(7, 19)));
      const state = document.createElement('td');
      state.append(element('span', image.used ? 'badge' : 'badge deploying', image.used ? 'In use' : 'Unused'));
      const users = element('td', '', image.containers.join(', ') || '—');
      row.append(pick, name, state, users, element('td', '', image.size || ''), element('td', '', image.created || ''));
      body.append(row);
    }
    updateRemove();
  }

  function updateRemove() {
    $('#images-remove').disabled = !selected.size;
    $('#images-remove').textContent = selected.size ? `Remove ${selected.size} selected` : 'Remove selected';
  }

  async function removeSelected() {
    const chosen = images.filter(image => selected.has(key(image)) && !image.used);
    if (!chosen.length) return;
    const session = getSession();
    const label = chosen.length === 1 ? (chosen[0].ref || chosen[0].id.slice(7, 19)) : `${chosen.length} images`;
    const authCode = await confirmWithAuthenticator(`Remove ${label} from the Docker host. Removed images must be pulled or rebuilt to come back.`);
    if (!authCode || getSession() !== session) return;
    setStatus('Removing…');
    try {
      const { results } = await api('/api/images/remove', { method: 'POST', body: { images: chosen.map(image => ({ id: image.id, ref: image.ref })), authCode } });
      selected.clear();
      await refreshImages();
      const failed = results.filter(item => !item.ok);
      const removed = results.length - failed.length;
      setStatus(`Removed ${removed} of ${results.length}.${failed.length ? ` Not removed: ${failed.map(item => `${item.ref || item.id.slice(7, 19)} (${item.error})`).join('; ')}` : ''}`, failed.length > 0);
    } catch (error) {
      if (getSession() === session) setStatus(error.message, true);
    }
  }

  async function clearBuildCache() {
    const session = getSession();
    const authCode = await confirmWithAuthenticator('Clear the unused Docker build cache. The next builds may be slower once while layers are rebuilt.');
    if (!authCode || getSession() !== session) return;
    setStatus('Clearing build cache…');
    try {
      const { reclaimed } = await api('/api/images/build-cache', { method: 'POST', body: { authCode } });
      if (getSession() === session) setStatus(`Build cache cleared. Reclaimed ${reclaimed}.`);
    } catch (error) {
      if (getSession() === session) setStatus(error.message, true);
    }
  }

  function resetImages() {
    request++;
    images = [];
    selected.clear();
    $('#images-body').replaceChildren();
    setStatus('');
  }

  document.querySelectorAll('[data-image-filter]').forEach(button => button.addEventListener('click', () => {
    filter = button.dataset.imageFilter;
    document.querySelectorAll('[data-image-filter]').forEach(item => item.setAttribute('aria-pressed', String(item === button)));
    render();
  }));
  $('#images-refresh').addEventListener('click', () => void refreshImages());
  $('#images-clear-cache').addEventListener('click', () => void clearBuildCache());
  $('#images-remove').addEventListener('click', () => void removeSelected());
  $('#images-select-unused').addEventListener('click', () => {
    for (const image of visible()) if (!image.used) selected.add(key(image));
    render();
  });
  $('#images-select-none').addEventListener('click', () => { selected.clear(); render(); });

  return { refreshImages, resetImages };
}
