// AI agents, for admins: create an agent (a Hub user of its own that can't sign in) with an access key
// for Hub's MCP server, issue a new key, or revoke one. Keys are shown once; only their hash is stored.
import { adminClient, HttpError, jsonHandler, requireUser } from '../_shared/supabase.ts';

async function sha256(s: string) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function newKey() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(40));
  return `hub_${[...bytes].map((b) => alphabet[b % alphabet.length]).join('')}`;
}

Deno.serve(
  jsonHandler(async (req) => {
    const user = await requireUser(req);
    const db = adminClient();
    const { data: me } = await db.from('profiles').select('role').eq('id', user.id).single();
    if (me?.role !== 'admin') throw new HttpError(403, 'Only an admin can manage AI agents.');
    const b = await req.json().catch(() => ({}));

    const issue = async (agentId: string, label: string) => {
      const key = newKey();
      const { error } = await db.from('api_tokens').insert({ agent_id: agentId, name: label, token_hash: await sha256(key), token_hint: key.slice(-4), created_by: user.id });
      if (error) throw error;
      return key;
    };

    switch (b.action) {
      case 'create': {
        const name = String(b.name ?? '').trim().slice(0, 60);
        if (!name) throw new HttpError(400, 'Give the agent a name, e.g. Muse.');
        // An address that can never receive mail, so the agent can't sign in with an email link.
        const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'agent';
        const email = `${slug}-${crypto.randomUUID().slice(0, 8)}@agents.hub.invalid`;
        const { data: created, error } = await db.auth.admin.createUser({ email, email_confirm: true, user_metadata: { full_name: name, agent: true } });
        if (error || !created.user) throw new HttpError(400, `Couldn’t create the agent: ${error?.message ?? 'unknown error'}`);
        const { error: e2 } = await db.from('profiles').update({ is_agent: true, display_name: name, role: 'member' }).eq('id', created.user.id);
        if (e2) throw e2;
        const key = await issue(created.user.id, `${name} key`);
        return { agentId: created.user.id, key };
      }
      case 'new_key': {
        const agentId = String(b.agentId ?? '');
        const { data: agent } = await db.from('profiles').select('id, display_name').eq('id', agentId).eq('is_agent', true).maybeSingle();
        if (!agent) throw new HttpError(404, 'Agent not found');
        return { agentId, key: await issue(agentId, `${agent.display_name} key`) };
      }
      case 'revoke': {
        const { error } = await db.from('api_tokens').update({ revoked_at: new Date().toISOString() }).eq('id', String(b.tokenId ?? '')).is('revoked_at', null);
        if (error) throw error;
        return { ok: true };
      }
      default:
        throw new HttpError(400, 'Unknown action');
    }
  }),
);
