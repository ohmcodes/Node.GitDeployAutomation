// "Ask Claude" chat panel for one repository. The server runs Claude with read-only tools; this
// module sends questions, polls the transcript while Claude works, and turns Claude's proposals
// into buttons. A proposal never runs by itself: `runProposal` (app.js) sends it through the
// normal endpoints, which ask for confirmation like the dashboard's own buttons.
const LABELS = {
  redeploy: 'Redeploy',
  pull: 'Pull',
  restart_container: 'Restart container',
  start_container: 'Start container',
  set_file_owner: 'Set file owner'
};

export function createAssistantScreen({ $, element, action, api, confirmWithAuthenticator, getSession, runProposal }) {
  let repo = null;
  let conversationId = null;
  let polling = null;
  let request = 0;
  const used = new Set();
  // Proposals whose button was clicked and is still running (or waiting for confirmation). The
  // panel is re-drawn on every poll, so the state lives here, not on the button element.
  const inFlight = new Set();
  let failures = 0;

  function proposalLabel(proposal) {
    if (proposal.action === 'restart_container' || proposal.action === 'start_container') return `${LABELS[proposal.action]} ${proposal.containerName}`;
    if (proposal.action === 'set_file_owner') return `Set file owner ${proposal.owner} on ${proposal.paths.join(', ')}`;
    return LABELS[proposal.action] || proposal.action;
  }

  // Safe rendering: text only (no HTML), with ``` fenced blocks shown as code.
  function renderText(text) {
    const box = element('div', 'chat-text');
    const parts = String(text || '').split(/```[^\n]*\n?/);
    parts.forEach((part, index) => {
      if (!part.trim()) return;
      if (index % 2 === 1) box.append(element('pre', '', part.replace(/\n$/, '')));
      else box.append(element('p', '', part.trim()));
    });
    return box;
  }

  function render(conversation) {
    const list = $('#assistant-messages');
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
    list.replaceChildren();
    if (!conversation || !conversation.transcript.length) {
      list.append(element('p', 'hint', 'Ask what went wrong, for example: "Why does the container keep restarting?" or "The last deploy failed, what should I change?"'));
    }
    for (const item of (conversation && conversation.transcript) || []) {
      const bubble = element('div', `chat-message ${item.role}`);
      bubble.append(element('div', 'chat-role', item.role === 'user' ? 'You' : 'Claude'));
      if (item.steps && item.steps.length) bubble.append(element('p', 'chat-steps', `Checked: ${item.steps.join(' · ')}`));
      if (item.text) bubble.append(renderText(item.text));
      for (const proposal of item.proposals || []) {
        const box = element('div', 'chat-proposal');
        box.append(element('p', 'hint', proposal.reason));
        const label = used.has(proposal.id) ? `✓ ${proposalLabel(proposal)}` : proposalLabel(proposal);
        const button = action(label, 'secondary', async () => {
          if (inFlight.has(proposal.id) || used.has(proposal.id)) return;
          inFlight.add(proposal.id);
          button.disabled = true;
          try {
            if (await runProposal(repo, proposal)) used.add(proposal.id);
          } catch (error) {
            $('#assistant-error').textContent = error.message;
          } finally {
            inFlight.delete(proposal.id);
          }
          for (const node of document.querySelectorAll(`[data-proposal="${proposal.id}"]`)) {
            node.disabled = used.has(proposal.id);
            node.textContent = used.has(proposal.id) ? `✓ ${proposalLabel(proposal)}` : proposalLabel(proposal);
          }
        }, used.has(proposal.id) || inFlight.has(proposal.id));
        button.dataset.proposal = proposal.id;
        box.append(button);
        bubble.append(box);
      }
      list.append(bubble);
    }
    const running = !!(conversation && conversation.running);
    if (running) list.append(element('p', 'hint chat-working', 'Claude is investigating…'));
    $('#assistant-error').textContent = conversation && conversation.error ? conversation.error : '';
    $('#assistant-send').disabled = running;
    $('#assistant-input').disabled = running;
    if (nearBottom || running) list.scrollTop = list.scrollHeight;
  }

  function stopPolling() {
    if (polling) clearTimeout(polling);
    polling = null;
  }

  async function poll() {
    stopPolling();
    if (!repo || !conversationId || !$('#assistant-dialog').open) return;
    const requestId = ++request;
    const currentSession = getSession();
    try {
      const conversation = await api(`/api/repos/${repo.id}/assistant/${conversationId}`);
      if (requestId !== request || currentSession !== getSession() || !$('#assistant-dialog').open) return;
      failures = 0;
      render(conversation);
      if (conversation.running) polling = setTimeout(poll, 1200);
      else $('#assistant-input').focus();
    } catch (error) {
      if (requestId !== request) return;
      if (error.status === 404 || error.status === 401) {
        $('#assistant-error').textContent = error.message;
        if (error.status === 404) conversationId = null;
        $('#assistant-send').disabled = false;
        $('#assistant-input').disabled = false;
        return;
      }
      // Network or server hiccup: Claude is probably still working, so keep checking (backing off).
      failures++;
      $('#assistant-error').textContent = `${error.message} Retrying…`;
      polling = setTimeout(poll, Math.min(3000 * failures, 15000));
    }
  }

  async function sendMessage(event) {
    event.preventDefault();
    const message = $('#assistant-input').value.trim();
    if (!message || !repo) return;
    const currentSession = getSession();
    const target = repo;
    let authCode;
    if (!conversationId) {
      authCode = await confirmWithAuthenticator(`Send ${target.url}'s logs, container status and configuration (secrets masked) to Claude (Anthropic API) to diagnose it. Claude can only suggest actions; you confirm each one.`);
      if (!authCode) {
        $('#assistant-error').textContent = 'Not sent: starting a conversation needs your confirmation, and an authenticator set up on the deployment host.';
        return;
      }
      if (currentSession !== getSession() || repo !== target || !$('#assistant-dialog').open) return;
    }
    $('#assistant-send').disabled = true;
    $('#assistant-error').textContent = '';
    try {
      const conversation = await api(`/api/repos/${target.id}/assistant`, { method: 'POST', body: { message, conversationId: conversationId || undefined, authCode } });
      if (currentSession !== getSession() || repo !== target) return;
      conversationId = conversation.id;
      $('#assistant-input').value = '';
      render(conversation);
      void poll();
    } catch (error) {
      $('#assistant-error').textContent = error.message;
      if (error.status === 404) conversationId = null;
      $('#assistant-send').disabled = false;
      // 409: the previous answer is still running; show it.
      if (error.status === 409 && conversationId) void poll();
    }
  }

  function openAssistant(target, name) {
    if (repo && repo.id !== target.id) { conversationId = null; used.clear(); }
    repo = target;
    $('#assistant-title').textContent = name;
    $('#assistant-error').textContent = '';
    $('#assistant-dialog').showModal();
    if (conversationId) void poll();
    else render(null);
    $('#assistant-input').focus();
  }

  $('#assistant-form').addEventListener('submit', sendMessage);
  $('#assistant-input').addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) $('#assistant-form').requestSubmit();
  });
  $('#assistant-new').addEventListener('click', () => {
    stopPolling();
    request++;
    conversationId = null;
    used.clear();
    inFlight.clear();
    $('#assistant-input').value = '';
    $('#assistant-send').disabled = false;
    $('#assistant-input').disabled = false;
    render(null);
  });
  $('#assistant-dialog').addEventListener('close', stopPolling);

  return { openAssistant };
}
