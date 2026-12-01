'use strict';

// HTTP endpoints for "Ask Claude" (see lib/assistant.js).
//   GET  /api/assistant                          → { enabled, model }
//   POST /api/repos/<id>/assistant               → start a conversation or send a follow-up
//   GET  /api/repos/<id>/assistant/<conversation> → transcript and running state (polled)
// Starting a conversation sends this repository's logs and configuration (secrets masked) to the
// Anthropic API, so it needs the same confirmation as other sensitive actions. Follow-ups in the
// same conversation, by the same session, do not ask again.
function createAssistantRoutes({ repos, assistant, auth, send, body }) {
  return async function assistantRoute(req, res, pathname, { currentSession, sessionHash }) {
    if (pathname === '/api/assistant') {
      if (req.method !== 'GET') return send(res, 404, { error: 'Not found' });
      return send(res, 200, { enabled: assistant.enabled(), model: assistant.model() });
    }
    const match = pathname.match(/^\/api\/repos\/([0-9a-f-]{36})\/assistant(?:\/([0-9a-f-]{36}))?$/i);
    if (!match) return send(res, 404, { error: 'Not found' });
    const repo = repos.find(item => item.id === match[1]);
    if (!repo) return send(res, 404, { error: 'Not found' });
    if (match[2]) {
      if (req.method !== 'GET') return send(res, 404, { error: 'Not found' });
      const conversation = assistant.get(match[2], sessionHash, repo.id);
      return conversation ? send(res, 200, conversation) : send(res, 404, { error: 'Conversation not found or expired' });
    }
    if (req.method !== 'POST') return send(res, 404, { error: 'Not found' });
    const input = await body(req);
    if (input.conversationId !== undefined && (typeof input.conversationId !== 'string' || !/^[0-9a-f-]{36}$/i.test(input.conversationId))) {
      return send(res, 400, { error: 'Invalid conversation' });
    }
    if (!assistant.enabled()) return send(res, 503, { error: 'Claude is not configured. Set ANTHROPIC_API_KEY in Git Deploy\'s .env and restart it.' });
    // Check the message first, so a one-time authenticator code is not spent on a bad request.
    if (typeof input.message !== 'string' || !input.message.trim() || input.message.length > 8000) return send(res, 400, { error: 'Message must be 1 to 8000 characters' });
    if (!input.conversationId && !auth.authorizeAction(res, currentSession, sessionHash, input.authCode)) return;
    try {
      return send(res, 202, assistant.send({ repo, sessionHash, conversationId: input.conversationId, message: input.message }));
    } catch (error) {
      if (error.status) return send(res, error.status, { error: error.message });
      throw error;
    }
  };
}

module.exports = { createAssistantRoutes };
