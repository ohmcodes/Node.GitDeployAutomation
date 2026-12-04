'use strict';

// Per-repository "remove old images after deploy". Before `docker compose up --build`, remember
// the image IDs this Compose project's containers use. After a successful deploy, remove the ones
// that are now orphaned: not used by any container and carrying no tag. Only images this project
// itself was running are considered, so other repositories' images, base images and anything
// still tagged are never touched. Nothing here is forced and nothing here fails a deployment.
const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;

function createImageCleanup({ exec, childEnv, append }) {
  const docker = async (args, cwd) => String((await exec('docker', args, { cwd, env: childEnv(), maxBuffer: 4 * 1024 * 1024, commandTimeout: 60 * 1000 })).stdout);

  async function snapshot(repo, cwd) {
    try {
      const ids = (await docker(['compose', 'ps', '-a', '-q'], cwd)).split(/\s+/).filter(item => /^[a-f0-9]{12,64}$/i.test(item));
      if (!ids.length) return new Set();
      const images = (await docker(['inspect', '--format', '{{.Image}}', ...ids], cwd)).split(/\s+/).filter(item => IMAGE_ID.test(item));
      return new Set(images);
    } catch (error) {
      append(repo, `Image cleanup: could not record the current images (${error.message}). Skipping.\n`);
      return null;
    }
  }

  async function cleanup(repo, cwd, before) {
    if (!before || !before.size) return;
    let removed = 0;
    let kept = 0;
    for (const id of before) {
      try {
        const tags = (await docker(['image', 'inspect', '--format', '{{len .RepoTags}}', id], cwd)).trim();
        if (tags !== '0') { kept++; continue; }
        await docker(['image', 'rm', id], cwd);
        removed++;
      } catch {
        kept++;
      }
    }
    append(repo, `Image cleanup: removed ${removed} old image${removed === 1 ? '' : 's'}${kept ? `; kept ${kept} (still tagged, in use or missing)` : ''}.\n`);
  }

  return { snapshot, cleanup };
}

module.exports = { createImageCleanup };
