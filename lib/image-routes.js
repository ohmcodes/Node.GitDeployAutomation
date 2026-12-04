'use strict';

// Docker images page: lists every image on the Docker host (like Portainer's Images view),
// marks which are used by a container, and removes the ones the user selects.
// Images are removed without --force, and images used by any container (running or stopped)
// are refused here before Docker is even asked.
const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;
const MAX_REMOVE = 2000;

function createImageRoutes({ auth, send, body, optionalBody, exec }) {
  const env = () => {
    const copy = { ...process.env };
    delete copy.DEPLOY_TOKEN;
    return copy;
  };
  const docker = async args => (await exec('docker', args, { env: env(), maxBuffer: 16 * 1024 * 1024, commandTimeout: 60 * 1000 })).stdout;

  // One row per tag (an image with two tags appears twice, as in `docker image ls`).
  async function listImages() {
    const rows = String(await docker(['image', 'ls', '-a', '--no-trunc', '--format', '{{json .}}']))
      .split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith('{')).map(line => JSON.parse(line));
    const ids = String(await docker(['ps', '-a', '-q', '--no-trunc'])).split(/\s+/).filter(Boolean);
    const usedBy = new Map();
    if (ids.length) {
      const lines = String(await docker(['inspect', '--format', '{{.Image}}\t{{.Name}}', ...ids])).split(/\r?\n/).filter(Boolean);
      for (const line of lines) {
        const [image, name] = line.split('\t');
        if (!image) continue;
        if (!usedBy.has(image)) usedBy.set(image, []);
        usedBy.get(image).push((name || '').replace(/^\//, '') || 'container');
      }
    }
    return rows.filter(row => IMAGE_ID.test(row.ID || '')).map(row => {
      const tagged = row.Repository && row.Repository !== '<none>' && row.Tag && row.Tag !== '<none>';
      const containers = usedBy.get(row.ID) || [];
      return {
        id: row.ID, ref: tagged ? `${row.Repository}:${row.Tag}` : null,
        repository: row.Repository === '<none>' ? null : row.Repository, tag: row.Tag === '<none>' ? null : row.Tag,
        size: row.Size, created: row.CreatedSince, createdAt: row.CreatedAt,
        dangling: !tagged, used: containers.length > 0, containers
      };
    });
  }

  return async function imageRoute(req, res, pathname, { currentSession, sessionHash }) {
    if (pathname === '/api/images' && req.method === 'GET') {
      try {
        return send(res, 200, await listImages());
      } catch (error) {
        console.error('Image listing failed:', error.message);
        return send(res, 500, { error: `Unable to list images: ${error.message}` });
      }
    }
    if (pathname === '/api/images/build-cache' && req.method === 'POST') {
      const input = await optionalBody(req);
      if (!auth.authorizeAction(res, currentSession, sessionHash, input.authCode)) return;
      try {
        // Unused build cache only: cache a running build holds is left alone by Docker.
        const output = String(await docker(['builder', 'prune', '-a', '-f']));
        const reclaimed = (output.match(/Total(?: reclaimed space)?:\s*(.+)/i) || [])[1] || '0B';
        console.log(`Build cache cleared: ${reclaimed.trim()}`);
        return send(res, 200, { reclaimed: reclaimed.trim() });
      } catch (error) {
        console.error('Build cache cleanup failed:', error.message);
        return send(res, 500, { error: `Build cache cleanup failed: ${error.message}` });
      }
    }
    if (pathname === '/api/images/remove' && req.method === 'POST') {
      const input = await body(req, 512 * 1024);
      const wanted = input.images;
      if (!Array.isArray(wanted) || !wanted.length || wanted.length > MAX_REMOVE ||
          wanted.some(item => !item || typeof item.id !== 'string' || !IMAGE_ID.test(item.id) || (item.ref != null && typeof item.ref !== 'string'))) {
        return send(res, 400, { error: `Select between 1 and ${MAX_REMOVE} images` });
      }
      if (!auth.authorizeAction(res, currentSession, sessionHash, input.authCode)) return;
      try {
        const current = await listImages();
        const results = [];
        for (const item of wanted) {
          const ref = item.ref || null;
          const row = current.find(entry => entry.id === item.id && entry.ref === ref);
          if (!row) { results.push({ id: item.id, ref, ok: false, error: 'Image no longer exists' }); continue; }
          if (row.used) { results.push({ id: row.id, ref, ok: false, error: `In use by ${row.containers.join(', ')}` }); continue; }
          try {
            // A tagged row is removed by its tag so other tags of the same image survive.
            await docker(['image', 'rm', ref || row.id]);
            results.push({ id: row.id, ref, ok: true });
          } catch (error) {
            results.push({ id: row.id, ref, ok: false, error: String(error.stderr || error.message).trim().split(/\r?\n/)[0] });
          }
        }
        console.log(`Images removed: ${results.filter(item => item.ok).length} of ${results.length}`);
        return send(res, 200, { results });
      } catch (error) {
        console.error('Image removal failed:', error.message);
        return send(res, 500, { error: `Image removal failed: ${error.message}` });
      }
    }
    return send(res, 404, { error: 'Not found' });
  };
}

module.exports = { createImageRoutes };
